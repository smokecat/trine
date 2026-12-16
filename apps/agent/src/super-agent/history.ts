import type { Database } from 'bun:sqlite';
import type { SuperChange, SuperQuery, SuperView } from '@trine/core/protocol';

type History = Extract<SuperView, { type: 'history' }>;
type Query = Extract<SuperQuery, { type: 'history' }>;
type Entry = { cursor: number; task: string | null };

// Links are keyed by UUID, not by timeline position. Maintain a derived
// index even when an older agent writes the database after a downgrade.
export function installHistory(db: Database) {
  if (db.query("SELECT 1 FROM sqlite_schema WHERE name='topic_tasks'").get()) return;
  db.exec(`
    CREATE INDEX matter_digest ON task_matters(digest,taskId);
    CREATE INDEX reply_task ON planner_replies(taskId,cursor);
    CREATE INDEX event_kind ON events(kind,cursor);
    CREATE INDEX object_kind ON events(objectId,kind,cursor);
    CREATE TABLE topic_tasks(topic TEXT, cursor INTEGER, task TEXT,
      PRIMARY KEY(topic,cursor), UNIQUE(task,topic));
    CREATE INDEX active_tasks ON tasks(id) WHERE status IN ('running','queued','checking','verifying');
    CREATE VIEW linked_tasks AS SELECT l.conversationId topic,e.cursor,l.taskId task
      FROM links l JOIN tasks t ON t.id=l.taskId JOIN events e ON e.objectId=t.id AND e.kind='task.create';
    INSERT INTO topic_tasks SELECT * FROM linked_tasks;
    CREATE TRIGGER index_creation AFTER INSERT ON events WHEN new.kind='task.create' BEGIN
      INSERT INTO topic_tasks SELECT * FROM linked_tasks WHERE task=new.objectId;
    END;
    CREATE TRIGGER index_link AFTER INSERT ON links BEGIN
      INSERT INTO topic_tasks SELECT * FROM linked_tasks WHERE task=new.taskId AND topic=new.conversationId;
    END;
  `);
}

export function readHistory(
  db: Database,
  query: Query,
  head: { epoch: string; cursor: number },
  read: (q: SuperQuery) => SuperView | undefined,
): History | undefined {
  if (query.id !== head.epoch) return;
  const { id, limit } = query;
  const page: History = { type: 'history', id, cursor: head.cursor, topics: [], tasks: [], messages: [], activity: [] };
  const topics = `SELECT c.id,c.title,e.cursor FROM events e JOIN conversations c ON c.id=e.objectId
    WHERE e.kind='conversation.create' AND NOT EXISTS
    (SELECT 1 FROM events a WHERE a.objectId=c.id AND a.kind='conversation.archive')`;
  type Topic = History['topics'][number];
  const end = head.cursor + 1;
  page.topics = db
    .query<Topic, [number]>(topics + ' AND e.cursor<? ORDER BY e.cursor DESC LIMIT 51')
    .all(query.topicBefore ?? end);
  if (page.topics.length > 50) {
    page.topics.pop();
    page.moreTopics = page.topics.at(-1)!.cursor;
  }
  if (query.topic === null) return page;
  const selected = query.topic && db.query<Topic, [string]>(topics + ' AND e.objectId=?').get(query.topic);
  if (selected && !page.topics.some((t) => t.id === selected.id)) page.topics.push(selected);
  const topic = selected ? selected.id : page.topics[0]?.id;
  if (!topic) return page;
  page.selected = topic;
  const active = db
    .query<Entry, [string, number]>(
      `SELECT cursor,task FROM tasks INDEXED BY active_tasks CROSS JOIN topic_tasks ON task=id
     WHERE status IN ('running','queued','checking','verifying') AND topic=? AND cursor<? ORDER BY cursor DESC LIMIT 5`,
    )
    .all(topic, query.activeBefore ?? end);
  if (active.length > 4) {
    active.pop();
    page.moreActive = active.at(-1)!.cursor;
  }
  const focus =
    query.locate === undefined
      ? null
      : db
          .query<Entry, [string, string | number]>(
            `SELECT cursor,task FROM topic_tasks WHERE topic=? AND ${typeof query.locate === 'number' ? 'cursor' : 'task'}=?`,
          )
          .get(topic, query.locate);
  const before = query.before ?? end;
  const entries = db
    .query<Entry, [string, number, string, number, number]>(
      `
    SELECT cursor,task FROM topic_tasks WHERE topic=? AND cursor<?
    UNION ALL SELECT cursor,NULL FROM messages WHERE conversationId=? AND cursor<?
    ORDER BY cursor DESC LIMIT ?`,
    )
    .all(topic, before, topic, before, limit + 1);
  // Reserve space for topic labels, active tasks and pilot workflow decoration.
  let remaining = 320 * 1024;
  const seen = new Set<string>();
  function append({ cursor, task }: Entry, required = false) {
    if (task) {
      if (seen.has(task)) return true;
      const view = read({
        type: 'task',
        id: task,
        limit: 100,
        ownership: query.ownership,
        plannerUsage: query.plannerUsage,
        totalUsage: query.totalUsage,
      });
      if (view?.type !== 'task') throw Error('Task unavailable');
      const changes = db
        .query<SuperChange, [string]>(
          "SELECT cursor,kind,objectId,at FROM events WHERE objectId=? AND kind LIKE 'task.%' ORDER BY cursor DESC LIMIT 9",
        )
        .all(task)
        .reverse();
      if (changes[0]?.cursor !== cursor)
        changes.unshift(
          db.query<SuperChange, [number]>('SELECT cursor,kind,objectId,at FROM events WHERE cursor=?').get(cursor)!,
        );
      const size = Buffer.byteLength(JSON.stringify([view, changes]));
      if (!required && size > remaining) return false;
      remaining -= size;
      page.tasks.push(view);
      page.activity.push(...changes);
      seen.add(task);
    } else {
      const view = read({ type: 'messages', id: topic!, after: cursor - 1, limit: 1 });
      const message = view?.type === 'messages' && view.messages[0];
      if (!message || message.cursor !== cursor) throw Error('Message unavailable');
      const size = Buffer.byteLength(JSON.stringify(message));
      if (!required && size > remaining) return false;
      remaining -= size;
      page.messages.push(message);
    }
    return true;
  }
  if (focus) append(focus, true);
  for (const row of active) append(row, true);
  for (const [index, row] of entries.entries()) {
    if (index === limit || !append(row, index === 0)) {
      page.before = entries[index - 1]!.cursor;
      break;
    }
  }
  page.messages.reverse();
  return page;
}
