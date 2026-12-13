import { z } from 'zod';
import type { Database } from 'bun:sqlite';
import type { Tier } from './controller.ts';

export type Scope = { topic: string; project: string; fingerprint: string; revision: number };
export type Entry = { id: string; text: string };
export type Source = { id: string; sourceRevision: number; excerpt?: boolean };
export type Match = Entry & Source;
const recentTurns = 12;
const matchLimit = 4;
const summarySchema = z.array(z.strictObject({
  kind: z.enum(['fact', 'decision', 'open']), id: z.string().min(1).max(128),
  sourceRevision: z.number().int().positive(), text: z.string().trim().min(1).max(512),
})).min(1).max(12);
export type Segment = NonNullable<ReturnType<ContextJournal['segment']>>;
export type Request = {
  summary?: z.infer<typeof summarySchema>;
  goal: string;
  steps: string[];
  constraints: Entry[];
  references?: (Entry & Source)[];
  escalation?: string;
};
export type Preset = 'balanced' | 'conservative' | 'aggressive';

export const segmentSchema = `
  ALTER TABLE context_entries ADD COLUMN sourceRevision INTEGER NOT NULL DEFAULT 1;
  CREATE TABLE IF NOT EXISTS context_segments (
    scope TEXT NOT NULL, firstSeq INTEGER NOT NULL, lastSeq INTEGER NOT NULL,
    sources TEXT NOT NULL, PRIMARY KEY(scope,lastSeq)
  );
  CREATE TRIGGER IF NOT EXISTS invalidate_segment_delete AFTER DELETE ON context_entries BEGIN
    DELETE FROM context_segments WHERE scope=OLD.scope AND lastSeq>=OLD.sequence;
  END;
`;

export const recallSchema = `
  DROP TRIGGER IF EXISTS invalidate_segment_update;
  CREATE TRIGGER IF NOT EXISTS invalidate_segment_update AFTER UPDATE OF kind,text,sourceRevision ON context_entries BEGIN
    DELETE FROM context_segments WHERE scope=OLD.scope AND lastSeq>=OLD.sequence;
  END;
  ALTER TABLE context_entries ADD COLUMN excerptEnd INTEGER;
  CREATE TABLE context_removed (
    scope TEXT NOT NULL, id TEXT NOT NULL, revision INTEGER NOT NULL, PRIMARY KEY(scope,id)
  );
  CREATE TRIGGER remember_removed BEFORE DELETE ON context_entries BEGIN
    INSERT OR REPLACE INTO context_removed VALUES (OLD.scope,OLD.id,OLD.sourceRevision);
  END;
`;

export const initialContextSchema = `
  CREATE TABLE context_versions (scope TEXT PRIMARY KEY, version INTEGER NOT NULL);
  CREATE TABLE context_entries (
    scope TEXT NOT NULL, id TEXT NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL,
    sequence INTEGER PRIMARY KEY AUTOINCREMENT, UNIQUE(scope,id)
  );
  CREATE INDEX context_order ON context_entries(scope,kind,sequence);
  ${segmentSchema}
`;

export const summaryMigration = 'ALTER TABLE context_segments ADD COLUMN summary TEXT;';
export const contextSchema = initialContextSchema + recallSchema + summaryMigration;

function key(s: Scope) {
  return JSON.stringify([s.topic, s.project, s.fingerprint, s.revision]);
}

// Count distinct words and adjacent Han pairs, independent of the host locale.
function terms(text: string) {
  const tokens = new Set<string>();
  for (const run of text.normalize('NFKC').toLowerCase().match(/\p{Script=Han}+|(?:(?!\p{Script=Han})[\p{L}\p{N}_])+/gu) ?? []) {
    if (!/^\p{Script=Han}/u.test(run)) {
      if ([...run].length > 1) tokens.add(run);
      continue;
    }
    let previous = '';
    for (const char of run) {
      if (previous) tokens.add(previous + char);
      previous = char;
    }
  }
  return tokens;
}

// Machine-authored synthetic records only. A turn is atomic. Replacing a
// stable source ID also removes the old text from the retrieval index.
export class ContextJournal {
  constructor(private db: Database) {}

  put(scope: Scope, id: string, kind: 'constraint' | 'turn' | 'memory', text: string) {
    if (!id.trim() || id.length > 128 || !text.trim() || text.length > 8192) throw Error('Invalid record');
    this.change(scope, () => this.db.run(
      `INSERT INTO context_entries(scope,id,kind,text,sourceRevision)
       VALUES (?,?,?,?,COALESCE((SELECT revision+1 FROM context_removed WHERE scope=? AND id=?),1))
       ON CONFLICT(scope,id) DO UPDATE SET kind=excluded.kind,text=excluded.text,
         excerptEnd=NULL,sourceRevision=sourceRevision+1`, [key(scope), id, kind, text, key(scope), id]));
  }

  remove(scope: Scope, id: string) {
    this.change(scope, () => this.db.run('DELETE FROM context_entries WHERE scope=? AND id=?', [key(scope), id]));
  }

  private change(scope: Scope, write: () => void) {
    this.db.transaction(() => {
      write();
      this.db.run(`INSERT INTO context_versions VALUES (?,1)
        ON CONFLICT(scope) DO UPDATE SET version=version+1`, [key(scope)]);
    }).immediate();
  }

  version(scope: Scope) {
    return this.db.query<{ version: number }, [string]>('SELECT version FROM context_versions WHERE scope=?')
      .get(key(scope))?.version ?? 0;
  }

  // Each manifest is its own checkpoint. Keep source order on edits and
  // rebuild only the affected suffix. Never summarize a previous manifest.
  private seal(scope: string) {
    const next = this.db.transaction(() => {
      const rows = this.db.query<{ sequence: number; id: string; sourceRevision: number }, [string, string]>(
        `SELECT sequence,id,sourceRevision FROM context_entries WHERE scope=? AND kind='turn'
         AND sequence>COALESCE((SELECT MAX(lastSeq) FROM context_segments WHERE scope=?),0)
         ORDER BY sequence LIMIT 12`).all(scope, scope);
      if (rows.length < 12) return false;
      this.db.run('INSERT INTO context_segments(scope,firstSeq,lastSeq,sources) VALUES (?,?,?,?)',
        [scope, rows[0]!.sequence, rows.at(-1)!.sequence, JSON.stringify(rows)]);
      return true;
    });
    while (next.immediate()) { /* resume from the committed high-water mark */ }
  }

  // Resolve a versioned anchor only after read() has sealed complete segments.
  segment(scope: Scope, anchor: Pick<Source, 'id' | 'sourceRevision'>) {
    const k = key(scope);
    const row = this.db.query<{ lastSeq: number; sources: string; summary: string | null }, [string, string, number]>(
      `SELECT lastSeq,sources,summary FROM context_segments WHERE scope=?1 AND
       (SELECT sequence FROM context_entries WHERE scope=?1 AND kind='turn' AND id=?2 AND sourceRevision=?3)
       BETWEEN firstSeq AND lastSeq`).get(k, anchor.id, anchor.sourceRevision);
    if (!row) return;
    const originals = this.db.query<Entry & Source & { sequence: number }, [string, number]>(
      `SELECT sequence,id,sourceRevision,text FROM context_entries WHERE scope=? AND kind='turn'
       AND sequence<=? ORDER BY sequence DESC LIMIT 12`).all(k, row.lastSeq).reverse();
    const manifest = originals.map(({ sequence, id, sourceRevision }) => ({ sequence, id, sourceRevision }));
    if (manifest.length !== 12 || JSON.stringify(manifest) !== row.sources) return;
    const validate = (value: unknown) => {
      const parsed = summarySchema.safeParse(value);
      if (parsed.success && parsed.data.every(item => originals.some(source =>
        source.id === item.id && source.sourceRevision === item.sourceRevision && source.text.includes(item.text)))) {
        return parsed.data;
      }
    };
    return {
      key: JSON.stringify([k, row.sources]),
      originals: originals.map(({ id, sourceRevision, text }) => ({ id, sourceRevision, text })),
      cached: row.summary === null ? undefined : validate(JSON.parse(row.summary)),
      save: (value: unknown) => {
        const items = validate(value);
        if (items && this.db.run(`UPDATE context_segments SET summary=?
          WHERE scope=? AND lastSeq=? AND sources=? AND summary IS NULL`,
          [JSON.stringify(items), k, row.lastSeq, row.sources]).changes) return items;
      },
    };
  }

  // Cache only an offset into the original text. A deferred extraction can
  // never publish a result against a replacement or a reused source ID.
  prepareExcerpt(scope: Scope, source: Source) {
    const row = this.db.query<{ sequence: number; text: string }, [string, string, number]>(
      `SELECT sequence,text FROM context_entries WHERE scope=? AND kind='turn'
       AND id=? AND sourceRevision=? AND excerptEnd IS NULL`).get(key(scope), source.id, source.sourceRevision);
    if (!row) return;
    const revision = source.sourceRevision;
    return () => {
      const sentence = row.text.match(/^[\s\S]*?(?:[。！？]|[.!?](?=\s|$)|\n)/u)?.[0];
      const end = sentence?.trim() ? sentence.length : row.text.length;
      return this.db.run(`UPDATE context_entries SET excerptEnd=?
        WHERE sequence=? AND sourceRevision=? AND excerptEnd IS NULL`, [end, row.sequence, revision]).changes === 1;
    };
  }

  private related(scope: Scope, goal: string, required: Map<string, Match>) {
    const target = terms(goal);
    if (!target.size) return [];
    // Stream older turns newest first. Equal scores keep their source order.
    const rows = this.db.prepare<Match, [string]>(
      `SELECT id,text,sourceRevision FROM context_entries WHERE scope=? AND kind='turn'
       ORDER BY sequence DESC LIMIT -1 OFFSET ${recentTurns}`);
    const best: { row: Match; score: number }[] = [];
    try {
      for (const row of rows.iterate(key(scope))) {
        if (required.has(row.id)) continue;
        let score = 0;
        for (const term of terms(row.text)) if (target.has(term)) score++;
        if (!score || (best.length === matchLimit && score <= best.at(-1)!.score)) continue;
        best.push({ row, score });
        best.sort((a, b) => b.score - a.score);
        if (best.length > matchLimit) best.pop();
        // No older turn can outrank a full set of perfect matches.
        if (best.length === matchLimit && best.at(-1)!.score === target.size) break;
      }
    } finally {
      // Breaking out of iterate() can leave the statement active on Bun 1.3.
      rows.finalize();
    }
    return best.map(item => item.row);
  }

  read(scope: Scope, memory: boolean, sources: readonly Source[] = [], goal?: string) {
    this.seal(key(scope));
    return this.db.transaction(() => {
      const list = (kind: string, count: number) => this.db.query<Entry, [string, string, number]>(
        'SELECT id,text FROM context_entries WHERE scope=? AND kind=? ORDER BY sequence DESC LIMIT ?',
      ).all(key(scope), kind, count);
      const constraints = list('constraint', 257);
      if (constraints.length > 256) throw Error('Too many mandatory records');
      const version = this.version(scope);
      const missing = { version, constraints, recent: [], required: [], related: [], missing: true };
      if (sources.length > 32) return missing;
      const required = new Map<string, Entry & Source>();
      for (const { id, sourceRevision, excerpt } of sources) {
        if (!Number.isSafeInteger(sourceRevision) || sourceRevision < 1) return missing;
        const previous = required.get(id);
        if (previous && previous.sourceRevision !== sourceRevision) return missing;
        if (previous && (!previous.excerpt || excerpt)) continue;
        if (excerpt) this.prepareExcerpt(scope, { id, sourceRevision })?.();
        const row = this.db.query<Entry & Source & { excerptEnd: number | null }, [string, string, number]>(
          `SELECT id,text,sourceRevision,excerptEnd FROM context_entries
           WHERE scope=? AND kind='turn' AND id=? AND sourceRevision=?`).get(key(scope), id, sourceRevision);
        if (!row) return missing;
        if (excerpt && row.excerptEnd === null) return missing;
        required.set(id, excerpt
          ? { id, sourceRevision, excerpt: true, text: row.text.slice(0, row.excerptEnd!) }
          : { id, sourceRevision, text: row.text });
      }
      const recent = [...list('turn', recentTurns), ...(memory ? list('memory', 4) : [])];
      return { version, constraints, required: [...required.values()], missing: false,
        related: goal ? this.related(scope, goal, required) : [],
        recent: recent.filter(entry => !required.has(entry.id)) };
    })();
  }
}

// All limits except total are input ceilings after any native reserves.
// Output includes shared reasoning. Overhead includes tools and safety margin.
export interface Limits {
  total?: number;
  input?: number;
  compact?: number;
  output: number;
  overhead: number;
}

export function capacity(limits: Limits) {
  const { total, input, compact, output, overhead } = limits;
  if (![output, overhead, total ?? 0, input ?? 0, compact ?? 0].every(n => Number.isSafeInteger(n) && n >= 0)) return 0;
  if (total === undefined && input === undefined) return 0;
  return Math.max(0, Math.min(total === undefined ? Infinity : total - output,
    input ?? Infinity, compact ?? Infinity) - overhead);
}

const start = { fast: 8000, standard: 24000, deep: 48000 };
const balanced = { fast: 32000, standard: 128000, deep: 256000 };

export function inputCeiling(tier: Tier, preset: Preset, available: number) {
  return Math.min(available, balanced[tier] * { conservative: 0.5, balanced: 1, aggressive: 2 }[preset]);
}

// Synthetic adapters count UTF-8 bytes over the exact serialized request.
// Never infer a real tokenizer's capacity from this measure.
export function assemble(request: Request, recent: Entry[], tier: Tier, preset: Preset, available: number,
  matches: Match[] = [], fits: (body: string) => boolean = () => true) {
  const hard = inputCeiling(tier, preset, available);
  const history: Entry[] = [];
  let body = JSON.stringify({ ...request, history });
  let used = Buffer.byteLength(body);
  if (!Number.isSafeInteger(hard) || used > hard || !fits(body)) return;
  const budget = Math.min(hard, [start[tier], 16000, 32000, 64000, 128000, 256000, 512000]
    .find(size => size >= used) ?? hard);
  const related: Match[] = [];
  for (const entry of matches) {
    if (request.summary?.some(item => item.id === entry.id)) continue;
    const next = JSON.stringify({ ...request, related: [...related, entry], history });
    if (Buffer.byteLength(next) > budget || !fits(next)) continue;
    related.push(entry);
    body = next;
    used = Buffer.byteLength(body);
  }
  const base = related.length ? { ...request, related } : request;
  for (const entry of recent) {
    const next = JSON.stringify({ ...base, history: [entry, ...history] });
    if (Buffer.byteLength(next) > budget || !fits(next)) break;
    history.unshift(entry);
    body = next;
    used = Buffer.byteLength(body);
  }
  return { body, used, budget, history, related };
}
