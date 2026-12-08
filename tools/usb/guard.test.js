import test from "node:test";
import assert from "node:assert/strict";
import {crc32} from "node:zlib";
import {checkLegacySettings, checkMigratableSettings} from "./nvs.js";
import {createHash} from "node:crypto";
import {APP, SLOT, BASE, BOARD, checkManifest, digest, migrate} from "./guard.js";

// Synthetic test strings. CRC is provided by Node independently of the browser parser.
function nvsFixture({omit="", stale=false}={}) {
  const bytes = Buffer.alloc(0x5000,0xff);
  bytes.writeUInt32LE(0xfffffffe,0); bytes.writeUInt32LE(0,4); bytes[8]=0xfe;
  bytes.writeUInt32LE(crc32(bytes.subarray(4,28),0xffffffff),28);
  let index=0;
  function entry(ns,key,value) {
    const pos=64+index*32;
    const data=typeof value==="string"?Buffer.from(value+"\0"):null;
    const span=data?1+Math.ceil(data.length/32):1;
    bytes[pos]=ns;bytes[pos+1]=data?0x21:1;bytes[pos+2]=span;
    bytes.fill(0,pos+8,pos+24);bytes.write(key,pos+8);
    if(data) {
      bytes.writeUInt16LE(data.length,pos+24);bytes.writeUInt32LE(crc32(data,0xffffffff),pos+28);
      data.copy(bytes,pos+32);
    } else bytes[pos+24]=value;
    bytes.writeUInt32LE(crc32(Buffer.concat([bytes.subarray(pos,pos+4),bytes.subarray(pos+8,pos+32)]),0xffffffff),pos+4);
    for(let i=index;i<index+span;i++) bytes[32+(i>>2)] &= ~(1<<(2*(i%4)));
    index+=span;
  }
  entry(0,"wifi",1);entry(0,"chibi",2);
  for(const [ns,key] of [[1,"ssid"],[1,"pass"],[2,"gemini"],[2,"openai"],[2,"voicevox"]]) {
    if(key!==omit) entry(ns,key,"fixture-"+key);
  }
  if(stale){entry(0,"rustchan",3);entry(3,"config","fixture");}
  return bytes;
}

test("legacy settings must be readable without compiled C++ defaults or stale Rust overrides",()=>{
  checkLegacySettings(nvsFixture());
  for(const omit of ["ssid","pass","gemini","openai","voicevox"])
    assert.throws(()=>checkLegacySettings(nvsFixture({omit})));
  assert.throws(()=>checkLegacySettings(nvsFixture({stale:true})));
  const bad=nvsFixture();bad[28]^=1;assert.throws(()=>checkLegacySettings(bad));
});

async function fixture() {
  const image = new Uint8Array(8193);
  const text = new TextEncoder();
  image[0] = 0xe9; image[12] = 9;
  new DataView(image.buffer).setUint32(32, 0xabcd5432, true);
  image.set(text.encode("0.2.0"), 48); image.set(text.encode("stackchan-firmware"), 80);
  const m = {board:BOARD, version:"0.2.0", url:BASE+"/releases/v0.2.0/stackchan-firmware.bin",
    size:image.length, sha256:await digest(image)};
  const flash = new Uint8Array(0x800000).fill(0xff);
  flash.set(nvsFixture(),0x9000);
  const profile = {salt:"fixture", device:await digest(text.encode("fixture01:02:03:04:05:06"))};
  for (const [name,start,size] of [["boot",0,0x8000],["table",0x8000,4096],
    ["selector",0xe000,8192],["previous",APP,SLOT]]) profile[name] = await digest(flash.subarray(start,start+size));
  const calls = [];
  const loader = {
    detectChip:async()=>{}, chip:{CHIP_NAME:"ESP32-S3", getPkgVersion:async()=>1, readMac:async()=>"01:02:03:04:05:06"},
    getSecurityInfo: async()=>({chipId:9, flags:0, flashCryptCnt:0}), runStub:async()=>{},detectFlashSize:async()=>"8MB",
    readFlash:async(start,size)=>flash.slice(start,start+size),
    flashMd5sum:async(start,size)=>createHash("md5").update(flash.subarray(start,start+size)).digest("hex"),
    writeFlash:async options=>{
      calls.push("write"); assert.equal(options.eraseAll,false); assert.equal(options.fileArray.length,1);
      const [file]=options.fileArray; assert.equal(file.address,APP); assert.ok(file.data.length<=SLOT);
      flash.set(file.data,APP);
    },
    after:async()=>{calls.push("restart");},
  };
  return {run:()=>migrate(loader,profile,m,image,()=>{}),loader,profile,m,flash,calls};
}

test("only app0 receives the signed app, and readback precedes reset",async()=>{
  const f=await fixture();await f.run();assert.deepEqual(f.calls,["write","restart"]);
});
for(const [label,alter] of Object.entries({
  "other chip":f=>{f.loader.chip.CHIP_NAME="ESP32"},
  "different unit":f=>{f.profile.device="other"},
  "secure boot":f=>{f.loader.getSecurityInfo=async()=>({chipId:9,flags:1,flashCryptCnt:0})},
  "encryption":f=>{f.loader.getSecurityInfo=async()=>({chipId:9,flags:0,flashCryptCnt:1})},
  "wrong flash":f=>{f.loader.detectFlashSize=async()=>"4MB"},
  "missing saved settings":f=>{f.flash.fill(255,0x9000,0xe000)},
  "partition mismatch":f=>{f.flash[0x8000]=0},
  "changed selector":f=>{f.flash[0xe000]=0},
  "partial previous write":f=>{f.flash[APP]=0},
  "bad binary":f=>{f.m.sha256="0".repeat(64)},
  "lost connection":f=>{f.loader.readFlash=async()=>{throw Error("disconnect")}},
})) test("no write or reset for "+label,async()=>{
  const f=await fixture();alter(f);await assert.rejects(f.run());assert.deepEqual(f.calls,[]);
});
test("detect damaged readback and protected-region changes",async()=>{
  for(const address of [APP,0x9000,0x670000]) {
    const f=await fixture(); const write=f.loader.writeFlash;
    f.loader.writeFlash=async o=>{await write(o);f.flash[address]^=1};
    await assert.rejects(f.run()); assert.deepEqual(f.calls,["write"]);
  }
});
test("reject external and oversized releases before USB",async()=>{
  const {m}=await fixture();
  for(const change of [{url:"https://example.org/app.bin"},{size:SLOT+1},{board:"other"}]) {
    assert.throws(()=>checkManifest({...m,...change}));
  }
});

test("attended profile requires successful local backup before a write",async()=>{
  const f=await fixture();f.profile.backup_key="signed-key";
  await assert.rejects(f.run());assert.deepEqual(f.calls,[]);
  const image=new Uint8Array(8193);
  image[0]=0xe9;image[12]=9;new DataView(image.buffer).setUint32(32,0xabcd5432,true);
  image.set(new TextEncoder().encode("0.2.0"),48);image.set(new TextEncoder().encode("stackchan-firmware"),80);
  const run = backup => migrate(f.loader,f.profile,f.m,image,()=>{},backup);
  await assert.rejects(run(async()=>{throw Error("save failed")}));
  assert.deepEqual(f.calls,[]);
  await run(async()=>{f.calls.push("backup")});
  assert.deepEqual(f.calls,["backup","write","restart"]);
});

function partitionTableFixture() {
  const table = Buffer.alloc(0x1000, 0xff);
  const rows = [
    ["nvs", 1, 2, 0x9000, 0x5000],
    ["otadata", 1, 0, 0xe000, 0x2000],
    ["app0", 0, 16, APP, SLOT],
    ["app1", 0, 17, 0x340000, SLOT],
    ["spiffs", 1, 0x82, 0x670000, 0x180000],
    ["coredump", 1, 3, 0x7f0000, 0x10000],
  ];
  for (const [index, [label, type, subtype, addr, size]] of rows.entries()) {
    const pos = index * 32;
    table.writeUInt16LE(0x50aa, pos);
    table[pos + 2] = type;
    table[pos + 3] = subtype;
    table.writeUInt32LE(addr, pos + 4);
    table.writeUInt32LE(size, pos + 8);
    table.fill(0, pos + 12, pos + 28);
    table.write(label, pos + 12, "ascii");
    table.writeUInt32LE(0, pos + 28);
  }
  const used = rows.length * 32;
  table[used] = 0xeb;
  table[used + 1] = 0xeb;
  createHash("md5").update(table.subarray(0, used)).digest().copy(table, used + 16);
  return table;
}

function otadataFixture(seq, state) {
  const selector = Buffer.alloc(0x2000, 0xff);
  selector.writeUInt32LE(seq, 0);
  selector.writeUInt32LE(state, 24);
  selector.writeUInt32LE(crc32(selector.subarray(0, 4), 0xffffffff), 28);
  return selector;
}

function rustNvsFixture({ indexOnly = false, jsonText = null } = {}) {
  const bytes = Buffer.alloc(0x5000, 0xff);
  bytes.writeUInt32LE(0xfffffffe, 0);
  bytes.writeUInt32LE(0, 4);
  bytes[8] = 0xfe;
  bytes.writeUInt32LE(crc32(bytes.subarray(4, 28), 0xffffffff), 28);
  let index = 0;
  function mark(span) {
    for (let i = index; i < index + span; i++) {
      bytes[32 + (i >> 2)] &= ~(1 << (2 * (i % 4)));
    }
    index += span;
  }
  function writeNs(name, id) {
    const pos = 64 + index * 32;
    bytes[pos] = 0;
    bytes[pos + 1] = 1;
    bytes[pos + 2] = 1;
    bytes[pos + 3] = 0xff;
    bytes.fill(0, pos + 8, pos + 24);
    bytes.write(name, pos + 8);
    bytes[pos + 24] = id;
    bytes.writeUInt32LE(crc32(Buffer.concat([bytes.subarray(pos, pos + 4), bytes.subarray(pos + 8, pos + 32)]), 0xffffffff), pos + 4);
    mark(1);
  }
  const payload = Buffer.from(jsonText ?? JSON.stringify({
    wifi_ssid: "fixture-ssid",
    wifi_pass: "fixture-pass",
    gemini_key: "fixture-gemini",
    openai_key: "fixture-openai",
    voicevox_key: "fixture-voicevox",
    provider: "gemini",
  }), "utf-8");
  writeNs("rustchan", 1);
  if (!indexOnly) {
    const pos = 64 + index * 32;
    const span = 1 + Math.ceil(payload.length / 32);
    bytes[pos] = 1;
    bytes[pos + 1] = 0x42;
    bytes[pos + 2] = span;
    bytes[pos + 3] = 0;
    bytes.fill(0, pos + 8, pos + 24);
    bytes.write("config", pos + 8);
    bytes.writeUInt16LE(payload.length, pos + 24);
    bytes.writeUInt32LE(crc32(payload, 0xffffffff), pos + 28);
    payload.copy(bytes, pos + 32);
    bytes.writeUInt32LE(crc32(Buffer.concat([bytes.subarray(pos, pos + 4), bytes.subarray(pos + 8, pos + 32)]), 0xffffffff), pos + 4);
    mark(span);
  }
  const idxPos = 64 + index * 32;
  bytes[idxPos] = 1;
  bytes[idxPos + 1] = 0x48;
  bytes[idxPos + 2] = 1;
  bytes[idxPos + 3] = 0xff;
  bytes.fill(0, idxPos + 8, idxPos + 24);
  bytes.write("config", idxPos + 8);
  bytes.writeUInt32LE(payload.length, idxPos + 24);
  bytes[idxPos + 28] = 1;
  bytes[idxPos + 29] = 0;
  bytes.writeUInt32LE(crc32(Buffer.concat([bytes.subarray(idxPos, idxPos + 4), bytes.subarray(idxPos + 8, idxPos + 32)]), 0xffffffff), idxPos + 4);
  mark(1);
  return bytes;
}

function twoSectorOtadata(s0, s1) {
  const selector = Buffer.alloc(0x2000, 0xff);
  for (const [offset, [seq, state]] of [[0, s0], [0x1000, s1]]) {
    selector.writeUInt32LE(seq, offset);
    selector.writeUInt32LE(state, offset + 24);
    selector.writeUInt32LE(crc32(selector.subarray(offset, offset + 4), 0xffffffff), offset + 28);
  }
  return selector;
}

function appImageFixture() {
  const img = new Uint8Array(8193);
  img[0] = 0xe9;
  img[12] = 9;
  new DataView(img.buffer).setUint32(32, 0xabcd5432, true);
  img.set(new TextEncoder().encode("0.2.0"), 48);
  img.set(new TextEncoder().encode("stackchan-firmware"), 80);
  return img;
}

async function setupGenericFixture({ selector = null, nvs = null } = {}) {
  const f = await fixture();
  f.flash.set(partitionTableFixture(), 0x8000);
  if (selector) f.flash.set(selector, 0xe000);
  if (nvs) f.flash.set(nvs, 0x9000);
  f.flash[APP] = 0xe9;
  f.flash[APP + 12] = 9;
  f.flash[APP + 13] = 0;
  Buffer.from(f.flash.buffer, f.flash.byteOffset).writeUInt32LE(0xabcd5432, APP + 32);
  return f;
}

test("generic mode accepts valid partition table, factory or slot-0 otadata, S3 app header, and legacy/Rust NVS without full readback", async () => {
  for (const [selector, nvs] of [
    [null, null],
    [otadataFixture(1, 2), null],
    [twoSectorOtadata([1, 2], [2, 4]), null],
    [otadataFixture(3, 0xffffffff), rustNvsFixture()],
  ]) {
    const f = await setupGenericFixture({ selector, nvs });
    const readSizes = [];
    const origRead = f.loader.readFlash;
    f.loader.readFlash = async (start, size) => {
      readSizes.push([start, size]);
      return origRead(start, size);
    };
    await migrate(f.loader, null, f.m, appImageFixture(), () => {});
    assert.deepEqual(f.calls, ["write", "restart"]);
    assert.ok(readSizes.every(([, size]) => size <= 0x5000));
  }
});

test("generic mode rejects bad partition table, app1/pending otadata, bad app header, missing or corrupt NVS, and post-write corruption", async () => {
  for (const [label, mutate, expectedCalls] of [
    ["bad partition table", f => { f.flash[0x8000] = 0; }, []],
    ["app1 active otadata", f => { f.flash.set(otadataFixture(2, 2), 0xe000); }, []],
    ["pending_verify otadata", f => { f.flash.set(otadataFixture(1, 1), 0xe000); }, []],
    ["invalid app0 header", f => { f.flash[APP] = 0; }, []],
    ["missing NVS", f => { f.flash.fill(0xff, 0x9000, 0xe000); }, []],
    ["index-only rustchan/config", f => { f.flash.set(rustNvsFixture({ indexOnly: true }), 0x9000); }, []],
    ["invalid JSON rustchan/config", f => { f.flash.set(rustNvsFixture({ jsonText: "{bad" }), 0x9000); }, []],
    ["rustchan/config missing gemini key", f => {
      f.flash.set(rustNvsFixture({ jsonText: JSON.stringify({ wifi_ssid: "s", wifi_pass: "p", provider: "gemini", openai_key: "o", voicevox_key: "v" }) }), 0x9000);
    }, []],
    ["corrupted post-write app0", f => {
      const write = f.loader.writeFlash;
      f.loader.writeFlash = async o => { await write(o); f.flash[APP] ^= 1; };
    }, ["write"]],
    ["corrupted NVS after write", f => {
      const write = f.loader.writeFlash;
      f.loader.writeFlash = async o => { await write(o); f.flash[0x9000] ^= 1; };
    }, ["write"]],
    ["corrupted SPIFFS after write", f => {
      const write = f.loader.writeFlash;
      f.loader.writeFlash = async o => { await write(o); f.flash[0x670000] ^= 1; };
    }, ["write"]],
  ]) {
    const f = await setupGenericFixture();
    mutate(f);
    await assert.rejects(() => migrate(f.loader, null, f.m, appImageFixture(), () => {}), label);
    assert.deepEqual(f.calls, expectedCalls, label);
  }
  assert.doesNotThrow(() => checkMigratableSettings(rustNvsFixture()));
  const incomplete = await fixture();
  delete incomplete.profile.previous;
  await assert.rejects(() => incomplete.run());
  assert.deepEqual(incomplete.calls, []);
});
