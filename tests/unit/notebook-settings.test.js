/**
 * @file Preferences → Gemini Notebook (notebook-settings.js): what the part shows for
 * each connection state, and that its three fields save with the dialog's one Save.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  NOTEBOOK_UI_TEXT,
  notebookView,
  redirectUri
} from '../../extension/ui/notebook-settings.js';
import { DEFAULTS, settingsFrom } from '../../extension/shared/settings.js';
import { valuesFromSettings } from '../../extension/ai/provider-model.js';
import {
  applyChanges,
  changesBetween,
  commitSettings
} from '../../extension/shared/settings-save.js';

const CLIENT = '123456789012-abc123def456.apps.googleusercontent.com';
const OTHER = '987654321098-zyx987.apps.googleusercontent.com';
const time = at => `T${at}`;
const view = (status, saved = CLIENT, typed = saved, busy = '') =>
  notebookView({ status, savedClientId: saved, typedClientId: typed, busy, time });

test('no client id: paste it, save, then connect', () => {
  const v = view({}, '', '');
  assert.equal(v.badge, 'Not connected');
  assert.equal(v.state, NOTEBOOK_UI_TEXT.noClientId);
  assert.deepEqual([v.connect, v.disconnect, v.test], [false, false, false]);
});

test('a client id typed but not saved: save first', () => {
  const v = view({}, '', CLIENT);
  assert.match(v.state, /Save preferences first/);
  assert.equal(v.connect, false, 'Connect uses the saved client id only');
  const changed = view({ connected: true, renewable: true, expiresAt: 5 }, CLIENT, OTHER);
  assert.equal(changed.badge, 'Connected');
  assert.equal(changed.connect, false);
  assert.match(changed.state, /^Connected\. .*Save preferences first/);
  assert.match(view({ renewable: true }, CLIENT, '').state, /Save preferences to remove/);
});

test('saved but not connected: Connect is offered', () => {
  const v = view({ clientId: true, connected: false, renewable: false });
  assert.equal(v.state, NOTEBOOK_UI_TEXT.notConnected);
  assert.deepEqual([v.connect, v.disconnect, v.test], [true, false, false]);
});

test('connected: the sign-in’s end time, Disconnect and the test', () => {
  const v = view({ connected: true, renewable: true, expiresAt: 42 });
  assert.equal(v.badge, 'Connected');
  assert.equal(v.state, NOTEBOOK_UI_TEXT.connected('T42'));
  assert.deepEqual([v.connect, v.disconnect, v.test], [true, true, true]);
  // After a browser restart: no token in this session, but it renews.
  const later = view({ connected: false, renewable: true });
  assert.equal(later.badge, 'Connected');
  assert.equal(later.state, NOTEBOOK_UI_TEXT.renewable);
  assert.equal(later.test, true);
});

test('a renewal that failed: connect again', () => {
  const v = view({ connected: false, renewable: true, ended: true });
  assert.equal(v.badge, 'Not connected');
  assert.equal(v.state, NOTEBOOK_UI_TEXT.ended);
  assert.deepEqual([v.connect, v.disconnect, v.test], [true, true, false]);
});

test('connected with another client id: connect again', () => {
  const v = view({ clientChanged: true });
  assert.equal(v.badge, 'Not connected');
  assert.equal(v.state, NOTEBOOK_UI_TEXT.clientChanged);
  assert.deepEqual([v.connect, v.disconnect, v.test], [true, true, false]);
});

test('while an action runs, every button waits', () => {
  const v = view({ connected: true, renewable: true, expiresAt: 1 }, CLIENT, CLIENT, 'connect');
  assert.equal(v.state, NOTEBOOK_UI_TEXT.connecting);
  assert.deepEqual([v.connect, v.disconnect, v.test], [false, false, false]);
  const testing = view({ connected: true, renewable: true, expiresAt: 1 }, CLIENT, CLIENT, 'test');
  assert.deepEqual([testing.connect, testing.disconnect, testing.test], [false, false, false]);
});

test('an unknown answer from the service worker reads as not connected', () => {
  for (const status of [undefined, null, { ok: true }, 'odd']) {
    const v = view(status);
    assert.equal(v.badge, 'Not connected');
    assert.equal(v.test, false);
  }
});

test('the redirect URI is chrome.identity’s, or built from the extension id', () => {
  const pinned = 'https://ajinmmbiomoebmholhnbgpeeijffjnpb.chromiumapp.org/';
  assert.equal(redirectUri({ identity: { getRedirectURL: () => pinned } }), pinned);
  assert.equal(redirectUri({ runtime: { id: 'ajinmmbiomoebmholhnbgpeeijffjnpb' } }), pinned);
  assert.equal(redirectUri({}), '');
});

/* ------------------------- One Save covers the part ------------------------- */

// The main form as workbench.js reads it, with the Gemini Notebook fields (form="settings").
const formOf = settings => ({
  root: settings.root,
  language: settings.language,
  noteMode: settings.noteMode,
  notebookUpload: settings.notebookUpload,
  googleClientId: settings.googleClientId,
  uploadUpdates: settings.uploadUpdates
});
const dialogOf = settings => ({ form: formOf(settings), ai: valuesFromSettings(settings) });

test('the Gemini Notebook fields round-trip through one Save', async () => {
  let stored = structuredClone(DEFAULTS);
  const read = async () => settingsFrom(structuredClone(stored));
  const write = async next => {
    stored = structuredClone(next);
  };
  const baseline = dialogOf(await read());
  assert.deepEqual(
    [baseline.form.notebookUpload, baseline.form.googleClientId, baseline.form.uploadUpdates],
    [false, '', 'ask'],
    'Off, no client id and Ask first by default'
  );
  const now = {
    ...baseline,
    form: {
      ...baseline.form,
      notebookUpload: true,
      googleClientId: `  ${CLIENT} `,
      uploadUpdates: 'auto'
    }
  };
  const changes = changesBetween(baseline, now);
  assert.deepEqual(Object.keys(changes.form).sort(), [
    'googleClientId',
    'notebookUpload',
    'uploadUpdates'
  ]);
  const { settings } = await commitSettings({ read, write, changes });
  assert.equal(settings.notebookUpload, true);
  assert.equal(settings.googleClientId, CLIENT, 'The client id is trimmed');
  assert.equal(settings.uploadUpdates, 'auto');
  // Filled back into the form, nothing differs: no change is left to save.
  const again = dialogOf(settings);
  assert.deepEqual(changesBetween(again, again), { form: {}, ai: {} });
  // Turning upload off and clearing the id saves too.
  const cleared = applyChanges(settings, {
    form: { notebookUpload: false, googleClientId: '', uploadUpdates: 'ask' },
    ai: {}
  });
  assert.deepEqual(
    [cleared.notebookUpload, cleared.googleClientId, cleared.uploadUpdates],
    [false, '', 'ask']
  );
});

test('a client id that is not Google’s is refused, and nothing is saved', async () => {
  let stored = structuredClone(DEFAULTS);
  const baseline = dialogOf(settingsFrom(stored));
  const now = { ...baseline, form: { ...baseline.form, googleClientId: 'my-secret-key' } };
  await assert.rejects(
    commitSettings({
      read: async () => settingsFrom(stored),
      write: async next => {
        stored = next;
      },
      changes: changesBetween(baseline, now)
    }),
    /OAuth client id from Google Cloud/
  );
  assert.equal(stored.googleClientId, '');
});

test('no token or connection ever lands in settings', () => {
  const next = applyChanges(settingsFrom(DEFAULTS), {
    form: {
      googleClientId: CLIENT,
      googleToken: 'fixture-SHOULD-NOT-STICK',
      googleConnection: { clientId: CLIENT }
    },
    ai: {}
  });
  assert.equal(JSON.stringify(next).includes('SHOULD-NOT-STICK'), false);
  assert.equal('googleConnection' in next, false);
});
