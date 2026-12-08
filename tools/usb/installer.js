import { ESPLoader, Transport } from "esptool-js";
import { saveBackup } from "./backup.js";
import { BASE, checkManifest, migrate, requireMatch } from "./guard.js";
import { patchTransport, readFlash } from "./read-flash.js";

const button = document.querySelector("#install");
const status = document.querySelector("#status");
let stage = "U10";

async function readBounded(response, max) {
  requireMatch(response.ok && response.body);
  const reader = response.body.getReader();
  const data = new Uint8Array(max);
  let used = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return data.subarray(0, used);
      requireMatch(used + value.length <= max);
      data.set(value, used);
      used += value.length;
    }
  } finally { await reader.cancel(); }
}

async function bounded(url, max) {
  const response = await fetch(url, { redirect: "error", cache: "no-store", credentials: "omit" });
  return readBounded(response, max);
}

function report(name, percent) {
  stage = { guard: "U12", settings: "U17", backup: "U13", write: "U14", verify: "U15-R", protect: "U15-P", restart: "U16" }[name];
  status.textContent = {
    guard: "保護する領域を照合しています。",
    settings: "今の Wi-Fi と会話の設定を引き継げるか確認しています。",
    backup: `復旧用の控えを保存しています ${percent}%。ケーブルを抜かずにお待ちください。`,
    write: `書き込み中 ${percent}%　ケーブルを抜かずにお待ちください。`,
    verify: "書き込んだアプリの整合性を確認しています。",
    protect: "元の設定と保護領域を照合しています。",
    restart: "再起動を指示しています。",
  }[name];
}

async function start() {
  const parse = b => JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(b));
  if (!isSecureContext || !navigator.serial) {
    status.textContent = "初回はパソコンの Chrome または Edge で開いてください。";
    return;
  }
  try {
    const keyHex = new TextDecoder().decode(await bounded("usb/public.hex", 160)).trim();
    requireMatch(/^04[0-9a-f]{128}$/.test(keyHex));
    const key = await crypto.subtle.importKey("raw", Uint8Array.from(keyHex.match(/../g), x => parseInt(x, 16)),
      { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    const raw = await bounded("usb/manifest.json", 2048);
    const sig = await bounded("usb/manifest.sig", 64);
    requireMatch(await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, sig, raw));
    const manifest = parse(raw);
    checkManifest(manifest);
    // Resolve only the signed release path at this Pages origin (also supports local staging).
    const image = await bounded("ota/" + manifest.url.slice(BASE.length + 1), manifest.size);
    let profile = null;
    const profileResponse = await fetch("usb/profile.json", {
      redirect: "error", cache: "no-store", credentials: "omit",
    });
    if (profileResponse.status !== 404) {
      const rawProfile = await readBounded(profileResponse, 2048);
      const profileSig = await bounded("usb/profile.sig", 64);
      requireMatch(await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, profileSig, rawProfile));
      profile = parse(rawProfile);
    }
    let backup;
    if (profile?.backup_key) {
      requireMatch(typeof showSaveFilePicker === "function");
      const wrapping = await crypto.subtle.importKey("spki", Uint8Array.from(atob(profile.backup_key), c=>c.charCodeAt(0)),
        {name:"RSA-OAEP", hash:"SHA-256"}, false, ["wrapKey"]);
      const prepare = document.querySelector("#prepare");
      prepare.hidden = false;
      status.textContent = "最初に開発者が復旧用の控えを準備します。";
      prepare.onclick = async () => {
        try {
          const handle = await showSaveFilePicker({suggestedName: "stackchan-" + crypto.randomUUID() + ".chbk"});
          requireMatch((await handle.getFile()).size === 0);
          backup = (loader, mac) => saveBackup(loader, mac, wrapping, handle, report);
          prepare.hidden = true;
          button.disabled = false;
          status.textContent = "準備できました。";
        } catch { status.textContent = "控えの保存先を選べませんでした（U13）。開発者にお知らせください。"; }
      };
    } else {
      button.disabled = false;
      status.textContent = profile
        ? "準備できました。"
        : "準備できました。側面の RESET を長押しし、緑のランプがついたら下のボタンを押してください。";
    }
    button.onclick = async () => {
      button.disabled = true;
      let transport;
      try {
        stage = "U11";
        const port = await navigator.serial.requestPort({ filters: [{usbVendorId: 0x303a, usbProductId: 0x1001}] });
        stage = "U12";
        status.textContent = "接続して機体と設定の保存場所を照合しています。";
        transport = new Transport(port, false);
        // Some library calls invoke trace directly, even without packet tracing.
        transport.trace = () => {};
        patchTransport(transport);
        const loader = new ESPLoader({
          transport, baudrate: 115200, serialOptions: { bufferSize: 65536 },
          terminal: { clean(){}, write(){}, writeLine(){} },
          resetConstructors: {
            hardReset: port => ({ reset: async () => {
              // Match esptool's ESP32-S3 USB Serial/JTAG reset after verification.
              await loader.writeReg(0x6000812c, 0, 1);
              await port.setDTR(false);
              await port.setRTS(true);
              await new Promise(resolve => setTimeout(resolve, 100));
              await port.setRTS(false);
            } }),
          },
        });
        loader.readFlash = (address, size, onProgress) => readFlash(loader, address, size, onProgress);
        await migrate(loader, profile, manifest, image, report, backup);
        status.textContent = "書き込みを確認しました。本体に顔が戻ったら、いつも通り話しかけて声と首振りを確認してください。";
      } catch (error) {
        const msg = error?.message || "";
        const sub = msg === "U17" ? "-N"
          : /^read-(?:packet|trailer|checksum)/.test(msg) ? "-R"
          : /serial|slip|packet|timeout/i.test(msg) ? "-S"
          : "";
        status.textContent = stage === "U11" ? "機器が選択されませんでした（U11）。開発者にお知らせください。" :
          `電源を保ったまま、開発者に番号 ${stage}${sub} をお知らせください。`;
      } finally { if (transport) await transport.disconnect().catch(() => {}); }
    };
  } catch { status.textContent = "配布の準備中です（U10）。開発者からの案内をお待ちください。"; }
}

start();
