// @ts-check
// Herdr Mobile owns this module. The desktop Spaces mod vendors this file unchanged.
export const SCREEN_INTERVAL = 3000;
export const SCREEN_MAX_AGE = 2 * SCREEN_INTERVAL;

/** @typedef {'unknown' | 'working' | 'working-composer' | 'waiting' | 'waiting-composer' | 'blocked' | 'background-only'} ScreenActivity */
/** @typedef {'antigravity' | 'claude-code' | 'codex'} InteractiveApp */
/** @typedef {{ activity: ScreenActivity, app: InteractiveApp | null, forks: number }} Observation */
/** @typedef {{ address: string, live: boolean, revision: string, watch: boolean }} ScreenTarget */
/** @typedef {{ revision: string, started: number, observation: Observation }} Sample */
/** @typedef {'unavailable' | 'not-agent' | 'unknown' | 'idle' | 'done' | 'working' | 'waiting' | 'blocked' | 'error'} ThreadPhase */
/** @typedef {{ phase: ThreadPhase, forks: number }} ThreadActivity */
/** @typedef {{ app?: unknown, kind?: unknown, msg?: unknown, state?: unknown }} AgentReport */
/** @typedef {{ live: boolean, agent: boolean, shown?: string | null, reported?: string | null, report?: AgentReport | null, records?: Record<string, AgentReport | null> | null }} ThreadInput */

const composerRule = /^\s*─{8,}\s*$/u;

/** @param {string} text */
export function screenForks(text) {
  const lines = text.trimEnd().split("\n").slice(-32);
  const main = lines.findLastIndex(line => /^\s*●\s+main\s*$/.test(line));
  if (main === -1) return 0;
  let count = 0;
  for (const line of lines.slice(main + 1)) {
    if (/^\s*[◯○◐●]\s+\S/.test(line)) count++;
    else if (line.trim()) return 0;
  }
  return count;
}

/** @param {string[]} lines */
function claudeWorking(lines) {
  const close = lines.length - 2;
  if (!composerRule.test(lines[close] ?? "") || !/^\s*⏵[⏵⏸]?.*\besc to interrupt(?:\s|[·)]|$)/iu.test(lines.at(-1) ?? "")) return false;
  const open = lines.slice(0, close).findLastIndex(line => composerRule.test(line));
  if (open === -1 || !/^\s*❯(?:\s|$)/u.test(lines[open + 1])) return false;
  return lines.slice(Math.max(0, open - 6), open).some(line =>
    /^\s*[*·✢✳✶✻✽]\s+\S.*…(?:\s+\(\d+[smh](?:\s|[·)])|\s*$)/u.test(line) ||
    /^\s*[*·✢✳✶✻✽]\s+Waiting for [1-9]\d* background agents? to finish\s*$/u.test(line));
}

/** @param {string[]} lines @param {string} controls @returns {Observation | null} */
function antigravityActivity(lines, controls) {
  const working = /^esc to cancel(?:\s{2,}.*)?$/iu.test(controls);
  const forks = Number(/·\s*([1-9]\d{0,2})\s+task(?:s|\(s\))?(?=\s*(?:·|$))/iu.exec(controls)?.[1] ?? 0);
  if (!working && !(forks && /^\? for shortcuts(?:\s{2,}.*)?$/iu.test(controls))) return null;
  if (!composerRule.test(lines.at(-2) ?? "") || !lines.slice(0, -2).some((line, i) =>
    /^\s*>(?:\s|$)/u.test(line) && composerRule.test(lines[i - 1] ?? ""))) return null;
  return { activity: working ? "working-composer" : "background-only", app: "antigravity", forks };
}

/** @param {string} text @returns {Observation} */
export function observeScreen(text) {
  const lines = text.trimEnd().split("\n").slice(-12).filter(line => line.trim());
  const choice = lines.findLastIndex(line => /^\s*[›❯](?:\s|$)/u.test(line));
  const hasOptions = /^\s*[›❯]\s+\d+[.)]/u.test(lines[choice] ?? "") &&
    lines.slice(choice + 1).some(line => /^\s+\d+[.)]\s+/u.test(line));
  const controls = lines.at(-1)?.trim() ?? "";
  const antigravity = antigravityActivity(lines, controls);
  const forks = antigravity?.forks ?? screenForks(text);
  const cancel = /(?:^|[·,]\s*|\bor )esc to cancel(?:\s|[·)]|$)/iu.test(controls);
  const approval = /enter to (?:confirm|select)|waiting for permission|requests your input|do you want to proceed\?/iu;
  const submit = /^enter to submit (?:answer|all)(?:\s|$)/iu.test(controls);
  if (hasOptions || submit || (cancel && lines.some(line => approval.test(line)))) {
    return { activity: "blocked", app: antigravity?.app ?? null, forks };
  }
  if (antigravity) return antigravity;
  if (claudeWorking(lines)) return { activity: "working-composer", app: "claude-code", forks };

  if (choice > 0 && /^\s*›(?:\s|$)/u.test(lines[choice])) {
    const above = lines.slice(Math.max(0, choice - 3), choice);
    const footer = /^\s*•\s+(Working|Waiting for background terminals?) \((?:\d+h\s+)?(?:\d+m\s+)?\d+s\s+•\s+esc to interrupt\)(?:\s+·|\s*$)/u;
    const work = above.map(line => footer.exec(line)).find(Boolean);
    if (work && !above.some(line => /^\s*[›❯](?:\s|$)/u.test(line))) {
      const composer = /^\s*›\s+Ask Codex to do anything\s*$/u.test(lines[choice]);
      const waiting = work[1] !== "Working";
      return { activity: waiting ? (composer ? "waiting-composer" : "waiting") :
        (composer ? "working-composer" : "working"), app: "codex", forks };
    }
  }
  return { activity: "unknown", app: forks ? "claude-code" : null, forks };
}

/** @param {unknown} app @returns {InteractiveApp | null} */
export function interactiveApp(app) {
  if (app === "claude" || app === "claude-code") return "claude-code";
  if (app === "ag" || app === "agy" || app === "antigravity" || app === "antigravity-cli") return "antigravity";
  return app === "codex" ? "codex" : null;
}

/** Permission hooks can fire before auto-approval. AG can report a plan when its input is available.
 * @param {AgentReport | null | undefined} report */
export function needsScreenConfirmation(report) {
  if (!report) return false;
  const app = interactiveApp(report.app);
  if (app === "antigravity") return typeof report.msg === "string" && /^approve plan\??$/iu.test(report.msg.trim());
  return app !== null && (report.kind === "permission" || report.kind === "question");
}

/** A fork has no separate screen. Its transient approval reports cannot confirm a blocker.
 * @param {AgentReport | null} record */
export function recordStatus(record) {
  const state = record?.state;
  if (state === "error") return "blocked";
  if (state === "blocked" && needsScreenConfirmation(record)) return "idle";
  return state === "working" || state === "blocked" ? state : "idle";
}

/** @param {Record<string, { state?: unknown } | null> | null | undefined} records */
export function workingRecords(records) {
  return Object.values(records ?? {}).filter(record => record?.state === "working").length;
}

/** The shown word tracks read state. The report and screen also track the running turn.
 * @param {ThreadInput} terminal @param {Observation | null} screen @returns {ThreadActivity} */
export function threadActivity(terminal, screen) {
  const { live, agent, shown, reported, report, records } = terminal;
  if (!live) return { phase: "unavailable", forks: 0 };
  const forks = Math.max(workingRecords(records), screen?.forks ?? 0);
  if (!agent && !screen?.app) return { phase: "not-agent", forks };
  const activity = screen?.activity;
  if (shown === "error" || reported === "error") return { phase: "error", forks };
  if (activity === "blocked") return { phase: "blocked", forks };
  if (activity === "waiting-composer") return { phase: "waiting", forks };
  if (activity === "working-composer") return { phase: "working", forks };
  const reportedBlock = shown === "blocked" || reported === "blocked";
  if (reportedBlock && !needsScreenConfirmation(report)) return { phase: "blocked", forks };
  if (activity === "waiting") return { phase: "waiting", forks };
  const status = shown === "blocked" ? reported : shown ?? reported;
  if (activity === "background-only") return { phase: status === "done" ? "done" : "idle", forks };
  if (activity === "working" || shown === "working" || reported === "working") return { phase: "working", forks };
  return { phase: status === "done" ? "done" : status === "idle" || reportedBlock ? "idle" : "unknown", forks };
}

/** @param {ThreadPhase} phase */
export function displayStatus(phase) {
  switch (phase) {
    case "waiting": return "working";
    case "working": case "blocked": case "error": case "done": case "idle": return phase;
    case "unavailable": case "not-agent": case "unknown": return null;
    default: {
      /** @type {never} */
      const unhandled = phase;
      return unhandled;
    }
  }
}

/** @param {ThreadActivity} thread */
export function workingUnits(thread) {
  return Number(displayStatus(thread.phase) === "working") + thread.forks;
}

/** @param {readonly (string | null)[]} words @param {boolean} unread
 * @returns {('blocked' | 'working' | 'done')[]} */
export function tabMarks(words, unread) {
  /** @type {('blocked' | 'working' | 'done')[]} */
  const marks = [];
  if (words.includes("blocked")) marks.push("blocked");
  if (words.includes("working")) marks.push("working");
  return marks.length || !unread ? marks : ["done"];
}

/** @param {string | null | undefined} own @param {readonly string[]} children */
export function threadKind(own, children) {
  if (own == null) return null;
  if (own === "error" || own === "blocked" || children.includes("blocked")) return "blocked";
  if (own === "done") return "done";
  return own === "working" || children.includes("working") ? "working" : "idle";
}

/** @param {ScreenTarget | undefined} target @param {Sample | undefined} sample @param {number} now */
export function currentSample(target, sample, now) {
  return target?.live && target.watch && sample && sample.revision === target.revision &&
    sample.started <= now && now - sample.started < SCREEN_MAX_AGE ? sample : null;
}

/** @param {unknown} value @returns {Observation | null} */
export function readObservation(value) {
  if (!value || typeof value !== "object" || !("how" in value) || value.how !== "screen" ||
    !("complete" in value) || value.complete !== true || !("text" in value) || typeof value.text !== "string") return null;
  return observeScreen(value.text);
}

export class ActivityScreens {
  /** @type {Map<string, Sample>} */
  samples = new Map();
  /** @type {Map<string, Promise<void>>} */
  reading = new Map();

  /** @param {ScreenTarget | undefined} target @param {number} [now] @returns {Observation | null} */
  get(target, now = Date.now()) {
    return this.sample(target, now)?.observation ?? null;
  }

  /** @param {ScreenTarget | undefined} target @param {number} [now] */
  sample(target, now = Date.now()) {
    return currentSample(target, target && this.samples.get(target.address), now);
  }

  reset() {
    this.samples.clear();
    this.reading.clear();
  }

  /** @param {ScreenTarget[]} targets
   * @param {(address: string) => Promise<unknown>} read
   * @param {() => void} changed
   * @param {() => number} [clock] */
  async poll(targets, read, changed, clock = Date.now) {
    const now = clock();
    const wanted = new Map(targets.map(target => [target.address, target]));
    let removed = false;
    for (const address of this.samples.keys()) {
      if (this.get(wanted.get(address), now)) continue;
      this.samples.delete(address);
      removed = true;
    }
    if (removed) changed();

    const tasks = [];
    for (const target of wanted.values()) {
      const { address, revision, live, watch } = target;
      if (!live || !watch || this.reading.has(address)) continue;
      const task = Promise.resolve().then(async () => {
        try {
          const observation = readObservation(await read(address));
          if (this.reading.get(address) !== task || !observation || clock() - now >= SCREEN_MAX_AGE) return;
          const old = this.samples.get(address);
          if (observation.activity === "unknown" && !observation.forks) this.samples.delete(address);
          else this.samples.set(address, { revision, started: now, observation });
          const saved = this.samples.get(address);
          if (old?.revision !== saved?.revision ||
              old?.observation.activity !== saved?.observation.activity ||
              old?.observation.app !== saved?.observation.app ||
              old?.observation.forks !== saved?.observation.forks) changed();
        } catch {
          // A failed read leaves a prior sample valid until its deadline.
        } finally {
          if (this.reading.get(address) === task) this.reading.delete(address);
        }
      });
      this.reading.set(address, task);
      tasks.push(task);
    }
    await Promise.all(tasks);
  }
}

/** @param {string} address */
const machineOf = address => address.includes("/") ? address.split("/")[0] : null;
/** @param {string} id @param {string | null} machine */
const onMachine = (id, machine) => machine && !id.includes("/") ? `${machine}/${id}` : id;

/** @param {{ id: string, machine?: string | null }[]} spaces
 * @param {{ address: string, paneSpace?: string | null, labelSpace?: string | null, parent?: string | null, units: number }[]} terminals */
export function countBySpace(spaces, terminals) {
  const counts = new Map(spaces.map(s => [s.id, 0]));
  const spaceById = new Map(spaces.map(s => [s.id, s]));
  const records = new Map(terminals.map(t => [t.address, t]));
  /** @type {Map<string, string | null>} */
  const owner = new Map();
  for (const t of records.values()) {
    const machine = machineOf(t.address);
    const id = t.paneSpace ?? (t.labelSpace ? onMachine(t.labelSpace, machine) : null);
    if (id) owner.set(t.address, counts.has(id) && (spaceById.get(id)?.machine ?? null) === machine ? id : null);
  }
  for (const t of records.values()) {
    if (!t.units) continue;
    const seen = new Set();
    let address = t.address;
    while (address && !owner.has(address) && !seen.has(address)) {
      seen.add(address);
      const parent = records.get(address)?.parent;
      const next = parent ? onMachine(parent, machineOf(address)) : "";
      address = next && machineOf(next) === machineOf(address) ? next : "";
    }
    const id = owner.get(address) ?? null;
    for (const child of seen) owner.set(child, id);
    if (id) counts.set(id, (counts.get(id) ?? 0) + t.units);
  }
  return counts;
}
