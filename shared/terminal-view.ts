// Tiny zero-dependency terminal view mode resolver (safe for the entry bundle).
import type { TerminalViewMode } from "./notifications.ts";

export type AgentAdapterId = "codex" | "claude-code" | "antigravity" | "opencode";

export type ResolvedTerminalView =
  | { kind: "clean"; adapter: AgentAdapterId }
  | { kind: "tty"; reason: "user_setting" | "session_override" | "non_agent" };

export function detectAgentAdapter(app: string | null): AgentAdapterId | null {
  if (!app || !app.trim()) return null;
  if (/codex/i.test(app)) return "codex";
  if (/claude/i.test(app)) return "claude-code";
  if (/antigravity|agy/i.test(app)) return "antigravity";
  if (/opencode/i.test(app)) return "opencode";
  return null;
}

/** Resolve whether a terminal opens in Clean Reader or Raw TTY. Plain shells always resolve to TTY. */
export function resolveTerminalView(
  app: string | null,
  setting: TerminalViewMode,
  override: TerminalViewMode | null,
): ResolvedTerminalView {
  const adapter = detectAgentAdapter(app);
  if (!adapter) {
    return { kind: "tty", reason: "non_agent" };
  }
  if (override !== null) {
    switch (override) {
      case "clean":
        return { kind: "clean", adapter };
      case "tty":
        return { kind: "tty", reason: "session_override" };
      default: {
        const _exhaustive: never = override;
        return _exhaustive;
      }
    }
  }
  switch (setting) {
    case "clean":
      return { kind: "clean", adapter };
    case "tty":
      return { kind: "tty", reason: "user_setting" };
    default: {
      const _exhaustive: never = setting;
      return _exhaustive;
    }
  }
}
