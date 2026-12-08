import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { md5Bytes, md5Hex } from "./md5.js";

test("matches RFC 1321 vectors and node:crypto for boundary and large buffers", () => {
  const vectors = [
    ["", "d41d8cd98f00b204e9800998ecf8427e"],
    ["a", "0cc175b9c0f1b6a831c399e269772661"],
    ["abc", "900150983cd24fb0d6963f7d28e17f72"],
    ["message digest", "f96b697d7cb7938d525a2f31aaf161d0"],
  ];
  const encoder = new TextEncoder();
  for (const [text, expected] of vectors) {
    const bytes = encoder.encode(text);
    assert.equal(md5Hex(bytes), expected);
    assert.deepEqual(md5Bytes(bytes), new Uint8Array(Buffer.from(expected, "hex")));
  }

  for (const size of [55, 56, 63, 64, 65, 100 * 1024]) {
    const buf = new Uint8Array(size);
    for (let i = 0; i < size; i++) buf[i] = (i * 31 + 7) & 0xff;
    const expected = createHash("md5").update(buf).digest();
    assert.equal(md5Hex(buf), expected.toString("hex"));
    assert.deepEqual(md5Bytes(buf), new Uint8Array(expected));
  }
});
