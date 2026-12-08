// Lazy-loaded Voice-to-Space Auto-Router UI (sheet, receipt toast, and 2-option confirm pill).

export type IntakeAlt = {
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

export type IntakeMicUI = {
  sheet: HTMLElement;
  btn: HTMLElement;
  barsHost: HTMLElement;
  timeEl: HTMLElement;
  stopBtn: HTMLButtonElement;
  cancelBtn: HTMLButtonElement;
  onState?: (state: "idle" | "rec" | "busy" | "retry") => void;
};

export type IntakeDeps = {
  sheet: (html: string, onClose?: () => void, cls?: string) => { el: HTMLElement; close: () => void };
  post: (action: string, body: unknown) => Promise<any>;
  toast: (text: string) => void;
  go: (path: string) => void;
  esc: (s: unknown) => string;
  icons: { mic: string; spin: string };
  canDictate: boolean;
  canApp: boolean;
  startMic: (ui: IntakeMicUI, onText: (text: string) => void) => Promise<void> | void;
  stopRecording: () => void;
  cancelRecording: (ui: IntakeMicUI) => void;
  stopAllMic: () => void;
  lastTranscribeEnd: () => number;
};

let intakeReceiptTimer = 0;

export function clearIntakeOverlay() {
  clearTimeout(intakeReceiptTimer);
  intakeReceiptTimer = 0;
  document.querySelectorAll(".intake-dock, .toast").forEach((e) => e.remove());
}

function intakeOpenTarget(res: IntakeReply): string | null {
  if (res.lead_terminal) return `/t/${encodeURIComponent(res.lead_terminal)}`;
  if (res.space_id) return `/spaces/${encodeURIComponent(res.space_id)}`;
  return null;
}

function formatIntakeReceipt(res: IntakeReply): string {
  const name = res.space_name || res.space_id || "space";
  if (res.status === "created") return `Created space "${name}"`;
  if (res.status === "planned") return `Planned → ${name}`;
  return `Routed → ${name}${res.lead_terminal ? ` (${res.lead_terminal})` : ""}`;
}

function showIntakeReceipt(res: IntakeReply, deps: IntakeDeps) {
  clearIntakeOverlay();
  const dock = document.createElement("div");
  dock.className = "intake-dock";
  const target = intakeOpenTarget(res);
  const canUndo = res.status === "created" && !!res.space_id && deps.canApp;
  dock.innerHTML = `<div class="intake-card" role="status" aria-live="polite">
    <div class="intake-line">${deps.esc(formatIntakeReceipt(res))}</div>
    <div class="intake-acts">
      ${target ? `<button class="intake-pill primary" type="button" data-act="open">Open</button>` : ""}
      ${canUndo ? `<button class="intake-pill" type="button" data-act="undo">Undo</button>` : `<button class="intake-pill" type="button" data-act="close">Close</button>`}
    </div>
  </div>`;
  dock.addEventListener("click", async (e) => {
    const act = ((e.target as HTMLElement).closest("[data-act]") as HTMLElement | null)?.dataset.act;
    if (!act) return;
    if (act === "open" && target) {
      clearIntakeOverlay();
      deps.go(target);
      return;
    }
    if (act === "undo" && res.space_id) {
      clearIntakeOverlay();
      try {
        await deps.post("space/close", { id: res.space_id });
        deps.toast(`Closed ${res.space_name ?? "space"}`);
      } catch (err) {
        deps.toast(`Could not undo: ${(err as Error).message}`);
      }
      return;
    }
    if (act === "close") clearIntakeOverlay();
  });
  document.body.append(dock);
  intakeReceiptTimer = window.setTimeout(clearIntakeOverlay, 9000);
}

function showIntakeConfirm(text: string, res: IntakeReply, deps: IntakeDeps) {
  clearIntakeOverlay();
  const alts = (res.alternatives ?? []).slice(0, 2);
  if (!alts.length) {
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
      ${alts.map((a, idx) => {
        const label = a.space_name || a.space_id || a.folder || `Option ${idx + 1}`;
        const pct = typeof a.confidence === "number" ? ` · ${Math.round(a.confidence * 100)}%` : "";
        return `<button class="intake-choice" type="button" data-pick="${idx}"><b>${deps.esc(label)}</b><span>${deps.esc(a.lead_terminal ? `${a.lead_terminal}${pct}` : pct.slice(3) || "Select")}</span></button>`;
      }).join("")}
    </div>
  </div>`;
  let busy = false;
  dock.addEventListener("click", async (e) => {
    if ((e.target as HTMLElement).closest("[data-act='close']")) {
      clearIntakeOverlay();
      return;
    }
    const btn = (e.target as HTMLElement).closest("[data-pick]") as HTMLButtonElement | null;
    if (!btn || busy) return;
    const alt = alts[Number(btn.dataset.pick)];
    const confirmSpace = alt?.space_id || alt?.space_name;
    if (!confirmSpace) return;
    busy = true;
    dock.querySelectorAll("button").forEach((b) => { (b as HTMLButtonElement).disabled = true; });
    try {
      const next = await deps.post("intake", { text, execute: true, confirm_space: confirmSpace, client: "herdr-mobile" }) as IntakeReply;
      if (next.status === "routed" || next.status === "created" || next.status === "planned") showIntakeReceipt(next, deps);
      else deps.toast(next.error || next.reason || "Could not route");
    } catch (err) {
      deps.toast((err as Error).message);
      clearIntakeOverlay();
    }
  });
  document.body.append(dock);
}

export function openVoiceIntakeSheet(deps: IntakeDeps, { autoRecord = false }: { autoRecord?: boolean } = {}) {
  clearIntakeOverlay();
  let micState: "idle" | "rec" | "busy" | "retry" = "idle";
  let routing = false;
  const { el, close } = deps.sheet(`<div class="compose intake-sheet">
    <div class="intake-head"><h2>Voice dispatch</h2><span class="intake-hint" id="istatus">Speak or type to route</span></div>
    <textarea id="ita" placeholder="Example: check checkout test failures in storefront" enterkeyhint="send"></textarea>
    <div class="intake-err" id="ierr" hidden></div>
    <div class="cfoot">
      <div class="crow intake-row">
        ${deps.canDictate ? `<button class="btn ghost intake-act" id="imic" type="button" aria-label="Record">${deps.icons.mic}<span>Record</span></button>` : ""}
        <button class="btn intake-act" id="igo" type="button">Route</button>
      </div>
      <div class="microw" id="ims">
        <button class="btn ghost mcancel" id="imcancel" type="button">Cancel</button>
        <button class="btn mstop" id="imstop" type="button" aria-label="Stop recording">
          <span class="mrec"><span class="micdot"></span><span class="mictime" id="imtime">0:00</span><span class="lv" id="imlv">${"<i></i>".repeat(7)}</span><span class="mstat">Stop</span></span>
          <span class="mbusy">${deps.icons.spin}<span>Transcribing…</span></span>
        </button>
      </div>
    </div></div>`, () => {
    deps.stopAllMic();
  }, "compose-sheet");

  const ta = el.querySelector("#ita") as HTMLTextAreaElement;
  const goBtn = el.querySelector("#igo") as HTMLButtonElement;
  const micBtn = el.querySelector("#imic") as HTMLElement | null;
  const statusEl = el.querySelector("#istatus") as HTMLElement;
  const errEl = el.querySelector("#ierr") as HTMLElement;

  const showErr = (msg: string) => {
    errEl.hidden = !msg;
    errEl.textContent = msg;
  };
  const syncGo = () => {
    const busy = routing || micState === "rec" || micState === "busy";
    goBtn.disabled = busy || !ta.value.trim();
    goBtn.textContent = routing ? "Routing…" : "Route";
  };

  async function dispatch(rawText: string) {
    const text = rawText.trim();
    if (!text || routing) return;
    routing = true;
    showErr("");
    statusEl.textContent = "Routing…";
    syncGo();
    try {
      const res = await deps.post("intake", { text, execute: true, client: "herdr-mobile" }) as IntakeReply;
      close();
      if (res.status === "needs_confirm") showIntakeConfirm(text, res, deps);
      else if (res.status === "routed" || res.status === "created" || res.status === "planned") showIntakeReceipt(res, deps);
      else deps.toast(res.error || res.reason || "Could not route");
    } catch (err) {
      routing = false;
      statusEl.textContent = "Speak or type to route";
      showErr((err as Error).message);
      syncGo();
    }
  }

  ta.addEventListener("input", () => { showErr(""); syncGo(); });
  ta.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      void dispatch(ta.value);
    }
  });
  goBtn.onclick = () => { void dispatch(ta.value); };

  if (micBtn) {
    const ui: IntakeMicUI = {
      sheet: el,
      btn: micBtn,
      barsHost: el.querySelector("#imlv") as HTMLElement,
      timeEl: el.querySelector("#imtime") as HTMLElement,
      stopBtn: el.querySelector("#imstop") as HTMLButtonElement,
      cancelBtn: el.querySelector("#imcancel") as HTMLButtonElement,
      onState(next) {
        micState = next;
        statusEl.textContent = next === "rec" ? "Listening…" : next === "busy" ? "Transcribing…" : "Speak or type to route";
        syncGo();
      },
    };
    const onTranscribed = (text: string) => {
      ta.value = [ta.value.trim(), text].filter(Boolean).join(" ");
      syncGo();
      void dispatch(ta.value);
    };
    micBtn.onclick = () => {
      if (Date.now() - deps.lastTranscribeEnd() < 400) return;
      ta.blur();
      void deps.startMic(ui, onTranscribed);
    };
    ui.stopBtn.onclick = () => { deps.stopRecording(); };
    ui.cancelBtn.onclick = () => { deps.cancelRecording(ui); };
    if (autoRecord && typeof navigator.mediaDevices?.getUserMedia === "function" && typeof MediaRecorder !== "undefined") {
      void deps.startMic(ui, onTranscribed);
    }
  }
  syncGo();
}
