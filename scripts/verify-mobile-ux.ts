// Real-browser iPhone safe-area, bottom dock, Settings 1-tap durability, Back button,
// Clean Reader <hc> cards, semantic bullet lists, and Load-earlier scrollback verifier.
//
// Usage: bun scripts/verify-mobile-ux.ts [--screenshots DIR]
import { Stagehand, localBrowser } from "@browserbasehq/stagehand";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

const PORT = 17900 + Math.floor(Math.random() * 900);
const BASE = `http://127.0.0.1:${PORT}`;
const ROOT = join(import.meta.dir, "..");

const ssIdx = process.argv.indexOf("--screenshots");
const screenshotDir = ssIdx >= 0 ? process.argv[ssIdx + 1] : null;
if (screenshotDir) mkdirSync(screenshotDir, { recursive: true });

// Build latest bundle before booting demo server.
const buildRes = Bun.spawnSync(["bun", "scripts/build.ts"], { cwd: ROOT, stdout: "pipe", stderr: "pipe" });
if (buildRes.exitCode !== 0) {
  console.error("build failed:\n" + buildRes.stderr.toString());
  process.exit(1);
}

const demo = Bun.spawn(["bun", join(ROOT, "scripts/demo.ts")], {
  cwd: ROOT,
  env: { ...process.env, HM_DEMO_PORT: String(PORT) },
  stdout: "pipe",
  stderr: "pipe",
});

async function waitReady(timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${BASE}/api/me`);
      if (r.ok) return;
    } catch {}
    await Bun.sleep(100);
  }
  throw new Error(`demo server not ready at ${BASE}`);
}

const failures: string[] = [];
function assert(cond: boolean, msg: string) {
  if (!cond) {
    failures.push(msg);
    console.error(`  FAIL: ${msg}`);
  } else {
    console.log(`  PASS: ${msg}`);
  }
}

// Emulates iPhone 15/16 Pro Dynamic Island (59px top) + Home Indicator (34px bottom).
const IOS_SAFE_TOP = 59;
const IOS_SAFE_BOT = 34;

async function injectIosSafeArea(page: any) {
  await page.evaluate(
    ({ top, bot }: { top: number; bot: number }) => {
      document.documentElement.style.setProperty("--top", `${top}px`);
      document.documentElement.style.setProperty("--bot", `${bot}px`);
    },
    { top: IOS_SAFE_TOP, bot: IOS_SAFE_BOT },
  );
  await Bun.sleep(80);
}

async function clickSelector(page: any, sel: string) {
  const ok = await page.evaluate((s: string) => {
    const el = document.querySelector(s) as HTMLElement | null;
    if (!el) return false;
    el.click();
    return true;
  }, sel);
  if (!ok) throw new Error(`Element not found for click: ${sel}`);
}

async function run() {
  await waitReady();
  const browser = await localBrowser.launch({
    headless: true,
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 2,
    hasTouch: true,
    args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream"],
  } as any);
  await Stagehand.create({ browser } as any);
  const page = (await browser.context.activePage()) ?? (await browser.context.newPage());
  await page.setViewportSize(390, 844, { deviceScaleFactor: 2 } as any);

  try {
    // 1. Inbox: bottom-docked nav bar (non-floating, zero overlap at bottom of scroll, >=44px tap targets)
    await page.goto(`${BASE}/inbox`);
    await page.waitForSelector(".dock", { timeout: 8000 } as any);
    await injectIosSafeArea(page);
    if (screenshotDir) await page.screenshot({ path: join(screenshotDir, "verify-inbox.png") });

    const inboxMetrics = await page.evaluate((sat: number) => {
      const dock = document.querySelector(".dock") as HTMLElement;
      const pg = document.querySelector("#pg") as HTMLElement;
      const gear = document.querySelector('a[href="/settings"]') as HTMLElement;
      const mic = document.querySelector("#voice-intake") as HTMLElement;
      pg.scrollTop = pg.scrollHeight;
      const rows = Array.from(pg.querySelectorAll(".row"));
      const lastRow = rows[rows.length - 1] as HTMLElement | undefined;
      const dr = dock.getBoundingClientRect();
      const gr = gear.getBoundingClientRect();
      const mr = mic.getBoundingClientRect();
      const lr = lastRow?.getBoundingClientRect();
      const gearHit = document.elementFromPoint(gr.left + gr.width / 2, gr.top + gr.height / 2);
      const micHit = document.elementFromPoint(mr.left + mr.width / 2, mr.top + mr.height / 2);
      return {
        dockPos: getComputedStyle(dock).position,
        dockBottom: Math.round(dr.bottom),
        dockTop: Math.round(dr.top),
        viewportH: window.innerHeight,
        lastRowBottom: lr ? Math.round(lr.bottom) : 0,
        pgBottom: Math.round(pg.getBoundingClientRect().bottom),
        gearTop: Math.round(gr.top),
        gearW: Math.round(gr.width),
        gearH: Math.round(gr.height),
        micH: Math.round(mr.height),
        gearClickable: !!gearHit && (gearHit === gear || gear.contains(gearHit)),
        micClickable: !!micHit && (micHit === mic || mic.contains(micHit)),
        overflowX: document.documentElement.scrollWidth > document.documentElement.clientWidth,
        sat,
      };
    }, IOS_SAFE_TOP);

    assert(inboxMetrics.dockPos !== "fixed", `Inbox dock is non-floating flex footer (position=${inboxMetrics.dockPos})`);
    assert(Math.abs(inboxMetrics.dockBottom - inboxMetrics.viewportH) <= 1, `Inbox dock sits flush at bottom (${inboxMetrics.dockBottom}/${inboxMetrics.viewportH})`);
    assert(inboxMetrics.pgBottom <= inboxMetrics.dockTop + 1, `Scroll container stops above dock (${inboxMetrics.pgBottom} <= ${inboxMetrics.dockTop})`);
    assert(inboxMetrics.lastRowBottom <= inboxMetrics.dockTop + 1, `Scrolled last row never overlaps dock (${inboxMetrics.lastRowBottom} <= ${inboxMetrics.dockTop})`);
    assert(inboxMetrics.gearTop >= IOS_SAFE_TOP + 6, `Inbox topbar gear clears iOS Dynamic Island (${inboxMetrics.gearTop} >= ${IOS_SAFE_TOP + 6})`);
    assert(inboxMetrics.gearW >= 44 && inboxMetrics.gearH >= 44, `Inbox gear tap target >= 44x44 (${inboxMetrics.gearW}x${inboxMetrics.gearH})`);
    assert(inboxMetrics.micH >= 44 && inboxMetrics.micClickable, `Speak mic button >= 44px and unobstructed (${inboxMetrics.micH}px)`);
    assert(inboxMetrics.gearClickable, "Inbox gear button hit-test is unobstructed");
    assert(!inboxMetrics.overflowX, "Inbox has zero horizontal overflow at 390px");

    // 2. Navigate Inbox -> Settings, verify iPhone topbar clearance, 1-tap notifications toggle, and Back button!
    await clickSelector(page, 'a[href="/settings"]');
    await page.waitForSelector('.seg[data-set="notifications"]', { timeout: 8000 } as any);
    await injectIosSafeArea(page);
    if (screenshotDir) await page.screenshot({ path: join(screenshotDir, "verify-settings.png") });

    const setMetrics = await page.evaluate((sat: number) => {
      const bk = document.querySelector("#bk") as HTMLElement;
      const offBtn = document.querySelector('.seg[data-set="notifications"] button[data-v="off"]') as HTMLElement;
      const br = bk.getBoundingClientRect();
      const or = offBtn.getBoundingClientRect();
      const bkHit = document.elementFromPoint(br.left + br.width / 2, br.top + br.height / 2);
      const offHit = document.elementFromPoint(or.left + or.width / 2, or.top + or.height / 2);
      return {
        bkTop: Math.round(br.top),
        bkW: Math.round(br.width),
        bkH: Math.round(br.height),
        bkClickable: !!bkHit && (bkHit === bk || bk.contains(bkHit)),
        offW: Math.round(or.width),
        offH: Math.round(or.height),
        offClickable: !!offHit && (offHit === offBtn || offBtn.contains(offHit)),
        overflowX: document.documentElement.scrollWidth > document.documentElement.clientWidth,
        sat,
      };
    }, IOS_SAFE_TOP);

    assert(setMetrics.bkTop >= IOS_SAFE_TOP + 6, `Settings Back button clears iPhone Dynamic Island (${setMetrics.bkTop} >= ${IOS_SAFE_TOP + 6})`);
    assert(setMetrics.bkW >= 44 && setMetrics.bkH >= 44, `Settings Back button >= 44x44 (${setMetrics.bkW}x${setMetrics.bkH})`);
    assert(setMetrics.bkClickable, "Settings Back button hit-test is unobstructed");
    assert(setMetrics.offW >= 44 && setMetrics.offH >= 44 && setMetrics.offClickable, `Notifications Off button >= 44x44 and unobstructed (${setMetrics.offW}x${setMetrics.offH})`);
    assert(!setMetrics.overflowX, "Settings has zero horizontal overflow at 390px");

    // Verify 1-tap toggle durability + DOM identity preservation (button must NOT be replaced by state redraws).
    await page.evaluate(() => {
      (window as any).__offBtnRef = document.querySelector('.seg[data-set="notifications"] button[data-v="off"]');
    });
    await clickSelector(page, '.seg[data-set="notifications"] button[data-v="off"]');
    await Bun.sleep(60);
    const toggleRes = await page.evaluate(() => {
      const btn = document.querySelector('.seg[data-set="notifications"] button[data-v="off"]') as HTMLElement;
      const saved = JSON.parse(localStorage.getItem("hm.settings") ?? "{}");
      return {
        isOn: btn.classList.contains("on"),
        sameDomNode: btn === (window as any).__offBtnRef,
        savedMode: saved.notifications,
      };
    });
    assert(toggleRes.isOn && toggleRes.savedMode === "off", `Notifications toggled to Off on 1st single tap (saved=${toggleRes.savedMode})`);
    assert(toggleRes.sameDomNode, "Settings button DOM node identity preserved (no innerHTML wipe)");

    // Back button from Inbox -> Settings returns to /inbox!
    await clickSelector(page, "#bk");
    await Bun.sleep(200);
    const backPath1 = await page.evaluate(() => location.pathname);
    assert(backPath1 === "/inbox", `Settings Back button navigated back to /inbox (got ${backPath1})`);

    // Direct load on /settings (single-entry history stack) -> Back MUST still go to /inbox!
    await page.goto(`${BASE}/settings`);
    await page.waitForSelector("#bk", { timeout: 8000 } as any);
    await injectIosSafeArea(page);
    await clickSelector(page, "#bk");
    await Bun.sleep(200);
    const backPath2 = await page.evaluate(() => location.pathname);
    assert(backPath2 === "/inbox", `Direct-loaded Settings Back button navigated to /inbox (got ${backPath2})`);

    // 3. Clean Reader (/t/t1): <hc> card parsed, semantic bullet lists rendered, zero horizontal overflow, Load earlier grows history!
    await page.goto(`${BASE}/t/t1`);
    await page.waitForSelector(".rd-hc", { timeout: 8000 } as any);
    await injectIosSafeArea(page);
    if (screenshotDir) await page.screenshot({ path: join(screenshotDir, "verify-reader.png") });

    const readerBefore = await page.evaluate((sat: number) => {
      const body = document.querySelector("#rd-body") as HTMLElement;
      const scroll = document.querySelector("#rd-scroll") as HTMLElement;
      const theadBack = document.querySelector("#bk") as HTMLElement;
      const br = theadBack.getBoundingClientRect();
      const listItems = Array.from(body.querySelectorAll(".rd-list li"));
      const ys = listItems.map((li) => Math.round(li.getBoundingClientRect().top));
      const distinctLines = new Set(ys).size;
      return {
        hcCount: body.querySelectorAll(".rd-hc").length,
        hcLinks: body.querySelectorAll(".rd-hc-link").length,
        hasRawHcTag: body.textContent?.includes("<hc") ?? false,
        listItemCount: listItems.length,
        distinctBulletLines: distinctLines,
        overflowX: scroll.scrollWidth > scroll.clientWidth + 1 || document.documentElement.scrollWidth > document.documentElement.clientWidth,
        theadBackTop: Math.round(br.top),
        hasLoadMore: !((document.querySelector("#rd-more-wrap") as HTMLElement)?.hidden ?? true),
        sat,
      };
    }, IOS_SAFE_TOP);

    assert(readerBefore.hcCount >= 1 && !readerBefore.hasRawHcTag, `Clean Reader parses <hc> into cards with zero raw XML (cards=${readerBefore.hcCount})`);
    assert(readerBefore.hcLinks >= 1, `Clean Reader extracts clickable report links from <hc> (${readerBefore.hcLinks})`);
    assert(readerBefore.listItemCount >= 4 && readerBefore.distinctBulletLines >= 4, `Bulleted lists render on separate lines (${readerBefore.listItemCount} items across ${readerBefore.distinctBulletLines} lines)`);
    assert(!readerBefore.overflowX, "Clean Reader has zero horizontal off-screen overflow at 390px");
    assert(readerBefore.theadBackTop >= IOS_SAFE_TOP + 4, `Terminal header clears iPhone Dynamic Island (${readerBefore.theadBackTop} >= ${IOS_SAFE_TOP + 4})`);
    assert(readerBefore.hasLoadMore, "Clean Reader exposes Load earlier scrollback button");

    await clickSelector(page, "#rd-more");
    await Bun.sleep(300);
    const readerAfter = await page.evaluate(() => {
      const body = document.querySelector("#rd-body") as HTMLElement;
      return {
        hasEarlierText: body.textContent?.includes("Earlier architecture check") ?? false,
        listItems: body.querySelectorAll(".rd-list li").length,
      };
    });
    assert(readerAfter.hasEarlierText && readerAfter.listItems > readerBefore.listItemCount, `Load earlier fetches deeper scrollback (${readerBefore.listItemCount} -> ${readerAfter.listItems} list items)`);

    // 3b. Codex AG-style Clean Reader (/t/t2): hidden diffs expandable on tap, colored [2] bg pill on 1-line live bar, zero raw fleet-signal!
    await page.goto(`${BASE}/t/t2`);
    await page.waitForSelector(".rd-burst", { timeout: 8000 } as any);
    await injectIosSafeArea(page);
    if (screenshotDir) await page.screenshot({ path: join(screenshotDir, "verify-reader-codex.png") });

    const codexBefore = await page.evaluate(() => {
      const body = document.querySelector("#rd-body") as HTMLElement;
      const liveHead = document.querySelector(".rd-live-head") as HTMLElement | null;
      const bgPill = document.querySelector(".rd-bg-pill") as HTMLElement | null;
      return {
        hasGreenDot: Boolean(body.querySelector(".rd-adot.green")),
        hasVerb: Boolean(body.querySelector(".rd-averb.verb")),
        hasEntity: body.querySelectorAll(".rd-ent").length > 0,
        diffHiddenInitially: !body.querySelector(".rd-diff-box"),
        hasRawSignal: (body.textContent ?? "").includes("[fleet-signal]"),
        hasProse: (body.textContent ?? "").includes("Totals now include per-line tax"),
        liveHeadH: liveHead ? Math.round(liveHead.getBoundingClientRect().height) : 999,
        bgPillText: bgPill?.textContent?.trim() ?? "",
        overflowX: document.documentElement.scrollWidth > document.documentElement.clientWidth,
      };
    });
    assert(codexBefore.hasGreenDot && codexBefore.hasVerb, "Codex AG-style Clean Reader renders green outcome dots + colored action verbs");
    assert(codexBefore.diffHiddenInitially && codexBefore.hasProse && !codexBefore.hasRawSignal, "Codex diffs hidden by default, prose open, and [fleet-signal] JSON parsed");
    assert(codexBefore.hasEntity, "Clean Reader highlights inline technical entities (.rd-ent)");
    assert(codexBefore.bgPillText === "2" && codexBefore.liveHeadH <= 32, `Live status stays 1 line with [2] badge (bg=${codexBefore.bgPillText}, h=${codexBefore.liveHeadH}px)`);
    assert(!codexBefore.overflowX, "Codex Clean Reader has zero horizontal overflow at 390px");

    await clickSelector(page, ".rd-act.edit.rd-toggle");
    await Bun.sleep(80);
    const diffExpanded = await page.evaluate(() => Boolean(document.querySelector(".rd-diff-box")));
    assert(diffExpanded, "Tapping green Edited row expands hidden diff lines on demand");

    // Return to /t/t1 for footer & sheet checks
    await page.goto(`${BASE}/t/t1`);
    await page.waitForSelector(".rd-hc", { timeout: 8000 } as any);
    await injectIosSafeArea(page);

    // 4. Clean Reader footer sizing + Multi-line input + Inline photo attach + Terminal keys bar + sheets
    const footerMetrics = await page.evaluate(() => {
      const inp = document.querySelector("#rd-in") as HTMLElement;
      const mic = document.querySelector("#rd-mic") as HTMLElement;
      const photoBtn = document.querySelector("#rd-photo-btn") as HTMLElement;
      const keysBtn = document.querySelector("#rd-keys-btn") as HTMLElement;
      return {
        tag: inp.tagName,
        inH: Math.round(inp.getBoundingClientRect().height),
        inFont: parseFloat(getComputedStyle(inp).fontSize),
        micW: Math.round(mic.getBoundingClientRect().width),
        micH: Math.round(mic.getBoundingClientRect().height),
        photoW: Math.round(photoBtn.getBoundingClientRect().width),
        photoH: Math.round(photoBtn.getBoundingClientRect().height),
        keysW: Math.round(keysBtn.getBoundingClientRect().width),
        keysH: Math.round(keysBtn.getBoundingClientRect().height),
      };
    });
    assert(footerMetrics.tag === "TEXTAREA", `Reader reply input is multi-line <textarea> (tag=${footerMetrics.tag})`);
    assert(footerMetrics.inH >= 44 && footerMetrics.inFont >= 16, `Reader reply input taller and >=16px (${footerMetrics.inH}px, ${footerMetrics.inFont}px font)`);
    assert(footerMetrics.micW >= 48 && footerMetrics.micH >= 48, `Reader mic button >=48x48 (${footerMetrics.micW}x${footerMetrics.micH})`);
    assert(footerMetrics.photoW >= 44 && footerMetrics.photoH >= 44, `Reader photo button >=44x44 (${footerMetrics.photoW}x${footerMetrics.photoH})`);
    assert(footerMetrics.keysW >= 44 && footerMetrics.keysH >= 44, `Reader keys toggle button >=44x44 (${footerMetrics.keysW}x${footerMetrics.keysH})`);

    // 4a. Clean Reader Terminal Keys bar (trust prompts + alt+m + sticky ctrl/alt modifiers)
    await fetch(`${BASE}/api/_demo_log/reset`, { method: "POST" });
    await clickSelector(page, "#rd-keys-btn");
    await Bun.sleep(100);
    const keysBarMetrics = await page.evaluate(() => {
      const tray = document.querySelector("#rd-keys-tray") as HTMLElement;
      const btn = document.querySelector("#rd-keys-btn") as HTMLElement;
      const keys = Array.from(tray.querySelectorAll<HTMLButtonElement>(".rd-key"));
      const minH = Math.min(...keys.map((k) => Math.round(k.getBoundingClientRect().height)));
      const allHit = keys.every((k) => {
        const r = k.getBoundingClientRect();
        const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        return !!hit && (hit === k || k.contains(hit));
      });
      return {
        open: !tray.hidden && btn.getAttribute("aria-expanded") === "true",
        count: keys.length,
        minH,
        allHit,
        overflowX: document.documentElement.scrollWidth > document.documentElement.clientWidth,
      };
    });
    assert(keysBarMetrics.open && keysBarMetrics.count === 16, `Keys tray opens with 16 trust/chord keys (open=${keysBarMetrics.open}, count=${keysBarMetrics.count})`);
    assert(keysBarMetrics.minH >= 40 && keysBarMetrics.allHit, `All 16 terminal keys >=40px tall and unobstructed (minH=${keysBarMetrics.minH}px)`);
    assert(!keysBarMetrics.overflowX, "Keys tray has zero horizontal overflow at 390px");

    // Click direct keys (alt+m, 1, enter, shift+tab) and sticky modifier chords (alt + typing 'x', ctrl + enter)
    await clickSelector(page, '#rd-keys-tray button[data-k="alt+m"]');
    await clickSelector(page, '#rd-keys-tray button[data-k="1"]');
    await clickSelector(page, '#rd-keys-tray button[data-k="enter"]');
    await clickSelector(page, '#rd-keys-tray button[data-k="shift+tab"]');
    await clickSelector(page, '#rd-keys-tray button[data-m="ctrl"]');
    await clickSelector(page, '#rd-keys-tray button[data-k="enter"]');
    // Arm Alt, then dispatch keydown 'x' on #rd-in -> sends alt+x without typing into textarea,
    // and verify the very next non-keydown beforeinput (iOS Paste / QuickType) is NOT swallowed!
    await clickSelector(page, '#rd-keys-tray button[data-m="alt"]');
    const altChordRes = await page.evaluate(async () => {
      const hintVisible = !(document.querySelector("#rd-keys-hint") as HTMLElement).hidden;
      const ta = document.querySelector("#rd-in") as HTMLTextAreaElement;
      const spinRect = (document.querySelector("#rd-spin") as HTMLElement).getBoundingClientRect();
      const headRect = (document.querySelector(".rd-live-head") as HTMLElement).getBoundingClientRect();
      ta.focus();
      const ev = new KeyboardEvent("keydown", { key: "x", bubbles: true, cancelable: true });
      const notCancelled = ta.dispatchEvent(ev);
      await Promise.resolve();
      const followUpPasteAllowed = ta.dispatchEvent(
        new InputEvent("beforeinput", { inputType: "insertFromPaste", data: "ok", bubbles: true, cancelable: true }),
      );
      const stillArmed = (document.querySelector('#rd-keys-tray button[data-m="alt"]') as HTMLElement).classList.contains("on");
      return {
        hintVisible,
        prevented: !notCancelled,
        followUpPasteAllowed,
        valueAfter: ta.value,
        stillArmed,
        spinLeftPad: Math.round(spinRect.left - headRect.left),
      };
    });
    // Also verify Android non-cancelable insertCompositionText + input fallback sends alt+z and leaves textarea empty!
    await clickSelector(page, '#rd-keys-tray button[data-m="alt"]');
    const imeChordRes = await page.evaluate(() => {
      const ta = document.querySelector("#rd-in") as HTMLTextAreaElement;
      ta.dispatchEvent(
        new InputEvent("beforeinput", { inputType: "insertCompositionText", data: "z", bubbles: true, cancelable: false }),
      );
      ta.value = "z";
      ta.setSelectionRange(1, 1);
      ta.dispatchEvent(new Event("input", { bubbles: true }));
      const stillArmed = (document.querySelector('#rd-keys-tray button[data-m="alt"]') as HTMLElement).classList.contains("on");
      return { valueAfter: ta.value, stillArmed };
    });
    await Bun.sleep(150);
    const keyLog = (await (await fetch(`${BASE}/api/_demo_log`)).json()) as Array<{ path: string; body: { keys?: string[] } }>;
    const sentKeySeq = keyLog.filter((e) => e.path === "/api/keys").flatMap((e) => e.body.keys ?? []);
    assert(
      JSON.stringify(sentKeySeq) === JSON.stringify(["alt+m", "1", "enter", "shift+tab", "ctrl+enter", "alt+x", "alt+z"]),
      `Terminal keys bar dispatched exact key sequence in FIFO order (${JSON.stringify(sentKeySeq)})`,
    );
    assert(
      altChordRes.hintVisible && altChordRes.prevented && altChordRes.followUpPasteAllowed && altChordRes.valueAfter === "" && !altChordRes.stillArmed,
      "Armed Alt intercepts keydown as alt+x, never swallows next beforeinput, leaves textarea clean, and disarms",
    );
    assert(
      imeChordRes.valueAfter === "" && !imeChordRes.stillArmed,
      "Android non-cancelable insertCompositionText falls through to input diff, sends alt+z, reverts text, and disarms",
    );
    assert(
      altChordRes.spinLeftPad >= 5,
      `Status dot has >=5px left clearance inside .rd-live-head to prevent pulse clipping (${altChordRes.spinLeftPad}px)`,
    );

    // 4b. Multi-line input + inline photo upload (file input + paste) + combined send!
    await fetch(`${BASE}/api/_demo_log/reset`, { method: "POST" });
    const multiAndPhoto = await page.evaluate(async () => {
      const ta = document.querySelector("#rd-in") as HTMLTextAreaElement;
      const singleH = Math.round(ta.getBoundingClientRect().height);
      // Plain Enter must NOT submit (not prevented).
      const enterEv = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
      const enterAllowed = ta.dispatchEvent(enterEv);
      ta.value = "First line\nSecond line\nThird line";
      ta.dispatchEvent(new Event("input", { bubbles: true }));
      const multiH = Math.round(ta.getBoundingClientRect().height);

      // Attach a real 1x1 PNG via #rd-file change event.
      const pngBytes = Uint8Array.from(
        atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII="),
        (c) => c.charCodeAt(0),
      );
      const file = new File([pngBytes], "issue.png", { type: "image/png" });
      const dt = new DataTransfer();
      dt.items.add(file);
      const fileInput = document.querySelector("#rd-file") as HTMLInputElement;
      Object.defineProperty(fileInput, "files", { configurable: true, value: dt.files });
      fileInput.dispatchEvent(new Event("change", { bubbles: true }));
      return {
        singleH,
        multiH,
        enterAllowed,
        sendVisible: !(document.querySelector("#rd-send") as HTMLElement).hidden,
        micHidden: Boolean((document.querySelector("#rd-mic") as HTMLElement).hidden),
      };
    });
    await Bun.sleep(250);
    const thumbState = await page.evaluate(() => {
      const thumbs = document.querySelector("#rd-thumbs") as HTMLElement;
      const keyToast = document.querySelector("#rd-key-toast") as HTMLElement;
      const tr = thumbs.getBoundingClientRect();
      const kt = keyToast.hidden ? null : keyToast.getBoundingClientRect();
      return {
        thumbCount: document.querySelectorAll("#rd-thumbs .thumb").length,
        uploadingCount: document.querySelectorAll("#rd-thumbs .thumb.up").length,
        toastOverlapsThumbs: Boolean(kt && kt.bottom > tr.top),
        overflowX: document.documentElement.scrollWidth > document.documentElement.clientWidth,
      };
    });
    if (screenshotDir) {
      await page.screenshot({ path: join(screenshotDir, "verify-reader-keys-photo-dark.png") });
      await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });
      await Bun.sleep(80);
      await page.screenshot({ path: join(screenshotDir, "verify-reader-keys-photo-light.png") });
      await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
    }
    assert(multiAndPhoto.enterAllowed && multiAndPhoto.multiH > multiAndPhoto.singleH + 20, `Multi-line textarea allows Enter newline and auto-grows (${multiAndPhoto.singleH}px -> ${multiAndPhoto.multiH}px)`);
    assert(multiAndPhoto.sendVisible && multiAndPhoto.micHidden, "Send button replaces Mic button when text/photo is present");
    assert(thumbState.thumbCount === 1 && thumbState.uploadingCount === 0 && !thumbState.toastOverlapsThumbs && !thumbState.overflowX, `Photo uploaded and rendered thumbnail with zero overlap/overflow (thumbs=${thumbState.thumbCount})`);

    await clickSelector(page, "#rd-send");
    await Bun.sleep(200);
    const sendLog = (await (await fetch(`${BASE}/api/_demo_log`)).json()) as Array<{ path: string; body: Record<string, unknown> }>;
    const putEntry = sendLog.find((e) => e.path === "/api/put");
    const sendEntry = sendLog.find((e) => e.path === "/api/send");
    const afterSend = await page.evaluate(() => ({
      value: (document.querySelector("#rd-in") as HTMLTextAreaElement).value,
      height: Math.round((document.querySelector("#rd-in") as HTMLTextAreaElement).getBoundingClientRect().height),
      thumbs: document.querySelectorAll("#rd-thumbs .thumb").length,
      micVisible: !(document.querySelector("#rd-mic") as HTMLElement).hidden,
      draftStored: localStorage.getItem("draft:t1"),
    }));
    assert(Boolean(putEntry) && Number(putEntry?.body.bytes ?? 0) > 20, `Photo upload posted image payload to /api/put (bytes=${putEntry?.body.bytes})`);
    assert(
      sendEntry?.body.text === "First line\nSecond line\nThird line\n/tmp/issue.png",
      `Combined multiline + photo submit sent exact payload (${JSON.stringify(sendEntry?.body.text)})`,
    );
    assert(
      afterSend.value === "" && afterSend.height <= 46 && afterSend.thumbs === 0 && afterSend.micVisible && afterSend.draftStored === null,
      "Submit clears textarea, collapses height, clears thumbs, clears draft, and restores Mic button",
    );

    // 4c. Clipboard image paste + thumbnail remove button
    const pasteCount = await page.evaluate(() => {
      const ta = document.querySelector("#rd-in") as HTMLTextAreaElement;
      const pngBytes = Uint8Array.from(
        atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII="),
        (c) => c.charCodeAt(0),
      );
      const dt = new DataTransfer();
      dt.items.add(new File([pngBytes], "clip.png", { type: "image/png" }));
      const ev = new Event("paste", { bubbles: true, cancelable: true });
      Object.defineProperty(ev, "clipboardData", { value: dt });
      ta.dispatchEvent(ev);
      return document.querySelectorAll("#rd-thumbs .thumb").length;
    });
    await Bun.sleep(150);
    await clickSelector(page, "#rd-thumbs .thumb .x");
    await Bun.sleep(60);
    const afterRemove = await page.evaluate(() => ({
      thumbs: document.querySelectorAll("#rd-thumbs .thumb").length,
      micVisible: !(document.querySelector("#rd-mic") as HTMLElement).hidden,
    }));
    assert(pasteCount === 1 && afterRemove.thumbs === 0 && afterRemove.micVisible, "Clipboard image paste attaches photo and × removes it cleanly");

    // Close keys tray cleanly before sheet checks
    await clickSelector(page, "#rd-keys-btn");
    await Bun.sleep(80);

    await clickSelector(page, "#tm");
    await page.waitForSelector(".tmlist", { timeout: 5000 } as any);
    const tmCheck = await page.evaluate(() => {
      const txt = (document.querySelector(".sheet") as HTMLElement)?.textContent ?? "";
      return {
        hasDesktopSize: /Desktop size/i.test(txt),
        hasPin: /\bPin\b/i.test(txt),
        hasMarkUnread: /Mark unread/i.test(txt),
        hasOpenSpace: /Open space/i.test(txt),
        hasTabsEyebrow: /\d+\s+tabs/i.test(txt),
      };
    });
    assert(!tmCheck.hasDesktopSize && !tmCheck.hasPin && !tmCheck.hasMarkUnread && !tmCheck.hasOpenSpace && !tmCheck.hasTabsEyebrow, "Terminal menu removed Desktop size, Pin, Mark unread, Open space, and N tabs eyebrow");
    await clickSelector(page, ".scrim");
    await Bun.sleep(100);

    // Compose sheet check (no Repaste, no Cancel, has photo input)
    await clickSelector(page, "#rd-mic");
    await page.waitForSelector("#ta", { timeout: 5000 } as any);
    const composeCheck = await page.evaluate(() => {
      const sh = document.querySelector(".sheet") as HTMLElement;
      const txt = sh.textContent ?? "";
      return {
        hasRepaste: /Repaste/i.test(txt),
        hasCancel: /\bCancel\b/i.test(txt),
        hasPhotoInput: !!sh.querySelector('input[type="file"][accept="image/*"]'),
      };
    });
    assert(!composeCheck.hasRepaste && !composeCheck.hasCancel && composeCheck.hasPhotoInput, "Compose sheet has no Repaste/Cancel and includes image picker");

    // 5. New Space sheet + Speak sheet on /inbox
    await page.goto(`${BASE}/inbox`);
    await page.waitForSelector("#plus", { timeout: 8000 } as any);
    await injectIosSafeArea(page);
    await clickSelector(page, "#plus");
    await page.waitForSelector("#fq", { timeout: 5000 } as any);
    await Bun.sleep(200);
    const newSpaceCheck = await page.evaluate(() => {
      const sh = document.querySelector(".sheet") as HTMLElement;
      const fq = document.querySelector("#fq") as HTMLElement;
      const rows = sh.querySelectorAll("#fl button[data-f]").length;
      const txt = sh.textContent ?? "";
      return {
        fontPx: parseFloat(getComputedStyle(fq).fontSize),
        recentCount: rows,
        hasNextInTilde: /Next in ~/i.test(txt),
        isFlexPicker: sh.classList.contains("picker-sheet"),
      };
    });
    assert(newSpaceCheck.fontPx >= 16, `New space search input >= 16px prevents iOS zoom (${newSpaceCheck.fontPx}px)`);
    assert(newSpaceCheck.recentCount <= 3 && !newSpaceCheck.hasNextInTilde && newSpaceCheck.isFlexPicker, `New space shows <=3 recent folders without 'Next in ~' (rows=${newSpaceCheck.recentCount})`);
    await clickSelector(page, ".scrim");
    await Bun.sleep(100);

    // Speak sheet (Quick Dispatch): must use unified compose toolbar, must NOT auto-submit after stopping dictation,
    // must support multiple dictations + photo attachment, and submit only on clicking Send.
    await fetch(`${BASE}/api/_demo_log/reset`, { method: "POST" });
    await clickSelector(page, "#voice-intake");
    await page.waitForSelector(".sheet.compose-sheet textarea", { timeout: 5000 } as any);
    for (let i = 0; i < 40; i++) {
      const recording = await page.evaluate(() => document.querySelector(".sheet.compose-sheet .micbar")?.getAttribute("data-state") === "recording");
      if (recording) break;
      await Bun.sleep(80);
    }
    await Bun.sleep(350);
    await clickSelector(page, ".sheet.compose-sheet .mstop");
    // Wait for /api/dictate (600ms) + UI settle
    await Bun.sleep(950);

    const afterFirstDictation = await page.evaluate(() => {
      const sh = document.querySelector(".sheet.compose-sheet") as HTMLElement | null;
      const ta = sh?.querySelector("#ta") as HTMLTextAreaElement | null;
      const mic = sh?.querySelector("#cmic") as HTMLElement | null;
      const txt = sh?.textContent ?? "";
      return {
        sheetStillOpen: Boolean(sh),
        value: ta?.value ?? "",
        hasCancel: /\bCancel\b/i.test(txt),
        hasRepaste: /Repaste/i.test(txt),
        hasPhotoInput: Boolean(sh?.querySelector('#file[type="file"][accept="image/*"]')),
        hasDictate: Boolean(mic),
        hasUnifiedIds: Boolean(ta && mic && sh?.querySelector("#send") && sh?.querySelector("#ckbd")),
        micState: mic?.getAttribute("data-state") ?? "",
      };
    });
    const logAfterFirst = (await (await fetch(`${BASE}/api/_demo_log`)).json()) as Array<{ path: string; body: Record<string, unknown> }>;
    const intakesAfterFirst = logAfterFirst.filter((e) => e.path === "/api/intake");
    assert(
      afterFirstDictation.sheetStillOpen && afterFirstDictation.value.includes("declined card") && intakesAfterFirst.length === 0,
      `Quick Dispatch stays open after 1st dictation without auto-submitting (open=${afterFirstDictation.sheetStillOpen}, intakes=${intakesAfterFirst.length})`,
    );
    assert(
      afterFirstDictation.hasUnifiedIds && !afterFirstDictation.hasCancel && !afterFirstDictation.hasRepaste && afterFirstDictation.hasPhotoInput && afterFirstDictation.hasDictate,
      "Quick Dispatch reuses unified Compose sheet (#ta/#cmic/#send/#ckbd/#file) with zero Cancel/Repaste",
    );

    if (afterFirstDictation.sheetStillOpen) {
      // Wait past the 400ms post-transcribe debounce guard, then dictate a 2nd time!
      await Bun.sleep(450);
      await clickSelector(page, ".sheet.compose-sheet .micbar");
      for (let i = 0; i < 40; i++) {
        const recording = await page.evaluate(() => document.querySelector(".sheet.compose-sheet .micbar")?.getAttribute("data-state") === "recording");
        if (recording) break;
        await Bun.sleep(80);
      }
      await Bun.sleep(350);
      await clickSelector(page, ".sheet.compose-sheet .mstop");
      await Bun.sleep(950);

      // Attach an image to Quick Dispatch before clicking Send!
      await page.evaluate(() => {
        const pngBytes = Uint8Array.from(
          atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII="),
          (c) => c.charCodeAt(0),
        );
        const file = new File([pngBytes], "dispatch.png", { type: "image/png" });
        const dt = new DataTransfer();
        dt.items.add(file);
        const fileInput = document.querySelector('.sheet.compose-sheet input[type="file"][accept="image/*"]') as HTMLInputElement;
        Object.defineProperty(fileInput, "files", { configurable: true, value: dt.files });
        fileInput.dispatchEvent(new Event("change", { bubbles: true }));
      });
      await Bun.sleep(250);

      const beforeManualSend = await page.evaluate(() => {
        const sh = document.querySelector(".sheet.compose-sheet") as HTMLElement | null;
        const ta = sh?.querySelector("textarea") as HTMLTextAreaElement | null;
        return {
          sheetStillOpen: Boolean(sh),
          value: ta?.value ?? "",
          thumbCount: sh?.querySelectorAll(".thumbs .thumb").length ?? 0,
        };
      });
      const logBeforeSend = (await (await fetch(`${BASE}/api/_demo_log`)).json()) as Array<{ path: string; body: Record<string, unknown> }>;
      const intakesBeforeSend = logBeforeSend.filter((e) => e.path === "/api/intake");
      const expectedTwice = "Good. Also cover a declined card, then open a PR. Good. Also cover a declined card, then open a PR.";
      assert(
        beforeManualSend.sheetStillOpen && beforeManualSend.value === expectedTwice && beforeManualSend.thumbCount === 1 && intakesBeforeSend.length === 0,
        `Quick Dispatch appends 2nd dictation + attaches image without auto-submitting (thumbs=${beforeManualSend.thumbCount}, intakes=${intakesBeforeSend.length})`,
      );

      // Now explicitly click Send -> must post combined text + photo path to /api/intake and close sheet.
      await clickSelector(page, ".sheet.compose-sheet .csend");
      await Bun.sleep(300);
      const logAfterSend = (await (await fetch(`${BASE}/api/_demo_log`)).json()) as Array<{ path: string; body: Record<string, unknown> }>;
      const intakePhoto = logAfterSend.find((e) => e.path === "/api/intake/photo");
      const intakePost = logAfterSend.find((e) => e.path === "/api/intake");
      const sheetClosed = await page.evaluate(() => !document.querySelector(".sheet.compose-sheet"));
      assert(
        sheetClosed && Boolean(intakePhoto) && intakePost?.body.text === `${expectedTwice} /tmp/dispatch.png`,
        `Manual Send posts multi-dictation + photo to /api/intake and closes sheet (text=${JSON.stringify(intakePost?.body.text)})`,
      );
    }

    // 6. Report Video Share UX: single-video direct share, NotAllowedError -> synchronous tap #2, multi-video sheet, and desktop download fallback.
    await page.goto(`${BASE}/view?r=0&p=perf%2Findex.html&t=Checkout%20speed`);
    await page.waitForSelector("#share-video:not([hidden])", { timeout: 8000 } as any);
    await injectIosSafeArea(page);

    // 6a. Direct navigator.share({ files }) works on first tap.
    await page.evaluate(() => {
      const log: Array<{ name: string; type: string; size: number; title: string; sync: boolean }> = [];
      (window as any).__shareLog = log;
      (window as any).__inClick = false;
      Object.defineProperty(navigator, "canShare", {
        configurable: true,
        value: (data?: ShareData) => Boolean(data?.files?.length),
      });
      Object.defineProperty(navigator, "share", {
        configurable: true,
        value: (data: ShareData) => {
          const f = data.files?.[0];
          log.push({
            name: f?.name ?? "",
            type: f?.type ?? "",
            size: f?.size ?? 0,
            title: data.title ?? "",
            sync: Boolean((window as any).__inClick),
          });
          return Promise.resolve();
        },
      });
    });
    await clickSelector(page, "#share-video");
    await Bun.sleep(250);
    const directShareRes = await page.evaluate(() => (window as any).__shareLog);
    assert(
      directShareRes.length === 1 && directShareRes[0].name === "checkout-speed-demo.mp4" && directShareRes[0].type === "video/mp4" && directShareRes[0].size > 0,
      `Single-video Share calls navigator.share({ files }) with MP4 File (${JSON.stringify(directShareRes[0])})`,
    );

    // 6b. NotAllowedError (expired iOS user activation after download) shows ready banner and tap #2 calls navigator.share synchronously!
    await page.goto(`${BASE}/view?r=0&p=perf%2Findex.html&t=Checkout%20speed`);
    await page.waitForSelector("#share-video:not([hidden])", { timeout: 8000 } as any);
    await page.evaluate(() => {
      let calls = 0;
      const events: Array<{ call: number; sync: boolean; name: string }> = [];
      (window as any).__shareEvents = events;
      (window as any).__syncClick = false;
      Object.defineProperty(navigator, "canShare", {
        configurable: true,
        value: (data?: ShareData) => Boolean(data?.files?.length),
      });
      Object.defineProperty(navigator, "share", {
        configurable: true,
        value: (data: ShareData) => {
          calls++;
          const f = data.files?.[0];
          events.push({ call: calls, sync: Boolean((window as any).__syncClick), name: f?.name ?? "" });
          if (calls === 1) {
            const err = new Error("Not allowed");
            err.name = "NotAllowedError";
            return Promise.reject(err);
          }
          return Promise.resolve();
        },
      });
    });
    await clickSelector(page, "#share-video");
    await page.waitForSelector("#share-ready-btn", { timeout: 5000 } as any);
    const readyText = await page.evaluate(() => document.querySelector("#share-ready-btn")?.textContent?.trim() ?? "");
    assert(readyText.includes("Tap to share") && readyText.includes("ready"), `NotAllowedError displays ready-to-share button (${readyText})`);

    await page.evaluate(() => {
      const btn = document.querySelector("#share-ready-btn") as HTMLButtonElement;
      (window as any).__syncClick = true;
      btn.click();
      (window as any).__syncClick = false;
    });
    await Bun.sleep(100);
    const tap2Res = await page.evaluate(() => ({
      events: (window as any).__shareEvents,
      readyHidden: (document.querySelector("#share-ready") as HTMLElement | null)?.hidden ?? true,
    }));
    assert(
      tap2Res.events.length === 2 && tap2Res.events[1].sync === true && Boolean(tap2Res.readyHidden),
      `Tap #2 invokes navigator.share synchronously inside click handler and dismisses ready bar (${JSON.stringify(tap2Res.events[1])})`,
    );

    // 6c. Multi-video report opens bottom sheet with all videos + Share buttons + Save links.
    await page.goto(`${BASE}/view?r=0&p=invoices%2Findex.html&t=Invoice%20samples`);
    await page.waitForSelector("#share-video:not([hidden])", { timeout: 8000 } as any);
    await clickSelector(page, "#share-video");
    await page.waitForSelector(".vshare-sheet", { timeout: 5000 } as any);
    const multiSheet = await page.evaluate(() => ({
      rows: document.querySelectorAll(".vshare-sheet .vshare-row").length,
      shareBtns: document.querySelectorAll(".vshare-sheet .vshare-btn").length,
      saveLinks: Array.from(document.querySelectorAll(".vshare-sheet .vsave-link")).map((a) => ({
        href: a.getAttribute("href"),
        download: a.getAttribute("download"),
      })),
    }));
    assert(
      multiSheet.rows === 2 && multiSheet.shareBtns === 2 && multiSheet.saveLinks.length === 2 && multiSheet.saveLinks[0].download === "before-fix.mp4",
      `Multi-video sheet lists all videos with Share buttons and Save links (${multiSheet.rows} rows)`,
    );

    // 6d. Desktop fallback (!navigator.canShare) triggers <a download> + toast cleanly.
    await page.goto(`${BASE}/view?r=0&p=perf%2Findex.html&t=Checkout%20speed`);
    await page.waitForSelector("#share-video:not([hidden])", { timeout: 8000 } as any);
    await page.evaluate(() => {
      const downloads: Array<{ href: string; download: string }> = [];
      (window as any).__downloads = downloads;
      Object.defineProperty(navigator, "canShare", { configurable: true, value: undefined });
      Object.defineProperty(navigator, "share", { configurable: true, value: undefined });
      const origClick = HTMLAnchorElement.prototype.click;
      HTMLAnchorElement.prototype.click = function (this: HTMLAnchorElement) {
        if (this.hasAttribute("download")) {
          downloads.push({ href: this.getAttribute("href") ?? "", download: this.getAttribute("download") ?? "" });
          return;
        }
        return origClick.call(this);
      };
    });
    await clickSelector(page, "#share-video");
    await Bun.sleep(150);
    const desktopRes = await page.evaluate(() => ({
      downloads: (window as any).__downloads,
      toastText: document.querySelector(".toast")?.textContent ?? "",
    }));
    assert(
      desktopRes.downloads.length === 1 && desktopRes.downloads[0].href.includes("?share=1") && desktopRes.downloads[0].download === "checkout-speed-demo.mp4" && desktopRes.toastText.includes("Downloading"),
      `Desktop fallback triggers <a download> with ?share=1 and toast (${JSON.stringify(desktopRes)})`,
    );
  } finally {
    await browser.close().catch(() => {});
    demo.kill();
    await demo.exited;
  }

  if (failures.length) {
    console.error(`\nFAILED ${failures.length} mobile UX checks.`);
    process.exit(1);
  }
  console.log("\nALL mobile UX browser checks PASSED.");
}

run().catch((err) => {
  console.error(err);
  demo.kill();
  process.exit(1);
});
