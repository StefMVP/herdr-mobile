import { currentSample, interactiveApp, needsScreenConfirmation, threadActivity } from "./activity.js";

export const SCREEN_KEY = "herdr.threadScreens";
const isLive = t => t.state === "live" && t.pid !== null;

export function screenTarget(t) {
  return {
    address: t.address,
    live: isLive(t),
    revision: JSON.stringify([t.created_ms, t.pid, t.turn, t.status_ms, t.status, t.report?.app, t.agent, t.foreground?.name, t.foreground?.pid]),
    watch: [t.foreground?.name, t.report?.app, t.agent, t.program?.key].some(interactiveApp) ||
      (t.status === "blocked" && needsScreenConfirmation(t.report)),
  };
}

export function desktopObservation(t, sample, now) {
  return currentSample(screenTarget(t), sample, now)?.observation ?? null;
}

export function desktopThread(t, shown, screen, listed = shown != null) {
  return threadActivity({
    live: isLive(t), agent: listed || !!(t.program?.agent || t.report?.app || t.agent),
    shown, reported: t.status, report: t.report, records: t.records,
  }, screen);
}
