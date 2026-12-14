import { afterEach, describe, expect, it } from 'vitest';
import { createDb } from '@/data/db';
import type { LinguaDB } from '@/data/db';
import { setWordState } from '@/data/words';
import { startSuiteSync, suiteKeepsSetting, suiteTransport } from './bridge';
import type { SuiteMessage, SuiteAnswer } from './bridge';

const open: LinguaDB[] = [];
const stops: Array<() => void> = [];
function freshDb(): LinguaDB {
  const db = createDb(`suite-${Math.random().toString(36).slice(2)}`);
  open.push(db);
  return db;
}
afterEach(async () => {
  for (const stop of stops.splice(0)) stop();
  for (const db of open.splice(0)) await db.delete();
});

/** doma.'s side, as its Bridge.handle answers: keeps what is pushed, hands over its own changes once, until acked. */
function fakeDoma(changes: Record<string, Record<string, unknown>[]> = {}) {
  const sent: SuiteMessage[] = [];
  const kept = new Map<string, Record<string, unknown>>();
  let waiting = changes;
  let acked = 0;
  const send = async (message: SuiteMessage): Promise<SuiteAnswer> => {
    sent.push(structuredClone(message));
    switch (message.type) {
      case 'hello': return { ok: true, contract: 1, cursor: acked };
      case 'push':
        for (const [table, rows] of Object.entries(message.rows ?? {})) for (const row of rows) kept.set(`${table}/${String(row.id ?? row.key)}`, row);
        return { ok: true, contract: 1, accepted: {} };
      case 'pull': return Object.keys(waiting).length ? { ok: true, contract: 1, cursor: 7, rows: waiting } : { ok: true, contract: 1, cursor: message.cursor ?? 0, rows: {} };
      case 'ack': acked = message.cursor ?? 0; waiting = {}; return { ok: true, contract: 1, cursor: acked };
    }
  };
  return { send, sent, kept, ackedAt: () => acked };
}

const memory = () => { const m = new Map<string, string>(); return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) }; };
const settled = async (until: () => boolean) => { for (let i = 0; i < 200 && !until(); i++) await new Promise((r) => setTimeout(r, 10)); };

describe('suite bridge', () => {
  it('does nothing outside doma.', () => {
    expect(suiteTransport({})).toBeNull();
    expect(suiteTransport(undefined)).toBeNull();
    expect(suiteTransport({ webkit: { messageHandlers: { domaSuite: { postMessage: async () => ({}) } } } })).not.toBeNull();
  });

  it('sends doma. every word, never API keys or device settings', async () => {
    const db = freshDb();
    await setWordState('es', 'madrugada', 1, {}, db);
    await db.settings.bulkPut([
      { key: 'apiKeys', value: { groq: 'test-not-a-real-key' }, updatedAt: 1 },
      { key: 'phrasebook.item:es:1', value: { text: 'hola' }, updatedAt: 1 },
    ] as never);
    const doma = fakeDoma();
    stops.push(startSuiteSync({ app: 'lemora', appVersion: '0.0.0-test', database: db, send: doma.send, storage: memory() }));
    await settled(() => doma.sent.some((m) => m.type === 'pull'));

    expect(doma.sent[0]).toMatchObject({ type: 'hello', app: 'lemora', contract: 1 });
    expect([...doma.kept.keys()]).toContain('words/es:madrugada');
    expect([...doma.kept.keys()]).toContain('settings/phrasebook.item:es:1');
    expect(JSON.stringify([...doma.kept.values()])).not.toContain('test-not-a-real-key');
    expect(suiteKeepsSetting('apiKeys')).toBe(false);
  });

  it('merges doma.\'s changes, newest wins, then acks', async () => {
    const db = freshDb();
    await setWordState('es', 'madrugada', 1, {}, db);
    const word = (await db.words.get('es:madrugada'))!;
    const newer = { ...word, state: 2, updatedAt: word.updatedAt + 1000 };
    const older = { ...word, id: 'es:alba', norm: 'alba', state: 2, updatedAt: 1 };
    const doma = fakeDoma({ words: [newer, older] });
    const storage = memory();
    stops.push(startSuiteSync({ app: 'lemora', appVersion: '0.0.0-test', database: db, send: doma.send, storage }));
    await settled(() => doma.ackedAt() === 7);

    expect((await db.words.get('es:madrugada'))?.state).toBe(2);
    expect((await db.words.get('es:alba'))?.state).toBe(2);
    expect(storage.getItem(`${db.name}.suite.cursor`)).toBe('7');
  });

  it('tells doma. about a change a moment after it is saved', async () => {
    const db = freshDb();
    const doma = fakeDoma();
    stops.push(startSuiteSync({ app: 'lemora', appVersion: '0.0.0-test', database: db, send: doma.send, storage: memory(), settleMs: 20 }));
    await settled(() => doma.sent.some((m) => m.type === 'pull'));
    await setWordState('es', 'orilla', 1, {}, db);
    await settled(() => doma.kept.has('words/es:orilla'));
    expect(doma.kept.get('words/es:orilla')).toMatchObject({ norm: 'orilla', state: 1 });

    await db.words.delete('es:orilla');
    await settled(() => typeof doma.kept.get('words/es:orilla')?.deletedAt === 'number');
    expect(doma.kept.get('words/es:orilla')?.deletedAt).toBeTypeOf('number');
  });

  it('stays quiet when doma. says no', async () => {
    const db = freshDb();
    const sent: SuiteMessage[] = [];
    stops.push(startSuiteSync({ app: 'lemora', appVersion: '0.0.0-test', database: db, storage: memory(), send: async (m) => { sent.push(m); return { ok: false, contract: 1, error: 'no' }; } }));
    await settled(() => sent.length > 0);
    await new Promise((r) => setTimeout(r, 30));
    expect(sent.map((m) => m.type)).toEqual(['hello']);
  });
});
