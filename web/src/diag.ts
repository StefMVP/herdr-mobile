// Lazy-loaded connection log sheet (keeps the main entry bundle small).
import { muxEvents, clearMuxEvents } from "./mux.ts";

function fmtTime(at: number) {
  const d = new Date(at);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}:${String(d.getSeconds()).padStart(2, "0")}`;
}

function fmtSrvEvent(e: Record<string, unknown>) {
  const at = typeof e.at === "number" ? fmtTime(e.at) : "";
  const ev = String(e.ev ?? "");
  const rest = Object.entries(e)
    .filter(([k]) => k !== "ts" && k !== "at" && k !== "ev")
    .map(([k, v]) => `${k}=${v}`)
    .join(" ");
  return `${at} ${ev}${rest ? ` ${rest}` : ""}`;
}

export function openDiagSheet(
  sheet: (html: string) => { el: HTMLElement; close: () => void },
  toast: (text: string) => void,
  summary: string,
) {
  const { el } = sheet(`<h2>Connection log</h2>
    <div class="diag-bar"><button class="chip" id="dcopy">Copy</button><button class="chip" id="dclear">Clear phone</button></div>
    <div class="label">Phone (${muxEvents().length})</div>
    <pre class="diag-pre" id="dphone"></pre>
    <div class="label" id="dsrvl">Server</div>
    <pre class="diag-pre" id="dsrv">Loading…</pre>`);
  const phonePre = el.querySelector("#dphone") as HTMLElement;
  const srvPre = el.querySelector("#dsrv") as HTMLElement;
  const srvLabel = el.querySelector("#dsrvl") as HTMLElement;
  const renderPhone = () => {
    const lines = [...muxEvents()].reverse().map((e) => `${fmtTime(e.at)} ${e.ev}${e.detail ? ` ${e.detail}` : ""}`);
    phonePre.textContent = lines.length ? lines.join("\n") : "No events yet.";
  };
  renderPhone();
  fetch("/api/diag", { cache: "no-store" })
    .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
    .then((d: { events?: Record<string, unknown>[]; logPolicy?: { maxFiles: number; maxBytes: number; maxAgeDays: number } }) => {
      if (!el.isConnected) return;
      const p = d.logPolicy;
      if (p) srvLabel.textContent = `Server (${p.maxFiles}×${Math.round(p.maxBytes / 1048576)} MB, ${p.maxAgeDays}d)`;
      const lines = [...(d.events ?? [])].reverse().map(fmtSrvEvent);
      srvPre.textContent = lines.length ? lines.join("\n") : "No events yet.";
    })
    .catch((err) => {
      if (el.isConnected) srvPre.textContent = `Could not load: ${(err as Error).message}`;
    });
  (el.querySelector("#dclear") as HTMLElement).onclick = () => { clearMuxEvents(); renderPhone(); toast("Cleared"); };
  (el.querySelector("#dcopy") as HTMLElement).onclick = () => {
    const text = `Socket: ${summary}\n\nPhone:\n${phonePre.textContent}\n\nServer:\n${srvPre.textContent}`;
    navigator.clipboard?.writeText(text).then(() => toast("Copied"), () => toast("Could not copy"));
  };
}
