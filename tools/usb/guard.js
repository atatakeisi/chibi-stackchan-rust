// The only flash write in the installer. Provisioning a profile requires a
// maintainer's offline backup and a review of its exact boot/layout/old app.
import { checkLegacySettings } from "./nvs.js";

export const APP = 0x10000;
export const SLOT = 0x330000;
export const BOARD = "m5stack-atoms3r-echo-g2";
export const BASE = "https://atatakeisi.github.io/chibi-stackchan-updates/ota";

export function requireMatch(ok) {
  if (!ok) throw new Error("check failed");
}

export async function digest(bytes) {
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(hash, x => x.toString(16).padStart(2, "0")).join("");
}

export function checkSecurity(info) {
  requireMatch(info.chipId === 9 && info.flags === 0 && info.flashCryptCnt === 0);
}

export function checkManifest(m) {
  requireMatch(m.board === BOARD && /^[0-9]+\.[0-9]+\.[0-9]+$/.test(m.version));
  requireMatch(m.version.split(".").every(n => String(Number(n)) === n && Number(n) <= 0xffffffff));
  requireMatch(Number.isSafeInteger(m.size) && m.size >= 112 && m.size <= SLOT);
  requireMatch(/^[0-9a-f]{64}$/.test(m.sha256) &&
    m.url === BASE + "/releases/v" + m.version + "/stackchan-firmware.bin");
}

export async function checkImage(bytes, manifest) {
  checkManifest(manifest);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const field = offset => new TextDecoder().decode(bytes.subarray(offset, offset + 32)).split("\0")[0];
  requireMatch(bytes.length === manifest.size && bytes[0] === 0xe9 && view.getUint16(12, true) === 9 &&
    view.getUint32(32, true) === 0xabcd5432 && field(48) === manifest.version && field(80) === "stackchan-firmware");
  requireMatch(await digest(bytes) === manifest.sha256);
}

export async function migrate(loader, profile, manifest, image, report, backup) {
  await checkImage(image, manifest);
  await loader.detectChip("no_reset");
  requireMatch(loader.chip.CHIP_NAME === "ESP32-S3" && !loader.syncStubDetected);
  checkSecurity(await loader.getSecurityInfo());
  requireMatch(await loader.chip.getPkgVersion(loader) === 1);
  const mac = (await loader.chip.readMac(loader)).toLowerCase();
  if (profile.backup_key) {
    requireMatch(typeof backup === "function");
  } else {
    requireMatch(await digest(new TextEncoder().encode(profile.salt + mac)) === profile.device);
  }
  await loader.chip.postConnect?.(loader);
  await loader.runStub();
  requireMatch(await loader.detectFlashSize() === "8MB");

  async function region(address, length) {
    const data = await loader.readFlash(address, length);
    requireMatch(data.length === length);
    return digest(data);
  }
  for (const [key, address, size] of [
    ["boot", 0, 0x8000], ["table", 0x8000, 0x1000],
    ["selector", 0xe000, 0x2000], ["previous", APP, SLOT],
  ]) {
    requireMatch(await region(address, size) === profile[key]);
  }

  report("settings");
  const saved = await loader.readFlash(0x9000, 0x5000);
  try { checkLegacySettings(saved); } finally { saved.fill(0); }

  // Compare protected data before the first boot, while the CPU is still in
  // the loader. Hashes and readback buffers never leave the browser.
  report("guard");
  const protectedRegions = [[0, APP], [0x340000, SLOT], [0x670000, 0x190000]];
  const before = [];
  for (const [address, size] of protectedRegions) {
    const checksum = await loader.flashMd5sum(address, size);
    requireMatch(/^[0-9a-f]{32}$/.test(checksum));
    before.push(checksum);
  }
  if (profile.backup_key) {
    report("backup", 0);
    await backup(loader, mac);
  }
  report("write", 0);
  await loader.writeFlash({
    fileArray: [{ address: APP, data: image }], eraseAll: false, compress: true,
    flashSize: "keep", flashMode: "keep", flashFreq: "keep",
    reportProgress: (_, done, total) => report("write", Math.floor(done * 100 / total)),
  });
  report("verify");
  requireMatch(await region(APP, image.length) === manifest.sha256);
  for (const [i, [address, size]] of protectedRegions.entries()) {
    requireMatch(await loader.flashMd5sum(address, size) === before[i]);
  }
  report("restart");
  await loader.after("hard_reset");
}
