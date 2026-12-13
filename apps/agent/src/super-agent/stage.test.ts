import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { cutPage, type Cut } from '@trine/core/protocol';
import { migrate } from '../../../server/src/store/schema.ts';
import { freeze } from '../../../server/src/store/freeze.ts';
import { stage } from './stage.ts';

const cut = (): Cut => ['c2a-cut-v1', 'machine', 'pair', 1, crypto.randomUUID()];

test('freeze holds one relay cut across live writes, missing pages and receiver restart', () => {
  const root = mkdtempSync(join(tmpdir(), 'cut-'));
  const path = join(root, 'stage.sqlite');
  const relay = new Database(':memory:');
  let agent = new Database(path);
  try {
    migrate(relay as never);
    const id = cut();
    expect(freeze(relay, id).pages).toEqual(['[]']);
    relay.exec(`
      INSERT INTO stream_hwm VALUES ('machine','','c2a','',4,1);
      INSERT INTO parked_frames VALUES ('machine','s','phone',2,'expired',0,10,10);
      INSERT INTO relay_frames VALUES ('other','','',1,'c2a','n','excluded',NULL,1);
      INSERT INTO relay_frames VALUES ('machine','','phone',1,'a2c','n','excluded',NULL,1);
      WITH RECURSIVE nums(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM nums WHERE n<130)
        INSERT INTO relay_frames SELECT 'machine','s','phone',n,'c2a','n','body',NULL,1 FROM nums;
    `);
    const { pages, seal } = freeze(relay, id);
    expect(pages.length).toBe(2);
    const rows = pages.flatMap(cutPage);
    expect(rows).toHaveLength(132);
    expect(rows[0]).toEqual(['high', '', '', 4]);
    expect(rows.at(-1)).toEqual(['queue', 's', 'phone', 2, 'expired', 10]);
    relay.exec("UPDATE relay_frames SET ciphertext='later'");
    const next = freeze(relay, id);
    for (const bad of [pages.slice(1), [...pages].reverse(), [pages[0]!, pages[0]!], next.pages]) {
      expect(() => stage(agent, id, seal, bad)).toThrow();
    }
    for (const n of [1, 2, 3, 4]) {
      const changed = [...id] as Cut;
      changed[n] = n === 3 ? 2 : crypto.randomUUID();
      expect(() => stage(agent, changed, seal, pages)).toThrow();
    }
    stage(agent, id, seal, pages);
    agent.close();
    agent = new Database(path);
    stage(agent, id, seal, pages);
    expect(() => stage(agent, id, next.seal, next.pages)).toThrow('Conflicting');
    agent.exec("CREATE TRIGGER interrupt BEFORE INSERT ON staged_pages WHEN NEW.page=1 BEGIN SELECT RAISE(ABORT,'cut'); END;");
    const fresh = cut();
    const second = freeze(relay, fresh);
    expect(() => stage(agent, fresh, second.seal, second.pages)).toThrow();
    expect(agent.query('SELECT count(*) FROM staged_cuts').values()).toEqual([[1]]);
    expect(agent.query('SELECT count(*) FROM staged_pages').values()).toEqual([[2]]);
    agent.exec('DELETE FROM staged_pages WHERE page=1');
    expect(() => stage(agent, id, seal, pages)).toThrow('Damaged');
  } finally {
    relay.close();
    agent.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('an oversized cut releases the relay statement without changing stored frames', () => {
  const db = new Database(':memory:');
  try {
    migrate(db as never);
    db.run("INSERT INTO relay_frames VALUES ('machine','','',1,'c2a','n',?,NULL,1)", ['x'.repeat(262144)]);
    expect(() => freeze(db, cut())).toThrow('large');
    expect(db.query('SELECT length(ciphertext) FROM relay_frames').values()).toEqual([[262144]]);
    db.exec('DELETE FROM relay_frames');
    expect(freeze(db, cut()).pages).toEqual(['[]']);
  } finally { db.close(); }
});
