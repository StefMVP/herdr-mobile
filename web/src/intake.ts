// Lazy-loaded Voice-to-Space Auto-Router UI.
// Reuses the unified Compose sheet (multi-dictation, image upload/paste, manual Send)
// and owns only intake confirmation and space-routing post-actions.
import { INTAKE_DRAFT_KEY } from "./ui-state.ts";
import {
  openComposeSheet,
  type ComposeIcons,
  type ComposeSheetHandle,
  type ComposeSubmitOutcome,
} from "./compose-sheet.ts";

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

type IntakeReplyOutcome =
  | { kind: "completed"; reply: IntakeReply }
  | { kind: "needs_confirm"; reply: IntakeReply }
  | { kind: "error"; message: string };

export type IntakeDeps = {
  sheet: (html: string, onClose?: () => void, cls?: string) => ComposeSheetHandle;
  post: (action: string, body: unknown) => Promise<unknown>;
  toast: (text: string) => void;
  go: (path: string) => void;
  esc: (s: unknown) => string;
  icons: ComposeIcons;
  canDictate: boolean;
  onRouted?: (res: IntakeReply) => void;
};

export { INTAKE_DRAFT_KEY };

function shortFolder(folder: string | null | undefined): string {
  if (!folder) return "";
  const trimmed = folder.replace(/\/+$/, "");
  return trimmed.split("/").pop() || trimmed;
}

function isIntakeReply(value: unknown): value is IntakeReply {
  if (!value || typeof value !== "object") return false;
  const status = (value as { status?: unknown }).status;
  return (
    status === "routed"
    || status === "created"
    || status === "planned"
    || status === "needs_confirm"
    || status === "error"
  );
}

export function classifyIntakeReply(raw: unknown): IntakeReplyOutcome {
  if (!isIntakeReply(raw)) {
    return { kind: "error", message: "Unexpected routing response" };
  }
  switch (raw.status) {
    case "routed":
    case "created":
    case "planned":
      return { kind: "completed", reply: raw };
    case "needs_confirm":
      return { kind: "needs_confirm", reply: raw };
    case "error":
      return { kind: "error", message: raw.error || raw.reason || "Could not route" };
    default: {
      const _exhaustive: never = raw.status;
      return _exhaustive;
    }
  }
}

function extractPhotoPath(raw: unknown): string {
  if (!raw || typeof raw !== "object") return "";
  const p = (raw as { path?: unknown }).path;
  return typeof p === "string" ? p : "";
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
    const targetEl = e.target instanceof Element ? e.target : null;
    if (targetEl?.closest("[data-act='close']")) {
      clearIntakeOverlay();
      return;
    }
    const btn = targetEl?.closest<HTMLButtonElement>("[data-pick]") ?? null;
    if (!btn || phase.kind !== "picking") return;
    const choice = choices[Number(btn.dataset.pick)];
    if (!choice) return;
    phase = { kind: "submitting" };
    dock.querySelectorAll<HTMLButtonElement>("button").forEach((b) => { b.disabled = true; });
    try {
      const outcome = classifyIntakeReply(await deps.post("intake", buildConfirmPayload(text, choice)));
      switch (outcome.kind) {
        case "completed":
          saveIntakeDraft("");
          notifyIntakeRouted(outcome.reply, deps);
          return;
        case "needs_confirm":
        case "error":
          deps.toast(outcome.kind === "error" ? outcome.message : outcome.reply.reason || "Could not route");
          clearIntakeOverlay();
          return;
        default: {
          const _exhaustive: never = outcome;
          return _exhaustive;
        }
      }
    } catch (err) {
      deps.toast(err instanceof Error ? err.message : "Could not route");
      clearIntakeOverlay();
    }
  });
  document.body.append(dock);
}

export function openVoiceIntakeSheet(deps: IntakeDeps, { autoRecord = false }: { autoRecord?: boolean } = {}) {
  clearIntakeOverlay();
  openComposeSheet({
    sheet: deps.sheet,
    esc: deps.esc,
    toast: deps.toast,
    icons: deps.icons,
    canDictate: deps.canDictate,
    target: { kind: "intake" },
    draft: {
      load: loadIntakeDraft,
      save: saveIntakeDraft,
      clear: () => saveIntakeDraft(""),
    },
    uploadPhoto: async (name, data) => {
      const path = extractPhotoPath(await deps.post("intake/photo", { name, data }));
      if (!path) throw new Error("Upload returned no path");
      return path;
    },
    submit: async (text): Promise<ComposeSubmitOutcome> => {
      const outcome = classifyIntakeReply(await deps.post("intake", { text, execute: true }));
      switch (outcome.kind) {
        case "completed":
          return { kind: "sent", afterClose: () => notifyIntakeRouted(outcome.reply, deps) };
        case "needs_confirm":
          return { kind: "handoff", afterClose: () => showIntakeConfirm(text, outcome.reply, deps) };
        case "error":
          return { kind: "error", message: outcome.message };
        default: {
          const _exhaustive: never = outcome;
          return _exhaustive;
        }
      }
    },
    sendingLabel: "Routing…",
    autoRecord,
  });
}
