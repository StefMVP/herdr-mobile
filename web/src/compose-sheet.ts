// Unified lazy-loaded Compose sheet shared by Terminal Compose and Quick Dispatch (Voice Intake).
// Dictation appends to the draft without auto-submitting so users can dictate multiple times,
// edit text, attach/paste images, and explicitly tap Send when ready.
import {
  appendDraftText,
  canSendCompose,
  type ComposePhase,
  type DictationTarget,
  type MicLookState,
  type PhotoState,
} from "./ui-state.ts";
import {
  attachMic,
  cancelMic,
  currentDictationPhase,
  detachMic,
  discardMicAudio,
  lastTranscribeEnd,
  retryMicAudio,
  startMic,
  stopRecordingNow,
  type MicUI,
} from "./dictation.ts";
import { extractClipboardImages, shrink } from "./shrink.ts";

export type ComposeSheetHandle = {
  el: HTMLElement;
  close: () => void;
  bindKeyboard: (ta: HTMLTextAreaElement, btn: HTMLButtonElement, isDictationBusy: () => boolean) => void;
};

export type ComposeIcons = {
  mic: string;
  spin: string;
  kbd: string;
  retry: string;
  photo: string;
};

export type ComposeDraftStore = {
  load: () => string;
  save: (text: string) => void;
  clear: () => void;
};

export type ComposeSubmitOutcome =
  | { kind: "sent"; afterClose?: () => void }
  | { kind: "handoff"; afterClose?: () => void }
  | { kind: "error"; message: string };

export type ComposeSheetOpts = {
  sheet: (html: string, onClose?: () => void, cls?: string) => ComposeSheetHandle;
  esc: (s: unknown) => string;
  toast: (text: string) => void;
  icons: ComposeIcons;
  canDictate: boolean;
  target: DictationTarget;
  draft: ComposeDraftStore;
  uploadPhoto: (name: string, base64Data: string) => Promise<string>;
  submit: (text: string) => Promise<ComposeSubmitOutcome>;
  sendingLabel?: string;
  autoRecord?: boolean;
  onClose?: () => void;
};

type PhotoItem = {
  id: number;
  name: string;
  url: string;
  state: PhotoState;
};

function canRecordAudio(): boolean {
  return typeof navigator.mediaDevices?.getUserMedia === "function" && typeof MediaRecorder !== "undefined";
}

export function openComposeSheet(opts: ComposeSheetOpts): void {
  const {
    sheet,
    esc,
    toast,
    icons,
    canDictate,
    target,
    draft,
    uploadPhoto,
    submit,
    sendingLabel = "Sending…",
    autoRecord = false,
    onClose,
  } = opts;

  const dictHost = { toast };
  const files: PhotoItem[] = [];
  let nextPhotoId = 1;
  let micState: MicLookState = "idle";
  let composePhase: ComposePhase = { kind: "editing" };
  let ui: MicUI | null = null;
  const initialDraft = draft.load();

  const { el, close, bindKeyboard } = sheet(
    `<div class="compose">
      <textarea id="ta" rows="3" placeholder="Message">${esc(initialDraft)}</textarea>
      <div class="thumbs" id="th"></div>
      <div class="recover" id="recov" hidden></div>
      <div class="compose-err" id="cerr" hidden></div>
      <div class="cfoot">
        <div class="crow">
          <label class="btn ghost cicon" id="cphoto" aria-label="Add photo">${icons.photo}<input id="file" type="file" accept="image/*" multiple hidden></label>
          <button class="btn ghost cicon" id="ckbd" type="button" aria-label="Toggle keyboard" aria-pressed="false">${icons.kbd}</button>
          ${canDictate ? `<button class="micbar" id="cmic" type="button" aria-label="Dictate">${icons.mic}<span>Dictate</span></button>` : ""}
          <button class="btn csend" id="send" type="button">Send</button>
        </div>
        <div class="microw" id="ms">
          <button class="btn mstop" id="mstop" type="button" aria-label="Stop dictation">
            <span class="mrec"><span class="micdot"></span><span class="mictime" id="mtime">0:00</span><span class="lv" id="mlv">${"<i></i>".repeat(7)}</span><span class="mstat">Stop</span></span>
            <span class="mbusy">${icons.spin}<span>Transcribing…</span></span>
          </button>
        </div>
      </div>
    </div>`,
    () => {
      if (ui) {
        if (micState === "rec") cancelMic(ui);
        detachMic(ui);
      }
      for (const f of files) URL.revokeObjectURL(f.url);
      onClose?.();
    },
    "compose-sheet",
  );

  const ta = el.querySelector<HTMLTextAreaElement>("#ta")!;
  const photoLabel = el.querySelector<HTMLElement>("#cphoto")!;
  const fileInput = el.querySelector<HTMLInputElement>("#file")!;
  const kbdBtn = el.querySelector<HTMLButtonElement>("#ckbd")!;
  const sendBtn = el.querySelector<HTMLButtonElement>("#send")!;
  const micBtn = el.querySelector<HTMLButtonElement>("#cmic");
  const thumbs = el.querySelector<HTMLElement>("#th")!;
  const recov = el.querySelector<HTMLElement>("#recov")!;
  const errEl = el.querySelector<HTMLElement>("#cerr")!;

  bindKeyboard(ta, kbdBtn, () => micState === "rec" || micState === "busy");

  const showErr = (msg: string) => {
    errEl.hidden = !msg;
    errEl.textContent = msg;
  };

  const drawRecover = () => {
    const activeMic = micState === "rec" || micState === "busy";
    recov.classList.toggle("dim", activeMic);
    if (activeMic) return;
    if (micState === "retry" && ui) {
      recov.hidden = false;
      recov.innerHTML = `<button class="rchip warn" type="button" data-recov="retry">${icons.retry}<span>Retry audio</span></button><button class="rchip" type="button" data-recov="discard">Discard</button>`;
      return;
    }
    recov.hidden = true;
    recov.innerHTML = "";
  };

  const syncSend = () => {
    const busy = composePhase.kind !== "editing";
    fileInput.disabled = busy;
    photoLabel.classList.toggle("disabled", busy);
    const phase = currentDictationPhase();
    sendBtn.disabled = !canSendCompose(composePhase, phase, target, ta.value, files.length)
      || micState === "rec"
      || micState === "busy";
    switch (composePhase.kind) {
      case "editing":
        sendBtn.textContent = "Send";
        break;
      case "uploading":
        sendBtn.textContent = "Uploading…";
        break;
      case "sending":
        sendBtn.textContent = sendingLabel;
        break;
      default: {
        const _exhaustive: never = composePhase;
        return _exhaustive;
      }
    }
  };

  const drawThumbs = () => {
    thumbs.innerHTML = files
      .map((f) => {
        const cls = f.state.kind === "uploading" ? "up" : f.state.kind === "error" ? "err" : "";
        return `<div class="thumb ${cls}" data-pid="${f.id}">
          <img src="${f.url}" alt="">${f.state.kind === "uploading" ? `<span class="tspin">${icons.spin}</span>` : ""}
          <button class="x" type="button" data-rm="${f.id}" aria-label="Remove">×</button></div>`;
      })
      .join("");
    syncSend();
  };

  const attachImages = (picked: File[]) => {
    if (!picked.length || composePhase.kind !== "editing") return;
    for (const f of picked) {
      const rawName = f.name || `paste-${Date.now()}.png`;
      const name = rawName.replace(/\.(heic|heif)$/i, ".jpg") || "photo.jpg";
      const promise = shrink(f)
        .then((data) => uploadPhoto(name, data))
        .then(
          (path) => {
            if (!path) throw new Error("Upload returned no path");
            if (el.isConnected && files.includes(item)) {
              item.state = { kind: "ready", path };
              drawThumbs();
            }
            return path;
          },
          (err) => {
            const message = err instanceof Error ? err.message : "Upload failed";
            if (el.isConnected && files.includes(item)) {
              item.state = { kind: "error", message: message || "Upload failed" };
              drawThumbs();
            }
            throw err;
          },
        );
      const item: PhotoItem = {
        id: nextPhotoId++,
        name,
        url: URL.createObjectURL(f),
        state: { kind: "uploading", promise },
      };
      // Prevent unhandled rejection if an eager upload fails while the user is still editing.
      promise.catch(() => {});
      files.push(item);
    }
    showErr("");
    drawThumbs();
  };

  fileInput.onchange = () => {
    const picked = Array.from(fileInput.files ?? []);
    fileInput.value = "";
    attachImages(picked);
  };

  thumbs.addEventListener("click", (e) => {
    if (composePhase.kind !== "editing") return;
    const rm = (e.target instanceof Element ? e.target.closest<HTMLElement>("[data-rm]") : null)?.dataset.rm;
    if (!rm) return;
    const idx = files.findIndex((f) => f.id === Number(rm));
    if (idx < 0) return;
    URL.revokeObjectURL(files[idx]!.url);
    files.splice(idx, 1);
    drawThumbs();
  });

  ta.addEventListener("paste", (e) => {
    if (composePhase.kind !== "editing") return;
    const imgs = extractClipboardImages(e.clipboardData);
    if (!imgs.length) return;
    e.preventDefault();
    attachImages(imgs);
  });

  ta.addEventListener("input", () => {
    draft.save(ta.value);
    showErr("");
    syncSend();
    drawRecover();
  });

  const onText = (text: string) => {
    ta.value = appendDraftText(ta.value, text);
    draft.save(ta.value);
    ta.scrollTop = ta.scrollHeight;
    showErr("");
    syncSend();
    drawRecover();
  };

  recov.addEventListener("click", (e) => {
    const act = (e.target instanceof Element ? e.target.closest<HTMLElement>("[data-recov]") : null)?.dataset.recov;
    if (!act || !ui) return;
    if (act === "retry") {
      void retryMicAudio(ui, onText, dictHost);
      return;
    }
    if (act === "discard") {
      void discardMicAudio(ui, dictHost);
    }
  });

  sendBtn.onclick = async () => {
    if (composePhase.kind !== "editing" || sendBtn.disabled) return;
    const hasPending = files.some((f) => f.state.kind === "uploading");
    composePhase = hasPending ? { kind: "uploading" } : { kind: "sending" };
    showErr("");
    syncSend();
    try {
      const paths = files.length
        ? await Promise.all(
            files.map((f) => {
              switch (f.state.kind) {
                case "ready":
                  return Promise.resolve(f.state.path);
                case "uploading":
                  return f.state.promise;
                case "error":
                  return Promise.reject(new Error(f.state.message));
                default: {
                  const _exhaustive: never = f.state;
                  return _exhaustive;
                }
              }
            }),
          )
        : [];
      composePhase = { kind: "sending" };
      syncSend();
      const full = [ta.value.trim(), ...paths].filter(Boolean).join(" ");
      if (!full) {
        composePhase = { kind: "editing" };
        syncSend();
        return;
      }
      const outcome = await submit(full);
      switch (outcome.kind) {
        case "sent":
          draft.clear();
          close();
          outcome.afterClose?.();
          return;
        case "handoff":
          close();
          outcome.afterClose?.();
          return;
        case "error":
          composePhase = { kind: "editing" };
          showErr(outcome.message);
          syncSend();
          return;
        default: {
          const _exhaustive: never = outcome;
          return _exhaustive;
        }
      }
    } catch (err) {
      composePhase = { kind: "editing" };
      showErr(err instanceof Error ? err.message : "Could not send");
      syncSend();
    }
  };

  if (micBtn) {
    ui = {
      sheet: el,
      btn: micBtn,
      barsHost: el.querySelector<HTMLElement>("#mlv")!,
      timeEl: el.querySelector<HTMLElement>("#mtime")!,
      stopBtn: el.querySelector<HTMLButtonElement>("#mstop")!,
      target,
      onState(next) {
        micState = next;
        syncSend();
        drawRecover();
      },
    };
    attachMic(ui, onText, dictHost);
    micBtn.onclick = () => {
      if (Date.now() - lastTranscribeEnd() < 400) return;
      ta.blur();
      void startMic(ui!, onText, dictHost);
    };
    ui.stopBtn.onclick = () => {
      stopRecordingNow();
    };
    if (autoRecord && micState === "idle" && canRecordAudio()) {
      void startMic(ui, onText, dictHost);
    }
  }

  syncSend();
  drawRecover();
}
