// Explicit dictation state machine with durable transcription across sheet close/reopen.
import {
  INTAKE_DRAFT_KEY,
  appendDraftText,
  dictationTargetsMatch,
  micLookForTarget,
  type DictationPhase,
  type DictationTarget,
  type MicLookState,
} from "./ui-state.ts";

export type MicUI = {
  sheet: HTMLElement;
  btn: HTMLElement;
  barsHost: HTMLElement;
  timeEl: HTMLElement;
  stopBtn: HTMLButtonElement;
  cancelBtn: HTMLButtonElement;
  target: DictationTarget;
  onState?: (state: MicLookState) => void;
};

export type DictationHost = {
  toast: (text: string) => void;
  saveLastMsg?: (text: string) => void;
};

type ActiveRecorder = {
  sessionId: number;
  mr: MediaRecorder;
  stream: MediaStream;
  meter: () => void;
  tick: number;
  discarded: boolean;
};

let phase: DictationPhase = { kind: "idle" };
const getPhase = (): DictationPhase => phase;
let nextSession = 1;
let activeRecorder: ActiveRecorder | null = null;
let activeBinding: { ui: MicUI; onText: (text: string) => void; host: DictationHost } | null = null;
let lastTranscribeEndAt = 0;
let warm: MediaStream | null = null;

export function currentDictationPhase(): DictationPhase {
  return phase;
}

export function lastTranscribeEnd(): number {
  return lastTranscribeEndAt;
}

function micLook(ui: MicUI, state: MicLookState) {
  const { sheet: sh, btn, stopBtn, cancelBtn } = ui;
  sh.classList.toggle("listening", state === "rec" || state === "busy");
  sh.classList.toggle("busy", state === "busy");
  btn.classList.toggle("busy", state === "busy");
  btn.dataset.state = state === "rec" ? "recording" : state;
  btn.setAttribute("aria-label", { idle: "Dictate", rec: "Stop dictation", busy: "Transcribing", retry: "Dictate" }[state]);
  stopBtn.disabled = state === "busy";
  stopBtn.setAttribute("aria-label", state === "busy" ? "Transcribing" : "Stop dictation");
  cancelBtn.hidden = state === "busy";
  ui.onState?.(state);
}

function syncBoundUI() {
  if (!activeBinding || !activeBinding.ui.btn.isConnected) return;
  micLook(activeBinding.ui, micLookForTarget(phase, activeBinding.ui.target));
}

function setPhase(next: DictationPhase) {
  phase = next;
  syncBoundUI();
}

const audioDb = () => new Promise<IDBDatabase>((res, rej) => {
  const r = indexedDB.open("hm-dictation", 1);
  r.onupgradeneeded = () => r.result.createObjectStore("audio");
  r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
});

async function audioTx<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest): Promise<T | undefined> {
  try {
    const db = await audioDb();
    try {
      return await new Promise<T>((res, rej) => {
        const tx = db.transaction("audio", mode);
        const request = fn(tx.objectStore("audio"));
        tx.oncomplete = () => res(request.result);
        tx.onabort = () => rej(tx.error);
      });
    } finally { db.close(); }
  } catch { return undefined; }
}

const HAS_AUDIO_KEY = "hm.hasAudio";
const keepAudio = (b: Blob) => { try { localStorage.setItem(HAS_AUDIO_KEY, "1"); } catch {} return audioTx("readwrite", (s) => s.put(b, "pending")); };
const pendingAudio = () => localStorage.getItem(HAS_AUDIO_KEY) === "1" ? audioTx<Blob>("readonly", (s) => s.get("pending")) : Promise.resolve(undefined);
const clearAudio = () => { try { localStorage.removeItem(HAS_AUDIO_KEY); } catch {} return audioTx("readwrite", (s) => s.delete("pending")); };

function persistBackgroundTranscript(target: DictationTarget, text: string, host: DictationHost) {
  switch (target.kind) {
    case "compose": {
      const prev = localStorage.getItem(target.draftKey) ?? "";
      try { localStorage.setItem(target.draftKey, appendDraftText(prev, text)); } catch {}
      host.saveLastMsg?.(text);
      host.toast("Dictation saved to draft");
      return;
    }
    case "intake": {
      const prev = (() => { try { return sessionStorage.getItem(INTAKE_DRAFT_KEY) ?? ""; } catch { return ""; } })();
      try { sessionStorage.setItem(INTAKE_DRAFT_KEY, appendDraftText(prev, text)); } catch {}
      host.toast("Voice draft saved");
      return;
    }
    default: {
      const _exhaustive: never = target;
      return _exhaustive;
    }
  }
}

async function transcribe(sessionId: number, target: DictationTarget, host: DictationHost, fresh?: Blob) {
  setPhase({ kind: "transcribing", sessionId, target, attempt: 1 });
  const blob = fresh ?? await pendingAudio();
  if (!blob) {
    const cur = getPhase();
    if (cur.kind === "transcribing" && cur.sessionId === sessionId) setPhase({ kind: "idle" });
    return;
  }
  let last = "";
  for (let i = 0; i < 2; i++) {
    if (i) {
      await new Promise((r) => setTimeout(r, 1200));
      const cur = getPhase();
      if (cur.kind === "transcribing" && cur.sessionId === sessionId) {
        setPhase({ kind: "transcribing", sessionId, target, attempt: i + 1 });
      }
    }
    try {
      const r = await fetch("/api/dictate", { method: "POST", headers: { "x-hm": "1", "content-type": blob.type || "audio/mp4" }, body: blob });
      const j: unknown = await r.json().catch(() => null);
      if (!r.ok) {
        last = j && typeof j === "object" && "error" in j && typeof j.error === "string" ? j.error : `HTTP ${r.status}`;
        if (r.status < 500 && r.status !== 408 && r.status !== 429) break;
      } else if (j && typeof j === "object" && "text" in j && typeof j.text === "string") {
        void clearAudio();
        lastTranscribeEndAt = Date.now();
        const bound = activeBinding;
        const canDeliverLive = !!bound && bound.ui.btn.isConnected && dictationTargetsMatch(target, bound.ui.target);
        setPhase({ kind: "idle" });
        if (j.text) {
          if (canDeliverLive) bound!.onText(j.text);
          else persistBackgroundTranscript(target, j.text, host);
        } else if (canDeliverLive) {
          host.toast("No speech heard");
        }
        return;
      } else {
        last = "Transcription returned no result";
      }
    } catch (err) { last = (err as Error).message; }
  }
  lastTranscribeEndAt = Date.now();
  setPhase({ kind: "retry", target, reason: last });
  const bound = activeBinding;
  if (bound && bound.ui.btn.isConnected && dictationTargetsMatch(target, bound.ui.target)) {
    host.toast(`Transcription failed: ${last}. Tap Retry audio to try again.`);
  } else {
    host.toast("Transcription failed — reopen to retry audio");
  }
}

function meter(ctx: AudioContext, stream: MediaStream, host: HTMLElement) {
  const an = ctx.createAnalyser();
  an.fftSize = 256; an.smoothingTimeConstant = 0.55;
  ctx.createMediaStreamSource(stream).connect(an);
  const buf = new Uint8Array(an.frequencyBinCount);
  const bars = Array.from(host.querySelectorAll<HTMLElement>("i"));
  const mid = (bars.length - 1) / 2;
  const shape = bars.map((_, i) => 1 - Math.abs(i - mid) / (mid + 1.5));
  let raf = 0;
  const tick = () => {
    an.getByteTimeDomainData(buf);
    let sum = 0;
    for (const v of buf) sum += ((v - 128) / 128) ** 2;
    const level = Math.min(1, Math.sqrt(sum / buf.length) * 5.5);
    bars.forEach((b, i) => { b.style.transform = `scaleY(${Math.max(0.14, level * shape[i] * (0.78 + Math.random() * 0.44))})`; });
    raf = requestAnimationFrame(tick);
  };
  tick();
  return () => { cancelAnimationFrame(raf); bars.forEach((b) => { b.style.transform = "scaleY(.15)"; }); ctx.close().catch(() => {}); };
}

const live = (st: MediaStream | null) => !!st && st.getAudioTracks().some((t) => t.readyState === "live");
function coolMic() { warm?.getTracks().forEach((t) => t.stop()); warm = null; }

function discardActiveRecorder() {
  if (!activeRecorder) return;
  const r = activeRecorder;
  activeRecorder = null;
  r.discarded = true;
  clearInterval(r.tick);
  r.mr.onstop = null;
  if (r.mr.state === "recording") r.mr.stop();
  r.meter();
}

export function stopRecordingNow() {
  if (activeRecorder && activeRecorder.mr.state === "recording") {
    activeRecorder.mr.stop();
  }
}

export function attachMic(ui: MicUI, onText: (text: string) => void, host: DictationHost) {
  activeBinding = { ui, onText, host };
  syncBoundUI();
  if (phase.kind === "idle") {
    pendingAudio().then((b) => {
      if (b && ui.btn.isConnected && getPhase().kind === "idle") {
        setPhase({ kind: "retry", target: null, reason: "" });
      }
    });
  }
}

export function detachMic(ui: MicUI) {
  if (activeBinding?.ui === ui) activeBinding = null;
  switch (phase.kind) {
    case "acquiring":
      setPhase({ kind: "idle" });
      coolMic();
      return;
    case "recording":
      discardActiveRecorder();
      setPhase({ kind: "idle" });
      coolMic();
      return;
    case "transcribing":
      // Release hardware mic immediately, while keeping the in-flight upload alive to save durably.
      coolMic();
      return;
    case "idle":
    case "retry":
      coolMic();
      return;
    default: {
      const _exhaustive: never = phase;
      return _exhaustive;
    }
  }
}

export function cancelMic(ui: MicUI) {
  switch (phase.kind) {
    case "acquiring":
      setPhase({ kind: "idle" });
      return;
    case "recording":
      discardActiveRecorder();
      setPhase({ kind: "idle" });
      return;
    case "idle":
    case "transcribing":
    case "retry":
      micLook(ui, micLookForTarget(phase, ui.target));
      return;
    default: {
      const _exhaustive: never = phase;
      return _exhaustive;
    }
  }
}

export async function retryMicAudio(ui: MicUI, onText: (text: string) => void, host: DictationHost) {
  if (phase.kind === "acquiring" || phase.kind === "recording" || phase.kind === "transcribing") return;
  activeBinding = { ui, onText, host };
  await transcribe(nextSession++, ui.target, host);
}

export async function discardMicAudio(ui: MicUI, host: DictationHost) {
  await clearAudio();
  if (getPhase().kind === "retry") setPhase({ kind: "idle" });
  else micLook(ui, micLookForTarget(getPhase(), ui.target));
  host.toast("Recording discarded");
}

export async function startMic(ui: MicUI, onText: (text: string) => void, host: DictationHost) {
  activeBinding = { ui, onText, host };
  switch (phase.kind) {
    case "recording":
      stopRecordingNow();
      return;
    case "acquiring":
    case "transcribing":
      return;
    case "idle":
    case "retry":
      break;
    default: {
      const _exhaustive: never = phase;
      return _exhaustive;
    }
  }
  if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") return host.toast("This browser cannot record audio");
  const sessionId = nextSession++;
  setPhase({ kind: "acquiring", sessionId, target: ui.target });
  const ctx = new AudioContext();
  ctx.resume().catch(() => {});
  let stream: MediaStream;
  if (live(warm)) {
    stream = warm!;
  } else {
    try { stream = await navigator.mediaDevices.getUserMedia({ audio: true }); }
    catch {
      ctx.close().catch(() => {});
      const cur = getPhase();
      if (cur.kind === "acquiring" && cur.sessionId === sessionId) setPhase({ kind: "idle" });
      return host.toast("Microphone access was refused");
    }
    warm = stream;
  }
  const afterAcquire = getPhase();
  if (afterAcquire.kind !== "acquiring" || afterAcquire.sessionId !== sessionId || !ui.btn.isConnected) {
    if (!ui.btn.isConnected) coolMic();
    ctx.close().catch(() => {});
    return;
  }
  ctx.resume().catch(() => {});
  ui.timeEl.textContent = "0:00";
  const startedAt = Date.now();
  setPhase({ kind: "recording", sessionId, target: ui.target, startedAt });
  const mr = new MediaRecorder(stream, { audioBitsPerSecond: 24_000 });
  const chunks: Blob[] = [];
  const tick = window.setInterval(() => {
    const s = Math.floor((Date.now() - startedAt) / 1000);
    ui.timeEl.textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
  }, 250);
  mr.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
  mr.onstop = async () => {
    const cur = activeRecorder;
    const wasDiscarded = !cur || cur.sessionId !== sessionId || cur.discarded;
    clearInterval(tick);
    if (cur && cur.sessionId === sessionId) {
      cur.meter();
      activeRecorder = null;
    }
    if (wasDiscarded) return;
    const blob = new Blob(chunks, { type: mr.mimeType || "audio/mp4" });
    void keepAudio(blob);
    await transcribe(sessionId, ui.target, host, blob);
  };
  mr.start(250);
  activeRecorder = { sessionId, mr, stream, meter: meter(ctx, stream, ui.barsHost), tick, discarded: false };
}
