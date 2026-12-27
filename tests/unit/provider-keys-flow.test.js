/**
 * @file The key flows behind the Preferences dialog: test and model-list calls, and proof that a
 * saved key lives only in chrome.storage.local (not in settings, IndexedDB, a backup, console
 * output or an error message). Replay fixtures and stub fetches only: no network.
 */
import test, { before, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { settingsFrom } from '../../extension/shared/settings.js';
import { getKey, setKey, removeKey } from '../../extension/shared/keys.js';
import { checkKey, loadModels, scrub } from '../../extension/ui/provider-actions.js';
import { createReplayFetch } from '../../extension/ai/replay.js';
import { applyAiValues, valuesFromSettings } from '../../extension/ai/provider-model.js';
import { fileStore } from '../support/replay-store.mjs';
import { KEYS } from '../support/provider-scenarios.mjs';

const names = ['log', 'info', 'warn', 'error', 'debug'];
let store, idbCalls, logged, realConsole, realFetch, networkCalls, backup;

before(async () => {
  // db.js opens IndexedDB when imported (backup.js imports it). The stub never opens a
  // database, so any later read or write through it would hang the test instead of passing.
  globalThis.indexedDB = {
    open() {
      idbCalls.push('open');
      return {};
    }
  };
  idbCalls = [];
  backup = await import('../../extension/library/backup.js');
});
beforeEach(() => {
  store = {};
  idbCalls = [];
  logged = [];
  networkCalls = 0;
  realConsole = Object.fromEntries(names.map(n => [n, console[n]]));
  for (const n of names) console[n] = (...args) => logged.push(args.join(' '));
  realFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    networkCalls++;
    throw Error('Network access is not allowed in provider tests.');
  };
  globalThis.chrome = {
    storage: {
      local: {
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
      }
    }
  };
});
afterEach(() => {
  Object.assign(console, realConsole);
  globalThis.fetch = realFetch;
  delete globalThis.chrome;
  assert.equal(networkCalls, 0, 'a test reached the network');
});

const replay = () => createReplayFetch({ mode: 'replay', store: fileStore() });
const rejecting = (provider, key) => async () =>
  new Response(
    JSON.stringify({
      error: { type: 'authentication_error', message: `invalid key ${key} for ${provider}` }
    }),
    { status: 401, headers: { 'content-type': 'application/json' } }
  );

test('Test key passes per provider with the provider’s model list', async () => {
  for (const [provider, count] of [
    ['claude', 2],
    ['openai', 3]
  ]) {
    await setKey(provider, KEYS[provider]);
    const result = await checkKey({ provider, fetchImpl: replay() });
    assert.equal(result.ok, true, provider);
    assert.match(result.message, new RegExp(`accepted the key. ${count} models available`));
    assert.equal(result.message.includes(KEYS[provider]), false);
  }
});

test('Test key fails per provider with the provider’s message, and never echoes the key', async () => {
  for (const provider of ['claude', 'openai']) {
    const key = KEYS[provider];
    await setKey(provider, key);
    const result = await checkKey({ provider, fetchImpl: rejecting(provider, key) });
    assert.equal(result.ok, false, provider);
    assert.equal(result.code, 'unauthorized');
    assert.match(result.message, /returned HTTP 401/);
    assert.equal(result.message.includes(key), false);
  }
  assert.deepEqual(logged, []);
});

test('Test key without any key says to save one, and a typed key is tested without being saved', async () => {
  const none = await checkKey({ provider: 'claude', fetchImpl: replay() });
  assert.deepEqual(none, {
    ok: false,
    message: 'No Claude key to test. Paste one, or save it first.'
  });
  const typed = await checkKey({
    provider: 'openai',
    typedKey: `  ${KEYS.openai}  `,
    fetchImpl: replay()
  });
  assert.equal(typed.ok, true);
  assert.deepEqual(store, {}, 'testing a typed key must not store it');
  const failed = await checkKey({
    provider: 'claude',
    typedKey: KEYS.claude,
    fetchImpl: rejecting('claude', KEYS.claude)
  });
  assert.equal(failed.message.includes(KEYS.claude), false);
  assert.deepEqual(store, {});
});

test('a network failure reports a message without the key', async () => {
  await setKey('openai', KEYS.openai);
  const result = await checkKey({
    provider: 'openai',
    fetchImpl: async () => {
      throw new TypeError(`Failed to fetch https://api.openai.com/v1/models with ${KEYS.openai}`);
    }
  });
  assert.equal(result.ok, false);
  assert.equal(result.message.includes(KEYS.openai), false);
});

test('model lists load for a saved key and fail cleanly without one', async () => {
  assert.deepEqual(await loadModels({ provider: 'openai', fetchImpl: replay() }), {
    ok: false,
    models: [],
    message: 'Save your OpenAI key first.'
  });
  await setKey('openai', KEYS.openai);
  await setKey('claude', KEYS.claude);
  const openai = await loadModels({ provider: 'openai', fetchImpl: replay() });
  assert.deepEqual(
    openai.models.map(m => m.id),
    ['gpt-6-luna', 'gpt-6-sol', 'gpt-4o-mini-transcribe']
  );
  const claude = await loadModels({ provider: 'claude', fetchImpl: replay() });
  assert.deepEqual(
    claude.models.map(m => m.id),
    ['claude-sonnet-5-5', 'claude-haiku-5-5']
  );
  const failed = await loadModels({
    provider: 'claude',
    fetchImpl: rejecting('claude', KEYS.claude)
  });
  assert.equal(failed.ok, false);
  assert.equal(failed.message.includes(KEYS.claude), false);
});

test('scrub hides every copy of a key', () => {
  assert.equal(scrub('a KEY b KEY', 'KEY'), 'a [key hidden] b [key hidden]');
  assert.equal(scrub('nothing', ''), 'nothing');
  assert.equal(scrub(undefined, 'KEY'), '');
});

test('a saved key appears only in chrome.storage.local', async () => {
  const claude = KEYS.claude,
    openai = KEYS.openai;
  idbCalls = [];
  await setKey('claude', claude);
  await setKey('openai', openai);
  await checkKey({ provider: 'claude', fetchImpl: replay() });
  await checkKey({ provider: 'openai', fetchImpl: replay() });
  await loadModels({ provider: 'claude', fetchImpl: replay() });
  assert.deepEqual(store, { 'apiKey:claude': claude, 'apiKey:openai': openai });
  assert.deepEqual(idbCalls, [], 'no IndexedDB access while saving or testing keys');
  assert.deepEqual(logged, []);

  // Settings, including what the form produces and what a settings export contains.
  let settings = settingsFrom({});
  settings = applyAiValues(settings, valuesFromSettings(settings));
  const exported = JSON.stringify(settings, null, 2);
  for (const key of [claude, openai]) assert.equal(exported.includes(key), false);
  assert.equal(
    JSON.stringify(valuesFromSettings(settings)).includes(claude),
    false,
    'form values carry no key'
  );

  // A backup built from the library, settings included.
  const snapshot = {
    records: [
      ['settings', settings],
      ['session-index', []],
      ['apiKey:claude-should-not-be-here', 'x']
    ],
    assets: [],
    jobs: []
  };
  const blob = await backup.createBackup(snapshot);
  const text = await new Response(
    blob.stream().pipeThrough(new DecompressionStream('gzip'))
  ).text();
  assert.match(text, /lectrail-backup/);
  for (const key of [claude, openai]) assert.equal(text.includes(key), false);
  assert.equal(text.includes('apiKey'), false, 'no key storage names in a backup');
});

test('removing a key leaves nothing behind', async () => {
  await setKey('claude', KEYS.claude);
  await removeKey('claude');
  assert.equal(await getKey('claude'), null);
  assert.deepEqual(store, {});
  const result = await checkKey({ provider: 'claude', fetchImpl: replay() });
  assert.equal(result.ok, false);
});
