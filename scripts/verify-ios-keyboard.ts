// Real-browser iOS keyboard & sheet geometry verifier for Compose and Voice Dispatch.
// Launches a temporary demo server + headless Chromium on phone viewports and simulates
// iOS Safari / PWA visualViewport shrink, offsetTop scroll, window.scrollY drift,
// Dynamic Island safe-area-inset-top, multi-line typing, dictation handoff, and stale post-close offsetTop.
//
// Usage: bun scripts/verify-ios-keyboard.ts [--screenshots DIR]
import { Stagehand, localBrowser } from "@browserbasehq/stagehand";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

const PORT = 17799 + Math.floor(Math.random() * 1000);
const BASE = `http://127.0.0.1:${PORT}`;
const ROOT = join(import.meta.dir, "..");

const ssFlagIdx = process.argv.indexOf("--screenshots");
const screenshotDir = ssFlagIdx >= 0 ? process.argv[ssFlagIdx + 1] : null;
if (screenshotDir) mkdirSync(screenshotDir, { recursive: true });

// Ensure latest web/dist is built before launching demo.
const buildRes = Bun.spawnSync(["bun", "scripts/build.ts"], { cwd: ROOT, stdout: "pipe", stderr: "pipe" });
if (buildRes.exitCode !== 0) {
  console.error("build failed:\n" + buildRes.stderr.toString());
  process.exit(1);
}

const demo = Bun.spawn(["bun", "scripts/demo.ts"], {
  cwd: ROOT,
  env: { ...process.env, HM_DEMO_PORT: String(PORT) },
  stdout: "pipe",
  stderr: "pipe",
});

async function waitForDemo() {
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`${BASE}/api/me`);
      if (r.ok) return;
    } catch {}
    await Bun.sleep(100);
  }
  throw new Error(`demo server did not start on ${BASE}`);
}

type RectCheck = {
  ok: boolean;
  failures: string[];
  metrics: {
    vvTop: number;
    vvHeight: number;
    windowScrollY: number;
    scrimTopStyle: string;
    scrimTransform: string;
    scrimKbd: string;
    sheetTop: number;
    sheetBottom: number;
    sheetHeight: number;
    taTop: number;
    taBottom: number;
    taHeight: number;
    footTop: number;
    footBottom: number;
    safeTop: number;
    gapToKeyboard: number;
  };
};

// Install a controllable iOS visualViewport + safe-area harness before app code runs.
const HARNESS_SCRIPT = `
(() => {
  const listeners = { resize: new Set(), scroll: new Set() };
  const state = {
    width: window.innerWidth,
    height: window.innerHeight,
    offsetTop: 0,
    offsetLeft: 0,
    scale: 1,
    fakeScrollY: 0,
    fakeInnerHeight: null,
  };
  const vvMock = {
    get width() { return state.width; },
    get height() { return state.height; },
    get offsetTop() { return state.offsetTop; },
    get offsetLeft() { return state.offsetLeft; },
    get pageTop() { return state.fakeScrollY + state.offsetTop; },
    get pageLeft() { return state.offsetLeft; },
    get scale() { return state.scale; },
    addEventListener(type, fn) { if (listeners[type]) listeners[type].add(fn); },
    removeEventListener(type, fn) { if (listeners[type]) listeners[type].delete(fn); },
  };
  Object.defineProperty(window, "visualViewport", { configurable: true, get: () => vvMock });

  // Allow simulating iOS window.scrollY drift (even when overflow:hidden is set on html/body)
  // while still observing when app code calls window.scrollTo(0, 0).
  const realInnerHeightDesc = Object.getOwnPropertyDescriptor(window, "innerHeight");
  Object.defineProperty(window, "innerHeight", {
    configurable: true,
    get: () => state.fakeInnerHeight ?? (realInnerHeightDesc?.get ? realInnerHeightDesc.get.call(window) : document.documentElement.clientHeight),
  });

  const realScrollYDesc = Object.getOwnPropertyDescriptor(window, "scrollY");
  Object.defineProperty(window, "scrollY", {
    configurable: true,
    get: () => state.fakeScrollY || (realScrollYDesc?.get ? realScrollYDesc.get.call(window) : 0),
  });

  const origScrollTo = window.scrollTo.bind(window);
  window.scrollTo = (xOrOpts, y) => {
    const targetY = typeof xOrOpts === "object" && xOrOpts ? (xOrOpts.top ?? 0) : (y ?? 0);
    state.fakeScrollY = targetY;
    origScrollTo(xOrOpts, y);
  };

  window.__iosSim = {
    setSafeArea(top, bot) {
      document.documentElement.style.setProperty("--top", top + "px");
      document.documentElement.style.setProperty("--bot", bot + "px");
    },
    setViewport({ height, offsetTop, innerHeight, scrollY, fireResize = true, fireScroll = false }) {
      if (height !== undefined) state.height = height;
      if (offsetTop !== undefined) state.offsetTop = offsetTop;
      if (innerHeight !== undefined) state.fakeInnerHeight = innerHeight;
      if (scrollY !== undefined) state.fakeScrollY = scrollY;
      if (fireResize) {
        for (const fn of [...listeners.resize]) fn(new Event("resize"));
      }
      if (fireScroll) {
        for (const fn of [...listeners.scroll]) fn(new Event("scroll"));
      }
    },
    resetViewport() {
      state.fakeInnerHeight = null;
      state.fakeScrollY = 0;
      state.height = window.innerHeight;
      state.offsetTop = 0;
      for (const fn of [...listeners.resize]) fn(new Event("resize"));
    },
    getState() { return { ...state }; },
  };
})();
`;

async function inspectSheetGeometry(
  page: any,
  label: string,
  safeTop: number,
  expectKbdOpen: boolean,
  opts: { requireNoLayoutTop?: boolean; staleOffsetTop?: boolean } = {},
): Promise<RectCheck> {
  const { requireNoLayoutTop = true, staleOffsetTop = false } = opts;
  return await page.evaluate(
    ({ label, safeTop, expectKbdOpen, requireNoLayoutTop, staleOffsetTop }: { label: string; safeTop: number; expectKbdOpen: boolean; requireNoLayoutTop: boolean; staleOffsetTop: boolean }) => {
      const scrim = document.querySelector(".scrim") as HTMLElement | null;
      const sheet = document.querySelector(".sheet") as HTMLElement | null;
      const ta = document.querySelector(".sheet textarea") as HTMLElement | null;
      const foot = document.querySelector(".sheet .cfoot") as HTMLElement | null;
      const failures: string[] = [];
      if (!scrim || !sheet || !ta || !foot) {
        return {
          ok: false,
          failures: [`${label}: missing DOM elements (scrim=${!!scrim} sheet=${!!sheet} ta=${!!ta} foot=${!!foot})`],
          metrics: {
            vvTop: 0, vvHeight: 0, windowScrollY: 0, scrimTopStyle: "", scrimTransform: "", scrimKbd: "",
            sheetTop: 0, sheetBottom: 0, sheetHeight: 0, taTop: 0, taBottom: 0, taHeight: 0,
            footTop: 0, footBottom: 0, safeTop, gapToKeyboard: 0,
          },
        };
      }
      const vv = window.visualViewport!;
      const vvTop = staleOffsetTop ? 0 : vv.offsetTop;
      const vvHeight = vv.height;
      const vvBottom = vvTop + vvHeight;
      const windowScrollY = window.scrollY;

      // On real iOS Safari, when window.scrollY drifts while position:fixed stays at layout 0,
      // the visual viewport shifts down by (vv.offsetTop + window.scrollY) relative to fixed elements.
      const effectiveVisualTop = vvTop + windowScrollY;
      const effectiveVisualBottom = effectiveVisualTop + vvHeight;

      const sheetR = sheet.getBoundingClientRect();
      const taR = ta.getBoundingClientRect();
      const footR = foot.getBoundingClientRect();

      // Convert layout-viewport rects to visual-viewport coordinates (0 = top of screen, vvHeight = keyboard top).
      const sheetVisTop = sheetR.top - effectiveVisualTop;
      const sheetVisBottom = sheetR.bottom - effectiveVisualTop;
      const taVisTop = taR.top - effectiveVisualTop;
      const taVisBottom = taR.bottom - effectiveVisualTop;
      const footVisTop = footR.top - effectiveVisualTop;
      const footVisBottom = footR.bottom - effectiveVisualTop;
      const gapToKeyboard = vvHeight - sheetVisBottom;

      if (windowScrollY !== 0) {
        failures.push(`${label}: window.scrollY drifted to ${windowScrollY}px (pushes fixed sheet off top of screen)`);
      }
      if (staleOffsetTop && scrim.style.transform && scrim.style.transform !== "none") {
        failures.push(`${label}: stale post-close offsetTop leaked into scrim.style.transform="${scrim.style.transform}"`);
      }
      if (sheetVisTop < safeTop - 2) {
        failures.push(`${label}: sheet top (${Math.round(sheetVisTop)}px) intrudes into top safe area (${safeTop}px) or off-screen`);
      }
      if (taVisTop < safeTop - 2) {
        failures.push(`${label}: textarea top (${Math.round(taVisTop)}px) is clipped above safe area (${safeTop}px)`);
      }
      if (taVisBottom > vvHeight + 1) {
        failures.push(`${label}: textarea bottom (${Math.round(taVisBottom)}px) is hidden behind keyboard (vvHeight=${vvHeight}px)`);
      }
      if (taR.height < 44) {
        failures.push(`${label}: textarea height (${Math.round(taR.height)}px) is too small to see typed text (< 44px)`);
      }
      if (footVisBottom > vvHeight + 2) {
        failures.push(`${label}: footer bottom (${Math.round(footVisBottom)}px) is clipped behind keyboard (vvHeight=${vvHeight}px)`);
      }
      if (footVisTop < taVisBottom - 2) {
        failures.push(`${label}: footer overlaps textarea (footTop=${Math.round(footVisTop)} < taBottom=${Math.round(taVisBottom)})`);
      }
      if (Math.abs(gapToKeyboard) > 3) {
        failures.push(`${label}: sheet bottom not flush with keyboard/viewport bottom (gap=${Math.round(gapToKeyboard)}px, sheetVisBottom=${Math.round(sheetVisBottom)}, vvHeight=${vvHeight})`);
      }
      const scrimKbd = scrim.dataset.kbd ?? "";
      if (expectKbdOpen && scrimKbd !== "open") {
        failures.push(`${label}: expected scrim[data-kbd="open"], got "${scrimKbd}"`);
      }
      if (!expectKbdOpen && scrimKbd !== "closed") {
        failures.push(`${label}: expected scrim[data-kbd="closed"], got "${scrimKbd}"`);
      }
      if (requireNoLayoutTop && scrim.style.top && scrim.style.top !== "0px") {
        failures.push(`${label}: scrim uses layout style.top="${scrim.style.top}" instead of GPU transform translate3d (causes iOS reflow/caret-scroll feedback loop)`);
      }
      if (vvBottom < 0 || effectiveVisualBottom < 0) failures.push(`${label}: invalid vvBottom`);

      return {
        ok: failures.length === 0,
        failures,
        metrics: {
          vvTop,
          vvHeight,
          windowScrollY,
          scrimTopStyle: scrim.style.top,
          scrimTransform: scrim.style.transform,
          scrimKbd,
          sheetTop: Math.round(sheetVisTop),
          sheetBottom: Math.round(sheetVisBottom),
          sheetHeight: Math.round(sheetR.height),
          taTop: Math.round(taVisTop),
          taBottom: Math.round(taVisBottom),
          taHeight: Math.round(taR.height),
          footTop: Math.round(footVisTop),
          footBottom: Math.round(footVisBottom),
          safeTop,
          gapToKeyboard: Math.round(gapToKeyboard),
        },
      };
    },
    { label, safeTop, expectKbdOpen, requireNoLayoutTop, staleOffsetTop },
  );
}

async function waitFrames(page: any, n = 3) {
  await page.evaluate(
    (count: number) =>
      new Promise<void>((resolve) => {
        let left = count;
        const step = () => (--left <= 0 ? resolve() : requestAnimationFrame(step));
        requestAnimationFrame(step);
      }),
    n,
  );
}

async function runSuite() {
  await waitForDemo();
  const browser = await localBrowser.launch({
    headless: true,
    viewport: { width: 393, height: 852 },
    deviceScaleFactor: 2,
    hasTouch: true,
    args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream"],
  } as any);
  await Stagehand.create({ browser } as any);

  const allFailures: string[] = [];
  const check = (res: RectCheck) => {
    if (!res.ok) allFailures.push(...res.failures);
    return res;
  };

  try {
    const page = (await browser.context.activePage()) ?? (await browser.context.newPage());
    await page.setViewportSize(393, 852, { deviceScaleFactor: 2 } as any);

    const runSheetFlow = async (flowName: "compose" | "intake", url: string, openSel: string, taSel: string, kbdBtnSel: string) => {
      await page.goto(url);
      await page.evaluate(HARNESS_SCRIPT);
      await page.evaluate(() => {
        (window as any).__iosSim.setSafeArea(59, 34);
      });
      await page.waitForSelector(openSel, { timeout: 10000 } as any);
      await Bun.sleep(150);

      // Open sheet.
      await page.evaluate((sel: string) => (document.querySelector(sel) as HTMLElement).click(), openSel);
      await page.waitForSelector(taSel, { timeout: 5000 } as any);
      await waitFrames(page, 4);
      if (flowName === "intake") {
        // Voice intake auto-starts recording when dictation is enabled; cancel recording before testing keyboard toggle.
        await page.evaluate(() => {
          const sheet = document.querySelector(".sheet.compose-sheet");
          if (sheet?.classList.contains("listening")) {
            (document.querySelector("#imcancel") as HTMLElement | null)?.click();
          }
        });
        await waitFrames(page, 3);
      }

      if (screenshotDir) await page.screenshot({ path: join(screenshotDir, `${flowName}-1-closed.png`) });
      check(await inspectSheetGeometry(page, `${flowName}/closed`, 59, false));

      // 1. Focus textarea via keyboard button -> simulate 6-frame iOS keyboard open with offsetTop scroll!
      await page.evaluate((sel: string) => (document.querySelector(sel) as HTMLElement).click(), kbdBtnSel);
      const frames = [
        { height: 760, offsetTop: 30 },
        { height: 670, offsetTop: 90 },
        { height: 580, offsetTop: 170 },
        { height: 510, offsetTop: 230 },
        { height: 472, offsetTop: 260 },
      ];
      for (let i = 0; i < frames.length; i++) {
        const f = frames[i];
        await page.evaluate((arg: { height: number; offsetTop: number }) => {
          (window as any).__iosSim.setViewport({ height: arg.height, offsetTop: arg.offsetTop, fireResize: true, fireScroll: true });
        }, f);
        await waitFrames(page, 2);
        const expectOpen = 852 - f.height > 100;
        if (expectOpen) {
          check(await inspectSheetGeometry(page, `${flowName}/open-frame-${i}`, 59, true));
        }
      }
      if (screenshotDir) await page.screenshot({ path: join(screenshotDir, `${flowName}-2-kbd-open-offset.png`) });

      // 2. Simulate iOS window.scrollY drift while typing multi-line text!
      await page.evaluate((sel: string) => {
        const ta = document.querySelector(sel) as HTMLTextAreaElement;
        ta.value = "Line 1: check checkout tests\nLine 2: verify payment retry\nLine 3: confirm iOS keyboard stays visible\nLine 4: no jumping around\nLine 5: smooth typing";
        ta.dispatchEvent(new Event("input", { bubbles: true }));
        (window as any).__iosSim.setViewport({ height: 472, offsetTop: 0, scrollY: 260, fireResize: false, fireScroll: true });
      }, taSel);
      await waitFrames(page, 4);
      check(await inspectSheetGeometry(page, `${flowName}/scrollY-drift`, 59, true));

      // 3. Simulate tight iOS viewport (e.g. Safari with URL bar + accessory bar: vv.height = 300, safeTop = 59).
      await page.evaluate(() => {
        (window as any).__iosSim.setViewport({ height: 300, offsetTop: 220, scrollY: 0, fireResize: true, fireScroll: true });
      });
      await waitFrames(page, 3);
      check(await inspectSheetGeometry(page, `${flowName}/tight-viewport-300`, 59, true));

      // 4. Simulate layout-viewport shrink mode (window.innerHeight shrinks to 472 alongside vv.height = 472).
      await page.evaluate(() => {
        (window as any).__iosSim.setViewport({ height: 472, innerHeight: 472, offsetTop: 0, scrollY: 0, fireResize: true, fireScroll: false });
      });
      await waitFrames(page, 3);
      check(await inspectSheetGeometry(page, `${flowName}/layout-shrink-mode`, 59, true));

      // 5. Simulate keyboard dismiss with STALE iOS offsetTop = 260 left behind!
      await page.evaluate((sel: string) => {
        (document.querySelector(sel) as HTMLElement).blur();
        (window as any).__iosSim.setViewport({ height: 852, innerHeight: 852, offsetTop: 260, scrollY: 0, fireResize: true, fireScroll: true });
      }, taSel);
      await waitFrames(page, 4);
      check(await inspectSheetGeometry(page, `${flowName}/dismiss-stale-offsetTop`, 59, false, { staleOffsetTop: true }));
      if (screenshotDir) await page.screenshot({ path: join(screenshotDir, `${flowName}-3-dismissed.png`) });

      // 5b. Verify explicit keyboard phase + toggle button state transitions.
      await page.evaluate((sel: string) => (document.querySelector(sel) as HTMLElement).click(), kbdBtnSel);
      await waitFrames(page, 2);
      const openingPhase = await page.evaluate((sel: string) => ({
        phase: (document.querySelector(".scrim") as HTMLElement)?.dataset.kbdPhase ?? "",
        pressed: (document.querySelector(sel) as HTMLElement)?.getAttribute("aria-pressed") ?? "",
      }), kbdBtnSel);
      if (openingPhase.phase !== "opening" || openingPhase.pressed !== "true") {
        allFailures.push(`${flowName}/phase-opening: expected phase="opening" & pressed="true", got phase="${openingPhase.phase}" pressed="${openingPhase.pressed}"`);
      }
      // Keyboard shrinks -> open -> blur -> closing -> full height -> closed.
      await page.evaluate(() => {
        (window as any).__iosSim.setViewport({ height: 472, offsetTop: 180, scrollY: 0, fireResize: true, fireScroll: true });
      });
      await waitFrames(page, 2);
      const openPhase = await page.evaluate(() => (document.querySelector(".scrim") as HTMLElement)?.dataset.kbdPhase ?? "");
      if (openPhase !== "open") allFailures.push(`${flowName}/phase-open: expected "open", got "${openPhase}"`);

      await page.evaluate((sel: string) => (document.querySelector(sel) as HTMLElement).click(), kbdBtnSel);
      await waitFrames(page, 2);
      const closingPhase = await page.evaluate((sel: string) => ({
        phase: (document.querySelector(".scrim") as HTMLElement)?.dataset.kbdPhase ?? "",
        pressed: (document.querySelector(sel) as HTMLElement)?.getAttribute("aria-pressed") ?? "",
      }), kbdBtnSel);
      if (closingPhase.phase !== "closing" || closingPhase.pressed !== "false") {
        allFailures.push(`${flowName}/phase-closing: expected phase="closing" & pressed="false", got phase="${closingPhase.phase}" pressed="${closingPhase.pressed}"`);
      }

      await page.evaluate(() => {
        (window as any).__iosSim.setViewport({ height: 852, offsetTop: 0, scrollY: 0, fireResize: true, fireScroll: false });
      });
      await waitFrames(page, 2);
      const closedPhase = await page.evaluate(() => (document.querySelector(".scrim") as HTMLElement)?.dataset.kbdPhase ?? "");
      if (closedPhase !== "closed") allFailures.push(`${flowName}/phase-closed: expected "closed", got "${closedPhase}"`);

      // 6. Close sheet while keyboard is open -> verify blur before removal and zero leaked scrims.
      await page.evaluate((sel: string) => {
        (document.querySelector(sel) as HTMLElement).click();
        (window as any).__iosSim.setViewport({ height: 472, offsetTop: 180, scrollY: 0, fireResize: true, fireScroll: true });
      }, kbdBtnSel);
      await waitFrames(page, 2);
      await page.evaluate(() => {
        (document.querySelector(".scrim") as HTMLElement).click();
      });
      await waitFrames(page, 3);
      const afterClose = await page.evaluate(() => ({
        scrimCount: document.querySelectorAll(".scrim").length,
        activeTag: document.activeElement?.tagName ?? "",
        scrollY: window.scrollY,
      }));
      if (afterClose.scrimCount !== 0) allFailures.push(`${flowName}/close: leaked ${afterClose.scrimCount} .scrim nodes`);
      if (afterClose.activeTag === "TEXTAREA") allFailures.push(`${flowName}/close: textarea stayed focused after sheet close`);
      if (afterClose.scrollY !== 0) allFailures.push(`${flowName}/close: window.scrollY=${afterClose.scrollY} after close`);

      await page.evaluate(() => (window as any).__iosSim.resetViewport());
    };

    await runSheetFlow("compose", `${BASE}/t/t1`, "#rd-mic", "#ta", "#ckbd");
    await runSheetFlow("intake", `${BASE}/inbox`, "#voice-intake", "#ita", "#ikbd");
  } finally {
    await browser.close().catch(() => {});
    demo.kill();
  }

  if (allFailures.length) {
    console.error(`FAIL (${allFailures.length} iOS keyboard geometry checks failed):`);
    for (const f of allFailures) console.error(`  - ${f}`);
    process.exit(1);
  }
  console.log("PASS: all iOS keyboard & sheet geometry checks passed (Compose + Voice Dispatch)");
}

await runSuite();
