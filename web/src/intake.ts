// Lazy-loaded Voice-to-Space Auto-Router UI (minimal Speak sheet and 2-option confirm pill).
import {
  INTAKE_DRAFT_KEY,
  appendDraftText,
  type DictationTarget,
  type MicLookState,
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

type IntakeSheetPhase = { kind: "editing" } | { kind: "routing" };
type IntakeConfirmPhase = { kind: "picking" } | { kind: "submitting" };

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
  icons: { mic: string; spin: string; kbd: string; retry: string };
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
  let micState: MicLookState = "idle";
  let sheetPhase: IntakeSheetPhase = { kind: "editing" };
  let ui: MicUI | null = null;
  const draft = loadIntakeDraft();

  const { el, close, bindKeyboard } = deps.sheet(`<div class="compose intake-sheet">
    <div class="intake-pill-status" id="istatus" hidden></div>
    <textarea id="ita" rows="3" placeholder="Ask or route…" enterkeyhint="send">${deps.esc(draft)}</textarea>
    <div class="recover" id="irecov" hidden></div>
    <div class="intake-err" id="ierr" hidden></div>
    <div class="cfoot">
      <div class="crow intake-row">
        <button class="btn ghost cicon" id="ikbd" type="button" aria-label="Toggle keyboard" aria-pressed="false">${deps.icons.kbd}</button>
        ${deps.canDictate ? `<button class="btn ghost cicon" id="imic" type="button" aria-label="Record">${deps.icons.mic}</button>` : ""}
        <button class="btn ghost intake-act" id="icancel" type="button">Cancel</button>
        <button class="btn intake-act" id="igo" type="button">Send</button>
      </div>
      <div class="microw" id="ims">
        <button class="btn ghost mcancel" id="imcancel" type="button">Cancel</button>
        <button class="btn mstop" id="imstop" type="button" aria-label="Stop recording">
          <span class="mrec"><span class="micdot"></span><span class="mictime" id="imtime">0:00</span><span class="lv" id="imlv">${"<i></i>".repeat(7)}</span><span class="mstat">Stop</span></span>
          <span class="mbusy">${deps.icons.spin}<span>Transcribing…</span></span>
        </button>
      </div>
    </div></div>`, () => {
    if (ui) detachMic(ui);
  }, "compose-sheet");

  const ta = el.querySelector("#ita") as HTMLTextAreaElement;
  const goBtn = el.querySelector("#igo") as HTMLButtonElement;
  const cancelBtn = el.querySelector("#icancel") as HTMLButtonElement;
  const kbdBtn = el.querySelector("#ikbd") as HTMLButtonElement;
  const micBtn = el.querySelector("#imic") as HTMLElement | null;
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
    const routing = sheetPhase.kind === "routing";
    const busy = routing || micState === "rec" || micState === "busy";
    goBtn.disabled = busy || !ta.value.trim();
    goBtn.textContent = routing ? "Sending…" : "Send";
    const pillText = routing
      ? "Routing…"
      : micState === "rec"
        ? "Listening…"
        : micState === "busy"
          ? "Transcribing…"
          : "";
    statusEl.hidden = !pillText;
    statusEl.textContent = pillText;
  };

  async function dispatch(rawText: string) {
    const text = rawText.trim();
    if (!text || sheetPhase.kind !== "editing") return;
    sheetPhase = { kind: "routing" };
    showErr("");
    syncGo();
    try {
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
      void dispatch(ta.value);
    }
  });
  goBtn.onclick = () => { void dispatch(ta.value); };
  cancelBtn.onclick = () => close();

  const onTranscribed = (text: string) => {
    ta.value = appendDraftText(ta.value, text);
    saveIntakeDraft(ta.value);
    syncGo();
    drawRecover();
    void dispatch(ta.value);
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
      cancelBtn: el.querySelector("#imcancel") as HTMLButtonElement,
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
    ui.cancelBtn.onclick = () => { cancelMic(ui!); };
    if (autoRecord && micState === "idle" && typeof navigator.mediaDevices?.getUserMedia === "function" && typeof MediaRecorder !== "undefined") {
      void startMic(ui, onTranscribed, host);
    }
  }
  syncGo();
  drawRecover();
}
