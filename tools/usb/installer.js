import { ESPLoader, Transport } from "esptool-js";
import { saveBackup } from "./backup.js";
import { BASE, checkManifest, migrate, requireMatch } from "./guard.js";
import { patchTransport, readFlash } from "./read-flash.js";

const prepBanner = document.querySelector("#prep-banner");
const prepStatus = document.querySelector("#prep-status");
const cardStep1 = document.querySelector("#card-step1");
const cardStep2 = document.querySelector("#card-step2");
const cardStep3 = document.querySelector("#card-step3");
const cardStep4 = document.querySelector("#card-step4");
const readyCheck = document.querySelector("#ready-check");
const prepareButton = document.querySelector("#prepare");
const installButton = document.querySelector("#install");
const statusLine = document.querySelector("#status");
const progressTrack = document.querySelector("#progress-track");
const progressBar = document.querySelector("#progress-bar");
const progressLabel = document.querySelector("#progress-label");
const substepNodes = new Map(
  Array.from(document.querySelectorAll("#substeps [data-step]"), el => [el.dataset.step, el])
);
const resultTitle = document.querySelector("#result-title");
const resultDetail = document.querySelector("#result-detail");

const SUBSTEP_ORDER = ["connect", "settings", "write", "verify", "restart"];
const STAGE_MAP = {
  guard: "U12",
  settings: "U17",
  backup: "U13",
  write: "U14",
  verify: "U15-R",
  protect: "U15-P",
  restart: "U16",
};
const STEP_FOR_REPORT = {
  guard: "connect",
  settings: "settings",
  backup: "settings",
  write: "write",
  verify: "verify",
  protect: "verify",
  restart: "restart",
};

let stage = "U10";
let activeStep = null;
let manifestVersion = "";
let manifestReady = false;
let needsBackup = false;
let hasBackup = false;
let completed = false;
let busy = false;
let maxProgress = 0;

function setProgress(percent, reset = false) {
  const clamped = Math.max(0, Math.min(100, Math.round(percent)));
  maxProgress = reset ? clamped : Math.max(maxProgress, clamped);
  progressBar.style.width = `${maxProgress}%`;
  progressLabel.textContent = `${maxProgress}%`;
  progressTrack.setAttribute("aria-valuenow", String(maxProgress));
}

function setActiveStep(step) {
  activeStep = step;
  const idx = SUBSTEP_ORDER.indexOf(step);
  for (const [i, name] of SUBSTEP_ORDER.entries()) {
    const node = substepNodes.get(name);
    if (!node) continue;
    node.classList.remove("is-active", "is-done", "is-error");
    if (idx >= 0 && i < idx) node.classList.add("is-done");
    else if (i === idx) node.classList.add("is-active");
  }
}

function markAllStepsDone() {
  activeStep = null;
  for (const name of SUBSTEP_ORDER) {
    const node = substepNodes.get(name);
    if (!node) continue;
    node.classList.remove("is-active", "is-error");
    node.classList.add("is-done");
  }
}

function markActiveStepError() {
  const target = substepNodes.get(activeStep || "connect");
  if (!target) return;
  target.classList.remove("is-active", "is-done");
  target.classList.add("is-error");
}

function syncControls() {
  const lockInputs = busy || completed;
  readyCheck.disabled = lockInputs;
  prepareButton.disabled = lockInputs || !manifestReady;
  installButton.disabled =
    lockInputs ||
    !manifestReady ||
    !readyCheck.checked ||
    (needsBackup && !hasBackup);
  cardStep1.classList.toggle("is-locked", lockInputs);
  cardStep2.classList.toggle("is-locked", lockInputs);
}

function setBusy(running, activeTransfer = running) {
  busy = running;
  document.body.classList.toggle("is-busy", running);
  cardStep3.classList.toggle("is-running", activeTransfer);
  syncControls();
}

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
  } finally {
    await reader.cancel();
  }
}

async function bounded(url, max) {
  const response = await fetch(url, { redirect: "error", cache: "no-store", credentials: "omit" });
  return readBounded(response, max);
}

function report(name, percent = 0) {
  stage = STAGE_MAP[name] || stage;
  setActiveStep(STEP_FOR_REPORT[name] || "connect");
  if (name === "settings") setProgress(10);
  else if (name === "guard") setProgress(15);
  else if (name === "backup") setProgress(15 + Math.floor(percent * 0.2));
  else if (name === "write") setProgress(35 + Math.floor(percent * 0.55));
  else if (name === "verify" || name === "protect") setProgress(95);
  else if (name === "restart") setProgress(100);

  statusLine.textContent = {
    guard: "保護する領域を照合しています…",
    settings: "今の Wi-Fi と会話の設定を引き継げるか確認しています…",
    backup: `復旧用の控えを保存しています ${percent}%。ケーブルを抜かずにお待ちください。`,
    write: `書き込み中 ${percent}%　ケーブルを抜かずにお待ちください。`,
    verify: "書き込んだアプリの整合性を確認しています…",
    protect: "元の設定と保護領域を照合しています…",
    restart: "本体へ再起動を指示しています…",
  }[name];
}

async function start() {
  const parse = b => JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(b));
  readyCheck.addEventListener("change", syncControls);
  window.addEventListener("beforeunload", event => {
    if (busy && cardStep3.classList.contains("is-running")) {
      event.preventDefault();
      event.returnValue = "";
    }
  });
  syncControls();

  if (!isSecureContext || !navigator.serial) {
    prepBanner.dataset.state = "error";
    prepStatus.textContent = "パソコンの Chrome または Edge で開いてください（このブラウザは USB 更新に対応していません）。";
    return;
  }

  try {
    const keyHex = new TextDecoder().decode(await bounded("usb/public.hex", 160)).trim();
    requireMatch(/^04[0-9a-f]{128}$/.test(keyHex));
    const key = await crypto.subtle.importKey(
      "raw",
      Uint8Array.from(keyHex.match(/../g), x => parseInt(x, 16)),
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["verify"]
    );
    const raw = await bounded("usb/manifest.json", 2048);
    const sig = await bounded("usb/manifest.sig", 64);
    requireMatch(await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, sig, raw));
    const manifest = parse(raw);
    checkManifest(manifest);
    manifestVersion = manifest.version;
    const image = await bounded("ota/" + manifest.url.slice(BASE.length + 1), manifest.size);

    let profile = null;
    const profileResponse = await fetch("usb/profile.json", {
      redirect: "error",
      cache: "no-store",
      credentials: "omit",
    });
    if (profileResponse.status !== 404) {
      const rawProfile = await readBounded(profileResponse, 2048);
      const profileSig = await bounded("usb/profile.sig", 64);
      requireMatch(await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, profileSig, rawProfile));
      profile = parse(rawProfile);
    }

    let backup;
    manifestReady = true;
    installButton.textContent = `USB 機器を選んで Ver.${manifestVersion} に更新`;
    prepBanner.dataset.state = "ready";

    if (profile?.backup_key) {
      requireMatch(typeof showSaveFilePicker === "function");
      needsBackup = true;
      const wrapping = await crypto.subtle.importKey(
        "spki",
        Uint8Array.from(atob(profile.backup_key), c => c.charCodeAt(0)),
        { name: "RSA-OAEP", hash: "SHA-256" },
        false,
        ["wrapKey"]
      );
      prepareButton.hidden = false;
      prepStatus.textContent = `✓ 更新データ準備完了（Ver.${manifestVersion}・開発者控えが必要）`;
      prepareButton.onclick = async () => {
        try {
          const handle = await showSaveFilePicker({
            suggestedName: "stackchan-" + crypto.randomUUID() + ".chbk",
          });
          requireMatch((await handle.getFile()).size === 0);
          backup = (loader, mac) => saveBackup(loader, mac, wrapping, handle, report);
          hasBackup = true;
          prepareButton.hidden = true;
          prepStatus.textContent = `✓ 更新データ・控え保存先の準備完了（Ver.${manifestVersion}）`;
          syncControls();
        } catch {
          cardStep4.dataset.state = "error";
          resultTitle.textContent = "控えの保存先を選べませんでした（U13）";
          resultDetail.textContent = "開発者にお知らせください。";
        }
      };
    } else {
      prepStatus.textContent = `✓ 更新データ準備完了（Ver.${manifestVersion}）— STEP 1 から順番に進めてください`;
    }
    syncControls();

    installButton.onclick = async () => {
      let transport;
      cardStep4.dataset.state = "idle";
      resultTitle.textContent = "完了後のご案内";
      resultDetail.textContent = "更新が終わると自動で再起動し、本体に顔が戻ります。";
      setBusy(true, false);
      setProgress(0, true);
      setActiveStep(null);
      statusLine.textContent = "ブラウザ上部の小窓で「USB JTAG/serial debug unit」を選び、「接続」を押してください…";

      try {
        stage = "U11";
        const port = await navigator.serial.requestPort({
          filters: [{ usbVendorId: 0x303a, usbProductId: 0x1001 }],
        });
        stage = "U12";
        cardStep3.classList.add("is-running");
        setProgress(5);
        setActiveStep("connect");
        cardStep3.scrollIntoView?.({ behavior: "smooth", block: "nearest" });
        statusLine.textContent = "接続しました。機体と設定の保存場所を照合しています…";
        transport = new Transport(port, false);
        // Some library calls invoke trace directly, even without packet tracing.
        transport.trace = () => {};
        patchTransport(transport);
        const loader = new ESPLoader({
          transport,
          baudrate: 115200,
          serialOptions: { bufferSize: 65536 },
          terminal: { clean() {}, write() {}, writeLine() {} },
          resetConstructors: {
            hardReset: targetPort => ({
              reset: async () => {
                // Match esptool's ESP32-S3 USB Serial/JTAG reset after verification.
                await loader.writeReg(0x6000812c, 0, 1);
                await targetPort.setDTR(false);
                await targetPort.setRTS(true);
                await new Promise(resolve => setTimeout(resolve, 100));
                await targetPort.setRTS(false);
              },
            }),
          },
        });
        loader.readFlash = (address, size, onProgress) => readFlash(loader, address, size, onProgress);
        await migrate(loader, profile, manifest, image, report, backup);
        completed = true;
        markAllStepsDone();
        setProgress(100);
        statusLine.textContent = "すべての更新処理が完了しました。";
        cardStep4.dataset.state = "done";
        resultTitle.textContent = `✓ Ver.${manifestVersion} への更新が完了しました`;
        resultDetail.textContent =
          "本体に顔が戻ったら、いつも通り話しかけて声と首振りを確認してください。次からの更新は iPhone の設定画面「ファームウェア更新」だけで行えます。";
        cardStep4.scrollIntoView?.({ behavior: "smooth", block: "nearest" });
      } catch (error) {
        if (stage === "U11") {
          setProgress(0, true);
          setActiveStep(null);
          statusLine.textContent = "USB 機器が選ばれませんでした。STEP 2 からやり直せます。";
          cardStep4.dataset.state = "error";
          resultTitle.textContent = "機器が選択されませんでした（U11）";
          resultDetail.textContent =
            "ブラウザ上部に表示される一覧で「USB JTAG/serial debug unit」を選び、「接続」を押してください。ケーブルを抜き差しするか RESET 長押し後にやり直せます。";
        } else {
          markActiveStepError();
          const msg = error?.message || "";
          const sub = msg === "U17" ? "-N"
            : /^read-(?:packet|trailer|checksum)/.test(msg) ? "-R"
            : /serial|slip|packet|timeout/i.test(msg) ? "-S"
            : "";
          statusLine.textContent = `確認のため更新を安全に停止しました（${stage}${sub}）。`;
          cardStep4.dataset.state = "error";
          resultTitle.textContent = `更新を停止しました（番号 ${stage}${sub}）`;
          resultDetail.textContent =
            "電源を保ったまま、開発者にこの番号をお知らせください。書き込み前の停止であれば本体は元の状態のままです。";
          cardStep4.scrollIntoView?.({ behavior: "smooth", block: "nearest" });
        }
      } finally {
        if (transport) {
          await Promise.race([
            transport.disconnect().catch(() => {}),
            new Promise(resolve => setTimeout(resolve, 2000)),
          ]);
        }
        setBusy(false);
      }
    };
  } catch {
    prepBanner.dataset.state = "error";
    prepStatus.textContent = "配布データの読み込みに失敗しました（U10）。時間をおいて再読み込みするか、開発者へお知らせください。";
  }
}

start();
