// Herdr desktop app actions (`herdr-app do`), Hex dictation, and folders for a new space.
import { readdir, stat, mkdtemp, rm, writeFile, mkdir, readFile } from "node:fs/promises";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join, basename, dirname, resolve } from "node:path";
import { homedir, tmpdir } from "node:os";

const APP = process.env.HM_APP ?? "herdr-app";
const HEX = process.env.HM_HEX ?? "hex";

async function exec(argv: string[], ms: number): Promise<{ code: number; out: string; err: string; timedOut: boolean }> {
  const p = Bun.spawn(argv, { stdout: "pipe", stderr: "pipe", stdin: "ignore" });
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; p.kill("SIGKILL"); }, ms);
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  clearTimeout(timer);
  return { code, out, err, timedOut };
}

/** Runs one app action. The app answers with JSON: a result or {error}. */
export async function appDo(action: string, args: Record<string, unknown>): Promise<any> {
  const r = await exec([APP, "do", action, JSON.stringify(args)], 15_000);
  let j: any;
  try { j = JSON.parse(r.out); } catch { throw new Error((r.err || r.out).trim() || `herdr-app exit ${r.code}`); }
  if (j?.error) throw new Error(String(j.error));
  return j;
}

type AppLs = { spaces: { id: string; name: string; tabs: { id: string; terminals: { terminal: string; pane: string }[] }[] }[] };
async function appLs(): Promise<AppLs> {
  const r = await exec([APP, "ls"], 10_000);
  if (r.code) throw new Error("The Herdr app is not open on the server.");
  return JSON.parse(r.out);
}

/** The Herdr way: close the pane. The last pane closes its space, so we confirm that too. */
export async function closeTerminal(addr: string, kill: (t: string) => Promise<unknown>) {
  const ls = await appLs().catch(() => null);
  for (const sp of ls?.spaces ?? []) {
    for (const tab of sp.tabs) {
      const hit = tab.terminals.find((t) => t.terminal === addr);
      if (!hit) continue;
      const last = sp.tabs.reduce((n, x) => n + x.terminals.length, 0) === 1;
      if (last) { await appDo("space.close", { id: sp.id, confirmed: true }); return { closed: "space", space: sp.id }; }
      await appDo("pane.close", { pane: hit.pane });
      return { closed: "terminal" };
    }
  }
  await kill(addr); // not in a space: end it in the core
  return { closed: "terminal" };
}

export type AgentChoice = { label: string; cmd: string };

export const KNOWN_AGENTS: AgentChoice[] = [
  { label: "Antigravity", cmd: "agy" },
  { label: "Claude Code", cmd: "claude" },
  { label: "Codex", cmd: "codex" },
  { label: "OpenCode", cmd: "opencode" },
  { label: "Cursor", cmd: "cursor-agent" },
  { label: "Pi", cmd: "pi" },
];

/** Discover installed agent CLIs dynamically from PATH + optional HM_AGENTS (`Label:cmd,...`), ending with Shell. */
export function discoverAgents(
  env: NodeJS.ProcessEnv = process.env,
  which: (cmd: string) => string | null = (cmd) => Bun.which(cmd),
): AgentChoice[] {
  const custom: AgentChoice[] = [];
  for (const raw of (env.HM_AGENTS ?? "").split(",")) {
    const item = raw.trim();
    if (!item) continue;
    const sep = item.indexOf(":");
    const label = (sep >= 0 ? item.slice(0, sep) : item).trim();
    const cmd = (sep >= 0 ? item.slice(sep + 1) : item).trim();
    if (cmd && /^[\w.-]+$/.test(cmd)) custom.push({ label: label || cmd, cmd });
  }
  const seen = new Set<string>();
  const out: AgentChoice[] = [];
  for (const item of [...custom, ...KNOWN_AGENTS]) {
    if (seen.has(item.cmd)) continue;
    if (custom.some((c) => c.cmd === item.cmd) || which(item.cmd)) {
      seen.add(item.cmd);
      out.push(item);
    }
  }
  if (!out.length) out.push(...KNOWN_AGENTS.slice(0, 4));
  out.push({ label: "Shell", cmd: "" });
  return out;
}

/**
 * Argv for a picker choice. Start the binary by its absolute path (as fleet does), so a spawner
 * that started with an older or narrower PATH still finds it. Empty or "shell" gives a plain shell.
 */
export function agentArgv(
  raw: string,
  env: NodeJS.ProcessEnv = process.env,
  which: (cmd: string) => string | null = (cmd) => Bun.which(cmd),
): string[] {
  const cmd = raw.trim();
  if (cmd === "" || cmd === "shell") return [];
  if (!discoverAgents(env, which).some((a) => a.cmd === cmd)) throw new Error("unknown agent");
  return [which(cmd) ?? cmd];
}

export async function newSpace(b: { folder?: unknown; name?: unknown; agent?: unknown }) {
  const home = homedir();
  const folder = String(b.folder ?? "").replace(/^~(?=\/|$)/, home);
  if (!folder.startsWith(home + "/") && folder !== home) throw new Error("folder must be in your home");
  if (!(await stat(folder).catch(() => null))?.isDirectory()) throw new Error("folder not found");
  const argv = agentArgv(String(b.agent ?? ""));
  const name = String(b.name ?? "").trim().slice(0, 60);
  return appDo("space.new", { folder, focus: false, ...(name ? { name } : {}), ...(argv.length ? { argv } : {}) });
}

export async function closeSpace(id: string) {
  return appDo("space.close", { id, confirmed: true });
}

export async function renameSpace(id: string, name: unknown) {
  const cleanId = id.trim();
  if (!cleanId) throw new Error("missing space id");
  const cleanName = String(name ?? "").trim().slice(0, 60);
  return appDo("space.rename", { id: cleanId, name: cleanName });
}

/** Local desktop recents and the visible folders under the configured project roots. */
export async function folders({ env = process.env, shared = join(env.HERDR_APP_HOME ?? join(homedir(), ".config/herdr-app"), "shared.json"), open = [] }: { env?: NodeJS.ProcessEnv; shared?: string; open?: string[] } = {}) {
  const home = homedir();
  const expand = (path: string) => resolve(path.replace(/^~(?=\/|$)/, home));
  const inHome = (p: string) => p === home || p.startsWith(home + "/");
  const choice = (path: string) => ({ path, name: path === home ? "Home" : basename(path) });
  const bases = (env.HM_PROJECT_DIRS ?? "~").split(":").filter(Boolean).map(expand).filter(inHome);
  const [saved, lists] = await Promise.all([
    readFile(shared, "utf8").then((s) => {
      const local: unknown = JSON.parse(s)?.["space-create.folders"]?.[""];
      return Array.isArray(local) ? local.filter((p): p is string => typeof p === "string" && !!p) : [];
    }).catch(() => []),
    Promise.all(bases.map(async (base) => (await readdir(base, { withFileTypes: true }).catch(() => []))
      .filter((e) => e.isDirectory() && !e.name.startsWith(".")).map((e) => join(base, e.name)))),
  ]);
  const recentPaths = [...new Set([...saved, ...open].map(expand).filter(inHome))];
  const recent = (await Promise.all(recentPaths.map(async (path) => (await stat(path).catch(() => null))?.isDirectory() ? choice(path) : null)))
    .filter((f) => f !== null).slice(0, 5);
  const projects = [...new Set(lists.flat())].map(choice).sort((a, b) => a.name.localeCompare(b.name));
  return { recent, projects };
}

/** Branch of the repo that holds `cwd` (reads .git/HEAD; worktrees too). Cached briefly. */
const branchCache = new Map<string, { at: number; b: string | null }>();
export function branchOf(cwd: string): string | null {
  if (!cwd) return null;
  const c = branchCache.get(cwd);
  if (c && Date.now() - c.at < 30_000) return c.b;
  let b: string | null = null;
  try {
    for (let d = cwd; d !== dirname(d); d = dirname(d)) {
      const g = join(d, ".git");
      if (!existsSync(g)) continue;
      const gitdir = statSync(g).isDirectory() ? g : readFileSync(g, "utf8").match(/gitdir:\s*(.+)/)?.[1]?.trim();
      const head = gitdir ? readFileSync(join(gitdir.startsWith("/") ? gitdir : join(d, gitdir), "HEAD"), "utf8").trim() : "";
      b = head.startsWith("ref: refs/heads/") ? head.slice(16) : head ? head.slice(0, 7) : null;
      break;
    }
  } catch {}
  branchCache.set(cwd, { at: Date.now(), b });
  return b;
}

/** Failed dictation audio stays here, so a recording is never lost on the server. */
export const DICTATION_DIR = process.env.HM_DICTATION_DIR ?? join(homedir(), ".cache/herdr-mobile/dictation");
const MAX_AUDIO = 64 * 1024 * 1024;

function dictationRejected(status: number, reason: string, bytes: number) {
  console.warn(JSON.stringify({ event: "dictation.rejected", status, reason, bytes }));
  return Response.json({ error: reason }, { status });
}

export async function dictationRequest(req: Request, recognize = dictate) {
  const announced = Number(req.headers.get("content-length"));
  const tooLarge = "Recording exceeds the 64 MiB upload limit";
  if (announced > MAX_AUDIO) return dictationRejected(413, tooLarge, announced);
  let audio: Uint8Array;
  try { audio = new Uint8Array(await req.arrayBuffer()); }
  catch { return dictationRejected(400, "The audio upload was interrupted", announced); }
  if (audio.length > MAX_AUDIO) return dictationRejected(413, tooLarge, audio.length);
  if (!audio.length) return dictationRejected(400, "The recording is empty", 0);
  try { return Response.json({ text: await recognize(audio) }); }
  catch (error) {
    const status = error instanceof AudioDecodeError ? 422 : 502;
    return Response.json({ error: error instanceof Error ? error.message : "Transcription failed" }, { status });
  }
}

class AudioDecodeError extends Error {}

/** Phone audio (webm or mp4) → 16 kHz WAV → the model selected in Hex. */
export async function dictate(audio: Uint8Array, failedDir = DICTATION_DIR): Promise<string> {
  try { return await transcribe(audio); }
  catch (e) {
    const keep = join(failedDir, `${Date.now()}-${crypto.randomUUID()}.audio`);
    const saved = await mkdir(failedDir, { recursive: true, mode: 0o700 })
      .then(() => writeFile(keep, audio, { mode: 0o600 })).then(() => true, () => false);
    console.error(JSON.stringify({ event: "dictation.failed", reason: e instanceof Error ? e.message : "Unknown error",
      detail: e instanceof Error ? e.cause : undefined, bytes: audio.length, saved: saved ? keep : null }));
    throw e;
  }
}
export function isPcm16kMonoWav(b: Uint8Array): boolean {
  if (b.length < 44) return false;
  if (b[0] !== 0x52 || b[1] !== 0x49 || b[2] !== 0x46 || b[3] !== 0x46) return false; // RIFF
  if (b[8] !== 0x57 || b[9] !== 0x41 || b[10] !== 0x56 || b[11] !== 0x45) return false; // WAVE
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  return v.getUint16(20, true) === 1 && v.getUint16(22, true) === 1 && v.getUint32(24, true) === 16000 && v.getUint16(34, true) === 16;
}

async function transcribe(audio: Uint8Array): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "hm-dictate-"));
  try {
    const wav = join(dir, "in.wav");
    let wavBytes: number;
    if (isPcm16kMonoWav(audio)) {
      await writeFile(wav, audio);
      wavBytes = audio.length;
    } else {
      const src = join(dir, "in");
      await writeFile(src, audio);
      const f = await exec(["ffmpeg", "-loglevel", "error", "-y", "-i", src, "-ar", "16000", "-ac", "1", wav], 30_000);
      if (f.timedOut) throw new Error("Audio conversion timed out");
      if (f.code) throw new AudioDecodeError("Could not read the recording", { cause: f.err.trim().slice(0, 400) });
      wavBytes = (await stat(wav)).size;
    }
    // 16 kHz mono PCM uses about 32 bytes per millisecond of audio.
    const audioMs = wavBytes / 32;
    const r = await exec([HEX, "transcribe", "--json", wav], Math.max(120_000, audioMs * 2));
    if (r.timedOut) throw new Error("Hex transcription timed out");
    let reply: unknown;
    try { reply = JSON.parse(r.out); } catch {
      throw new Error(`Hex gave no result (exit ${r.code})`, { cause: r.err.trim().slice(0, 400) });
    }
    if (reply && typeof reply === "object") {
      if ("status" in reply && reply.status === "error") {
        if ("code" in reply && reply.code === "no-speech") return "";
        throw new Error("message" in reply && typeof reply.message === "string" ? reply.message : "Hex failed");
      }
      if (!r.code) {
        if ("text" in reply && typeof reply.text === "string") return reply.text.trim();
        if ("transcript" in reply && typeof reply.transcript === "string") return reply.transcript.trim();
        if ("result" in reply && reply.result && typeof reply.result === "object" && "text" in reply.result && typeof reply.result.text === "string") return reply.result.text.trim();
      }
    }
    throw new Error(`Hex returned an unexpected result (exit ${r.code})`, { cause: r.err.trim().slice(0, 400) });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
