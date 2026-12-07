// README media from the demo server (sample data only): phone shots in both themes and the demo animation.
// Usage: bun run build && bun scripts/demo.ts & bun scripts/readme-media.ts   -> docs/readme/
// Needs ImageMagick and ffmpeg with libwebp.
import { Stagehand, localBrowser } from "@browserbasehq/stagehand";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const base = process.argv[2] ?? "http://127.0.0.1:7799";
const OUT = join(import.meta.dir, "../docs/readme");
const tmp = mkdtempSync(join(tmpdir(), "hm-media-"));
mkdirSync(OUT, { recursive: true });

const run = (cmd: string[]) => { const r = Bun.spawnSync(cmd); if (r.exitCode) throw new Error(`${cmd[0]}: ${r.stderr}`); };
const font = readFileSync(join(import.meta.dir, "../node_modules/inter-ui/variable-latin/InterVariable-subset.woff2")).toString("base64");
const FONT_CSS = `@font-face{font-family:"Inter";font-weight:100 900;src:url(data:font/woff2;base64,${font}) format("woff2")}`;

// Phone frame: the screen at 560 px wide under a slim bezel with round corners.
const SW = 560, SH = 1214, B = 14, FW = SW + 2 * B, FH = SH + 2 * B;
const bezel = join(tmp, "bezel.png");
run(["magick", "-size", `${FW}x${FH}`, "xc:none", "-fill", "#0b0b0c", "-stroke", "#3a3a3e", "-strokewidth", "2", "-draw", `roundrectangle 1,1 ${FW - 2},${FH - 2} 80,80`,
  "(", "-size", `${FW}x${FH}`, "xc:none", "-fill", "white", "-draw", `roundrectangle ${B},${B} ${B + SW - 1},${B + SH - 1} 66,66`, ")", "-compose", "DstOut", "-composite", bezel]);
// The outer shape as a mask: screen corners outside it are cut.
const shape = join(tmp, "shape.png");
run(["magick", "-size", `${FW}x${FH}`, "xc:black", "-fill", "white", "-draw", `roundrectangle 0,0 ${FW - 1},${FH - 1} 80,80`, shape]);
const framed = (shot: string, out: string) =>
  run(["magick", "-size", `${FW}x${FH}`, "xc:none", "(", shot, "-resize", `${SW}x${SH}!`, ")", "-geometry", `+${B}+${B}`, "-composite",
    shape, "-alpha", "off", "-compose", "CopyOpacity", "-composite", "-compose", "Over", bezel, "-composite", "-strip", out]);

const browser = await localBrowser.launch({ headless: true, viewport: { width: 393, height: 852 }, deviceScaleFactor: 2, hasTouch: true,
  args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream"] } as any);
const sh = await Stagehand.create({ browser } as any);
const page = (await browser.context.activePage()) ?? (await browser.context.newPage());
// The launch viewport is not applied, so set the phone size on the page.
await page.setViewportSize(393, 852, { deviceScaleFactor: 2 } as any);
const wait = (ms: number) => Bun.sleep(ms);
const step = (m: string) => console.error(`step: ${m}`);

// Inter for the UI and a touch mark that shows where the demo taps.
const prep = () => page.evaluate((css: string) => {
  if (document.getElementById("hm-media")) return;
  const s = document.createElement("style");
  s.id = "hm-media";
  s.textContent = `${css} body,button,input,textarea{font-family:Inter,sans-serif!important} .hm-tap{position:fixed;width:46px;height:46px;margin:-23px;border-radius:50%;background:rgba(255,255,255,.28);border:2px solid rgba(255,255,255,.75);z-index:99999;pointer-events:none;transition:transform .35s ease-out,opacity .35s ease-out}`;
  document.head.append(s);
}, FONT_CSS);
const go = async (path: string, sel: string, settle = 900) => {
  await page.goto(`${base}${path}`);
  await prep();
  await page.waitForSelector(sel, { timeout: 15000 } as any);
  await wait(settle);
};
const theme = async (t: "dark" | "light") => {
  await page.goto(`${base}/inbox`);
  await page.evaluate((v: string) => { localStorage.clear(); localStorage.setItem("hm.settings", JSON.stringify({ theme: v, banners: false })); }, t);
};
const tap = async (sel: string, hold = 260) => {
  step(`tap ${sel}`);
  await page.evaluate((s: string) => {
    const el = document.querySelector(s) as HTMLElement;
    const r = el.getBoundingClientRect();
    const d = document.createElement("div");
    d.className = "hm-tap";
    d.style.left = `${r.left + r.width / 2}px`;
    d.style.top = `${r.top + Math.min(r.height / 2, 34)}px`;
    document.body.append(d);
    setTimeout(() => { d.style.transform = "scale(1.4)"; d.style.opacity = "0"; }, 220);
    setTimeout(() => d.remove(), 700);
  }, sel);
  await wait(hold);
  // Swipe rows open on a real touch; a DOM click is enough elsewhere and does not wait for a pulsing button.
  await page.evaluate((s: string) => {
    const el = document.querySelector(s) as HTMLElement;
    if (!el.closest(".sw")) return el.click();
    const r = el.getBoundingClientRect();
    const touch = new Touch({ identifier: 1, target: el, clientX: r.left + 40, clientY: r.top + 20 });
    el.dispatchEvent(new TouchEvent("touchstart", { bubbles: true, touches: [touch], changedTouches: [touch] }));
    el.dispatchEvent(new TouchEvent("touchend", { bubbles: true, cancelable: true, touches: [], changedTouches: [touch] }));
  }, sel);
};
const snap = async (name: string) => {
  const f = join(tmp, `${name}.png`);
  writeFileSync(f, await page.screenshot({ fullPage: false } as any));
  return f;
};
const dictate = async () => {
  await tap("#cmp");
  await page.waitForSelector("#cmic", { timeout: 5000 } as any);
  await wait(500);
  await tap("#cmic");
  // #cmic hides while it records, so poll its state instead of waiting for a visible selector.
  for (let i = 0; i < 50 && !(await page.evaluate(() => document.getElementById("cmic")?.dataset.state === "recording")); i++) await wait(100);
  await wait(2000);
  await tap("#mstop");
  for (let i = 0; i < 40 && !(await page.evaluate(() => !!(document.getElementById("ta") as HTMLTextAreaElement | null)?.value && !document.querySelector('#cmic[data-state]:not([data-state="idle"])'))); i++) await wait(150);
  await wait(900);
};

// ---------- stills, both themes ----------
const stills: Record<string, string> = {};
for (const t of process.env.HM_SKIP_STILLS ? [] : ["dark", "light"] as const) {
  await theme(t);
  await go("/inbox", ".sw");
  stills[`inbox-${t}`] = await snap(`inbox-${t}`);
  await go("/spaces/s1", ".leadcard", 1500);
  stills[`space-${t}`] = await snap(`space-${t}`);
  await go("/t/t1", ".xterm-rows", 1500);
  await dictate();
  stills[`voice-${t}`] = await snap(`voice-${t}`);
  await go(`/view?r=0&p=${encodeURIComponent("perf/index.html")}&t=${encodeURIComponent("Checkout speed: before and after")}`, "iframe", 1200);
  stills[`report-${t}`] = await snap(`report-${t}`);
}
for (const [name, f] of Object.entries(stills)) {
  const png = join(tmp, `${name}-framed.png`);
  framed(f, png);
  run(["magick", png, "-quality", "85", join(OUT, `${name}.webp`)]);
}

// ---------- demo animation (dark) ----------
step("anim theme");
await theme("dark");
step("anim go");
await go("/inbox", ".sw", 600);
const frames: { f: string; t: number }[] = [];
let recording = true;
const recorder = (async () => {
  while (recording) {
    const f = join(tmp, `f${String(frames.length).padStart(4, "0")}.png`);
    writeFileSync(f, await page.screenshot({ fullPage: false } as any));
    frames.push({ f, t: performance.now() });
  }
})();
step("record");
await wait(1600);
await tap('.tabs a[href="/spaces"]');
await page.waitForSelector("[data-sp]");
await wait(1300);
await tap('[data-sp="s1"]');
await page.waitForSelector(".leadcard");
await wait(1800);
await tap('.leadcard .sw[data-a="t1"] .row');
await page.waitForSelector(".xterm-rows");
await wait(1400);
await dictate();
await wait(700);
await tap("#send");
await wait(2800);
await tap("#bk");
await page.waitForSelector("#stabs");
await wait(500);
await tap('#stabs [data-t="reports"]');
await page.waitForSelector("#sr .row", { timeout: 10000 } as any);
await wait(900);
await tap("#sr .row a.rb");
await page.waitForSelector("iframe");
await wait(2600);
recording = false;
await recorder;

// Each frame lasts until the next one; the last one holds a little.
const list = frames.map((x, i) => `file '${x.f}'\nduration ${(((frames[i + 1]?.t ?? x.t + 1200) - x.t) / 1000).toFixed(3)}`).join("\n");
writeFileSync(join(tmp, "frames.txt"), `${list}\nfile '${frames.at(-1)!.f}'\n`);
const total = ((frames.at(-1)!.t - frames[0].t) / 1000 + 1.2).toFixed(2);
const W = 336, H = Math.round((W * SH) / SW), FB = Math.round((B * W) / SW);
const bezelSmall = join(tmp, "bezel-small.png");
run(["magick", bezel, "-resize", `${W + 2 * FB}x${H + 2 * FB}!`, bezelSmall]);
const shapeSmall = join(tmp, "shape-small.png");
run(["magick", shape, "-resize", `${W + 2 * FB}x${H + 2 * FB}!`, shapeSmall]);
run(["ffmpeg", "-loglevel", "error", "-y", "-f", "concat", "-safe", "0", "-i", join(tmp, "frames.txt"), "-loop", "1", "-t", total, "-i", bezelSmall, "-loop", "1", "-t", total, "-i", shapeSmall,
  "-filter_complex", `[0:v]fps=20,scale=${W}:${H}:flags=lanczos,format=rgba,pad=${W + 2 * FB}:${H + 2 * FB}:${FB}:${FB}:color=0x00000000[p];[2:v]format=gray[m];[p][m]alphamerge,format=rgba[s];[s][1:v]overlay=0:0:format=auto`,
  "-c:v", "libwebp_anim", "-lossless", "0", "-quality", "82", "-loop", "0", join(OUT, "demo.webp")]);

// The README hero is HTML: render it with `cd docs/readme/hero && design media media.toml`.

console.log(`${frames.length} frames -> ${OUT}`);
await Promise.race([sh.close(), new Promise((res) => setTimeout(res, 3000))]);
process.exit(0);
