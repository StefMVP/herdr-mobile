export type NotificationMode = "off" | "badge" | "all";
export type TerminalViewMode = "clean" | "tty";

export type SettingsState = {
  theme: "dark" | "light" | "system";
  font: number;
  wide: boolean;
  notifications: NotificationMode;
  inbox: "leads" | "all";
  terminalView: TerminalViewMode;
};

export type AppBadgeAction =
  | { kind: "clear" }
  | { kind: "set"; count: number };

export const DEFAULT_INBOX_REPORTS_LIMIT = 5;
export const MAX_INBOX_REPORTS_LIMIT = 20;

export const DEFAULT_SETTINGS: SettingsState = {
  theme: "dark",
  font: 13,
  wide: false,
  notifications: "all",
  inbox: "leads",
  terminalView: "clean",
};

export function parseNotificationMode(raw: unknown): NotificationMode | null {
  if (typeof raw !== "string") return null;
  const s = raw.trim().toLowerCase();
  return s === "off" || s === "badge" || s === "all" ? s : null;
}

export function parseDefaultNotifications(
  env: Record<string, string | undefined>,
): { mode: NotificationMode; warning: string | null } {
  const raw = env.HM_DEFAULT_NOTIFICATIONS;
  if (raw === undefined || raw.trim() === "") {
    return { mode: "all", warning: null };
  }
  const parsed = parseNotificationMode(raw);
  if (parsed !== null) {
    return { mode: parsed, warning: null };
  }
  return {
    mode: "all",
    warning: `Invalid HM_DEFAULT_NOTIFICATIONS=${JSON.stringify(raw)}; expected "off", "badge", or "all". Falling back to "all".`,
  };
}

export function parseTerminalViewMode(raw: unknown): TerminalViewMode | null {
  if (typeof raw !== "string") return null;
  const s = raw.trim().toLowerCase();
  return s === "clean" || s === "tty" ? s : null;
}

export function parseDefaultTerminalView(
  env: Record<string, string | undefined>,
): { mode: TerminalViewMode; warning: string | null } {
  const raw = env.HM_DEFAULT_TERMINAL_VIEW;
  if (raw === undefined || raw.trim() === "") {
    return { mode: "clean", warning: null };
  }
  const parsed = parseTerminalViewMode(raw);
  if (parsed !== null) {
    return { mode: parsed, warning: null };
  }
  return {
    mode: "clean",
    warning: `Invalid HM_DEFAULT_TERMINAL_VIEW=${JSON.stringify(raw)}; expected "clean" or "tty". Falling back to "clean".`,
  };
}

export function parseInboxReportsLimit(
  env: Record<string, string | undefined>,
): { limit: number; warning: string | null } {
  const raw = env.HM_INBOX_REPORTS_LIMIT;
  if (raw === undefined || raw.trim() === "") {
    return { limit: DEFAULT_INBOX_REPORTS_LIMIT, warning: null };
  }
  const trimmed = raw.trim();
  if (!/^-?\d+$/.test(trimmed)) {
    return {
      limit: DEFAULT_INBOX_REPORTS_LIMIT,
      warning: `Invalid HM_INBOX_REPORTS_LIMIT=${JSON.stringify(raw)}; expected an integer 0..${MAX_INBOX_REPORTS_LIMIT}. Falling back to ${DEFAULT_INBOX_REPORTS_LIMIT}.`,
    };
  }
  const n = Number(trimmed);
  const clamped = Math.max(0, Math.min(MAX_INBOX_REPORTS_LIMIT, n));
  return { limit: clamped, warning: null };
}

export function shouldShowBanner(mode: NotificationMode): boolean {
  switch (mode) {
    case "all":
      return true;
    case "badge":
    case "off":
      return false;
    default: {
      const _exhaustive: never = mode;
      return _exhaustive;
    }
  }
}

export function appBadgeAction(mode: NotificationMode, unreadCount: number): AppBadgeAction {
  const count = Number.isFinite(unreadCount) && unreadCount > 0 ? Math.floor(unreadCount) : 0;
  switch (mode) {
    case "off":
      return { kind: "clear" };
    case "badge":
    case "all":
      return count > 0 ? { kind: "set", count } : { kind: "clear" };
    default: {
      const _exhaustive: never = mode;
      return _exhaustive;
    }
  }
}

export function resolveSettings(
  storedRaw: unknown,
  serverDefault: NotificationMode,
  serverDefaultTerminalView: TerminalViewMode = "clean",
): { settings: SettingsState; hasExplicitNotifications: boolean; hasExplicitTerminalView: boolean } {
  let v: unknown = storedRaw;
  if (typeof v === "string") { try { v = JSON.parse(v); } catch { v = 0; } }
  const o: Record<string, unknown> = v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  const d = DEFAULT_SETTINGS;
  const explicit = parseNotificationMode(o.notifications);
  const hasBanners = typeof o.banners === "boolean";
  const explicitView = parseTerminalViewMode(o.terminalView);
  return {
    settings: {
      theme: o.theme === "dark" || o.theme === "light" || o.theme === "system" ? o.theme : d.theme,
      font: typeof o.font === "number" && Number.isFinite(o.font) ? o.font : d.font,
      wide: typeof o.wide === "boolean" ? o.wide : d.wide,
      inbox: o.inbox === "leads" || o.inbox === "all" ? o.inbox : d.inbox,
      notifications: explicit ?? (hasBanners ? (o.banners ? "all" : "off") : serverDefault),
      terminalView: explicitView ?? serverDefaultTerminalView,
    },
    hasExplicitNotifications: explicit !== null || hasBanners,
    hasExplicitTerminalView: explicitView !== null,
  };
}
