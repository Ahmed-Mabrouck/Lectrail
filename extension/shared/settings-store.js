/**
 * @file Stored settings for the Lectrail pages: read, change and replace them, and hear about
 * changes made in another window. The rules for what a save changes live in settings-save.js.
 * Settings are in IndexedDB under `settings`; API keys never are (keys.js).
 */

import { get, put } from '../library/db.js';
import { DEFAULTS, settingsFrom } from './settings.js';
import { commitSettings } from './settings-save.js';

const LOCK = 'lectrail-settings-write';
const CHANNEL = 'lectrail-settings';

/**
 * Runs an action under the settings write lock, which all Lectrail windows share. Without Web Locks
 * it just runs.
 *
 * @param {() => Promise<unknown>} action What reads and writes the settings.
 * @returns {Promise<unknown>} The action's result.
 */
const lock = action => (navigator.locks ? navigator.locks.request(LOCK, action) : action());
let channel;
try {
  channel = new BroadcastChannel(CHANNEL);
} catch {
  // Without BroadcastChannel other windows pick the change up the next time they load.
}
/**
 * Tells every other open Lectrail page that the stored settings changed. A page does not hear its
 * own announcement.
 *
 * @returns {void}
 */
const announce = () => channel?.postMessage({ changed: Date.now() });

/**
 * The stored settings, or the defaults when none are stored yet.
 *
 * @returns {Promise<import('./types.js').Settings>} Migrated and checked.
 */
export const readSettings = async () => settingsFrom((await get('settings')) || DEFAULTS);

/**
 * Applies a save's changes to the settings as stored now.
 *
 * @param {{ form: object, ai: object }} changes As `changesBetween` returns them.
 * @param {(current: object, next: object) => void} [check] May throw to refuse the save.
 * @returns {Promise<import('./types.js').Settings>} The stored settings.
 * @throws {Error} When the changes are not valid or `check` refuses them.
 */
export async function saveChanges(changes, check) {
  const { settings, written } = await commitSettings({
    read: readSettings,
    write: next => put('settings', next),
    changes,
    check,
    lock
  });
  if (written) announce();
  return settings;
}

/**
 * Replaces every setting at once, when a settings file is imported. It does not check them.
 *
 * @param {import('./types.js').Settings} next Settings that passed `importedSettings`.
 * @returns {Promise<import('./types.js').Settings>} `next`.
 */
export async function replaceSettings(next) {
  await lock(() => put('settings', next));
  announce();
  return next;
}

/**
 * Calls `listener` when another window saves settings.
 *
 * @param {() => void} listener Called without arguments; it reads the settings again.
 * @returns {void}
 */
export function onSettingsChanged(listener) {
  channel?.addEventListener('message', () => listener());
}
