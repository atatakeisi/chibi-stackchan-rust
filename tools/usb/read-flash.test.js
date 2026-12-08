import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFlash } from "./read-flash.js";

function fixture() {
  const source = Buffer.alloc(513, 0x5a);
  const md5 = createHash("md5").update(source).digest();
  const packets = [source.subarray(0, 512), source.subarray(512), md5];
  const acks = [];
  const loader = {
    IS_STUB: true,
    ESP_READ_FLASH: 0xd2,
    toHex: bytes => Buffer.from(bytes).toString("hex"),
    checkCommand: async (_, opcode, request) => {
      assert.equal(opcode, 0xd2);
      const args = Buffer.from(request);
      assert.deepEqual([0, 4, 8, 12].map(i => args.readUInt32LE(i)), [0x10000, source.length, 512, 1]);
      return 0;
    },
    transport: {
      read: async () => packets.shift(),
      write: async frame => acks.push(Buffer.from(frame).readUInt32LE()),
    },
    flashMd5sum: async (address, length) => {
      assert.equal(packets.length, 0);
      assert.equal(address, 0x10000);
      assert.equal(length, source.length);
      return md5.toString("hex");
    },
  };
  return { source, loader, packets, acks, run: () => readFlash(loader, 0x10000, source.length) };
}

test("reads the exact app bytes and consumes the separate stub digest before the next command", async () => {
  const f = fixture();
  assert.deepEqual(await f.run(), new Uint8Array(f.source));
  assert.deepEqual(f.acks, [512, 513]);
});

test("ignores empty SLIP frames without counting them as flash data", async () => {
  const f = fixture();
  f.packets.splice(1, 0, new Uint8Array(0));
  f.packets.splice(3, 0, new Uint8Array(0));
  assert.deepEqual(await f.run(), new Uint8Array(f.source));
  assert.deepEqual(f.acks, [512, 513]);
});

test("rejects incomplete data and missing or incorrect stub digest", async () => {
  for (const packets of [
    p => p[0] = p[0].subarray(0, 511),
    p => p.pop(),
    p => p[2] = new Uint8Array(16),
  ]) {
    const f = fixture();
    packets(f.packets);
    await assert.rejects(f.run());
  }
});
