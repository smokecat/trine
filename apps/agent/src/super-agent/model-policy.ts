import type { Database } from 'bun:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { capacity, inputCeiling, type Preset } from './context.ts';
import type { Policy, Tier } from './controller.ts';
import { amount } from './metering.ts';

type Model = Policy['models'][number];
type Mode = 'manual' | 'recommend' | 'automatic';
type Settings = { revision: number; preset: Preset; mode: Mode; analytics: number; frozen: number };
type Scene = 'answer' | 'planning' | 'evidence';
type Choice = { preset: Preset; experiment: string; selected: string; trial: number; generation: string };
type Sample = { arm: number; week: number; passed: number; micros: number; latency: number };
const week = 7 * 86400000;
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

// Host-only. A registration covers one environment, one planner role,
// one risk and input band, one baseline and one predeclared challenger.
export interface Experiment {
  scene: Scene;
  baseline: string;
  candidate: string;
  // Versioned scope covers provider, CLI, account, effort, tool policy,
  // evaluation criteria, difficulty, input band and permitted data.
  scope: string;
  // Independent isolation/compatibility gates and passive catalog evidence.
  observe(model: Model): { version: string; compatible: boolean; observedAt: number } | undefined;
  lowRisk(goal: string): boolean;
  trial?: { maxTasks: number; maxPlannerMicros: number };
  allowAutomatic?: boolean;
}

function identity(m: Model) {
  const meter = m.meter;
  return [
    m.id,
    m.version,
    m.tier,
    m.limits,
    meter && [meter.maxInputTokens, meter.maxOutputTokens, meter.inputMicros, meter.outputMicros],
  ];
}

// Conservative simultaneous Wilson bounds for the two proportions.
function bound(rows: Sample[], direction: number) {
  const n = rows.length,
    p = rows.filter((r) => r.passed).length / n;
  const z = 2.242;
  return (
    (p + (z * z) / (2 * n) + direction * z * Math.sqrt((p * (1 - p) + (z * z) / (4 * n)) / n)) / (1 + (z * z) / n)
  );
}
function median(rows: Sample[], key: 'micros' | 'latency') {
  const values = rows.map((row) => row[key]).sort((a, b) => a - b);
  return (values[Math.floor(values.length / 2)]! + values[Math.floor((values.length - 1) / 2)]!) / 2;
}
function qualifies(base: Sample[], candidate: Sample[]) {
  if (![base, candidate].every((group) => group.length >= 30 && new Set(group.map((r) => r.week)).size >= 2))
    return false;
  return (
    bound(candidate, -1) > bound(base, 1) &&
    median(candidate, 'micros') <= median(base, 'micros') &&
    median(candidate, 'latency') <= median(base, 'latency')
  );
}

export class ModelPolicy {
  readonly #key: string;
  readonly #generation: string;
  readonly #base: Model;
  readonly #candidate: Model;
  #lost = 0;
  constructor(
    private db: Database,
    private now: () => number,
    fingerprint: string,
    private policy: Policy,
    private config: Experiment,
    private readonly attributed: (task: string, model: string) => boolean,
  ) {
    const base = policy.models.find((m) => m.id === config.baseline);
    const candidate = policy.models.find((m) => m.id === config.candidate);
    if (
      !base ||
      !candidate ||
      base === candidate ||
      base.tier !== candidate.tier ||
      !config.scope ||
      !['answer', 'planning', 'evidence'].includes(config.scene)
    )
      throw Error('Invalid planner comparison');
    if (config.trial && (!amount(config.trial.maxPlannerMicros) || !amount(config.trial.maxTasks)))
      throw Error('Invalid trial');
    this.#base = base;
    this.#candidate = candidate;
    this.#generation = hash(policy.models.map(identity));
    this.#key = hash([
      fingerprint,
      config.scope,
      config.scene,
      identity(base),
      identity(candidate),
      config.trial,
      config.allowAutomatic,
    ]);
    db.exec(`
      CREATE TABLE IF NOT EXISTS model_settings(revision INTEGER,preset TEXT,mode TEXT,analytics INTEGER,frozen INTEGER,scope TEXT);
      INSERT INTO model_settings SELECT 0,'balanced','recommend',0,0,NULL WHERE NOT EXISTS(SELECT 1 FROM model_settings);
      CREATE TABLE IF NOT EXISTS model_choices(task TEXT PRIMARY KEY,preset TEXT,experiment TEXT,selected TEXT,trial INTEGER,generation TEXT);
      CREATE TABLE IF NOT EXISTS model_routes(experiment TEXT PRIMARY KEY,adopted INTEGER DEFAULT 0,blocked INTEGER DEFAULT 0);
      CREATE TABLE IF NOT EXISTS model_audit(revision INTEGER PRIMARY KEY,experiment TEXT,reason TEXT,at INTEGER);
      CREATE TABLE IF NOT EXISTS model_links(task TEXT PRIMARY KEY,link TEXT UNIQUE,week INTEGER);
      CREATE TABLE IF NOT EXISTS model_adoption_links(link TEXT PRIMARY KEY,revision INTEGER NOT NULL);
      CREATE TRIGGER IF NOT EXISTS unlink_adoption AFTER DELETE ON model_links BEGIN
        DELETE FROM model_adoption_links WHERE link=OLD.link;
      END;
      CREATE TABLE IF NOT EXISTS model_samples(experiment TEXT,link TEXT PRIMARY KEY,arm INTEGER,week INTEGER,passed INTEGER,micros INTEGER,latency INTEGER);
      CREATE TABLE IF NOT EXISTS model_counts(day INTEGER, tier TEXT, reason TEXT, calls INTEGER,used INTEGER,expanded INTEGER,
        PRIMARY KEY(day,tier,reason));
    `);
    this.prune();
    if (
      db.run("UPDATE model_settings SET scope=?,mode='recommend' WHERE scope IS NOT ?", [this.#key, this.#key])
        .changes &&
      this.settings().revision > 0
    )
      this.audit('scope');
    db.run('INSERT OR IGNORE INTO model_routes(experiment) VALUES(?)', [this.#key]);
  }

  private prune() {
    const bucket = Math.floor(this.now() / week);
    this.db.run('DELETE FROM model_samples WHERE week<?', [bucket - 1]);
    this.db.run('DELETE FROM model_links WHERE week<?', [bucket - 1]);
    this.db.run('DELETE FROM model_counts WHERE day<?', [Math.floor(this.now() / 86400000) - 89]);
  }

  private settings() {
    return this.db.query<Settings, []>('SELECT * FROM model_settings').get()!;
  }
  private route() {
    return this.db
      .query<{ adopted: number; blocked: number }, [string]>('SELECT * FROM model_routes WHERE experiment=?')
      .get(this.#key)!;
  }
  // An old assignment can still inform comparison, but cannot count
  // towards the three failures of a later adoption.
  private adoptionRevision() {
    return this.db.query<{ revision: number }, [string]>(
      "SELECT revision FROM model_audit WHERE experiment=? AND reason IN ('adopt','auto_adopt') ORDER BY revision DESC LIMIT 1",
    ).get(this.#key)?.revision ?? 0;
  }
  private available(m: Model) {
    try {
      const evidence = this.config.observe(m);
      const age = this.now() - (evidence?.observedAt ?? NaN);
      return (
        evidence?.compatible === true &&
        evidence.version === m.version &&
        !!m.version &&
        age >= 0 &&
        age < 86400000 &&
        capacity(m.limits) > 0 &&
        !(m.id === this.#candidate.id && this.route().blocked)
      );
    } catch {
      return false;
    }
  }
  private scores() {
    const current = Math.floor(this.now() / week);
    const rows = this.db
      .query<Sample, [string, number, number]>(
        'SELECT arm,week,passed,micros,latency FROM model_samples WHERE experiment=? AND week BETWEEN ? AND ?',
      )
      .all(this.#key, current - 1, current);
    const base = rows.filter((row) => !row.arm),
      candidate = rows.filter((row) => row.arm);
    return {
      comparison: [base, candidate].map(group => group.length ? {
        passed: group.filter(row => row.passed).length,
        medianMicros: median(group,'micros'),
        medianLatency: median(group,'latency'),
      } : null),
      baselineSamples: base.length,
      candidateSamples: candidate.length,
      qualified: qualifies(base, candidate),
    };
  }
  private audit(reason: string) {
    this.db.run('UPDATE model_settings SET revision=revision+1');
    this.db.run('INSERT INTO model_audit VALUES(?,?,?,?)', [this.settings().revision, this.#key, reason, this.now()]);
  }
  private switchTo(adopted: boolean, reason: string) {
    this.db.run('UPDATE model_routes SET adopted=? WHERE experiment=?', [Number(adopted), this.#key]);
    this.audit(reason);
  }

  view() {
    const { revision, preset, mode, analytics, frozen } = this.settings();
    const { adopted, blocked } = this.route();
    const { baselineSamples, candidateSamples, qualified, comparison } = this.scores();
    const { scene, baseline, candidate } = this.config;
    const totals = this.db
      .query<{ calls: number; used: number; expanded: number }, [number]>(
        'SELECT coalesce(sum(calls),0) calls,coalesce(sum(used),0) used,coalesce(sum(expanded),0) expanded FROM model_counts WHERE day>=?',
      )
      .get(Math.floor(this.now() / 86400000) - 6)!;
    const trial = this.config.trial;
    return {
      ...(trial && { trial: { maxTasks: trial.maxTasks, maxPlannerMicros: trial.maxPlannerMicros } }),
      revision,
      preset,
      mode,
      analytics: !!analytics,
      frozen: !!frozen,
      scene,
      baseline,
      candidate,
      adopted: !!adopted,
      blocked: !!blocked,
      comparison,
      automaticAllowed: this.config.allowAutomatic === true,
      recommended:
        !!analytics &&
        qualified &&
        mode !== 'manual' &&
        !blocked &&
        this.available(this.#candidate) &&
        this.available(this.#base),
      baselineSamples,
      candidateSamples,
      ...totals,
      lost: this.#lost,
      models: this.policy.models.map((m) => ({
        id: m.id,
        version: m.version,
        tier: m.tier,
        available: this.available(m),
        ceiling: inputCeiling(m.tier, preset, Math.min(this.policy.maxInput, capacity(m.limits))),
      })),
    };
  }
  change(
    revision: number,
    option: Preset | Mode | 'enable' | 'disable' | 'clear' | 'freeze' | 'resume' | 'adopt' | 'rollback',
  ) {
    return this.db
      .transaction(() => {
        const state = this.view();
        if (revision !== state.revision) return false;
        switch (option) {
          case 'adopt':
            if (!state.recommended || state.frozen || state.adopted) return false;
            this.switchTo(true, 'adopt');
            return true;
          case 'rollback':
            if (!state.adopted) return false;
            this.db.run('UPDATE model_settings SET frozen=1');
            this.switchTo(false, 'rollback');
            return true;
          case 'clear':
            this.db.exec(
              'DELETE FROM model_links; DELETE FROM model_samples; DELETE FROM model_counts; UPDATE model_settings SET analytics=0',
            );
            this.#lost = 0;
            break;
          case 'enable':
          case 'disable':
            if (option === 'disable') this.db.run('DELETE FROM model_links');
            this.db.run('UPDATE model_settings SET analytics=?', [Number(option === 'enable')]);
            break;
          case 'freeze':
          case 'resume':
            this.db.run('UPDATE model_settings SET frozen=?', [Number(option === 'freeze')]);
            break;
          case 'manual':
          case 'recommend':
          case 'automatic':
            if (option === 'automatic' && !state.automaticAllowed) return false;
            this.db.run('UPDATE model_settings SET mode=?', [option]);
            break;
          case 'balanced':
          case 'conservative':
          case 'aggressive':
            this.db.run('UPDATE model_settings SET preset=?', [option]);
            break;
          default:
            return false;
        }
        this.audit(option);
        return true;
      })
      .immediate();
  }

  // Called inside task creation. Never sample retries or shadow a prompt.
  bind(task: string, goal: string, pin?: string) {
    const { preset, mode, frozen, analytics } = this.settings();
    const { adopted, blocked } = this.route();
    const { trial, baseline, candidate } = this.config;
    const comparable = this.config.lowRisk(goal) === true;
    const eligible = !pin && !blocked && comparable;
    const available = eligible && this.available(this.#candidate);
    const count = this.db
      .query<{ n: number }, [string]>('SELECT count(*) n FROM model_choices WHERE experiment=? AND trial=1')
      .get(this.#key)!.n;
    const sample =
      available &&
      !adopted &&
      !frozen &&
      analytics &&
      mode === 'automatic' &&
      this.config.allowAutomatic === true &&
      trial &&
      amount(trial.maxTasks) &&
      count < trial.maxTasks &&
      amount(trial.maxPlannerMicros) &&
      (this.policy.maxPlannerMicros ?? Infinity) <= trial.maxPlannerMicros &&
      parseInt(hash([this.#key, task]).slice(0, 8), 16) % 100 < 5;
    // An unavailable adopted model must wait for explicit rollback.
    const selected = pin ?? (eligible && (adopted || sample) ? candidate : baseline);
    this.db.run('INSERT INTO model_choices VALUES(?,?,?,?,?,?)', [
      task,
      preset,
      this.#key,
      selected,
      Number(!!sample),
      this.#generation,
    ]);
    if (analytics && comparable) {
      try {
        this.prune();
        const link = randomUUID();
        this.db.run('INSERT INTO model_links VALUES(?,?,?)', [task, link, Math.floor(this.now() / week)]);
        if (adopted && selected === candidate)
          this.db.run('INSERT INTO model_adoption_links VALUES(?,?)', [link, this.adoptionRevision()]);
      } catch {
        this.#lost++;
      }
    }
  }
  resolve(task: string, policy: Policy, goal: string, pinned: boolean): Policy | undefined {
    const row = this.db.query<Choice, [string]>('SELECT * FROM model_choices WHERE task=?').get(task);
    if (!row || row.generation !== hash(policy.models.map(identity)) || row.experiment !== this.#key) return;
    const candidate = row.selected === this.config.candidate;
    if (candidate && !pinned && this.config.lowRisk(goal) !== true) return;
    if (
      row.trial &&
      (!this.config.trial ||
        !this.settings().analytics ||
        this.settings().frozen ||
        this.settings().mode !== 'automatic' ||
        !this.config.allowAutomatic ||
        (policy.maxPlannerMicros ?? Infinity) > this.config.trial.maxPlannerMicros)
    )
      return;
    const models = policy.models.filter(
      (m) =>
        (m.tier !== this.#base.tier
          ? m.id !== this.config.candidate
          : m.id === row.selected ||
            (pinned && row.selected !== this.config.candidate && m.id === this.config.baseline)) && this.available(m),
    );
    if (!models.some((m) => m.id === row.selected)) return;
    return { ...policy, models, preset: row.preset, defaultModel: row.selected };
  }

  record(
    tier: Tier,
    reason: 'initial' | 'requested' | 'invalid_plan' | 'summary' | 'pinned',
    used: number,
    budget: number,
  ) {
    try {
      if (
        !this.settings().analytics ||
        !amount(used) ||
        !amount(budget) ||
        !['fast', 'standard', 'deep'].includes(tier) ||
        !['initial', 'requested', 'invalid_plan', 'summary', 'pinned'].includes(reason)
      )
        return;
      const day = Math.floor(this.now() / 86400000);
      this.db.run('DELETE FROM model_counts WHERE day<?', [day - 89]);
      this.db.run(
        `INSERT INTO model_counts VALUES(?,?,?,1,?,?) ON CONFLICT(day,tier,reason)
        DO UPDATE SET calls=calls+1,used=used+excluded.used,expanded=expanded+excluded.expanded`,
        [day, tier, reason, used, Number(budget > { fast: 8000, standard: 24000, deep: 48000 }[tier])],
      );
    } catch {
      this.#lost++;
    }
  }

  // Only independent, explicit, comparable outcomes supplied by the host.
  // The host resolves retries to one task total and checks attribution.
  outcome(
    task: string,
    model: string,
    result: { source: 'normal'; passed: boolean; micros: number; latency: number },
  ) {
    if (
      result.source !== 'normal' ||
      typeof result.passed !== 'boolean' ||
      !amount(result.micros) ||
      !amount(result.latency)
    )
      return false;
    return this.db
      .transaction(() => {
        const settings = this.settings();
        if (!settings.analytics || ![this.config.baseline, this.config.candidate].includes(model)) return false;
        const row = this.db.query<Choice, [string]>('SELECT * FROM model_choices WHERE task=?').get(task);
        if (!row || row.experiment !== this.#key || row.selected !== model) return false;
        const bucket = Math.floor(this.now() / week);
        this.prune();
        const ref = this.db.query<{ link: string }, [string]>('SELECT link FROM model_links WHERE task=?').get(task);
        if (!ref || !this.attributed(task, model)) return false;
        if (
          !this.db.run('INSERT OR IGNORE INTO model_samples VALUES(?,?,?,?,?,?,?)', [
            this.#key,
            ref.link,
            Number(model === this.config.candidate),
            bucket,
            Number(result.passed),
            result.micros,
            result.latency,
          ]).changes
        )
          return false;
        const { adopted } = this.route();
        if (adopted && model === this.config.candidate && !result.passed) {
          const recent = this.db
            .query<{ passed: number }, [string, number]>(
              `SELECT s.passed FROM model_samples s JOIN model_adoption_links a ON a.link=s.link
               WHERE s.experiment=? AND s.arm=1 AND a.revision=? ORDER BY s.rowid DESC LIMIT 3`,
            )
            .all(this.#key, this.adoptionRevision());
          if (recent.length === 3 && recent.every((row) => !row.passed)) {
            this.db.run('UPDATE model_settings SET frozen=1');
            this.switchTo(false, 'regression');
          }
        }
        if (
          !adopted &&
          !settings.frozen &&
          settings.mode === 'automatic' &&
          this.config.allowAutomatic === true &&
          model === this.config.candidate &&
          result.passed &&
          this.view().recommended
        )
          this.switchTo(true, 'auto_adopt');
        return true;
      })
      .immediate();
  }

  quarantine() {
    this.db
      .transaction(() => {
        this.db.run('UPDATE model_routes SET blocked=1 WHERE experiment=?', [this.#key]);
        this.switchTo(false, 'quarantine');
      })
      .immediate();
  }
}
