/**
 * @file API key storage (keys.js): keys live only in chrome.storage.local, closed to content
 * scripts, and are never echoed.
 */
import test, { beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  closeKeysToPages,
  getKey,
  setKey,
  removeKey,
  keyStatus
} from '../../extension/shared/keys.js';

let store, indexedDBTouched, logged, realConsole;
const names = ['log', 'info', 'warn', 'error', 'debug'];

beforeEach(() => {
  store = {};
  indexedDBTouched = [];
  logged = [];
  realConsole = Object.fromEntries(names.map(n => [n, console[n]]));
  for (const n of names) console[n] = (...args) => logged.push(args.join(' '));
  const area = {
    async get(keys) {
      const list = typeof keys === 'string' ? [keys] : keys;
      return Object.fromEntries(list.filter(k => k in store).map(k => [k, store[k]]));
    },
    async set(items) {
      Object.assign(store, items);
    },
    async remove(key) {
      delete store[key];
    }
  };
  globalThis.chrome = { storage: { local: area } };
  globalThis.indexedDB = new Proxy(
    {},
    {
      get(_t, prop) {
        indexedDBTouched.push(String(prop));
        throw Error('IndexedDB must not be used for keys.');
      }
    }
  );
});
afterEach(() => {
  Object.assign(console, realConsole);
  delete globalThis.chrome;
  delete globalThis.indexedDB;
});

test('keys are stored only in chrome.storage.local under apiKey:<provider>', async () => {
  assert.equal(await getKey('claude'), null);
  await setKey('claude', '  sk-ant-test-123  ');
  await setKey('openai', 'sk-test-456');
  assert.deepEqual(store, { 'apiKey:claude': 'sk-ant-test-123', 'apiKey:openai': 'sk-test-456' });
  assert.equal(await getKey('claude'), 'sk-ant-test-123');
  assert.equal(await getKey('openai'), 'sk-test-456');
  assert.deepEqual(indexedDBTouched, []);
  assert.deepEqual(logged, []);
});

test('bad keys are rejected without echoing the key', async () => {
  const bad = [
    '',
    '   ',
    'has space',
    'line\nbreak',
    'tab\tinside',
    'x'.repeat(301),
    null,
    undefined,
    42
  ];
  for (const key of bad) {
    await assert.rejects(setKey('claude', key), error => {
      assert.ok(error instanceof Error);
      if (typeof key === 'string' && key.trim())
        assert.equal(error.message.includes(key.trim()), false);
      return true;
    });
  }
  assert.deepEqual(store, {});
  await setKey('claude', 'x'.repeat(300));
  assert.equal((await getKey('claude')).length, 300);
});

test('an unknown provider is rejected everywhere', async () => {
  await assert.rejects(setKey('gemini', 'abc'), /provider/);
  await assert.rejects(getKey('gemini'), /provider/);
  await assert.rejects(removeKey('gemini'), /provider/);
  assert.deepEqual(store, {});
});

test('keyStatus reports which keys are set, and removeKey clears one', async () => {
  assert.deepEqual(await keyStatus(), { claude: false, openai: false });
  await setKey('openai', 'sk-test-456');
  assert.deepEqual(await keyStatus(), { claude: false, openai: true });
  await setKey('claude', 'sk-ant-test-123');
  assert.deepEqual(await keyStatus(), { claude: true, openai: true });
  await removeKey('openai');
  assert.deepEqual(await keyStatus(), { claude: true, openai: false });
  assert.equal(await getKey('openai'), null);
  assert.deepEqual(JSON.stringify(await keyStatus()).includes('sk-'), false);
  assert.deepEqual(indexedDBTouched, []);
  assert.deepEqual(logged, []);
});

test('content scripts are kept out of the storage area that holds the keys', async () => {
  const asked = [];
  globalThis.chrome.storage.local.setAccessLevel = async options => void asked.push(options);
  assert.equal(await closeKeysToPages(), true);
  assert.deepEqual(asked, [{ accessLevel: 'TRUSTED_CONTEXTS' }]);
  await setKey('claude', 'test-key-one');
  assert.equal(await getKey('claude'), 'test-key-one');
});

test('a Chrome that refuses the access level leaves the keys working', async () => {
  assert.equal(await closeKeysToPages(), false);
  globalThis.chrome.storage.local.setAccessLevel = async () => {
    throw Error('Not supported.');
  };
  assert.equal(await closeKeysToPages(), false);
  await setKey('openai', 'test-key-two');
  assert.equal(await getKey('openai'), 'test-key-two');
});
