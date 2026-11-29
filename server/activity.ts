import type { Terminal } from "./core.ts";
import { ActivityScreens, interactiveApp } from "../shared/activity.js";

export function screenTarget(t: Terminal) {
  const reported = t.status?.app;
  const foreground = t.foreground?.name;
  return {
    address: t.address, live: t.state === "live",
    revision: JSON.stringify([t.created_ms, t.pid, t.turn, t.status_ms, t.status?.state, reported, foreground]),
    watch: !!(interactiveApp(foreground) ?? interactiveApp(reported)),
  };
}

export const activityScreens = new ActivityScreens();
