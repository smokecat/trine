import type { Database } from 'bun:sqlite';
import type { NativeEvent } from '@trine/core';
import { clip, sameAuthority, type Run } from './native-ledger.ts';

type Scope = Pick<Run,'id'|'topicId'|'projectId'|'grant'|'historyScope'>;
type Turn = {
  runId: string;
  at: number;
  engine: NativeEvent['engine'];
  request: string;
  priorUserCorrections?: string;
  clarification?: { question: string; answer: string };
  reply?: string;
  interrupted?: 'blocked'|'cancelled';
  reason?: string;
};
type History = { recent?: Turn[]; related?: Turn[]; resume?: Turn; compacted?: true };
type Options = { resume?: string; limit?: number; searchOnly?: boolean };
const recentLimit = 12;
const matchLimit = 4;

// Stream original conversational events, never a previous summary, tool payload,
// approval or worker report. Project bindings can change while a run is live.
function* turns(db: Database, scope: Scope, resume?: string) {
  if (!scope.historyScope) return;
  const rows = db.prepare<{ id: string; data: string; additions: string|null }, string[]>(`
    SELECT r.id,e.data,CASE WHEN json_extract(e.data,'$.kind')='request'
      THEN json_extract(r.data,'$.group.additions') END additions
    FROM native_runs r CROSS JOIN native_events e ON e.run=r.id
    WHERE r.topic=?1 AND r.project=?2 AND r.id<>?3 AND r.live=0
      AND ${sameAuthority("json_extract(r.data,'$.grant')",'?4')} AND json_extract(r.data,'$.historyScope')=?5
      AND (json_extract(r.data,'$.status')='answered'
        OR (r.id=?6 AND json_extract(r.data,'$.status') IN ('blocked','cancelled')))
      AND json_extract(e.data,'$.kind') IN ('request','question','answer','reply','blocked','cancelled')
    ORDER BY r.seq DESC,e.seq ASC`);
  let turn: Turn | undefined;
  let question: string | undefined;
  try {
    for (const row of rows.iterate(scope.topicId,scope.projectId ?? '',scope.id,scope.grant,scope.historyScope,resume ?? '')) {
      const event: NativeEvent = JSON.parse(row.data);
      if (event.runId !== row.id) continue;
      if (event.kind === 'request') {
        turn = {runId:row.id,at:event.at,engine:event.engine,request:event.text};
        // Group changes are accepted user commands. Never reconstruct them
        // from progress text, which can also contain model output.
        const additions: string[] = row.additions ? JSON.parse(row.additions) : [];
        if (additions.length) turn.priorUserCorrections = additions.join('\n');
        question = undefined;
      } else if (turn?.runId === row.id) {
        if (event.kind === 'question') question = event.text;
        else if (event.kind === 'answer' && question !== undefined) {
          turn.clarification = {question,answer:event.text};
          question = undefined;
        } else if (event.kind === 'reply') {
          turn.reply = event.text;
          yield turn;
          turn = undefined;
        } else if (event.kind === 'blocked' || event.kind === 'cancelled') {
          turn.interrupted = event.kind;
          turn.reason = event.text;
          yield turn;
          turn = undefined;
        }
      }
    }
  } finally {
    // Early completion leaves iterate() active on some Bun versions.
    rows.finalize();
  }
}

// Distinct words and adjacent Han pairs, including mixed-script prompts.
// Bound the work per source even for pasted documents.
function keywords(query: string) {
  const terms = new Set<string>();
  for (const [word] of query.normalize('NFKC').toLowerCase().matchAll(/\p{Script=Han}+|(?:(?!\p{Script=Han})[\p{L}\p{N}_])+/gu)) {
    if (/^\p{Script=Han}/u.test(word)) {
      let prior = '';
      for (const char of word) {
        if (prior) terms.add(prior + char);
        prior = char;
        if (terms.size === 24) break;
      }
    } else if (word.length > 1 && word.length <= 80) terms.add(word);
    if (terms.size === 24) break;
  }
  return [...terms].map(word => new RegExp(/^\w+$/.test(word) ? `\\b${word}\\b` : word,'u'));
}

function score(turn: Turn, terms: RegExp[]) {
  const text = [turn.request,turn.priorUserCorrections,turn.clarification?.question,turn.clarification?.answer,turn.reply]
    .join('\n').normalize('NFKC').toLowerCase();
  return terms.reduce((n, term) => n + Number(term.test(text)),0);
}

// Keep a window of original text around the match. Ellipses distinguish
// cut edges from quoted source. Avoid splitting UTF-16 surrogate pairs.
function excerpt(text: string, terms: RegExp[], size: number) {
  if (text.length <= size) return text;
  const normalized = text.normalize('NFKC').toLowerCase();
  const index = terms.map(term => normalized.search(term)).find(i => i >= 0) ?? 0;
  const start = Math.min(text.length-size+1,index-Math.floor(size/3));
  if (start <= 0) return clip(text,size);
  return '…' + clip(text.slice(start).replace(/^[\uDC00-\uDFFF]/,''),size-1);
}

function shorten(turn: Turn, terms: RegExp[], size: number): Turn {
  const cut = (text: string) => excerpt(text,terms,size);
  const {clarification,reply,reason} = turn;
  let {priorUserCorrections} = turn;
  if (priorUserCorrections && priorUserCorrections.length > size) {
    // An earlier match can have been superseded. Also keep the latest correction.
    const tail = priorUserCorrections.slice(-Math.floor(size/2)).replace(/^[\uDC00-\uDFFF]/,'');
    const prefix = priorUserCorrections.slice(0,priorUserCorrections.length-tail.length);
    priorUserCorrections = excerpt(prefix,terms,size-tail.length) + tail;
  }
  return {
    ...turn,request:cut(turn.request),
    ...(priorUserCorrections && {priorUserCorrections}),
    ...(reply && {reply:cut(reply)}),
    ...(reason && {reason:cut(reason)}),
    ...(clarification && {clarification:{question:cut(clarification.question),answer:cut(clarification.answer)}}),
  };
}

/** Read only the active disclosure scope. The budget measures serialized
 * UTF-16 characters, independent of provider token accounting. */
export function nativeHistory(db: Database, scope: Scope, query: string, options: Options = {}): History {
  const {limit = 12000,searchOnly} = options;
  if (!Number.isSafeInteger(limit) || limit < 20) return {};
  const terms = keywords(query);
  if (searchOnly && !terms.length) return {};
  let resume: Turn | undefined;
  const recent: Turn[] = [];
  const best: {turn: Turn; rank: number}[] = [];
  let compacted = false;
  for (const turn of turns(db,scope,searchOnly ? undefined : options.resume)) {
    // Rework names one completed attempt. Its exact answer takes priority
    // over newer turns and even perfect keyword matches from other groups.
    if (!searchOnly && turn.runId === options.resume) {
      resume = turn;
      continue;
    }
    if (!searchOnly) {
      if (recent.length < recentLimit) recent.push(turn);
      else compacted = true;
    }
    if (terms.length && (searchOnly || turn !== recent[0])) {
      const rank = score(turn,terms);
      if (rank) {
        best.push({turn,rank});
        best.sort((a,b) => b.rank - a.rank);
        if (best.length > matchLimit) best.pop();
      }
    }
    if ((!options.resume || resume || searchOnly) && (searchOnly || compacted) &&
        (!terms.length || best[matchLimit-1]?.rank === terms.length)) break;
  }
  const related = best.map(m => m.turn).filter(turn => !recent.includes(turn));
  const body: History = {
    ...(resume && {resume}),
    ...(recent.length && {recent:recent.slice().reverse()}),
    ...(related.length && {related}),
    ...(compacted && {compacted:true}),
  };
  if (JSON.stringify(body).length <= limit) return body;

  // Prefer the interrupted request, the latest exchange and relevant older
  // evidence before filling the balance with progressively shorter excerpts.
  const packed: History = {compacted:true};
  function add(key: 'resume'|'recent'|'related', turn: Turn, max: number) {
    for (let size = Math.min(max,Math.floor(limit/4)); size >= 24; size = Math.floor(size/2)) {
      const part = shorten(turn,terms,size);
      const value = key === 'resume' ? part : key === 'recent'
        ? [part,...packed.recent ?? []] : [...packed.related ?? [],part];
      if (JSON.stringify({...packed,[key]:value}).length > limit) continue;
      Object.assign(packed,{[key]:value});
      break;
    }
  }
  if (resume) add('resume',resume,1600);
  if (recent.length) add('recent',recent[0]!,1200);
  for (const {turn} of best) add('related',turn,800);
  for (const turn of recent.slice(1)) {
    if (!packed.related?.some(m => m.runId === turn.runId)) add('recent',turn,320);
  }
  return packed;
}
