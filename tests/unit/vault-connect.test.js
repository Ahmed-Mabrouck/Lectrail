/**
 * @file Connecting a vault and keeping its permission: the plain-language folder-picker messages,
 * the "Reconnect vault" banner text, and the permission check that saving relies on.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  NO_VAULT,
  PERMISSION_LOST,
  PERMISSION_NOT_GIVEN,
  PERMISSION_TIP,
  PICKER_BLOCKED,
  PICKER_CANCELLED,
  PICKER_UNSUPPORTED,
  folderNotice,
  isPermissionFailure,
  isVaultMissing,
  pickerMessage,
  reconnectBanner,
  reconnectErrorMessage,
  shownError
} from '../../extension/library/vault-connect.js';
import {
  ensurePermission,
  isObsidianVault,
  permissionState
} from '../../extension/library/vault.js';
import { Vault } from '../support/fake-vault.mjs';

const domError = (message, name) => Object.assign(new Error(message), { name });
const CHROME_ABORT = domError(
  "Failed to execute 'showDirectoryPicker' on 'Window': The user aborted a request.",
  'AbortError'
);

test('a cancelled picker says nothing was changed, in Lectrail’s words', () => {
  assert.equal(
    pickerMessage(CHROME_ABORT),
    'No folder chosen. Your vault connection is unchanged.'
  );
  assert.equal(pickerMessage(CHROME_ABORT), PICKER_CANCELLED);
});

test('a refused or blocked folder explains system folders and suggests another place', () => {
  for (const name of ['SecurityError', 'NotAllowedError']) {
    const text = pickerMessage(domError('Access to the file was denied.', name));
    assert.equal(text, PICKER_BLOCKED);
    assert.match(text, /do not allow system folders such as your home folder or Library/);
    assert.match(text, /Documents or iCloud Drive/);
    assert.match(text, /Your vault connection is unchanged\./);
  }
});

test('any other failure gives the reason as a sentence, never Chrome’s raw wording', () => {
  const text = pickerMessage(
    new Error("Failed to execute 'showDirectoryPicker' on 'Window': The disk is not ready")
  );
  assert.equal(
    text,
    'Lectrail could not connect that folder. The disk is not ready. Your vault connection is unchanged.'
  );
  assert.doesNotMatch(text, /Failed to execute|showDirectoryPicker/);
  assert.match(
    pickerMessage(new Error('Quota hit.')),
    /^Lectrail could not connect that folder\. Quota hit\. /
  );
  assert.equal(
    pickerMessage(new Error('')),
    'Lectrail could not connect that folder. Your vault connection is unchanged.'
  );
  assert.equal(
    pickerMessage(new TypeError('window.showDirectoryPicker is not a function')),
    PICKER_UNSUPPORTED
  );
});

test('the connect flow tells people about Allow on every visit', () => {
  assert.match(PERMISSION_TIP, /Allow on every visit/);
  const banner = reconnectBanner({ name: 'Notes', state: 'prompt' });
  assert.match(banner.text, /Allow on every visit/);
  assert.equal(banner.title, 'Reconnect your vault.');
});

test('the banner names the vault, the waiting notes and what to do when Chrome refuses', () => {
  const ask = reconnectBanner({ name: 'Notes', state: 'prompt', waiting: 0 });
  assert.match(ask.text, /allow Lectrail to write to “Notes” again/);
  assert.match(ask.text, /safe on this device/);
  assert.doesNotMatch(ask.text, /waiting/);
  assert.match(
    reconnectBanner({ name: 'Notes', state: 'prompt', waiting: 1 }).text,
    /1 note is waiting/
  );
  assert.match(
    reconnectBanner({ name: 'Notes', state: 'prompt', waiting: 3 }).text,
    /3 notes are waiting/
  );
  for (const refusal of [
    reconnectBanner({ name: 'Notes', state: 'denied' }),
    reconnectBanner({ name: 'Notes', state: 'prompt', refused: true })
  ])
    assert.match(refusal.text, /not allowing Lectrail to write to “Notes”.*Change vault/);
});

// A directory handle's permission, as Chrome reports it.
const handle = (state, grantsOnRequest = state) => {
  const calls = { query: 0, request: 0 };
  return {
    calls,
    queryPermission: async options => {
      assert.deepEqual(options, { mode: 'readwrite' });
      calls.query++;
      return state;
    },
    requestPermission: async () => {
      calls.request++;
      return grantsOnRequest;
    }
  };
};

test('saving never asks by itself: a lost permission fails with a message the study window recognizes', async () => {
  const lost = handle('prompt', 'granted');
  await assert.rejects(ensurePermission(lost), error => {
    assert.equal(error.code, 'vault-permission');
    assert.equal(isPermissionFailure(error.message), true);
    assert.ok(error.message.startsWith(PERMISSION_LOST));
    return true;
  });
  assert.equal(lost.calls.request, 0, 'The offscreen document cannot show a prompt');
  await assert.doesNotReject(ensurePermission(handle('granted')));
  await assert.rejects(ensurePermission(null), error => {
    assert.equal(error.code, 'no-vault');
    assert.equal(isVaultMissing(error.message), true);
    return true;
  });
});

test('a click can ask Chrome for the permission again', async () => {
  const lost = handle('prompt', 'granted');
  await ensurePermission(lost, true);
  assert.equal(lost.calls.request, 1);
  const refused = handle('prompt', 'denied');
  await assert.rejects(ensurePermission(refused, true), /needs your permission/);
  assert.equal(refused.calls.request, 1);
  assert.equal(await permissionState(handle('granted')), 'granted');
  assert.equal(await permissionState(handle('prompt')), 'prompt');
  assert.equal(await permissionState(null), 'none');
  assert.equal(
    await permissionState({
      queryPermission: async () => {
        throw Error('gone');
      }
    }),
    'prompt'
  );
});

test('a folder is a vault when Obsidian’s settings are in it', async () => {
  const vault = new Vault();
  assert.equal(await isObsidianVault(vault), false);
  vault.put('Courses/Loops.md', 'A note');
  assert.equal(await isObsidianVault(vault), false, 'Notes do not make a vault');
  vault.put('.obsidian/app.json', '{}');
  assert.equal(await isObsidianVault(vault), true);
  assert.equal(
    await isObsidianVault(await vault.getDirectoryHandle('Courses')),
    false,
    'A folder inside a vault is not one'
  );
});

test('a folder Lectrail cannot look into gets no answer, so nothing is said about it', async () => {
  const fails = (name, keys) => ({
    getDirectoryHandle: async () => {
      throw domError('No', name);
    },
    keys
  });
  const unread = () => assert.fail('The answer is known already');
  assert.equal(await isObsidianVault(fails('NotAllowedError', unread)), null);
  assert.equal(await isObsidianVault(fails('InvalidStateError', unread)), null);
  assert.equal(
    await isObsidianVault(fails('TypeMismatchError', unread)),
    false,
    'A file of that name'
  );
  // Moved, renamed or deleted: the folder itself is not found either.
  const gone = () => ({
    next: async () => {
      throw domError('Not found', 'NotFoundError');
    }
  });
  assert.equal(await isObsidianVault(fails('NotFoundError', gone)), null);
});

test('the notice about a folder says where notes go and what to choose', () => {
  const text = folderNotice('Courses');
  assert.match(text, /^“Courses” does not look like an Obsidian vault\. Notes are saved there/);
  assert.match(text, /not one above or inside it/);
  assert.match(text, /new vault, open this folder in Obsidian/);
});

test('no message names one browser', () => {
  const messages = [
    PICKER_BLOCKED,
    PICKER_CANCELLED,
    PERMISSION_TIP,
    PERMISSION_NOT_GIVEN,
    PERMISSION_LOST,
    folderNotice('Notes'),
    reconnectBanner({ name: 'Notes', state: 'prompt', waiting: 2 }).text,
    reconnectBanner({ name: 'Notes', state: 'denied' }).text,
    reconnectErrorMessage(domError('gone', 'NotFoundError')),
    reconnectErrorMessage(domError('nope', 'SecurityError')),
    reconnectErrorMessage(new Error('Something broke'))
  ];
  for (const message of messages) assert.doesNotMatch(message, /Chrome/, message);
});

test('a folder that could not be found is explained plainly when reconnecting', () => {
  assert.match(
    reconnectErrorMessage(
      domError('A requested file or directory could not be found', 'NotFoundError')
    ),
    /could not find the vault folder.*moved, renamed or deleted.*Change vault/
  );
  assert.equal(
    reconnectErrorMessage(new Error('Something broke')),
    'Lectrail could not reconnect the vault folder. Something broke. Use Change vault to choose it again.'
  );
});

test('other failed saves are not mistaken for a lost permission', () => {
  assert.equal(isPermissionFailure('The disk is full.'), false);
  assert.equal(isPermissionFailure(undefined), false);
});

test('a save without a vault is told apart from one that failed', () => {
  assert.equal(isVaultMissing(NO_VAULT), true);
  assert.equal(shownError(NO_VAULT), 'Choose an Obsidian vault folder first.');
  for (const other of [PERMISSION_LOST, 'The disk is full.', '', undefined])
    assert.equal(isVaultMissing(other), false);
});
