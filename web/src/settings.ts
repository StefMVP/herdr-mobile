// Lazy-loaded Settings view: mounts interactive controls once and patches values in-place
// so background WebSocket state ticks never replace buttons mid-tap on iOS.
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

function segHtml(key: string, opts: readonly (readonly [string, string])[]): string {
  return `<div class="seg" data-set="${key}">${opts.map(([v, l]) => `<button type="button" data-v="${v}" aria-pressed="false">${l}</button>`).join("")}</div>`;
}

export function mountSettingsView(deps: SettingsDeps): () => void {
  const { main, toast } = deps;
  let reportsCount = deps.cachedReportsCount();
  let rescanning = false;

  // Mount static interactive DOM once; subsequent updates only toggle classes and text nodes.
  main.innerHTML = `
    <div class="label">Appearance</div><div class="group">
      <div class="set"><span class="grow">Theme</span>${segHtml("theme", [["dark", "Dark"], ["light", "Light"], ["system", "Auto"]])}</div></div>
    <div class="label">Terminal</div><div class="group">
      <div class="set"><span class="grow">View<small>Clean strips CLI footer chrome on phone. Switch anytime in the header.</small></span>${segHtml("terminalView", [["clean", "Clean"], ["tty", "Raw TTY"]])}</div>
      <div class="set"><span class="grow">Text size</span><div class="step"><button type="button" data-font="-1" aria-label="Decrease text size">−</button><span class="val" id="set-font-val" style="width:34px;text-align:center"></span><button type="button" data-font="1" aria-label="Increase text size">+</button></div></div>
      <div class="set"><span class="grow">Width<small>Fit sets the terminal to the phone width. Desktop keeps the desktop size and scrolls sideways.</small></span>${segHtml("wide", [["0", "Fit"], ["1", "Desktop"]])}</div></div>
    <div class="label">Alerts</div><div class="group">
      <div class="set"><span class="grow">Notifications<small>Off disables banners and the home-screen badge.</small></span>${segHtml("notifications", [["off", "Off"], ["badge", "Badge"], ["all", "All"]])}</div></div>
    <div class="label">Inbox</div><div class="group">
      <div class="set"><span class="grow">Show<small>Leads shows one row for each space. All shows every agent.</small></span>${segHtml("inbox", [["leads", "Leads"], ["all", "All"]])}</div></div>
    <div class="label">Reports</div><div class="group">
      <div class="set"><span class="grow">Report folders</span><span class="val" id="rc"></span></div>
      <button type="button" class="act" id="rescan" style="color:var(--accent)">Rescan now</button></div>
    <div class="label">Connection</div><div class="group">
      <div class="set"><span class="grow">Machine</span><span class="val" id="set-machine"></span></div>
      <div class="set"><span class="grow">Socket</span><span class="val" id="set-socket"></span></div>
      <div class="set"><span class="grow">This device</span><span class="val" id="set-device"></span></div>
      <div class="set"><span class="grow">Access</span><span class="val">Your Tailscale devices only</span></div>
      <div class="set"><span class="grow">Dictation</span><span class="val" id="set-dictate"></span></div>
      <button type="button" class="act" id="diag" style="color:var(--accent)">Connection log</button></div>`;

  const setText = (id: string, value: string) => {
    const el = main.querySelector<HTMLElement>(`#${id}`);
    if (el && el.textContent !== value) el.textContent = value;
  };

  const syncControls = () => {
    if (!main.isConnected) return;
    const s = deps.settings();
    const values: Record<string, string> = {
      theme: s.theme,
      terminalView: s.terminalView,
      wide: s.wide ? "1" : "0",
      notifications: s.notifications,
      inbox: s.inbox,
    };
    for (const [key, activeVal] of Object.entries(values)) {
      const seg = main.querySelector<HTMLElement>(`.seg[data-set="${key}"]`);
      if (!seg) continue;
      seg.querySelectorAll<HTMLButtonElement>("button[data-v]").forEach((btn) => {
        const on = btn.dataset.v === activeVal;
        btn.classList.toggle("on", on);
        btn.setAttribute("aria-pressed", String(on));
      });
    }
    setText("set-font-val", String(s.font));
    setText("rc", reportsCount);
  };

  const syncStatus = () => {
    if (!main.isConnected) return;
    const S = deps.getState();
    const ME = deps.getMe();
    setText("set-machine", `${S.core ?? ME.core ?? "—"} · ${S.up ? "connected" : "offline"}`);
    setText("set-socket", socketSummary());
    setText("set-device", ME.device ?? "");
    setText("set-dictate", ME.features.dictate ? "Hex on the server" : "Off (needs hex and ffmpeg)");
    syncControls();
  };

  syncStatus();
  deps.listeners.add(syncStatus);
  deps.meListeners.add(syncStatus);

  deps.loadReportsCount(false).then((c) => {
    reportsCount = c;
    setText("rc", reportsCount);
  }).catch(() => {});

  const onClick = async (e: Event) => {
    const t = e.target as HTMLElement;
    const sb = t.closest(".seg button") as HTMLButtonElement | null;
    if (sb) {
      const k = (sb.parentElement as HTMLElement).dataset.set;
      if (!k || sb.dataset.v == null) return;
      deps.save(k === "wide" ? { wide: sb.dataset.v === "1" } : ({ [k]: sb.dataset.v } as Partial<SettingsState>));
      syncControls();
      return;
    }
    const f = t.closest("[data-font]") as HTMLButtonElement | null;
    if (f) {
      deps.save({ font: Math.max(10, Math.min(18, deps.settings().font + Number(f.dataset.font))) });
      syncControls();
      return;
    }
    if (t.closest("#rescan") && !rescanning) {
      rescanning = true;
      toast("Scanning…");
      try {
        reportsCount = await deps.loadReportsCount(true);
        toast("Done");
        setText("rc", reportsCount);
      } finally {
        rescanning = false;
      }
      return;
    }
    if (t.closest("#diag")) {
      openDiagSheet(deps.sheet, toast, socketSummary());
    }
  };

  main.addEventListener("click", onClick);
  return () => {
    main.removeEventListener("click", onClick);
    deps.listeners.delete(syncStatus);
    deps.meListeners.delete(syncStatus);
  };
}
