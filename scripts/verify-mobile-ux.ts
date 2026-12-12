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
        hasAmberDot: Boolean(body.querySelector(".rd-adot.amber")),
        hasEntity: body.querySelectorAll(".rd-ent").length > 0,
        diffHiddenInitially: !body.querySelector(".rd-diff-box"),
        hasRawSignal: (body.textContent ?? "").includes("[fleet-signal]"),
        hasProse: (body.textContent ?? "").includes("Totals now include per-line tax"),
        liveHeadH: liveHead ? Math.round(liveHead.getBoundingClientRect().height) : 999,
        bgPillText: bgPill?.textContent?.trim() ?? "",
        overflowX: document.documentElement.scrollWidth > document.documentElement.clientWidth,
      };
    });
    assert(codexBefore.hasGreenDot && codexBefore.hasAmberDot, "Codex AG-style Clean Reader renders green edit + amber cmd semantic dots");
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

    // 4. Clean Reader footer sizing + Terminal menu sheet cleanup + Compose unified toolbar (no Repaste / no Cancel / photo input)
    const footerMetrics = await page.evaluate(() => {
      const inp = document.querySelector("#rd-in") as HTMLElement;
      const mic = document.querySelector("#rd-mic") as HTMLElement;
      return {
        inH: Math.round(inp.getBoundingClientRect().height),
        inFont: parseFloat(getComputedStyle(inp).fontSize),
        micW: Math.round(mic.getBoundingClientRect().width),
        micH: Math.round(mic.getBoundingClientRect().height),
      };
    });
    assert(footerMetrics.inH >= 44 && footerMetrics.inFont >= 16, `Reader reply input taller and >=16px (${footerMetrics.inH}px, ${footerMetrics.inFont}px font)`);
    assert(footerMetrics.micW >= 48 && footerMetrics.micH >= 48, `Reader mic button >=48x48 (${footerMetrics.micW}x${footerMetrics.micH})`);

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

    // Speak sheet check (unified toolbar: photo input, Dictate, Send, no Cancel, no Repaste)
    await page.evaluate(() => { Object.defineProperty(window, "MediaRecorder", { configurable: true, value: undefined }); });
    await clickSelector(page, "#voice-intake");
    await page.waitForSelector("#ita", { timeout: 5000 } as any);
    const speakCheck = await page.evaluate(() => {
      const sh = document.querySelector(".sheet") as HTMLElement;
      const txt = sh.textContent ?? "";
      return {
        hasCancel: /\bCancel\b/i.test(txt),
        hasRepaste: /Repaste/i.test(txt),
        hasPhotoInput: !!sh.querySelector('input[type="file"][accept="image/*"]'),
        hasDictate: !!sh.querySelector("#imic"),
      };
    });
    assert(!speakCheck.hasCancel && !speakCheck.hasRepaste && speakCheck.hasPhotoInput && speakCheck.hasDictate, "Speak sheet matches Compose toolbar with photo support and zero Cancel/Repaste");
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
