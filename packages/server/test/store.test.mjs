import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSyncServer, memoryStore, sqliteStore } from '@syncline/server';
import { openSqlite } from '../../../test/support/http-server.mjs';
import { storeContract } from '../../../test/support/store-contract.mjs';

storeContract('memoryStore', memoryStore);

const Database = await openSqlite();
const skip = Database ? false : 'this Node version has no node:sqlite';
if (Database) storeContract('sqliteStore', () => sqliteStore(new Database(':memory:')));

const request = (clientId, rest) => ({ protocol: 1, schemaVersion: 1, clientId, ...rest });
const put = (clientId, seq, recordId, fields) => ({ opId: `${clientId}-${seq}`, clientId, seq, collection: 'items', recordId, kind: 'put', fields, baseVersion: null, hlc: `001733900000000:${String(seq).padStart(5, '0')}:${clientId}` });

test('sqliteStore: data and dedupe survive a restart, and two connections share one file', { skip }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'syncline-'));
  const open = () => {
    const db = new Database(join(dir, 'sync.db'));
    return { db, server: createSyncServer({ collections: { items: {} }, store: sqliteStore(db) }) };
  };
  const ctx = { userId: 'u' };
  const a = open();
  const first = request('A', { ops: [put('A', 1, 'r1', { n: 1 })] });
  assert.equal((await a.server.push(first, ctx)).body.results[0].status, 'applied');
  a.db.close();

  const b = open();
  const c = open();
  assert.equal((await b.server.push(first, ctx)).body.results[0].status, 'duplicate');
  await Promise.all([1, 2, 3, 4, 5].flatMap((n) => [
    b.server.push(request('B', { ops: [put('B', n, `b${n}`, { n })] }), ctx),
    c.server.push(request('C', { ops: [put('C', n, `c${n}`, { n })] }), ctx),
  ]));
  const records = await b.server.records();
  assert.equal(records.length, 11);
  assert.deepEqual(records.map((r) => r.version), Array.from({ length: 11 }, (_, i) => i + 1), 'versions are unique and have no holes');
  b.db.close();
  c.db.close();
  rmSync(dir, { recursive: true });
});

test('sqliteStore: refuses an unsafe table prefix and a newer table layout', { skip }, () => {
  assert.throws(() => sqliteStore(new Database(':memory:'), { tablePrefix: 'x; DROP TABLE y' }), /tablePrefix/);
  const db = new Database(':memory:');
  sqliteStore(db, { tablePrefix: 'app_' });
  db.exec("UPDATE app_meta SET value = '99' WHERE key = 'layout'");
  assert.throws(() => sqliteStore(db, { tablePrefix: 'app_' }), /layout 99/);
});
