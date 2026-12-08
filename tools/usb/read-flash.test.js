import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { patchTransport, readFlash } from "./read-flash.js";

function fixture(size = 513) {
  const source = Buffer.alloc(size);
  for (let i = 0; i < size; i++) source[i] = (i * 17 + 5) & 0xff;
  const packets = [];
  const md5s = [];
  const commands = [];
  const acks = [];
  let activeChunk = null;
  const loader = {
    IS_STUB: true,
    ESP_READ_FLASH: 0xd2,
    toHex: bytes => Buffer.from(bytes).toString("hex"),
    checkCommand: async (_, opcode, request) => {
      assert.equal(opcode, 0xd2);
      const args = Buffer.from(request);
      const addr = args.readUInt32LE(0);
      const len = args.readUInt32LE(4);
      const pkt = args.readUInt32LE(8);
      const inflight = args.readUInt32LE(12);
      assert.equal(pkt, 256);
      assert.equal(inflight, 1);
      commands.push([addr, len]);
      const start = addr - 0x10000;
      activeChunk = source.subarray(start, start + len);
      for (let off = 0; off < activeChunk.length; off += 256) {
        packets.push(activeChunk.subarray(off, Math.min(off + 256, activeChunk.length)));
      }
      const digest = createHash("md5").update(activeChunk).digest();
      packets.push(digest);
      md5s.push(digest.toString("hex"));
      return 0;
    },
    transport: {
      read: async () => packets.shift(),
      write: async frame => acks.push(Buffer.from(frame).readUInt32LE()),
    },
    flashMd5sum: async (address, length) => {
      assert.equal(packets.length, 0);
      const start = address - 0x10000;
      return createHash("md5").update(source.subarray(start, start + length)).digest("hex");
    },
  };
  return { source, loader, packets, commands, acks, run: () => readFlash(loader, 0x10000, source.length) };
}

test("reads the exact app bytes in 256-byte packets and consumes the separate stub digest", async () => {
  const f = fixture(513);
  assert.deepEqual(await f.run(), new Uint8Array(f.source));
  assert.deepEqual(f.commands, [[0x10000, 513]]);
  assert.deepEqual(f.acks, [256, 512, 513]);
});

test("splits flash reads larger than 4 KiB into independent MD5-verified chunks", async () => {
  const f = fixture(5000);
  const progress = [];
  const out = await readFlash(f.loader, 0x10000, f.source.length, (_, done, total) => progress.push([done, total]));
  assert.deepEqual(out, new Uint8Array(f.source));
  assert.deepEqual(f.commands, [[0x10000, 4096], [0x11000, 904]]);
  assert.equal(progress.at(-1)[0], 5000);
  assert.equal(progress.at(-1)[1], 5000);
});

test("ignores empty SLIP frames without counting them as flash data", async () => {
  const f = fixture(513);
  const origCheck = f.loader.checkCommand;
  f.loader.checkCommand = async (...args) => {
    const rc = await origCheck(...args);
    f.packets.splice(1, 0, new Uint8Array(0));
    f.packets.splice(3, 0, new Uint8Array(0));
    return rc;
  };
  assert.deepEqual(await f.run(), new Uint8Array(f.source));
  assert.deepEqual(f.acks, [256, 512, 513]);
});

test("rejects incomplete data and missing or incorrect stub digest", async () => {
  for (const mutate of [
    p => { p[0] = p[0].subarray(0, 255); },
    p => { p.pop(); },
    p => { p[p.length - 1] = new Uint8Array(16); },
    p => { p[0] = Buffer.from(p[0]); p[0][0] ^= 1; },
  ]) {
    const f = fixture(513);
    const origCheck = f.loader.checkCommand;
    f.loader.checkCommand = async (...args) => {
      const rc = await origCheck(...args);
      mutate(f.packets);
      return rc;
    };
    await assert.rejects(f.run());
  }
});

test("patchTransport decodes SLIP escapes and back-to-back frames cleanly", async () => {
  const raw = new Uint8Array([
    0xc0, 0x01, 0xdb, 0xdc, 0xdb, 0xdd, 0x02, 0xc0,
    0xc0, 0xaa, 0xbb, 0xc0,
  ]);
  const transport = patchTransport({
    device: { readable: null },
    buffer: raw,
    appendArray(a, b) {
      const out = new Uint8Array(a.length + b.length);
      out.set(a);
      out.set(b, a.length);
      return out;
    },
  });
  assert.deepEqual(await transport.read(500), new Uint8Array([0x01, 0xc0, 0xdb, 0x02]));
  assert.deepEqual(await transport.read(500), new Uint8Array([0xaa, 0xbb]));
});
