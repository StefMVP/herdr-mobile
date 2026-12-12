import { describe, expect, test } from "bun:test";
import {
  DEFAULT_SETTINGS,
  appBadgeAction,
  parseDefaultNotifications,
  parseNotificationMode,
  resolveSettings,
  shouldShowBanner,
  type NotificationMode,
} from "../shared/notifications.ts";

describe("parseNotificationMode", () => {
  test("accepts canonical, uppercase, and whitespace-padded values", () => {
    expect(parseNotificationMode("off")).toBe("off");
    expect(parseNotificationMode("badge")).toBe("badge");
    expect(parseNotificationMode("all")).toBe("all");
    expect(parseNotificationMode("  OFF  ")).toBe("off");
    expect(parseNotificationMode("Badge\n")).toBe("badge");
    expect(parseNotificationMode("\tALL")).toBe("all");
  });

  test("rejects invalid and non-string values", () => {
    expect(parseNotificationMode("")).toBeNull();
    expect(parseNotificationMode("   ")).toBeNull();
    expect(parseNotificationMode("quiet")).toBeNull();
    expect(parseNotificationMode("none")).toBeNull();
    expect(parseNotificationMode(null)).toBeNull();
    expect(parseNotificationMode(undefined)).toBeNull();
    expect(parseNotificationMode(false)).toBeNull();
    expect(parseNotificationMode(0)).toBeNull();
  });
});

describe("parseDefaultNotifications", () => {
  test("defaults to all without warning when unset or blank", () => {
    expect(parseDefaultNotifications({})).toEqual({ mode: "all", warning: null });
    expect(parseDefaultNotifications({ HM_DEFAULT_NOTIFICATIONS: undefined })).toEqual({ mode: "all", warning: null });
    expect(parseDefaultNotifications({ HM_DEFAULT_NOTIFICATIONS: "   " })).toEqual({ mode: "all", warning: null });
  });

  test("parses valid env values without warning", () => {
    expect(parseDefaultNotifications({ HM_DEFAULT_NOTIFICATIONS: "off" })).toEqual({ mode: "off", warning: null });
    expect(parseDefaultNotifications({ HM_DEFAULT_NOTIFICATIONS: "badge" })).toEqual({ mode: "badge", warning: null });
    expect(parseDefaultNotifications({ HM_DEFAULT_NOTIFICATIONS: "  OFF " })).toEqual({ mode: "off", warning: null });
  });

  test("warns and falls back to all on invalid env values", () => {
    const res = parseDefaultNotifications({ HM_DEFAULT_NOTIFICATIONS: "silent" });
    expect(res.mode).toBe("all");
    expect(res.warning).toContain("HM_DEFAULT_NOTIFICATIONS");
    expect(res.warning).toContain("silent");
  });
});

describe("shouldShowBanner", () => {
  test("allows banners only in all mode", () => {
    const cases: [NotificationMode, boolean][] = [
      ["off", false],
      ["badge", false],
      ["all", true],
    ];
    for (const [mode, expected] of cases) {
      expect(shouldShowBanner(mode)).toBe(expected);
    }
  });
});

describe("appBadgeAction", () => {
  test("always clears badge in off mode regardless of unread count", () => {
    expect(appBadgeAction("off", 0)).toEqual({ kind: "clear" });
    expect(appBadgeAction("off", 1)).toEqual({ kind: "clear" });
    expect(appBadgeAction("off", 42)).toEqual({ kind: "clear" });
  });

  test("sets badge for positive counts and clears for zero/negative in badge and all modes", () => {
    for (const mode of ["badge", "all"] as const) {
      expect(appBadgeAction(mode, 0)).toEqual({ kind: "clear" });
      expect(appBadgeAction(mode, -3)).toEqual({ kind: "clear" });
      expect(appBadgeAction(mode, 1)).toEqual({ kind: "set", count: 1 });
      expect(appBadgeAction(mode, 7)).toEqual({ kind: "set", count: 7 });
    }
  });
});

describe("resolveSettings", () => {
  test("uses server default when storage is empty or malformed", () => {
    expect(resolveSettings(null, "off")).toEqual({
      settings: { ...DEFAULT_SETTINGS, notifications: "off" },
      hasExplicitNotifications: false,
      hasExplicitTerminalView: false,
    });
    expect(resolveSettings("{not-json", "off")).toEqual({
      settings: { ...DEFAULT_SETTINGS, notifications: "off" },
      hasExplicitNotifications: false,
      hasExplicitTerminalView: false,
    });
    expect(resolveSettings(JSON.stringify({ theme: "light" }), "badge", "tty")).toEqual({
      settings: { ...DEFAULT_SETTINGS, theme: "light", notifications: "badge", terminalView: "tty" },
      hasExplicitNotifications: false,
      hasExplicitTerminalView: false,
    });
  });

  test("migrates legacy banners boolean only when notifications is absent", () => {
    expect(resolveSettings(JSON.stringify({ banners: false }), "all")).toEqual({
      settings: { ...DEFAULT_SETTINGS, notifications: "off" },
      hasExplicitNotifications: true,
      hasExplicitTerminalView: false,
    });
    expect(resolveSettings(JSON.stringify({ banners: true }), "off")).toEqual({
      settings: { ...DEFAULT_SETTINGS, notifications: "all" },
      hasExplicitNotifications: true,
      hasExplicitTerminalView: false,
    });
  });

  test("explicit local notifications and terminalView overrides win over server defaults", () => {
    expect(resolveSettings(JSON.stringify({ notifications: "badge", banners: false, terminalView: "tty" }), "off", "clean")).toEqual({
      settings: { ...DEFAULT_SETTINGS, notifications: "badge", terminalView: "tty" },
      hasExplicitNotifications: true,
      hasExplicitTerminalView: true,
    });
    expect(resolveSettings(JSON.stringify({ notifications: "all", terminalView: "clean" }), "off", "tty")).toEqual({
      settings: { ...DEFAULT_SETTINGS, notifications: "all", terminalView: "clean" },
      hasExplicitNotifications: true,
      hasExplicitTerminalView: true,
    });
  });
});

describe("HM_DEFAULT_NOTIFICATIONS integration", () => {
  test("server env off flows cleanly into client settings, banners, and badge action", () => {
    const parsed = parseDefaultNotifications({ HM_DEFAULT_NOTIFICATIONS: "off" });
    expect(parsed).toEqual({ mode: "off", warning: null });
    const resolved = resolveSettings(null, parsed.mode);
    expect(resolved.hasExplicitNotifications).toBe(false);
    expect(resolved.settings.notifications).toBe("off");
    expect(shouldShowBanner(resolved.settings.notifications)).toBe(false);
    expect(appBadgeAction(resolved.settings.notifications, 5)).toEqual({ kind: "clear" });
  });
});
