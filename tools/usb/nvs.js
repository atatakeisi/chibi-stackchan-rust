// Read-only check of IDF NVS v1/v2 pages before replacing a working C++
// application. Never return setting values or include them in errors.
function valid(ok) {
  if (!ok) throw new Error("U17");
}

export function crc32(bytes) {
  // esp_rom_crc32_le(UINT32_MAX, bytes, size)
  let crc = 0;
  for (const b of bytes) {
    crc ^= b;
    for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  return (~crc) >>> 0;
}

function parseNvsEntries(raw) {
  valid(raw.length === 0x5000);
  const ns = new Map(), entries = [];
  const text = new TextDecoder("utf-8", {fatal:true});
  for (let start = 0; start < raw.length; start += 4096) {
    const page = raw.subarray(start, start + 4096);
    const view = new DataView(page.buffer, page.byteOffset, page.length);
    if (page.every(v => v === 255)) continue;
    valid([0xfffffffe, 0xfffffffc].includes(view.getUint32(0, true)));
    valid([0xfe, 0xff].includes(page[8]) && crc32(page.subarray(4, 28)) === view.getUint32(28, true));
    const state = i => (page[32 + (i >> 2)] >> (2 * (i % 4))) & 3;
    for (let i = 0; i < 126;) {
      const bits = state(i);
      if (bits === 3 || bits === 0) { i++; continue; }
      const pos = 64 + i * 32;
      const [id, type, span, chunkIndex] = page.subarray(pos, pos + 4);
      valid(bits === 2 && span >= 1 && i + span <= 126);
      for (let j = 1; j < span; j++) valid(state(i + j) === 2);
      valid(crc32([...page.subarray(pos, pos+4), ...page.subarray(pos+8,pos+32)]) === view.getUint32(pos+4,true));
      const name = page.subarray(pos+8, pos+24);
      const end = name.indexOf(0);
      valid(end > 0);
      const key = text.decode(name.subarray(0,end));
      if (id === 0) {
        const index = page[pos+24];
        valid(type === 1 && span === 1 && index > 0 && index < 255 && !ns.has(index)
          && !Array.from(ns.values()).includes(key));
        ns.set(index, key);
      } else {
        let value;
        if (type === 0x21) {
          const length = view.getUint16(pos+24, true);
          valid(length > 0 && span === 1 + Math.ceil(length / 32));
          const data = page.subarray(pos+32,pos+32+length);
          valid(data[length-1] === 0 && crc32(data) === view.getUint32(pos+28,true));
          value = text.decode(data.subarray(0,length-1));
          valid(!value.includes("\0"));
        } else if (type === 0x42 || type === 0x41) {
          const length = view.getUint16(pos+24, true);
          valid(length > 0 && span === 1 + Math.ceil(length / 32));
          const data = page.subarray(pos+32, pos+32+length);
          valid(crc32(data) === view.getUint32(pos+28, true));
          value = new Uint8Array(data);
        } else if (type === 0x48) {
          valid(span === 1);
          value = {
            totalSize: view.getUint32(pos+24, true),
            chunkCount: page[pos+28],
            chunkStart: page[pos+29],
          };
        }
        entries.push({id,type,chunkIndex,key,value});
      }
      i += span;
    }
  }
  return { ns, entries };
}

function validateLegacyEntries(ns, entries) {
  const fields = new Map();
  for (const {id,key,value} of entries) {
    const group = ns.get(id);
    valid(group !== "rustchan" || !["config", "role"].includes(key));
    if (!["wifi","chibi"].includes(group)) continue;
    const name = group + "/" + key;
    valid(!fields.has(name));
    fields.set(name,value);
  }
  const provider = fields.get("chibi/provider") || "gemini";
  valid(["gemini","claude"].includes(provider));
  // This migration targets the friend's configured, password-protected network.
  // A missing value may only exist in the old binary's secrets.h fallback.
  for (const [name, limit] of [["wifi/ssid",32],["wifi/pass",64],["chibi/openai",2048],
       ["chibi/"+provider,2048],["chibi/voicevox",2048]]) {
    const value = fields.get(name);
    valid(typeof value === "string" && value.trim().length > 0 &&
      !/[\u0000-\u001f\u007f]/u.test(value) && new TextEncoder().encode(value).length <= limit);
  }
}

export function checkLegacySettings(raw) {
  const { ns, entries } = parseNvsEntries(raw);
  validateLegacyEntries(ns, entries);
}

function validateRustConfigBlob(entries, ns) {
  const rustEntries = entries.filter(({ id, key }) => ns.get(id) === "rustchan" && key === "config");
  const idx = rustEntries.find(e => e.type === 0x48);
  const v1 = rustEntries.find(e => e.type === 0x41);
  let blobBytes;
  if (idx) {
    const { totalSize, chunkCount, chunkStart } = idx.value;
    valid(totalSize > 0 && totalSize <= 16384 && chunkCount > 0);
    const chunks = new Map();
    for (const e of rustEntries) {
      if (e.type === 0x42) chunks.set(e.chunkIndex, e.value);
    }
    blobBytes = new Uint8Array(totalSize);
    let offset = 0;
    for (let k = 0; k < chunkCount; k++) {
      const part = chunks.get((chunkStart + k) & 0xff);
      valid(part instanceof Uint8Array && offset + part.length <= totalSize);
      blobBytes.set(part, offset);
      offset += part.length;
    }
    valid(offset === totalSize);
  } else if (v1) {
    valid(v1.value instanceof Uint8Array && v1.value.length > 0 && v1.value.length <= 16384);
    blobBytes = new Uint8Array(v1.value);
  } else {
    valid(false);
  }

  let doc;
  try {
    const jsonText = new TextDecoder("utf-8", { fatal: true }).decode(blobBytes);
    doc = JSON.parse(jsonText);
  } catch {
    valid(false);
  } finally {
    blobBytes.fill(0);
    for (const e of rustEntries) {
      if (e.value instanceof Uint8Array) e.value.fill(0);
    }
  }
  valid(doc && typeof doc === "object" && !Array.isArray(doc));
  const checkStr = (val, maxBytes, requireNonEmpty) => {
    valid(typeof val === "string" && !/[\u0000-\u001f\u007f]/u.test(val));
    const len = new TextEncoder().encode(val).length;
    valid((!requireNonEmpty || val.trim().length > 0) && len <= maxBytes);
  };
  checkStr(doc.wifi_ssid, 32, true);
  checkStr(doc.wifi_pass, 64, false);
  valid(["gemini", "claude"].includes(doc.provider));
  checkStr(doc.openai_key, 2048, true);
  checkStr(doc.voicevox_key, 2048, true);
  checkStr(doc.provider === "claude" ? doc.claude_key : doc.gemini_key, 2048, true);
}

export function checkMigratableSettings(raw) {
  const { ns, entries } = parseNvsEntries(raw);
  const hasRustConfig = entries.some(({ id, key }) => ns.get(id) === "rustchan" && key === "config");
  if (hasRustConfig) {
    validateRustConfigBlob(entries, ns);
    return;
  }
  validateLegacyEntries(ns, entries);
}
