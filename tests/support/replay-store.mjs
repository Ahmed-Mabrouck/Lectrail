/**
 * @file Replay stores for the Node tests: one JSON file per request key, or a map in memory.
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/** The folder of the recorded responses, as a path. */
export const fixtureDir = new URL('../fixtures/replay/', import.meta.url).pathname;

/**
 * A store that keeps one JSON file per request key.
 *
 * @param {string} [dir] The folder.
 * @returns {{ get: Function, set: Function }} The store; `get` answers undefined for a key with no
 *   file.
 */
export function fileStore(dir = fixtureDir) {
  return {
    async get(key) {
      try {
        return JSON.parse(await readFile(join(dir, key + '.json'), 'utf8'));
      } catch (error) {
        if (error.code === 'ENOENT') return undefined;
        throw error;
      }
    },
    async set(key, record) {
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, key + '.json'), JSON.stringify(record, null, 2) + '\n');
    }
  };
}

/**
 * A store that lives as long as the test.
 *
 * @returns {{ records: Map<string, object>, get: Function, set: Function }} The store, with its
 *   records open to the test.
 */
export function memoryStore() {
  const records = new Map();
  return {
    records,
    get: async key => records.get(key),
    set: async (key, record) => void records.set(key, record)
  };
}
