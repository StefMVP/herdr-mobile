// Lazy-loaded Settings view (keeps the initial entry bundle small and fast to parse).
import { openDiagSheet } from "./diag.ts";
import { muxStats, type MeInfo } from "./mux.ts";
import type { State } from "./model.ts";
import type { SettingsState } from "../../shared/notifications.ts";

export type { SettingsState };

export type SettingsDeps = {
  main: HTMLElement;
  getState: () => State;
  getMe: () => MeInfo;
  settings: () => SettingsState;
  save: (p: Partial<SettingsState>) => void;
  listeners: Set<() => void>;
  meListeners: Set<() => void>;
  esc: (s: unknown) => string;
  toast: (text: string) => void;
  sheet: (html: string) => { el: HTMLElement; close: () => void };
  cachedReportsCount: () => string;
  loadReportsCount: (fresh?: boolean) => Promise<string>;
};

function socketSummary() {
  const st = muxStats();
  const parts: string[] = [st.state];
  if (st.lastRttMs != null) parts.push(`${st.lastRttMs} ms`);
  if (st.reconnects) parts.push(`${st.reconnects} reconnect${st.reconnects === 1 ? "" : "s"}`);
  return parts.join(" · ");
}

export function mountSettingsView(deps: SettingsDeps): () => void {
  const { main, esc, toast } = deps;
  let reportsCount = deps.cachedReportsCount();
  const draw = () => {
    if (!main.isConnected) return;
    const s = deps.settings();
    const S = deps.getState();
    const ME = deps.getMe();
    const seg = (key: string, opts: [string, string][], val: string) =>
      `<div class="seg" data-set="${key}">${opts.map(([v, l]) => `<button data-v="${v}" class="${v === val ? "on" : ""}">${l}</button>`).join("")}</div>`;
    main.innerHTML = `
      <div class="label">Appearance</div><div class="group">
        <div class="set"><span class="grow">Theme</span>${seg("theme", [["dark", "Dark"], ["light", "Light"], ["system", "Auto"]], s.theme)}</div></div>
      <div class="label">Terminal</div><div class="group">
        <div class="set"><span class="grow">View<small>Clean strips CLI footer chrome on phone. Switch anytime in the header.</small></span>${seg("terminalView", [["clean", "Clean"], ["tty", "Raw TTY"]], s.terminalView)}</div>
        <div class="set"><span class="grow">Text size</span><div class="step"><button data-font="-1">−</button><span class="val" style="width:34px;text-align:center">${s.font}</span><button data-font="1">+</button></div></div>
        <div class="set"><span class="grow">Width<small>Fit sets the terminal to the phone width. Desktop keeps the desktop size and scrolls sideways.</small></span>${seg("wide", [["0", "Fit"], ["1", "Desktop"]], s.wide ? "1" : "0")}</div></div>
      <div class="label">Alerts</div><div class="group">
        <div class="set"><span class="grow">Notifications<small>Off disables banners and the home-screen badge.</small></span>${seg("notifications", [["off", "Off"], ["badge", "Badge"], ["all", "All"]], s.notifications)}</div></div>
      <div class="label">Inbox</div><div class="group">
        <div class="set"><span class="grow">Show<small>Leads shows one row for each space. All shows every agent.</small></span>${seg("inbox", [["leads", "Leads"], ["all", "All"]], s.inbox)}</div></div>
      <div class="label">Reports</div><div class="group">
        <div class="set"><span class="grow">Report folders</span><span class="val" id="rc">${esc(reportsCount)}</span></div>
        <button class="act" id="rescan" style="color:var(--accent)">Rescan now</button></div>
      <div class="label">Connection</div><div class="group">
        <div class="set"><span class="grow">Machine</span><span class="val">${esc(S.core ?? ME.core ?? "—")} · ${S.up ? "connected" : "offline"}</span></div>
        <div class="set"><span class="grow">Socket</span><span class="val">${esc(socketSummary())}</span></div>
        <div class="set"><span class="grow">This device</span><span class="val">${esc(ME.device ?? "")}</span></div>
        <div class="set"><span class="grow">Access</span><span class="val">Your Tailscale devices only</span></div>
        <div class="set"><span class="grow">Dictation</span><span class="val">${ME.features.dictate ? "Hex on the server" : "Off (needs hex and ffmpeg)"}</span></div>
        <button class="act" id="diag" style="color:var(--accent)">Connection log</button></div>`;
  };
  draw();
  deps.listeners.add(draw);
  deps.meListeners.add(draw);
  deps.loadReportsCount(false).then((c) => {
    reportsCount = c;
    const el = main.querySelector("#rc");
    if (el) el.textContent = reportsCount;
  }).catch(() => {});
  main.addEventListener("click", async (e) => {
    const t = e.target as HTMLElement;
    const sb = t.closest(".seg button") as HTMLElement | null;
    if (sb) {
      const k = (sb.parentElement as HTMLElement).dataset.set!;
      deps.save(k === "wide" ? { wide: sb.dataset.v === "1" } : ({ [k]: sb.dataset.v } as Partial<SettingsState>));
      return draw();
    }
    const f = t.closest("[data-font]") as HTMLElement | null;
    if (f) { deps.save({ font: Math.max(10, Math.min(18, deps.settings().font + Number(f.dataset.font))) }); return draw(); }
    if (t.closest("#rescan")) {
      toast("Scanning…");
      reportsCount = await deps.loadReportsCount(true);
      toast("Done");
      draw();
    }
    if (t.closest("#diag")) { openDiagSheet(deps.sheet, toast, socketSummary()); }
  });
  return () => { deps.listeners.delete(draw); deps.meListeners.delete(draw); };
}
