/**
 * @file The optional Gemini Notebook setup, a check per step (notebook-setup.js).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  NOTEBOOK_TEST_KEY,
  SETUP_TEXT,
  anyActive,
  readSetup,
  runNotebookTest,
  setupSteps
} from '../../extension/notebook/notebook-setup.js';

const CLIENT = '1-a.apps.googleusercontent.com';
const saved = { googleClientId: CLIENT };
const connected = { connected: true };
const passed = { at: 1, clientId: CLIENT, state: 'ACTIVE', ok: true, message: 'Test passed.' };
const done = view => view.steps.filter(x => x.done).map(x => x.key);

test('each step is checked in turn, and the first one missing is next', () => {
  const none = setupSteps();
  assert.deepEqual(
    none.steps.map(x => [x.key, x.done]),
    [
      ['client', false],
      ['signedIn', false],
      ['test', false],
      ['upload', false]
    ]
  );
  assert.equal(none.next.key, 'client');
  assert.equal(none.summary, '0 of 4 steps done');
  assert.equal(none.steps[1].help, SETUP_TEXT.signedIn.blocked);
  const client = setupSteps({ settings: saved });
  assert.deepEqual([done(client), client.next.key], [['client'], 'signedIn']);
  const signedIn = setupSteps({ settings: saved, google: connected });
  assert.deepEqual([done(signedIn), signedIn.next.key], [['client', 'signedIn'], 'test']);
  const tested = setupSteps({ settings: saved, google: connected, test: passed });
  assert.equal(tested.next.key, 'upload');
  assert.equal(tested.ready, false);
  const all = setupSteps({
    settings: { ...saved, notebookUpload: true },
    google: connected,
    test: passed
  });
  assert.deepEqual([all.ready, all.next, all.summary], [true, null, SETUP_TEXT.ready]);
});

test('the test step: another client’s test doesn’t count, a failure says why, an Active section does', () => {
  const step = fields =>
    setupSteps({ settings: saved, google: connected, ...fields }).steps.find(x => x.key === 'test');
  assert.equal(step({ test: { ...passed, clientId: 'other' } }).done, false);
  assert.equal(step({ test: { ...passed, clientId: 'other' } }).help, SETUP_TEXT.test.todo);
  const failed = step({ test: { ...passed, state: 'FAILED', message: 'No access.' } });
  assert.equal(failed.done, false);
  assert.match(failed.help, /No access\./);
  const active = step({ active: true });
  assert.deepEqual([active.done, active.help], [true, SETUP_TEXT.test.doneSection]);
  assert.equal(anyActive([{ sections: { '01': { state: 'queued' } } }, {}, null]), false);
  assert.equal(anyActive([{ sections: { '01': { state: 'active' } } }]), true);
});

test('Send a test source keeps its result with the client id, failures too, never the sign-in', async () => {
  const store = new Map(),
    db = {
      put: async (key, value) => void store.set(key, value),
      get: async key => store.get(key),
      allUploads: async () => []
    };
  const result = { ...passed, notebook: 'notebooks/n', source: 's' };
  assert.equal(await runNotebookTest(db, CLIENT, async () => result, 5), result);
  assert.deepEqual(store.get(NOTEBOOK_TEST_KEY), { ...passed, at: 5 });
  assert.deepEqual(done(await readSetup(db, saved, connected)), ['client', 'signedIn', 'test']);
  await assert.rejects(
    runNotebookTest(db, CLIENT, async () => {
      throw Error('Offline.');
    }),
    /Offline/
  );
  assert.equal(store.get(NOTEBOOK_TEST_KEY).state, 'ERROR');
  assert.deepEqual(done(await readSetup(db, saved, connected)), ['client', 'signedIn']);
});
