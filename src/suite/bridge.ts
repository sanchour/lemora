/**
 * The suite bridge: when this app runs inside doma. (the suite's Mac home), it tells doma. what changed and merges what
 * was changed in doma. (a word marked known, a list renamed). Anywhere else (a browser, a phone) it does nothing.
 *
 * The messages are doma.'s CONTRACT.md section 5: `hello`, `push`, `pull`, `ack`. A hosted app reaches doma. through its
 * window's `domaSuite` message handler; the desktop app through its Rust command `suite_bridge`, which adds doma.'s token.
 * What comes back is merged with the same rules as restoring a backup (newest edit wins, logs are joined), in one
 * transaction. No new table and no new database version: the cursor lives in localStorage.
 */
import { BACKUP_POLICIES, restoreBackup } from '@/data/backup';
import type { ParsedBackup } from '@/data/backup';
import { db as defaultDb } from '@/data/db';
import type { LinguaDB, TableName } from '@/data/db';

export const SUITE_CONTRACT = 1;

/** The tables doma. keeps (its CONTRACT.md section 2). Everything else stays in the app. */
export const SUITE_TABLES: readonly string[] = [
  'languages', 'words', 'sightings', 'folders', 'decks', 'notes', 'cards', 'reviewLogs', 'sessions', 'dailyStats', 'evidence',
  'goals', 'journeyEvents', 'studyLogs', 'texts', 'readingProgress', 'songs', 'listens', 'libraryItems', 'stations', 'media',
  'playbackProgress', 'chats', 'journalEntries', 'settings',
];

/** Of the settings, only phrasebook and notebook items go to doma.: never API keys or device settings. */
export const suiteKeepsSetting = (key: string): boolean => key.startsWith('phrasebook.item:') || key.startsWith('notebook.item:');

type Row = Record<string, unknown>;
type Rows = Record<string, Row[]>;

export interface SuiteMessage {
  type: 'hello' | 'push' | 'pull' | 'ack';
  app: string;
  appVersion?: string;
  contract?: number;
  dbVersion?: number;
  rows?: Rows;
  extras?: Record<string, unknown>;
  cursor?: number;
}

export interface SuiteAnswer {
  ok: boolean;
  contract: number;
  cursor?: number;
  rows?: Rows;
  accepted?: Record<string, number>;
  error?: string;
}

export type SuiteSend = (message: SuiteMessage) => Promise<SuiteAnswer>;

interface SuiteWindow {
  webkit?: { messageHandlers?: { domaSuite?: { postMessage(message: unknown): Promise<unknown> } } };
  __TAURI_INTERNALS__?: { invoke(command: string, args?: Record<string, unknown>): Promise<unknown> };
}

/** How to reach doma. from here, or null when this isn't running inside doma. (or the desktop app on a Mac). */
export function suiteTransport(target: unknown = typeof window === 'undefined' ? undefined : window): SuiteSend | null {
  const w = target as SuiteWindow | undefined;
  const handler = w?.webkit?.messageHandlers?.domaSuite;
  if (handler) return async (message) => (await handler.postMessage(message)) as SuiteAnswer;
  const tauri = w?.__TAURI_INTERNALS__;
  const mac = typeof navigator !== 'undefined' && /Mac/i.test(navigator.platform || navigator.userAgent);
  if (tauri && mac) return async (message) => JSON.parse((await tauri.invoke('suite_bridge', { message: JSON.stringify(message) })) as string) as SuiteAnswer;
  return null;
}

export interface SuiteOptions {
  /** The app's id in doma.'s registry (`lemora`, `sonus`). */
  app: string;
  appVersion: string;
  database?: LinguaDB;
  send?: SuiteSend | null;
  /** State kept outside the tables, sent with each push (sonuxo max's Learn it progress). */
  extras?: () => Record<string, unknown> | undefined;
  /** How often to collect doma.'s changes while open. */
  everyMs?: number;
  /** How long after a change to tell doma. */
  settleMs?: number;
  /** Where the cursor is kept. */
  storage?: Pick<Storage, 'getItem' | 'setItem'>;
}

const BATCH = 1000;

/**
 * Starts syncing with doma. if this runs inside it, and returns how to stop. On start: hello, everything doma. keeps
 * (doma. ignores what it already has), then doma.'s changes. After that: each change a moment after it is saved, doma.'s
 * changes every minute and when the window comes back.
 */
export function startSuiteSync(options: SuiteOptions): () => void {
  const send = options.send === undefined ? suiteTransport() : options.send;
  if (!send) return () => {};
  const database = options.database ?? defaultDb;
  const storage = options.storage ?? (typeof localStorage === 'undefined' ? undefined : localStorage);
  const cursorKey = `${database.name}.suite.cursor`;
  const tables = SUITE_TABLES.filter((name) => database.tables.some((t) => t.name === name) && BACKUP_POLICIES[name as TableName]?.policy !== 'skip') as TableName[];
  const keyName = (name: TableName) => BACKUP_POLICIES[name].key;
  const keeps = (name: TableName, row: Row | undefined) => !!row && (name !== 'settings' || suiteKeepsSetting(String(row.key)));

  let stopped = false;
  let ready = false;
  let cursor = Number(storage?.getItem(cursorKey) ?? 0) || 0;
  let queue: Promise<unknown> = Promise.resolve();
  let settle: ReturnType<typeof setTimeout> | undefined;
  const changed = new Map<TableName, Set<string>>();
  const removed = new Map<TableName, Map<string, Row>>();

  const run = (work: () => Promise<void>) => {
    queue = queue.then(() => (stopped ? undefined : work())).catch(() => { ready = false; });
    return queue;
  };

  const hello = async () => {
    const answer = await send({ type: 'hello', app: options.app, appVersion: options.appVersion, contract: SUITE_CONTRACT, dbVersion: database.verno });
    if (!answer.ok) throw new Error(answer.error ?? 'doma. said no');
    if (typeof answer.cursor === 'number' && answer.cursor < cursor) cursor = answer.cursor;
    ready = true;
  };

  const push = async (rows: Rows, withExtras = false) => {
    for (const [name, list] of Object.entries(rows)) {
      for (let i = 0; i < list.length; i += BATCH) {
        const answer = await send({ type: 'push', app: options.app, rows: { [name]: list.slice(i, i + BATCH) } });
        if (!answer.ok) throw new Error(answer.error ?? 'doma. refused the rows');
      }
    }
    const extras = withExtras ? options.extras?.() : undefined;
    if (extras && Object.keys(extras).length) {
      const answer = await send({ type: 'push', app: options.app, extras });
      if (!answer.ok) throw new Error(answer.error ?? 'doma. refused the rest');
    }
  };

  const pushAll = async () => {
    const rows: Rows = {};
    for (const name of tables) {
      const list = ((await database.table(name).toArray()) as Row[]).filter((row) => keeps(name, row));
      if (list.length) rows[name] = list.map(strip);
    }
    await push(rows, true);
  };

  const pushChanged = async () => {
    if (!changed.size && !removed.size) return;
    const keys = new Map(changed);
    const gone = new Map(removed);
    changed.clear();
    removed.clear();
    const rows: Rows = {};
    const now = Date.now();
    for (const name of new Set([...keys.keys(), ...gone.keys()])) {
      const wanted = [...(keys.get(name) ?? [])];
      const found = wanted.length ? ((await database.table(name).bulkGet(wanted)) as Array<Row | undefined>) : [];
      const list = found.filter((row) => keeps(name, row)).map((row) => strip(row!));
      // A row deleted outright reaches doma. as deleted, so doma. stops showing it.
      for (const [key, row] of gone.get(name) ?? []) {
        if (!found[wanted.indexOf(key)] && keeps(name, row)) list.push({ ...strip(row), deletedAt: now, updatedAt: now });
      }
      if (list.length) rows[name] = list;
    }
    try {
      await push(rows, true);
    } catch (error) {
      // Try these again next time.
      for (const [name, set] of keys) for (const key of set) mark(changed, name, key);
      for (const [name, map] of gone) for (const [key, row] of map) removedOf(name).set(key, row);
      throw error;
    }
  };

  const pull = async () => {
    const answer = await send({ type: 'pull', app: options.app, cursor });
    if (!answer.ok) throw new Error(answer.error ?? 'doma. refused');
    const rows = answer.rows ?? {};
    const incoming = Object.fromEntries(Object.entries(rows).filter(([name, list]) => tables.includes(name as TableName) && list.length)) as ParsedBackup['tables'];
    if (Object.keys(incoming).length) {
      await restoreBackup({ manifest: { app: 'lingua', format: 1, dbVersion: database.verno, exportedAt: Date.now(), deviceId: 'doma', counts: {}, includesMedia: false, includesApiKeys: false }, tables: incoming } as unknown as ParsedBackup, 'merge', database, false);
    }
    if (typeof answer.cursor === 'number' && answer.cursor !== cursor) {
      if (Object.keys(rows).length) await send({ type: 'ack', app: options.app, cursor: answer.cursor });
      cursor = answer.cursor;
      storage?.setItem(cursorKey, String(cursor));
    }
  };

  const sync = (full = false) => run(async () => {
    if (!ready) {
      await hello();
      full = true;
    }
    if (full) await pushAll(); else await pushChanged();
    await pull();
  });

  function mark(into: Map<TableName, Set<string>>, name: TableName, key: string) {
    let set = into.get(name);
    if (!set) into.set(name, (set = new Set()));
    set.add(key);
  }
  function removedOf(name: TableName) {
    let map = removed.get(name);
    if (!map) removed.set(name, (map = new Map()));
    return map;
  }
  const soon = () => {
    if (settle) clearTimeout(settle);
    settle = setTimeout(() => { settle = undefined; if (ready) void sync(); }, options.settleMs ?? 2000);
  };

  const listeners = tables.map((name) => {
    const table = database.table(name);
    const key = keyName(name);
    const creating = (_key: unknown, row: Row) => { if (row?.[key] !== undefined) { mark(changed, name, String(row[key])); soon(); } };
    const updating = (_mods: object, primKey: unknown) => { mark(changed, name, String(primKey)); soon(); };
    const deleting = (primKey: unknown, row: Row) => { removedOf(name).set(String(primKey), row); soon(); };
    table.hook('creating', creating);
    table.hook('updating', updating);
    table.hook('deleting', deleting);
    return () => { table.hook.creating.unsubscribe(creating); table.hook.updating.unsubscribe(updating); table.hook.deleting.unsubscribe(deleting); };
  });

  const visible = () => { if (typeof document === 'undefined' || document.visibilityState === 'visible') void sync(); };
  if (typeof document !== 'undefined') document.addEventListener('visibilitychange', visible);
  const timer = setInterval(() => void sync(), options.everyMs ?? 60_000);
  void sync(true);

  return () => {
    stopped = true;
    clearInterval(timer);
    if (settle) clearTimeout(settle);
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', visible);
    for (const off of listeners) off();
  };
}

/** Binary data never travels to doma. */
function strip(row: Row): Row {
  if (!Object.values(row).some((value) => typeof Blob !== 'undefined' && value instanceof Blob)) return row;
  return Object.fromEntries(Object.entries(row).filter(([, value]) => !(value instanceof Blob)));
}
