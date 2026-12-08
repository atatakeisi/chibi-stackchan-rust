// The only flash write in the installer. Generic mode verifies the chip,
// partition table, boot selector, app header, and NVS before writing app0.
import { checkLegacySettings, checkMigratableSettings, crc32 } from "./nvs.js";
import { md5Bytes, md5Hex } from "./md5.js";

export const APP = 0x10000;
export const SLOT = 0x330000;
export const BOARD = "m5stack-atoms3r-echo-g2";
export const BASE = "https://atatakeisi.github.io/chibi-stackchan-updates/ota";

const EXPECTED_PARTITIONS = [
  ["nvs", 1, 2, 0x9000, 0x5000],
  ["otadata", 1, 0, 0xe000, 0x2000],
  ["app0", 0, 16, APP, SLOT],
  ["app1", 0, 17, 0x340000, SLOT],
  ["spiffs", 1, 0x82, 0x670000, 0x180000],
  ["coredump", 1, 3, 0x7f0000, 0x10000],
];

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

export function checkPartitionTable(table) {
  requireMatch(table.length === 0x1000);
  const view = new DataView(table.buffer, table.byteOffset, table.byteLength);
  for (const [index, [expectedLabel, expectedType, expectedSubtype, expectedAddr, expectedSize]] of EXPECTED_PARTITIONS.entries()) {
    const pos = index * 32;
    const magic = view.getUint16(pos, true);
    const type = table[pos + 2];
    const subtype = table[pos + 3];
    const addr = view.getUint32(pos + 4, true);
    const size = view.getUint32(pos + 8, true);
    const labelBytes = table.subarray(pos + 12, pos + 28);
    const zeroAt = labelBytes.indexOf(0);
    const label = new TextDecoder("ascii", { fatal: true }).decode(
      zeroAt >= 0 ? labelBytes.subarray(0, zeroAt) : labelBytes
    );
    const flags = view.getUint32(pos + 28, true);
    requireMatch(
      magic === 0x50aa && flags === 0 &&
      type === expectedType && subtype === expectedSubtype &&
      addr === expectedAddr && size === expectedSize && label === expectedLabel
    );
    if (zeroAt >= 0) {
      requireMatch(labelBytes.subarray(zeroAt).every(b => b === 0));
    }
  }
  let used = EXPECTED_PARTITIONS.length * 32;
  if (table[used] === 0xeb && table[used + 1] === 0xeb) {
    requireMatch(table.subarray(used + 2, used + 16).every(b => b === 0xff));
    const expectedMd5 = md5Bytes(table.subarray(0, used));
    for (let i = 0; i < 16; i++) {
      requireMatch(table[used + 16 + i] === expectedMd5[i]);
    }
    used += 32;
  }
  requireMatch(table.subarray(used).every(b => b === 0xff));
}

export function checkBootSelector(selector) {
  requireMatch(selector.length === 0x2000);
  if (selector.every(b => b === 0xff)) return;
  const view = new DataView(selector.buffer, selector.byteOffset, selector.byteLength);
  const validSectors = [];
  for (const offset of [0, 0x1000]) {
    const seq = view.getUint32(offset, true);
    const state = view.getUint32(offset + 24, true);
    const crc = view.getUint32(offset + 28, true);
    if (seq !== 0xffffffff && seq !== 0 &&
        state !== 3 && state !== 4 &&
        crc32(selector.subarray(offset, offset + 4)) === crc) {
      validSectors.push({ seq, state });
    }
  }
  requireMatch(validSectors.length > 0);
  const active = validSectors.reduce((a, b) => (b.seq > a.seq ? b : a));
  requireMatch((active.seq % 2) === 1 && (active.state === 2 || active.state === 0xffffffff));
}

export function checkExistingAppHeader(header) {
  requireMatch(header.length >= 112);
  const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
  requireMatch(header[0] === 0xe9 && view.getUint16(12, true) === 9 &&
    view.getUint32(32, true) === 0xabcd5432);
}

async function readSmall(loader, address, size) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const data = await loader.readFlash(address, size);
      requireMatch(data.length === size);
      return data;
    } catch (error) {
      if (attempt === 0 && /^read-(?:packet|trailer|checksum)/.test(error?.message)) {
        continue;
      }
      throw error;
    }
  }
}

export async function migrate(loader, profile, manifest, image, report, backup) {
  await checkImage(image, manifest);
  await loader.detectChip("no_reset");
  requireMatch(loader.chip.CHIP_NAME === "ESP32-S3" && !loader.syncStubDetected);
  checkSecurity(await loader.getSecurityInfo());
  requireMatch(await loader.chip.getPkgVersion(loader) === 1);
  let mac;
  if (profile) {
    mac = (await loader.chip.readMac(loader)).toLowerCase();
    if (profile.backup_key) {
      requireMatch(typeof backup === "function");
    } else if (profile.device) {
      requireMatch(await digest(new TextEncoder().encode(profile.salt + mac)) === profile.device);
    }
  }
  await loader.chip.postConnect?.(loader);
  await loader.runStub();
  requireMatch(await loader.detectFlashSize() === "8MB");

  async function region(address, length, progress) {
    const data = await loader.readFlash(address, length, progress);
    requireMatch(data.length === length);
    return digest(data);
  }
  if (profile) {
    for (const [key, address, size] of [
      ["boot", 0, 0x8000], ["table", 0x8000, 0x1000],
      ["selector", 0xe000, 0x2000], ["previous", APP, SLOT],
    ]) {
      requireMatch(typeof profile[key] === "string" && await region(address, size) === profile[key]);
    }
  } else {
    checkPartitionTable(await readSmall(loader, 0x8000, 0x1000));
    checkBootSelector(await readSmall(loader, 0xe000, 0x2000));
    checkExistingAppHeader(await readSmall(loader, APP, 256));
  }

  report("settings");
  const saved = await readSmall(loader, 0x9000, 0x5000);
  try {
    profile ? checkLegacySettings(saved) : checkMigratableSettings(saved);
  } finally {
    saved.fill(0);
  }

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
  if (profile?.backup_key) {
    report("backup", 0);
    await backup(loader, mac);
  }
  report("write", 0);
  await loader.writeFlash({
    fileArray: [{ address: APP, data: image }], eraseAll: false, compress: true,
    flashSize: "keep", flashMode: "keep", flashFreq: "keep",
    reportProgress: (_, done, total) => report("write", Math.floor(done * 100 / total)),
  });
  report("verify", 0);
  requireMatch(await loader.flashMd5sum(APP, image.length) === md5Hex(image));
  report("protect");
  for (const [i, [address, size]] of protectedRegions.entries()) {
    requireMatch(await loader.flashMd5sum(address, size) === before[i]);
  }
  report("restart");
  await loader.after("hard_reset");
}
