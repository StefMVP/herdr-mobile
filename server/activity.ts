import type { Terminal } from "./core.ts";
import { ActivityScreens, interactiveApp, needsScreenConfirmation } from "../shared/activity.js";

export function screenTarget(t: Terminal) {
  const reported = t.status?.app;
  const foreground = t.foreground?.name;
  return {
    address: t.address, live: t.state === "live" && t.pid !== null,
    revision: JSON.stringify([t.created_ms, t.pid, t.turn, t.status_ms, t.status?.state, reported, foreground, t.foreground?.pid]),
    watch: !!(interactiveApp(foreground) ?? interactiveApp(reported)) ||
      (t.status?.state === "blocked" && needsScreenConfirmation(t.status)),
  };
}

export const activityScreens = new ActivityScreens();
