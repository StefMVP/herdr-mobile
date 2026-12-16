// Lazy-loaded Voice-to-Space Auto-Router UI.
// Reuses the unified Compose sheet (multi-dictation, image upload/paste, manual Send)
// and owns only intake submission and space-routing post-actions.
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
  document.querySelectorAll(".toast").forEach((e) => e.remove());
}

/** Dispatch a completed routing reply to the subtle row-glow callback without any receipt popup. */
export function notifyIntakeRouted(res: IntakeReply, deps: Pick<IntakeDeps, "onRouted">) {
  clearIntakeOverlay();
  deps.onRouted?.(res);
}

/** Submit Quick Dispatch text, auto-resolving any legacy `needs_confirm` once via `confirm_space: "new"`. */
export async function submitIntakeText(
  text: string,
  deps: Pick<IntakeDeps, "post" | "onRouted">,
): Promise<ComposeSubmitOutcome> {
  let outcome = classifyIntakeReply(await deps.post("intake", { text, execute: true }));
  if (outcome.kind === "needs_confirm") {
    outcome = classifyIntakeReply(await deps.post("intake", { text, execute: true, confirm_space: "new" }));
  }
  switch (outcome.kind) {
    case "completed":
      return { kind: "sent", afterClose: () => notifyIntakeRouted(outcome.reply, deps) };
    case "needs_confirm":
      return { kind: "error", message: outcome.reply.reason || "Could not route" };
    case "error":
      return { kind: "error", message: outcome.message };
    default: {
      const _exhaustive: never = outcome;
      return _exhaustive;
    }
  }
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
    submit: (text) => submitIntakeText(text, deps),
    sendingLabel: "Routing…",
    autoRecord,
  });
}
