// @ts-check
// Herdr Mobile owns this module. The desktop Spaces mod vendors this file unchanged.
export const SCREEN_INTERVAL = 3000;
export const SCREEN_MAX_AGE = 2 * SCREEN_INTERVAL;

/** @typedef {'unknown' | 'working' | 'working-composer' | 'blocked'} ScreenActivity */
/** @typedef {{ activity: ScreenActivity, app: 'claude-code' | 'codex' | null, forks: number }} Observation */
/** @typedef {{ address: string, live: boolean, revision: string, watch: boolean }} ScreenTarget */
/** @typedef {{ revision: string, started: number, observation: Observation }} Sample */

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
  const rule = /^\s*─{8,}\s*$/u;
  if (!rule.test(lines[close] ?? "") || !/^\s*⏵[⏵⏸]?.*\besc to interrupt(?:\s|[·)]|$)/iu.test(lines.at(-1) ?? "")) return false;
  const open = lines.slice(0, close).findLastIndex(line => rule.test(line));
  if (open === -1 || !/^\s*❯(?:\s|$)/u.test(lines[open + 1])) return false;
  return lines.slice(Math.max(0, open - 6), open).some(line =>
    /^\s*[*·✢✳✶✻✽]\s+\S.*…(?:\s+\(\d+[smh](?:\s|[·)])|\s*$)/u.test(line) ||
    /^\s*[*·✢✳✶✻✽]\s+Waiting for [1-9]\d* background agents? to finish\s*$/u.test(line));
}

/** @param {string} text @returns {Observation} */
export function observeScreen(text) {
  const forks = screenForks(text);
  const lines = text.trimEnd().split("\n").slice(-12).filter(line => line.trim());
  const choice = lines.findLastIndex(line => /^\s*[›❯](?:\s|$)/u.test(line));
  const hasOptions = /^\s*[›❯]\s+\d+[.)]/u.test(lines[choice] ?? "") &&
    lines.slice(choice + 1).some(line => /^\s+\d+[.)]\s+/u.test(line));
  const controls = lines.at(-1)?.trim() ?? "";
  const cancel = /(?:^|[·,]\s*)esc to cancel(?:\s|[·)]|$)/iu.test(controls);
  const approval = /enter to (?:confirm|select)|waiting for permission|requests your input/iu;
  if (hasOptions || (cancel && lines.some(line => approval.test(line)))) {
    return { activity: "blocked", app: null, forks };
  }
  if (claudeWorking(lines)) return { activity: "working-composer", app: "claude-code", forks };

  if (choice > 0 && /^\s*›(?:\s|$)/u.test(lines[choice])) {
    const above = lines.slice(Math.max(0, choice - 3), choice);
    const footer = /^\s*•\s+(?:Working|Waiting for background terminals?) \((?:\d+h\s+)?(?:\d+m\s+)?\d+s\s+•\s+esc to interrupt\)(?:\s+·|\s*$)/u;
    if (above.some(line => footer.test(line)) && !above.some(line => /^\s*[›❯](?:\s|$)/u.test(line))) {
      const composer = /^\s*›\s+Ask Codex to do anything\s*$/u.test(lines[choice]);
      return { activity: composer ? "working-composer" : "working", app: "codex", forks };
    }
  }
  return { activity: "unknown", app: forks ? "claude-code" : null, forks };
}

/** @param {unknown} app */
export function interactiveApp(app) {
  if (app === "claude" || app === "claude-code") return "claude-code";
  return app === "codex" ? "codex" : null;
}

/** @param {string | null | undefined} shown @param {string | null | undefined} reported @param {ScreenActivity} activity */
export function effectiveStatus(shown, reported, activity) {
  if (shown === "error" || reported === "error") return "error";
  if (activity === "blocked") return "blocked";
  if (activity === "working-composer") return "working";
  if (shown === "blocked" || reported === "blocked") return "blocked";
  if (activity === "working") return "working";
  return shown ?? reported ?? null;
}

/** @param {Record<string, { state?: unknown } | null> | null | undefined} records */
export function workingRecords(records) {
  return Object.values(records ?? {}).filter(record => record?.state === "working").length;
}

/** @param {{ live: boolean, agent: boolean, shown?: string | null, reported?: string | null, records?: Record<string, { state?: unknown } | null> | null }} terminal
 * @param {Observation | null} observation */
export function workingUnits(terminal, observation) {
  if (!terminal.live || !terminal.agent) return 0;
  const status = effectiveStatus(terminal.shown, terminal.reported, observation?.activity ?? "unknown");
  return Number(status === "working") + Math.max(workingRecords(terminal.records), observation?.forks ?? 0);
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
    if (!target?.live || !target.watch) return null;
    const sample = this.samples.get(target.address);
    return sample && sample.revision === target.revision && sample.started <= now &&
      now - sample.started < SCREEN_MAX_AGE ? sample.observation : null;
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
