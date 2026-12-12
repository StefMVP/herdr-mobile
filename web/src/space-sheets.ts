// Lazy-loaded New Space + Rename Space sheets (keeps entry app.js lean and fast to parse).
import { AGENTS, matchFolders, type FolderList, type State } from "./model.ts";
import type { MeInfo } from "./mux.ts";

export type SpaceSheetsDeps = {
  getMe: () => MeInfo;
  getState: () => State;
  sheet: (html: string, onClose?: () => void, cls?: string) => { el: HTMLElement; close: () => void };
  post: (action: string, body: unknown) => Promise<any>;
  toast: (text: string) => void;
  go: (path: string, replace?: boolean) => void;
  esc: (s: unknown) => string;
  home: (p: string) => string;
  searchIcon: string;
  persistState: (s: State) => void;
  listeners: Set<() => void>;
};

let foldersCache: FolderList | null = (() => {
  try {
    const raw = localStorage.getItem("hm.folders");
    return raw ? (JSON.parse(raw) as FolderList) : null;
  } catch {
    return null;
  }
})();

export function openNewSpaceSheet(deps: SpaceSheetsDeps) {
  const { getMe, sheet, post, toast, go, esc, home, searchIcon } = deps;
  const ME = getMe();
  if (!ME.features.app) return toast("New space needs the Herdr app on the server.");
  const { el, close } = sheet(`<div class="picker">
    <div class="picker-top">
      <h2>New space</h2>
      <label class="search">${searchIcon}<input id="fq" type="search" aria-label="Search folders" placeholder="Search folders or path" autocomplete="off" enterkeyhint="go"></label>
    </div>
    <div class="label" id="folder-label">Recent</div>
    <div id="fl" class="group scroll"><div class="empty">Loading…</div></div>
    <div class="picker-foot" id="pfoot" hidden>
      <button class="btn wide" id="fnext" type="button" data-f=""></button>
    </div>
  </div>`, undefined, "compose-sheet picker-sheet");

  const foot = el.querySelector("#pfoot") as HTMLElement;
  const next = el.querySelector("#fnext") as HTMLButtonElement;
  const results = el.querySelector("#fl") as HTMLElement;
  const labelEl = el.querySelector("#folder-label") as HTMLElement;
  let list: FolderList | null = foldersCache;
  let lastFoldersJson = list ? JSON.stringify(list) : "";

  const draw = (q: string) => {
    const typedPath = q === "~" || q.startsWith("~/") || q.startsWith("/");
    const hits = list ? matchFolders(list, q) : [];
    const shown = q ? hits.slice(0, 12) : hits.slice(0, 3);
    const customTarget = typedPath ? q : (q && shown.length === 0 ? q : "");
    foot.hidden = !customTarget;
    next.dataset.f = customTarget;
    next.textContent = customTarget ? `Open ${home(customTarget)}` : "";
    if (!list) return;
    labelEl.textContent = q ? "Matches" : "Recent";
    results.innerHTML = shown.map((f) => `<button type="button" class="act" data-f="${esc(f.path)}"><span class="grow">${esc(f.name)}<small>${esc(home(f.path))}</small></span></button>`).join("")
      || `<div class="empty">${q ? "No matching folders." : "No recent folders."}</div>`;
  };

  const fq = el.querySelector("#fq") as HTMLInputElement;
  if (list) draw("");
  fetch("/api/folders").then((r) => {
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return r.json();
  }).then((l: FolderList) => {
    const nextJson = JSON.stringify(l);
    foldersCache = l;
    try { localStorage.setItem("hm.folders", nextJson); } catch {}
    list = l;
    if (el.isConnected && nextJson !== lastFoldersJson) {
      lastFoldersJson = nextJson;
      draw(fq.value.trim());
    }
  }).catch(() => { if (!list && el.isConnected) results.innerHTML = `<div class="empty">Could not load folders.</div>`; });

  fq.oninput = () => draw(fq.value.trim());
  fq.onkeydown = (e) => {
    if (e.key !== "Enter") return;
    e.preventDefault();
    if (!foot.hidden && next.dataset.f) { next.click(); return; }
    const first = results.querySelector<HTMLButtonElement>("button[data-f]");
    first?.click();
  };

  el.addEventListener("click", (e) => {
    const f = ((e.target as HTMLElement).closest("[data-f]") as HTMLElement | null)?.dataset.f;
    if (!f) return;
    close();
    const name = f === "~" ? "home folder" : f.split("/").pop()!;
    const agentChoices = ME.agents?.length ? ME.agents : AGENTS;
    const s2 = sheet(`<h2>Start in ${esc(name)}</h2><div class="group">${agentChoices.map((a) => `<button type="button" class="act" data-agent="${a.cmd || "shell"}"><span class="grow">${a.label}<small>${esc(a.cmd || "login shell")} · ${esc(home(f))}</small></span></button>`).join("")}</div>`);
    s2.el.addEventListener("click", async (ev) => {
      const agent = ((ev.target as HTMLElement).closest("[data-agent]") as HTMLElement | null)?.dataset.agent;
      if (!agent) return;
      s2.close();
      toast("Making the space…");
      try { const r = await post("space/new", { folder: f, agent }); go(r.terminal ? `/t/${r.terminal}` : `/spaces/${r.space}`); }
      catch (err) { toast(`Could not make the space: ${(err as Error).message}`); }
    });
  });
}

export function openRenameSpaceFlow(id: string, deps: SpaceSheetsDeps) {
  const { getState, sheet, post, toast, esc, persistState, listeners } = deps;
  const S = getState();
  const sp = S.spaces.find((x) => x.id === id);
  if (!sp) return;
  const { el, close } = sheet(`<h2>Rename space</h2>
    <label class="search"><input id="rn" type="text" aria-label="Space name" placeholder="Space name" autocomplete="off" maxlength="60" value="${esc(sp.name)}"></label>
    <div class="crow"><button type="button" class="btn csend" id="rsave">Save</button></div>`);
  const input = el.querySelector("#rn") as HTMLInputElement;
  const saveBtn = el.querySelector("#rsave") as HTMLButtonElement;
  requestAnimationFrame(() => {
    if (!input.isConnected) return;
    input.focus({ preventScroll: true });
    input.select();
  });
  const submit = async () => {
    const name = input.value.trim();
    if (!name || name === sp.name) { close(); return; }
    saveBtn.disabled = true;
    saveBtn.textContent = "Saving…";
    try {
      await post("space/rename", { id: sp.id, name });
      sp.name = name;
      persistState(S);
      for (const fn of listeners) fn();
      close();
      toast("Space renamed");
    } catch (err) {
      toast(`Could not rename: ${(err as Error).message}`);
      saveBtn.disabled = false;
      saveBtn.textContent = "Save";
    }
  };
  saveBtn.onclick = () => void submit();
  input.onkeydown = (e) => { if (e.key === "Enter") { e.preventDefault(); void submit(); } };
}
