import { requireMatch } from "./guard.js";

// Small, acknowledged packets avoid overruns in the Mac Web Serial path.
const PACKET_BYTES = 512;
const FLASH_BYTES = 0x800000;
const PACKET_TIMEOUT_MS = 6000;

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

// The ESP32-S3 stub sends data packets followed by a separate 16-byte MD5.
// esptool-js 0.7.1 leaves that packet unread, where it can race the next command.
export async function readFlash(loader, address, size, onProgress) {
  requireMatch(loader.IS_STUB && Number.isSafeInteger(address) && address >= 0 &&
    Number.isSafeInteger(size) && size > 0 && address + size <= FLASH_BYTES);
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
      onProgress?.(packet, offset, size);
    }
    const trailer = await readPacket(loader.transport, 16, "trailer");
    // The caller verifies SHA-256 over the received bytes. Complete the
    // protocol here and compare the stub's trailer with a separate flash scan.
    if (loader.toHex(trailer) !== await loader.flashMd5sum(address, size)) throw new Error("read-checksum");
    return bytes;
  } catch (error) {
    bytes.fill(0);
    throw error;
  }
}
