// Lazy-loaded Reports, Report Group, File Viewer, and Space Reports views.
import { ago, type Space } from "./model.ts";

export type GroupRow = { k: string; n: string; r: string; m: number; main: { p: string; k: string; t?: string } | null; d: number; i: number };
export type ReportsData = { scannedAt: number; roots: { id: string; label: string; path: string }[]; groups: GroupRow[] };

export type ReportsDeps = {
  app: HTMLElement;
  esc: (s: unknown) => string;
  toast: (text: string) => void;
  back: (fallback: string) => void;
  themeName: () => "dark" | "light";
  icons: { search: string; spin: string; back: string; open: string };
};

let rcache: { at: number; etag: string; data: ReportsData } | null = (() => {
  try {
    const raw = localStorage.getItem("hm.reports");
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { etag?: string; data?: ReportsData };
    return parsed?.data ? { at: 0, etag: parsed.etag ?? "", data: parsed.data } : null;
  } catch { return null; }
})();

export function cachedReportsSummary(): string {
  return rcache ? `${rcache.data.roots.length} folders · ${rcache.data.groups.length} reports` : "…";
}

export async function reportsData(fresh = false): Promise<ReportsData> {
  if (!fresh && rcache && Date.now() - rcache.at < 30_000) return rcache.data;
  const headers: Record<string, string> = {};
  if (!fresh && rcache?.etag) headers["if-none-match"] = rcache.etag;
  const r = await fetch(`/api/reports${fresh ? "?fresh=1" : ""}`, { headers });
  if (r.status === 304 && rcache) { rcache.at = Date.now(); return rcache.data; }
  const data = await r.json();
  const etag = r.headers.get("etag") ?? "";
  rcache = { at: Date.now(), etag, data };
  try { localStorage.setItem("hm.reports", JSON.stringify({ etag, data })); } catch {}
  return data;
}

const pins = () => new Set<string>(JSON.parse(localStorage.getItem("report.pins") ?? "[]"));
const rootIdOf = (g: { k: string }) => g.k.slice(0, g.k.indexOf(":"));
const viewHref = (root: string, p: string, t?: string) => `/view?r=${encodeURIComponent(root)}&p=${encodeURIComponent(p)}${t ? `&t=${encodeURIComponent(t)}` : ""}`;
const size = (n: number) => n > 1e6 ? `${(n / 1e6).toFixed(1)} MB` : n > 1e3 ? `${Math.round(n / 1e3)} KB` : `${n} B`;

function groupRow(g: GroupRow, pinned: Set<string>, esc: (s: unknown) => string) {
  const kind = g.main?.k ?? "img";
  const title = g.main?.t && g.main.t !== g.n ? g.main.t : "";
  const href = g.main ? viewHref(rootIdOf(g), g.main.p, g.main.t) : `/reports/g?k=${encodeURIComponent(g.k)}`;
  const n = g.d + g.i;
  return `<div class="row"><span class="kind ${kind}">${kind.toUpperCase()}</span>
    <a class="rb" href="${href}"><div class="l1"><b>${pinned.has(g.k) ? '<span class="pinmark">●</span>' : ""}${esc(title || g.n)}</b></div>
    <div class="l2">${title ? `${esc(g.n)} · ` : ""}${esc(g.r)} · ${ago(g.m)}</div></a>
    ${n > 1 ? `<a class="more" href="/reports/g?k=${encodeURIComponent(g.k)}">${n} ›</a>` : ""}</div>`;
}

function pullToRefresh(scroller: HTMLElement, spinIcon: string, toast: (t: string) => void, refresh: () => Promise<void>) {
  const ind = document.createElement("div");
  ind.className = "ptr"; ind.innerHTML = spinIcon;
  scroller.prepend(ind);
  let y0 = -1, dy = 0, busy = false;
  scroller.addEventListener("touchstart", (e) => { y0 = scroller.scrollTop <= 0 && !busy ? e.touches[0].clientY : -1; dy = 0; }, { passive: true });
  scroller.addEventListener("touchmove", (e) => {
    if (y0 < 0) return;
    dy = Math.max(0, e.touches[0].clientY - y0);
    ind.style.height = `${Math.min(70, dy * 0.5)}px`;
    ind.classList.toggle("ready", dy > 120);
  }, { passive: true });
  scroller.addEventListener("touchend", async () => {
    if (y0 < 0) return;
    y0 = -1;
    if (dy <= 120) { ind.style.height = "0"; return; }
    busy = true; ind.style.height = "44px"; ind.classList.add("busy");
    try { await refresh(); toast("Reports updated"); } catch { toast("Could not refresh"); }
    busy = false; ind.style.height = "0"; ind.classList.remove("busy", "ready");
  });
}

export async function renderSpaceReports(sp: Space, el: HTMLElement, esc: (s: unknown) => string) {
  const data = await reportsData();
  if (!el.isConnected) return;
  const folder = sp.folder.replace(/\/$/, "");
  const roots = new Set(data.roots.filter((r) => r.path === folder || r.path.startsWith(folder + "/")).map((r) => r.id));
  const hits = data.groups.filter((g) => roots.has(rootIdOf(g)));
  const pinned = pins();
  el.innerHTML = hits.length
    ? `<div class="group" style="margin-top:8px">${hits.slice(0, 150).map((g) => groupRow(g, pinned, esc)).join("")}</div>`
    : `<div class="empty">No reports under this folder.</div>`;
}

export function mountReportsView(main: HTMLElement, scroller: HTMLElement, qParams: URLSearchParams, deps: ReportsDeps) {
  const { esc, toast, icons } = deps;
  let q = qParams.get("q") ?? "", since = qParams.get("since") ?? "all";
  const SINCE: Record<string, [string, number]> = { "2h": ["2 hours", 2 * 3600e3], "24h": ["24 hours", 86400e3], all: ["All", Infinity] };
  main.innerHTML = `<label class="search">${icons.search}<input id="q" type="search" placeholder="Search reports" autocomplete="off" value="${esc(q)}"></label>
    <div class="seg full" id="since">${Object.entries(SINCE).map(([k, [l]]) => `<button data-v="${k}" class="${k === since ? "on" : ""}">${l}</button>`).join("")}</div>
    <div id="list"><div class="empty">Loading…</div></div>`;
  const list = main.querySelector("#list") as HTMLElement;
  let data: ReportsData | null = rcache?.data ?? null;
  const sync = () => history.replaceState(history.state, "", `/reports${q || since !== "all" ? "?" : ""}${new URLSearchParams({ ...(q ? { q } : {}), ...(since !== "all" ? { since } : {}) })}`);
  const draw = () => {
    if (!data || !list.isConnected) return;
    const ql = q.toLowerCase(), pinned = pins(), after = Date.now() - (SINCE[since] ?? SINCE.all)[1];
    const rows = data.groups.filter((g) => g.m >= after && (!ql || `${g.n} ${g.main?.t ?? ""} ${g.main?.p ?? ""} ${g.r}`.toLowerCase().includes(ql)))
      .sort((a, b) => Number(pinned.has(b.k)) - Number(pinned.has(a.k)) || b.m - a.m);
    const shown = rows.slice(0, 150);
    list.innerHTML = (shown.length
      ? `<div class="group" style="margin-top:12px">${shown.map((g) => groupRow(g, pinned, esc)).join("")}</div>${rows.length > 150 ? `<div class="empty">Newest 150 shown. Search to narrow.</div>` : ""}`
      : `<div class="empty">No reports match.</div>`);
  };
  if (data) draw();
  reportsData().then((d) => { data = d; draw(); });
  pullToRefresh(scroller, icons.spin, toast, async () => { data = await reportsData(true); draw(); });
  (main.querySelector("#q") as HTMLElement).addEventListener("input", (e) => { q = (e.target as HTMLInputElement).value; sync(); draw(); });
  (main.querySelector("#since") as HTMLElement).addEventListener("click", (e) => {
    const b = (e.target as HTMLElement).closest("[data-v]") as HTMLElement | null;
    if (!b) return;
    since = b.dataset.v!;
    main.querySelectorAll("#since button").forEach((c) => c.classList.toggle("on", c === b));
    sync();
    draw();
  });
}

export function mountGroupView(main: HTMLElement, key: string, deps: ReportsDeps) {
  const { esc } = deps;
  document.querySelector(".bar")!.insertAdjacentHTML("beforeend", `<button class="round" id="pin" aria-label="Pin" style="font-size:20px"></button>`);
  const pb = document.querySelector("#pin") as HTMLElement;
  const show = () => (pb.textContent = pins().has(key) ? "★" : "☆");
  show();
  pb.onclick = () => { const p = pins(); p.has(key) ? p.delete(key) : p.add(key); localStorage.setItem("report.pins", JSON.stringify([...p])); show(); };
  main.innerHTML = `<div class="empty">Loading…</div>`;
  fetch(`/api/reports/group?k=${encodeURIComponent(key)}`).then((x) => x.json()).then((g) => {
    if (!main.isConnected) return;
    if (g.error) { main.innerHTML = `<div class="empty">Not found.</div>`; return; }
    const root = rootIdOf(g);
    document.querySelector("#bigt")!.innerHTML = `${esc(g.n)}<small>${esc(g.r)} · ${ago(g.m)}</small>`;
    const docs = g.docs.map((d: any) => `<a class="row" href="${viewHref(root, d.p, d.t)}"><span class="kind ${d.k}">${d.k.toUpperCase()}</span><div class="rb"><div class="l1"><b>${esc(d.t ?? d.p.split("/").pop())}</b></div><div class="l2">${esc(d.p)} · ${size(d.s)} · ${ago(d.m)}</div></div></a>`).join("");
    const imgs = g.images.map((i: any) => `<a href="${viewHref(root, i.p)}"><img loading="lazy" decoding="async" src="/f/${root}/${i.p.split("/").map(encodeURIComponent).join("/")}" alt=""></a>`).join("");
    main.innerHTML = (docs ? `<div class="label">${g.docs.length} documents</div><div class="group">${docs}</div>` : "")
      + (imgs ? `<div class="label">${g.i} images${g.i > g.images.length ? `, newest ${g.images.length}` : ""}</div><div class="grid">${imgs}</div>` : "");
  });
}

export function mountFileView(qParams: URLSearchParams, deps: ReportsDeps) {
  const { app, esc, back, themeName, icons } = deps;
  const root = qParams.get("r") ?? "", p = qParams.get("p") ?? "";
  const ext = (p.split(".").pop() ?? "").toLowerCase();
  const src = `/f/${encodeURIComponent(root)}/${p.split("/").map(encodeURIComponent).join("/")}${ext === "md" ? `?theme=${themeName()}` : ""}`;
  const name = p.split("/").pop() ?? p;
  if (ext === "pdf") { location.href = src; return; }
  app.innerHTML = `<div class="view"><div class="thead"><button class="ib" id="bk" aria-label="Back">${icons.back}</button>
    <div class="ttl"><b>${esc(qParams.get("t") || name)}</b><small>${esc(p.split("/").slice(0, -1).join("/") || name)}</small></div>
    <a class="ib" href="${src}" target="_blank" rel="noopener" aria-label="Open alone">${icons.open}</a></div><div class="vb" id="vb"><div class="progress"></div></div></div>`;
  (document.querySelector("#bk") as HTMLElement).onclick = () => back("/reports");
  const vb = document.querySelector("#vb") as HTMLElement;
  if (["png", "jpg", "jpeg", "gif", "webp", "svg", "avif"].includes(ext)) {
    vb.insertAdjacentHTML("beforeend", `<div class="imgview"><img src="${src}" alt=""></div>`);
    (vb.querySelector("img") as HTMLElement).addEventListener("load", () => vb.querySelector(".progress")?.remove());
  } else {
    const f = document.createElement("iframe");
    f.src = src;
    f.setAttribute("sandbox", "allow-scripts allow-popups allow-popups-to-escape-sandbox allow-forms allow-modals allow-downloads");
    f.onload = () => vb.querySelector(".progress")?.remove();
    vb.append(f);
  }
}
