import { requireMatch } from "./guard.js";
import { md5Hex } from "./md5.js";

// Small, acknowledged packets in 4 KiB chunks avoid overruns and lock gaps
// in the macOS Chrome Web Serial path.
const PACKET_BYTES = 256;
const CHUNK_BYTES = 4096;
const FLASH_BYTES = 0x800000;
const PACKET_TIMEOUT_MS = 6000;
const SLIP_END = 0xc0;
const SLIP_ESC = 0xdb;
const SLIP_ESC_END = 0xdc;
const SLIP_ESC_ESC = 0xdd;

export function patchTransport(transport) {
  transport.readLoop = async function readLoop() {
    while (this.device.readable) {
      this.reader = this.device.readable.getReader();
      try {
        for (;;) {
          const { value, done } = await this.reader.read();
          if (done) {
            this.trace?.("Serial port done");
            return;
          }
          if (value && value.length) {
            const copy = Uint8Array.from(value);
            this.buffer = this.appendArray(this.buffer, copy);
          }
        }
      } catch (error) {
        if (error instanceof Error &&
            ["BufferOverrunError", "FramingError", "BreakError", "ParityError"].includes(error.name)) {
          this.trace?.(`Recoverable serial port error: ${error.message}`);
          continue;
        }
        if (error instanceof DOMException) {
          if (this.onDeviceLostCallback) this.onDeviceLostCallback();
          else this.trace?.(`Unrecoverable serial port error: ${error.message}`);
          return;
        }
        this.trace?.(`Unrecoverable serial port error: ${error?.message || error}`);
        return;
      } finally {
        this.reader?.releaseLock();
      }
    }
    this.trace?.("readLoop exited");
  };

  transport.read = async function read(timeout = PACKET_TIMEOUT_MS) {
    let packet = null;
    let isEscaping = false;
    for (;;) {
      const started = Date.now();
      let readBytes = null;
      while (Date.now() - started < timeout) {
        if (this.buffer.length > 0) {
          readBytes = this.buffer;
          this.buffer = new Uint8Array(0);
          break;
        }
        await new Promise(resolve => setTimeout(resolve, 1));
      }
      if (!readBytes || readBytes.length === 0) {
        throw new Error(
          packet === null
            ? "Serial data stream stopped: Possible serial noise or corruption."
            : "No serial data received."
        );
      }
      for (let i = 0; i < readBytes.length; i++) {
        const byte = readBytes[i];
        if (packet === null) {
          if (byte === SLIP_END) {
            packet = [];
          } else {
            this.detectPanicHandler?.(new Uint8Array([...readBytes, ...(this.buffer || [])]));
            throw new Error(`Invalid head of packet (0x${byte.toString(16)}): Possible serial noise or corruption.`);
          }
        } else if (isEscaping) {
          isEscaping = false;
          if (byte === SLIP_ESC_END) packet.push(SLIP_END);
          else if (byte === SLIP_ESC_ESC) packet.push(SLIP_ESC);
          else {
            this.detectPanicHandler?.(new Uint8Array([...readBytes, ...(this.buffer || [])]));
            throw new Error(`Invalid SLIP escape (0xdb, 0x${byte.toString(16)})`);
          }
        } else if (byte === SLIP_ESC) {
          isEscaping = true;
        } else if (byte === SLIP_END) {
          if (i + 1 < readBytes.length) {
            this.buffer = this.appendArray(readBytes.slice(i + 1), this.buffer);
          }
          return new Uint8Array(packet);
        } else {
          packet.push(byte);
        }
      }
      readBytes.fill(0);
    }
  };

  transport.write = async function write(data) {
    const outData = this.slipWriter(data);
    if (this.device.writable) {
      const writer = this.device.writable.getWriter();
      try {
        if (this.tracing) {
          this.trace?.(`Write ${outData.length} bytes: ${this.hexConvert(outData)}`);
        }
        await writer.write(outData);
      } finally {
        writer.releaseLock();
      }
    }
  };

  transport.disconnect = async function disconnect() {
    if (this.device.readable?.locked) {
      await this.reader?.cancel().catch(() => {});
    }
    const deadline = Date.now() + 1500;
    while ((this.device.readable?.locked || this.device.writable?.locked) && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    await this.device.close();
    this.reader = undefined;
  };
  return transport;
}

async function readPacket(transport, expectedLength, kind) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const packet = await transport.read(PACKET_TIMEOUT_MS);
    if (packet instanceof Uint8Array) {
      if (packet.length === 0) continue;
      if (packet.length === expectedLength) return packet;
      throw new Error(`read-${kind}:${packet.length}`);
    }
    break;
  }
  throw new Error(`read-${kind}`);
}

async function readChunk(loader, address, size, totalOffset, totalSize, onProgress) {
  const command = new Uint8Array(16);
  const args = new DataView(command.buffer);
  args.setUint32(0, address, true);
  args.setUint32(4, size, true);
  args.setUint32(8, PACKET_BYTES, true);
  args.setUint32(12, 1, true);
  requireMatch(await loader.checkCommand("read flash", loader.ESP_READ_FLASH, command) === 0);

  const bytes = new Uint8Array(size);
  const ack = new Uint8Array(4);
  const count = new DataView(ack.buffer);
  try {
    for (let offset = 0; offset < size;) {
      const packet = await readPacket(loader.transport, Math.min(PACKET_BYTES, size - offset), "packet");
      bytes.set(packet, offset);
      offset += packet.length;
      count.setUint32(0, offset, true);
      await loader.transport.write(ack);
      onProgress?.(packet, totalOffset + offset, totalSize);
    }
    const trailer = await readPacket(loader.transport, 16, "trailer");
    const receivedMd5 = md5Hex(bytes);
    if (loader.toHex(trailer) !== receivedMd5 || receivedMd5 !== await loader.flashMd5sum(address, size)) {
      throw new Error("read-checksum");
    }
    return bytes;
  } catch (error) {
    bytes.fill(0);
    throw error;
  }
}

// The ESP32-S3 stub sends data packets followed by a separate 16-byte MD5.
// esptool-js 0.7.1 leaves that packet unread, where it can race the next command.
export async function readFlash(loader, address, size, onProgress) {
  requireMatch(loader.IS_STUB && Number.isSafeInteger(address) && address >= 0 &&
    Number.isSafeInteger(size) && size > 0 && address + size <= FLASH_BYTES);
  const result = new Uint8Array(size);
  try {
    for (let offset = 0; offset < size; offset += CHUNK_BYTES) {
      const chunkSize = Math.min(CHUNK_BYTES, size - offset);
      const chunk = await readChunk(loader, address + offset, chunkSize, offset, size, onProgress);
      result.set(chunk, offset);
      chunk.fill(0);
    }
    return result;
  } catch (error) {
    result.fill(0);
    throw error;
  }
}
