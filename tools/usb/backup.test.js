import test from "node:test";
import assert from "node:assert/strict";
import { saveBackup } from "./backup.js";

test("encrypted local backup round-trips; wrong ciphertext fails authentication",async()=>{
  const rsa=await crypto.subtle.generateKey({name:"RSA-OAEP",modulusLength:3072,
    publicExponent:new Uint8Array([1,0,1]),hash:"SHA-256"},false,["wrapKey","unwrapKey"]);
  const flash=new Uint8Array(0x800000);
  for(let i=0;i<flash.length;i+=4096) flash[i]=i/4096%251;
  const loader={readFlash:async(a,n)=>flash.slice(a,a+n)};
  let file=new Blob();
  const handle={getFile:async()=>file,createWritable:async()=>({write:async b=>{file=b},close:async()=>{}})};
  const mac="01:02:03:04:05:06";
  await saveBackup(loader,mac,rsa.publicKey,handle,()=>{});
  const blob=new Uint8Array(await file.arrayBuffer());
  assert.equal(new TextDecoder().decode(blob.subarray(0,6)),"CHBK01");
  const end=20+new DataView(blob.buffer).getUint16(6);
  const aes=await crypto.subtle.unwrapKey("raw",blob.subarray(20,end),rsa.privateKey,"RSA-OAEP","AES-GCM",false,["decrypt"]);
  const decrypt=()=>crypto.subtle.decrypt({name:"AES-GCM",iv:blob.subarray(8,20)},aes,blob.subarray(end));
  const plain=new Uint8Array(await decrypt());
  assert.equal(new TextDecoder().decode(plain.subarray(0,17)),mac);
  assert.deepEqual(plain.subarray(17),flash);
  blob[end+31]^=1;await assert.rejects(decrypt());
  await assert.rejects(saveBackup(loader,mac,rsa.publicKey,handle,()=>{}));
});
