import { ESPLoader, Transport } from "esptool-js";
import { saveBackup } from "./backup.js";
import { BASE, checkManifest, migrate, requireMatch } from "./guard.js";

const button = document.querySelector("#install");
const status = document.querySelector("#status");
let stage = "U10";

async function bounded(url, max) {
  const r = await fetch(url, { redirect: "error", cache: "no-store", credentials: "omit" });
  requireMatch(r.ok && r.body);
  const reader = r.body.getReader();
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

function report(name, percent) {
  stage = { guard: "U12", settings: "U17", backup: "U13", write: "U14", verify: "U15", restart: "U16" }[name];
  status.textContent = {
    guard: "保護する領域を照合しています。",
    settings: "今の Wi-Fi と会話の設定を引き継げるか確認しています。",
    backup: `復旧用の控えを保存しています ${percent}%。ケーブルを抜かずにお待ちください。`,
    write: `書き込み中 ${percent}%　ケーブルを抜かずにお待ちください。`,
    verify: "書き込んだ内容と元の設定を照合しています。",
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
    const rawProfile = await bounded("usb/profile.json", 2048);
    const keyHex = new TextDecoder().decode(await bounded("usb/public.hex", 160)).trim();
    requireMatch(/^04[0-9a-f]{128}$/.test(keyHex));
    const key = await crypto.subtle.importKey("raw", Uint8Array.from(keyHex.match(/../g), x => parseInt(x, 16)),
      { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    const profileSig = await bounded("usb/profile.sig", 64);
    requireMatch(await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, profileSig, rawProfile));
    const profile = parse(rawProfile);
    const raw = await bounded("usb/manifest.json", 2048);
    const sig = await bounded("usb/manifest.sig", 64);
    requireMatch(await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, sig, raw));
    const manifest = parse(raw);
    checkManifest(manifest);
    // Resolve only the signed release path at this Pages origin (also supports local staging).
    const image = await bounded("ota/" + manifest.url.slice(BASE.length + 1), manifest.size);
    let backup;
    if (profile.backup_key) {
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
      status.textContent = "準備できました。";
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
        const loader = new ESPLoader({ transport, baudrate: 115200, terminal: { clean(){}, write(){}, writeLine(){} } });
        await migrate(loader, profile, manifest, image, report, backup);
        status.textContent = "書き込みを確認しました。本体に顔が戻ったら、いつも通り話しかけて声と首振りを確認してください。";
      } catch {
        status.textContent = stage === "U11" ? "機器が選択されませんでした（U11）。開発者にお知らせください。" :
          `電源を保ったまま、開発者に番号 ${stage} をお知らせください。`;
      } finally { if (transport) await transport.disconnect().catch(() => {}); }
    };
  } catch { status.textContent = "配布の準備中です（U10）。開発者からの案内をお待ちください。"; }
}

start();
