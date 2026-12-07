// Maintainer-attended migration. Only ciphertext is written to the selected
// local file. There is no upload, plaintext download, or persistent browser DB.
import { digest, requireMatch } from "./guard.js";

export async function saveBackup(loader, mac, key, handle, report) {
  requireMatch(handle && (await handle.getFile()).size === 0);
  const flash = new Uint8Array(0x800000);
  for (let offset = 0; offset < flash.length; offset += 0x40000) {
    const block = await loader.readFlash(offset, 0x40000);
    requireMatch(block.length === 0x40000);
    // Re-read each region before trusting it as the recovery copy.
    requireMatch(await digest(block) === await digest(await loader.readFlash(offset, block.length)));
    flash.set(block, offset);
    report("backup", Math.floor((offset + block.length) * 100 / flash.length));
  }
  // Encrypt the device identity and full flash together for private recovery.
  const macBytes = new TextEncoder().encode(mac);
  requireMatch(macBytes.length === 17);
  const plain = new Uint8Array(macBytes.length + flash.length);
  plain.set(macBytes); plain.set(flash, 17); flash.fill(0);
  const aes = await crypto.subtle.generateKey({name:"AES-GCM",length:256}, true, ["encrypt"]);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const wrapped = new Uint8Array(await crypto.subtle.wrapKey("raw", aes, key, "RSA-OAEP"));
  const ciphertext = new Uint8Array(await crypto.subtle.encrypt({name:"AES-GCM",iv}, aes, plain));
  plain.fill(0);
  const header = new Uint8Array(20);
  header.set(new TextEncoder().encode("CHBK01"));
  new DataView(header.buffer).setUint16(6, wrapped.length, false);
  header.set(iv, 8);
  const file = new Blob([header, wrapped, ciphertext]);
  const expected = await digest(await file.arrayBuffer());
  const out = await handle.createWritable();
  try { await out.write(file); await out.close(); }
  catch (e) { await out.abort().catch(()=>{}); throw e; }
  requireMatch(await digest(await (await handle.getFile()).arrayBuffer()) === expected);
}
