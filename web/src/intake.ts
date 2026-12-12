// Lazy-loaded Voice-to-Space Auto-Router UI (unified with Compose toolbar, images + clipboard paste, zero cancel/repaste clutter).
import {
  INTAKE_DRAFT_KEY,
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
  detachMic,
  discardMicAudio,
  lastTranscribeEnd,
  retryMicAudio,
  startMic,
  stopRecordingNow,
  type MicUI,
} from "./dictation.ts";
import { extractClipboardImages, shrink } from "./shrink.ts";

export type IntakeAlt = {
  action?: "append_existing" | "create_space" | string | null;
  space_id?: string | null;
  space_name?: string | null;
  folder?: string | null;
  lead_terminal?: string | null;
  confidence?: number | null;
  reason?: string | null;
};

export type IntakeReply = {
  status: "routed" | "created" | "planned" | "needs_confirm" | "error";
  action?: string | null;
  space_id?: string | null;
  space_name?: string | null;
  folder?: string | null;
  lead_terminal?: string | null;
  client?: string | null;
  confidence?: number | null;
  reason?: string | null;
  router_source?: string | null;
  alternatives?: IntakeAlt[];
  undo_hint?: string | null;
  error?: string;
};

export type ConfirmChoice =
  | { kind: "existing"; label: string; detail: string; confirmSpace: string }
  | { kind: "create"; label: string; detail: string; folder: string | null };

type IntakeConfirmPhase = { kind: "picking" } | { kind: "submitting" };

type PhotoItem = {
  id: number;
  name: string;
  url: string;
  state: PhotoState;
};

export type IntakeDeps = {
  sheet: (html: string, onClose?: () => void, cls?: string) => {
    el: HTMLElement;
    close: () => void;
    bindKeyboard: (ta: HTMLTextAreaElement, btn: HTMLButtonElement, isDictationBusy: () => boolean) => void;
  };
  post: (action: string, body: unknown) => Promise<any>;
  toast: (text: string) => void;
  go: (path: string) => void;
  esc: (s: unknown) => string;
  icons: { mic: string; spin: string; kbd: string; retry: string; photo: string };
  canDictate: boolean;
  canApp: boolean;
  onRouted?: (res: IntakeReply) => void;
};

export { INTAKE_DRAFT_KEY };

function shortFolder(folder: string | null | undefined): string {
  if (!folder) return "";
  const trimmed = folder.replace(/\/+$/, "");
  return trimmed.split("/").pop() || trimmed;
}

function altToChoice(a: IntakeAlt, idx: number): ConfirmChoice | null {
  const pct = typeof a.confidence === "number" ? `${Math.round(a.confidence * 100)}%` : "";
  const isCreate = a.action === "create_space" || (!a.space_id && !!a.folder);
  if (isCreate) {
    const folderBase = shortFolder(a.folder);
    const label = a.space_name ? `New: ${a.space_name}` : folderBase ? `New in ${folderBase}` : "Create new space";
    const detailParts = [folderBase ? `in ${folderBase}` : "New space", pct].filter(Boolean);
    return { kind: "create", label, detail: detailParts.join(" · "), folder: a.folder ?? null };
  }
  const confirmSpace = a.space_id || a.space_name;
  if (!confirmSpace) return null;
  const label = a.space_name || a.space_id || `Option ${idx + 1}`;
  const detailParts = [a.lead_terminal ?? "", pct].filter(Boolean);
  return { kind: "existing", label, detail: detailParts.join(" · ") || "Existing space", confirmSpace };
}

/** Build up to 2 deduplicated, actionable confirmation choices (existing spaces or new space creation). */
export function buildConfirmChoices(res: IntakeReply): ConfirmChoice[] {
  const raw: IntakeAlt[] = [...(res.alternatives ?? [])];
  if (!raw.length && (res.space_id || res.space_name || res.folder)) {
    raw.push({
      action: res.action,
      space_id: res.space_id,
      space_name: res.space_name,
      folder: res.folder,
      lead_terminal: res.lead_terminal,
      confidence: res.confidence,
      reason: res.reason,
    });
  }
  const out: ConfirmChoice[] = [];
  for (let i = 0; i < raw.length && out.length < 2; i++) {
    const choice = altToChoice(raw[i]!, i);
    if (!choice) continue;
    const dup = out.some((existing) =>
      existing.kind === choice.kind && (
        existing.kind === "existing" && choice.kind === "existing"
          ? existing.confirmSpace === choice.confirmSpace
          : existing.kind === "create" && choice.kind === "create" && existing.folder === choice.folder
      ),
    );
    if (!dup) out.push(choice);
  }
  return out;
}

function loadIntakeDraft(): string {
  try { return sessionStorage.getItem(INTAKE_DRAFT_KEY) ?? ""; } catch { return ""; }
}

function saveIntakeDraft(text: string) {
  try {
    if (text.trim()) sessionStorage.setItem(INTAKE_DRAFT_KEY, text);
    else sessionStorage.removeItem(INTAKE_DRAFT_KEY);
  } catch {}
}

export function clearIntakeOverlay() {
  document.querySelectorAll(".intake-dock, .toast").forEach((e) => e.remove());
}

/** Dispatch a completed routing reply to the subtle row-glow callback without any receipt popup. */
export function notifyIntakeRouted(res: IntakeReply, deps: Pick<IntakeDeps, "onRouted">) {
  clearIntakeOverlay();
  deps.onRouted?.(res);
}

function buildConfirmPayload(text: string, choice: ConfirmChoice): Record<string, unknown> {
  switch (choice.kind) {
    case "existing":
      return { text, execute: true, confirm_space: choice.confirmSpace };
    case "create":
      return {
        text,
        execute: true,
        confirm_space: "new",
        ...(choice.folder ? { folder: choice.folder } : {}),
      };
    default: {
      const _exhaustive: never = choice;
      return _exhaustive;
    }
  }
}

function showIntakeConfirm(text: string, res: IntakeReply, deps: IntakeDeps) {
  clearIntakeOverlay();
  const choices = buildConfirmChoices(res);
  if (!choices.length) {
    deps.toast(res.reason || "Could not match a space");
    return;
  }
  const dock = document.createElement("div");
  dock.className = "intake-dock";
  const preview = text.length > 44 ? `${text.slice(0, 43)}…` : text;
  dock.innerHTML = `<div class="intake-card confirm" role="dialog" aria-label="Confirm space">
    <div class="intake-top">
      <div class="intake-line">Route "${deps.esc(preview)}"</div>
      <button class="intake-x" type="button" data-act="close" aria-label="Dismiss">×</button>
    </div>
    <div class="intake-choices">
      ${choices.map((c, idx) =>
        `<button class="intake-choice" type="button" data-pick="${idx}"><b>${deps.esc(c.label)}</b><span>${deps.esc(c.detail)}</span></button>`,
      ).join("")}
    </div>
  </div>`;
  let phase: IntakeConfirmPhase = { kind: "picking" };
  dock.addEventListener("click", async (e) => {
    if ((e.target as HTMLElement).closest("[data-act='close']")) {
      clearIntakeOverlay();
      return;
    }
    const btn = (e.target as HTMLElement).closest("[data-pick]") as HTMLButtonElement | null;
    if (!btn || phase.kind !== "picking") return;
    const choice = choices[Number(btn.dataset.pick)];
    if (!choice) return;
    phase = { kind: "submitting" };
    dock.querySelectorAll("button").forEach((b) => { (b as HTMLButtonElement).disabled = true; });
    try {
      const next = await deps.post("intake", buildConfirmPayload(text, choice)) as IntakeReply;
      if (next.status === "routed" || next.status === "created" || next.status === "planned") {
        saveIntakeDraft("");
        notifyIntakeRouted(next, deps);
      } else {
        deps.toast(next.error || next.reason || "Could not route");
        clearIntakeOverlay();
      }
    } catch (err) {
      deps.toast((err as Error).message);
      clearIntakeOverlay();
    }
  });
  document.body.append(dock);
}

export function openVoiceIntakeSheet(deps: IntakeDeps, { autoRecord = false }: { autoRecord?: boolean } = {}) {
  clearIntakeOverlay();
  const target: DictationTarget = { kind: "intake" };
  const host = { toast: deps.toast };
  const files: PhotoItem[] = [];
  let nextPhotoId = 1;
  let micState: MicLookState = "idle";
  let sheetPhase: ComposePhase = { kind: "editing" };
  let ui: MicUI | null = null;
  const draft = loadIntakeDraft();

  const { el, close, bindKeyboard } = deps.sheet(`<div class="compose intake-sheet">
    <div class="intake-pill-status" id="istatus" hidden></div>
    <textarea id="ita" rows="3" placeholder="Message" enterkeyhint="send">${deps.esc(draft)}</textarea>
    <div class="thumbs" id="ith"></div>
    <div class="recover" id="irecov" hidden></div>
    <div class="intake-err" id="ierr" hidden></div>
    <div class="cfoot">
      <div class="crow">
        <label class="btn ghost cicon" aria-label="Add photo">${deps.icons.photo}<input id="ifile" type="file" accept="image/*" multiple hidden></label>
        <button class="btn ghost cicon" id="ikbd" type="button" aria-label="Toggle keyboard" aria-pressed="false">${deps.icons.kbd}</button>
        ${deps.canDictate ? `<button class="micbar" id="imic" type="button" aria-label="Dictate">${deps.icons.mic}<span>Dictate</span></button>` : ""}
        <button class="btn csend" id="igo" type="button">Send</button>
      </div>
      <div class="microw" id="ims">
        <button class="btn mstop" id="imstop" type="button" aria-label="Stop recording">
          <span class="mrec"><span class="micdot"></span><span class="mictime" id="imtime">0:00</span><span class="lv" id="imlv">${"<i></i>".repeat(7)}</span><span class="mstat">Stop</span></span>
          <span class="mbusy">${deps.icons.spin}<span>Transcribing…</span></span>
        </button>
      </div>
    </div></div>`, () => {
    if (ui) {
      if (micState === "rec") cancelMic(ui);
      detachMic(ui);
    }
    for (const f of files) URL.revokeObjectURL(f.url);
  }, "compose-sheet");

  const ta = el.querySelector("#ita") as HTMLTextAreaElement;
  const goBtn = el.querySelector("#igo") as HTMLButtonElement;
  const kbdBtn = el.querySelector("#ikbd") as HTMLButtonElement;
  const micBtn = el.querySelector("#imic") as HTMLElement | null;
  const thumbs = el.querySelector("#ith") as HTMLElement;
  const statusEl = el.querySelector("#istatus") as HTMLElement;
  const errEl = el.querySelector("#ierr") as HTMLElement;
  const recovEl = el.querySelector("#irecov") as HTMLElement;

  bindKeyboard(ta, kbdBtn, () => micState === "rec" || micState === "busy");

  const showErr = (msg: string) => {
    errEl.hidden = !msg;
    errEl.textContent = msg;
  };
  const drawRecover = () => {
    const activeMic = micState === "rec" || micState === "busy";
    recovEl.classList.toggle("dim", activeMic);
    if (activeMic) return;
    if (micState === "retry" && ui) {
      recovEl.hidden = false;
      recovEl.innerHTML = `<button class="rchip warn" type="button" data-recov="retry">${deps.icons.retry}<span>Retry audio</span></button><button class="rchip" type="button" data-recov="discard">Discard</button>`;
      return;
    }
    recovEl.hidden = true;
    recovEl.innerHTML = "";
  };
  const syncGo = () => {
    const busy = sheetPhase.kind !== "editing" || micState === "rec" || micState === "busy";
    goBtn.disabled = busy || !canSendCompose(sheetPhase, { kind: "idle" }, target, ta.value, files.length);
    switch (sheetPhase.kind) {
      case "editing": goBtn.textContent = "Send"; break;
      case "uploading": goBtn.textContent = "Uploading…"; break;
      case "sending": goBtn.textContent = "Sending…"; break;
      default: { const _exhaustive: never = sheetPhase; return _exhaustive; }
    }
    const pillText = sheetPhase.kind === "sending"
      ? "Routing…"
      : micState === "rec"
        ? "Listening…"
        : micState === "busy"
          ? "Transcribing…"
          : "";
    statusEl.hidden = !pillText;
    statusEl.textContent = pillText;
  };

  const drawThumbs = () => {
    thumbs.innerHTML = files.map((f) => {
      const cls = f.state.kind === "uploading" ? "up" : f.state.kind === "error" ? "err" : "";
      return `<div class="thumb ${cls}" data-pid="${f.id}">
        <img src="${f.url}" alt="">${f.state.kind === "uploading" ? `<span class="tspin">${deps.icons.spin}</span>` : ""}
        <button class="x" type="button" data-rm="${f.id}" aria-label="Remove">×</button></div>`;
    }).join("");
    syncGo();
  };

  const attachImages = (picked: File[]) => {
    if (!picked.length) return;
    for (const f of picked) {
      const rawName = f.name || `paste-${Date.now()}.png`;
      const name = rawName.replace(/\.(heic|heif)$/i, ".jpg") || "photo.jpg";
      const item: PhotoItem = {
        id: nextPhotoId++,
        name,
        url: URL.createObjectURL(f),
        state: {
          kind: "uploading",
          promise: shrink(f).then((data) => deps.post("intake/photo", { name, data })).then((r) => {
            item.state = { kind: "ready", path: r.path as string };
            drawThumbs();
            return r.path as string;
          }, (err) => {
            item.state = { kind: "error", message: (err as Error).message || "Upload failed" };
            drawThumbs();
            throw err;
          }),
        },
      };
      files.push(item);
    }
    drawThumbs();
  };

  (el.querySelector("#ifile") as HTMLInputElement).onchange = (e) => {
    const input = e.target as HTMLInputElement;
    const picked = Array.from(input.files ?? []);
    input.value = "";
    attachImages(picked);
  };
  thumbs.addEventListener("click", (e) => {
    const rm = ((e.target as HTMLElement).closest("[data-rm]") as HTMLElement | null)?.dataset.rm;
    if (!rm) return;
    const idx = files.findIndex((f) => f.id === Number(rm));
    if (idx < 0) return;
    URL.revokeObjectURL(files[idx]!.url);
    files.splice(idx, 1);
    drawThumbs();
  });
  ta.addEventListener("paste", (e) => {
    const imgs = extractClipboardImages(e.clipboardData);
    if (!imgs.length) return;
    e.preventDefault();
    attachImages(imgs);
  });

  async function dispatch() {
    if (sheetPhase.kind !== "editing" || goBtn.disabled) return;
    const hasPending = files.some((f) => f.state.kind === "uploading");
    sheetPhase = hasPending ? { kind: "uploading" } : { kind: "sending" };
    showErr("");
    syncGo();
    try {
      const paths = files.length
        ? await Promise.all(files.map((f) => {
            switch (f.state.kind) {
              case "ready": return Promise.resolve(f.state.path);
              case "uploading": return f.state.promise;
              case "error": return Promise.reject(new Error(f.state.message));
              default: { const _exhaustive: never = f.state; return _exhaustive; }
            }
          }))
        : [];
      sheetPhase = { kind: "sending" };
      syncGo();
      const text = [ta.value.trim(), ...paths].filter(Boolean).join(" ");
      if (!text) {
        sheetPhase = { kind: "editing" };
        syncGo();
        return;
      }
      const res = await deps.post("intake", { text, execute: true }) as IntakeReply;
      if (res.status === "routed" || res.status === "created" || res.status === "planned") {
        saveIntakeDraft("");
        close();
        notifyIntakeRouted(res, deps);
      } else if (res.status === "needs_confirm") {
        close();
        showIntakeConfirm(text, res, deps);
      } else {
        sheetPhase = { kind: "editing" };
        showErr(res.error || res.reason || "Could not route");
        syncGo();
      }
    } catch (err) {
      sheetPhase = { kind: "editing" };
      showErr((err as Error).message);
      syncGo();
    }
  }

  ta.addEventListener("input", () => {
    saveIntakeDraft(ta.value);
    showErr("");
    syncGo();
  });
  ta.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      void dispatch();
    }
  });
  goBtn.onclick = () => { void dispatch(); };

  const onTranscribed = (text: string) => {
    ta.value = appendDraftText(ta.value, text);
    saveIntakeDraft(ta.value);
    syncGo();
    drawRecover();
    if (!files.length) void dispatch();
  };

  recovEl.addEventListener("click", (e) => {
    const act = ((e.target as HTMLElement).closest("[data-recov]") as HTMLElement | null)?.dataset.recov;
    if (!act || !ui) return;
    if (act === "retry") { void retryMicAudio(ui, onTranscribed, host); return; }
    if (act === "discard") { void discardMicAudio(ui, host); }
  });

  if (micBtn) {
    ui = {
      sheet: el,
      btn: micBtn,
      barsHost: el.querySelector("#imlv") as HTMLElement,
      timeEl: el.querySelector("#imtime") as HTMLElement,
      stopBtn: el.querySelector("#imstop") as HTMLButtonElement,
      target,
      onState(next) {
        micState = next;
        syncGo();
        drawRecover();
      },
    };
    attachMic(ui, onTranscribed, host);
    micBtn.onclick = () => {
      if (Date.now() - lastTranscribeEnd() < 400) return;
      ta.blur();
      void startMic(ui!, onTranscribed, host);
    };
    ui.stopBtn.onclick = () => { stopRecordingNow(); };
    if (autoRecord && micState === "idle" && typeof navigator.mediaDevices?.getUserMedia === "function" && typeof MediaRecorder !== "undefined") {
      void startMic(ui, onTranscribed, host);
    }
  }
  syncGo();
  drawRecover();
}
