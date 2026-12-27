/**
 * @file db.js ledger functions against a minimal in-memory IndexedDB. The fake covers
 * only what db.js needs to open the database and use the `ledger` store.
 */
import test, { before } from 'node:test';
import assert from 'node:assert/strict';
import { settingsFrom } from '../../extension/shared/settings.js';

const stores = new Map();
let openedVersion;

class Range {
  constructor(lower, upper, lowerOpen, upperOpen) {
    Object.assign(this, { lower, upper, lowerOpen, upperOpen });
  }
  has(value) {
    if (this.lower !== undefined && (this.lowerOpen ? value <= this.lower : value < this.lower))
      return false;
    if (this.upper !== undefined && (this.upperOpen ? value >= this.upper : value > this.upper))
      return false;
    return true;
  }
  static bound = (l, u, lo, uo) => new Range(l, u, lo, uo);
  static lowerBound = (l, open) => new Range(l, undefined, open, false);
  static upperBound = (u, open) => new Range(undefined, u, false, open);
}

const reply = (request, result) =>
  queueMicrotask(() => {
    request.result = result;
    request.onsuccess?.();
  });

function objectStore(name) {
  const store = stores.get(name);
  return {
    add(value) {
      const request = {};
      const id = ++store.counter;
      store.rows.set(id, { ...structuredClone(value), id });
      reply(request, id);
      return request;
    },
    index(field) {
      return {
        getAll(range) {
          const request = {};
          const rows = [...store.rows.values()]
            .filter(row => !range || range.has(row[field]))
            .sort((a, b) => a[field] - b[field])
            .map(row => structuredClone(row));
          reply(request, rows);
          return request;
        }
      };
    }
  };
}

before(async () => {
  globalThis.IDBKeyRange = Range;
  globalThis.indexedDB = {
    open(_name, version) {
      openedVersion = version;
      const request = {};
      setTimeout(() => {
        const db = {
          objectStoreNames: { contains: name => stores.has(name) },
          createObjectStore(name) {
            stores.set(name, { counter: 0, rows: new Map() });
            return { createIndex() {} };
          },
          transaction(names) {
            const tx = { objectStore };
            tx.names = names;
            setTimeout(() => tx.oncomplete?.(), 0);
            return tx;
          }
        };
        request.result = db;
        request.onupgradeneeded?.();
        request.onsuccess?.();
      }, 0);
      return request;
    }
  };
  const { ledgerRows } = await import('../../extension/library/db.js');
  await ledgerRows(); // wait for the database to open
});

const db = () => import('../../extension/library/db.js');
const row = (provider, at, cost) => ({
  at,
  provider,
  model: 'm',
  step: 'draft',
  course: '',
  courseId: '',
  lecture: '',
  lectureId: '',
  input: 1,
  output: 1,
  cacheRead: 0,
  cacheWrite: 0,
  audioSeconds: 0,
  cost,
  priced: true
});
const at = (y, m, d, h = 12) => new Date(y, m - 1, d, h).getTime();

test('database is version 4 with the additive ledger and upload stores beside the others', () => {
  assert.equal(openedVersion, 4);
  assert.deepEqual([...stores.keys()].sort(), ['assets', 'jobs', 'ledger', 'records', 'uploads']);
});

test('appendLedger assigns increasing ids; ledgerRows filters [from, to) in time order', async () => {
  const { appendLedger, ledgerRows } = await db();
  const a = await appendLedger(row('claude', 3000, 1));
  const b = await appendLedger(row('claude', 1000, 1));
  await appendLedger(row('openai', 2000, 1));
  assert.ok(b > a);
  assert.deepEqual(
    (await ledgerRows()).map(r => r.at),
    [1000, 2000, 3000]
  );
  assert.deepEqual(
    (await ledgerRows({ from: 2000, to: 3000 })).map(r => r.at),
    [2000]
  );
  assert.deepEqual(
    (await ledgerRows({ from: 2000 })).map(r => r.at),
    [2000, 3000]
  );
  assert.deepEqual(
    (await ledgerRows({ to: 2000 })).map(r => r.at),
    [1000]
  );
  stores.get('ledger').rows.clear();
});

test('assertBudget: 80% warns, 100% pauses with budget-paused, other provider unaffected', async () => {
  const { appendLedger, assertBudget } = await db();
  const settings = settingsFrom({
    budgets: {
      claude: { credit: 100, capPercent: 100, resetDay: 10 },
      openai: { credit: 100, capPercent: 100, resetDay: 10 }
    }
  });
  const now = at(2026, 3, 20);
  assert.equal((await assertBudget(settings, 'claude', now)).state, 'ok');
  await appendLedger(row('claude', at(2026, 3, 11), 80));
  assert.equal((await assertBudget(settings, 'claude', now)).state, 'warn');
  await appendLedger(row('claude', at(2026, 3, 15), 19.99));
  assert.equal((await assertBudget(settings, 'claude', now)).state, 'warn');
  await appendLedger(row('claude', at(2026, 3, 16), 0.01));
  await assert.rejects(assertBudget(settings, 'claude', now), error => {
    assert.equal(error.code, 'budget-paused');
    assert.equal(error.retryable, false);
    assert.match(error.message, /paused for Claude/);
    assert.match(error.message, /10 Apr 2026/);
    assert.match(error.message, /captions, screenshots and your notes keep working/i);
    return true;
  });
  assert.equal((await assertBudget(settings, 'openai', now)).state, 'ok');
  stores.get('ledger').rows.clear();
});

test('assertBudget: spend before the period start is ignored, and no credit refuses AI', async () => {
  const { appendLedger, assertBudget } = await db();
  const settings = settingsFrom({
    budgets: { claude: { credit: 10, capPercent: 100, resetDay: 10 } }
  });
  await appendLedger(row('claude', at(2026, 3, 9, 23), 500));
  const now = at(2026, 3, 10, 0);
  assert.equal((await assertBudget(settings, 'claude', now)).state, 'ok');
  // the day before the reset the same spend still counts
  await assert.rejects(assertBudget(settings, 'claude', at(2026, 3, 9, 23)), /paused/);
  await assert.rejects(assertBudget(settingsFrom({}), 'claude', now), error => {
    assert.equal(error.code, 'budget-missing');
    assert.equal(error.retryable, false);
    assert.equal(error.provider, 'claude');
    assert.match(error.message, /No budget is set for Claude/);
    return true;
  });
  stores.get('ledger').rows.clear();
});
