/**
 * @file A small in-memory IndexedDB for the unit tests of db.js. Install it with `installFakeIdb`
 * before the module under test is imported.
 */
import assert from 'node:assert/strict';

/** The object stores by name, each `{ keyPath, rows: Map, counter }`. */
export const stores = new Map();
/**
 * `full` stands for full storage, as Chrome answers it (seen in Chrome 159): a transaction that
 * puts anything, however small, is undone as a whole when it would commit, with a
 * QuotaExceededError that has no message. Reads and deletions still work. As a function of the key it
 * refuses only the transactions that put such a record. `slow` answers each request
 * one turn of the event loop later, and commits a write one turn after that, so a test can act at
 * every point of a save.
 */
export const disk = { full: false, slow: false };
/**
 * Runs an answer when the disk gives it.
 *
 * @param {() => void} answer What to run.
 */
const soon = answer => (disk.slow ? setImmediate(answer) : queueMicrotask(answer));

/** The part of IDBKeyRange that db.js uses; both bounds are inclusive. */
class Range {
  constructor(lower, upper) {
    Object.assign(this, { lower, upper });
  }
  has(value) {
    return (
      (this.lower === undefined || value >= this.lower) &&
      (this.upper === undefined || value <= this.upper)
    );
  }
  static bound = (lower, upper) => new Range(lower, upper);
  static lowerBound = lower => new Range(lower, undefined);
  static upperBound = upper => new Range(undefined, upper);
}

/**
 * A transaction, which finishes once every request it made, including those made from a callback,
 * has been answered.
 *
 * @param {string[]} names The stores it may open.
 * @returns {object} The IDBTransaction stand-in.
 */
function transaction(names) {
  const tx = { pending: 0, finished: false, aborted: false, error: null };
  // How to undo each row this transaction put or deleted, newest last, and whether it put any.
  const undo = [],
    keys = [];
  let puts = false;
  const change = (store, id, value) => {
    const had = store.rows.has(id),
      before = store.rows.get(id);
    undo.push(() => (had ? store.rows.set(id, before) : store.rows.delete(id)));
    if (value === undefined) store.rows.delete(id);
    else {
      puts = true;
      keys.push(id);
      store.rows.set(id, value);
    }
  };
  const settle = () =>
    queueMicrotask(() => {
      if (tx.pending === 0 && !tx.finished && !tx.aborted) {
        if (typeof disk.full === 'function' ? keys.some(disk.full) : disk.full && puts) {
          while (undo.length) undo.pop()();
          tx.error = Object.assign(Error(''), { name: 'QuotaExceededError' });
          return tx.abort();
        }
        tx.finished = true;
        if (disk.slow && puts) setImmediate(() => tx.oncomplete?.());
        else tx.oncomplete?.();
      }
    });
  const request = answer => {
    const req = {};
    tx.pending++;
    soon(() => {
      req.result = answer();
      req.onsuccess?.();
      tx.pending--;
      settle();
    });
    return req;
  };
  const cursorOver = (entries, withValue) => {
    const req = {};
    let position = 0;
    const show = () => {
      req.result =
        position < entries.length
          ? {
              key: entries[position][0],
              ...(withValue ? { value: structuredClone(entries[position][1]) } : {}),
              continue: () => {
                tx.pending++;
                queueMicrotask(() => {
                  position++;
                  show();
                  req.onsuccess?.();
                  tx.pending--;
                  settle();
                });
              }
            }
          : null;
    };
    tx.pending++;
    soon(() => {
      show();
      req.onsuccess?.();
      tx.pending--;
      settle();
    });
    return req;
  };
  tx.abort = () => {
    tx.aborted = true;
    queueMicrotask(() => tx.onabort?.());
  };
  tx.objectStore = name => {
    assert.ok(names.includes(name), `${name} is part of this transaction`);
    const store = stores.get(name);
    const keyOf = (value, key) => (store.keyPath ? value[store.keyPath] : key);
    const sorted = range =>
      [...store.rows.entries()]
        .filter(([key]) => !range || range.has(key))
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return {
      get: key => request(() => structuredClone(store.rows.get(key))),
      getAll: () => request(() => [...store.rows.values()].map(row => structuredClone(row))),
      put: (value, key) =>
        request(() => {
          const id = keyOf(value, key);
          change(store, id, structuredClone(value));
          return id;
        }),
      add: value =>
        request(() => {
          const id = ++store.counter;
          change(store, id, { ...structuredClone(value), id });
          return id;
        }),
      delete: key =>
        request(() => {
          change(store, key);
        }),
      openCursor: range => cursorOver(sorted(range), true),
      openKeyCursor: range => cursorOver(sorted(range), false),
      index: field => ({
        getAll: range =>
          request(() =>
            [...store.rows.values()]
              .filter(row => !range || range.has(row[field]))
              .sort((a, b) => a[field] - b[field])
              .map(row => structuredClone(row))
          )
      })
    };
  };
  return tx;
}

/** What the last open asked for: the version, and the stores its upgrade created. */
export const opened = { version: null, created: [] };

/**
 * Makes the globals db.js opens its database through. Its five stores start empty. With `existing`,
 * the database already holds those stores and records, as an earlier schema version would: the
 * upgrade sees them and creates only what is missing.
 *
 * @param {object} [options]
 * @param {Object<string, { keyPath?: string, rows?: Array[] }>} [options.existing] The stores by
 *   name, their rows as `[key, value]` pairs.
 */
export function installFakeIdb({ existing } = {}) {
  globalThis.IDBKeyRange = Range;
  globalThis.indexedDB = {
    open(_name, version) {
      const request = {};
      queueMicrotask(() => {
        opened.version = version;
        opened.created = [];
        if (existing)
          for (const [name, { keyPath, rows = [] }] of Object.entries(existing))
            stores.set(name, { keyPath, rows: new Map(rows), counter: rows.length });
        else
          for (const [name, keyPath] of [
            ['records'],
            ['assets'],
            ['jobs', 'id'],
            ['ledger', 'id'],
            ['uploads', 'id']
          ])
            stores.set(name, { keyPath, rows: new Map(), counter: 0 });
        request.result = {
          objectStoreNames: { contains: name => stores.has(name) },
          createObjectStore(name, options = {}) {
            opened.created.push(name);
            stores.set(name, { keyPath: options.keyPath, rows: new Map(), counter: 0 });
            return { createIndex() {} };
          },
          transaction
        };
        request.onupgradeneeded?.();
        request.onsuccess?.();
      });
      return request;
    }
  };
}
