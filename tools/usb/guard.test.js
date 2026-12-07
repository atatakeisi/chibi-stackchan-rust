import test from "node:test";
import assert from "node:assert/strict";
import {crc32} from "node:zlib";
import {checkLegacySettings} from "./nvs.js";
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
