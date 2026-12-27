/**
 * @file Plain-language messages for connecting a vault folder and for a lost folder permission. It
 * uses no browser APIs, so the wording and the rules for it are unit-tested in Node. The pages show
 * the messages, and a failed save task keeps one.
 */

import { t, tn } from '../shared/i18n.js';

/** The learner closed the folder picker. */
export const PICKER_CANCELLED = t('No folder chosen. Your vault connection is unchanged.');

/** The browser refused the folder, such as a system folder. */
export const PICKER_BLOCKED = t(
  'Your browser would not open that folder. Browsers do not allow system folders such as your home folder or Library as a vault. Choose a folder inside Documents or iCloud Drive, for example Documents/Obsidian. Your vault connection is unchanged.'
);

/** This browser has no folder picker. */
export const PICKER_UNSUPPORTED = t(
  'This browser cannot choose a folder for the vault. Use Chrome on a computer.'
);

/** The folder was chosen but writing to it wasn't allowed. */
export const PERMISSION_NOT_GIVEN = t(
  'Your browser did not give Lectrail permission to write to that folder. Your vault connection is unchanged. Choose the folder again and allow access.'
);

/** The advice to allow access for good. */
export const PERMISSION_TIP = t(
  'When your browser asks, choose “Allow on every visit” so Lectrail does not have to ask again.'
);

/**
 * The text a vault save failure starts with. Failed save tasks keep only this message, so the study
 * window recognizes a lost permission by it (`isPermissionFailure`). It is kept in English,
 * whatever Chrome's language is by then, and translated where it is shown (`shownError`).
 */
// English only: kept on the failed save task and matched later
export const PERMISSION_LOST = 'Lectrail needs your permission to write to the vault folder again.';

/** The whole message a failed save task keeps for a lost permission. */
// English only: kept with PERMISSION_LOST
export const PERMISSION_ERROR = `${PERMISSION_LOST} Choose Reconnect vault in the Lectrail study window. Your notes are safe on this device.`;

/**
 * Whether a task's error is a lost folder permission.
 *
 * @param {string} [text] The stored error.
 * @returns {boolean} True when it starts with `PERMISSION_LOST`.
 */
export const isPermissionFailure = text => String(text || '').startsWith(PERMISSION_LOST);

/** What a save task keeps while no vault is chosen, in English like `PERMISSION_LOST`. */
// English only: kept on the waiting save task and matched later
export const NO_VAULT = 'Choose an Obsidian vault folder first.';

/**
 * Whether a save only waits for a vault to be chosen: nothing failed, and Lectrail works without
 * one. Connecting a vault saves it.
 *
 * @param {string} [text] The stored error.
 * @returns {boolean} True for `NO_VAULT`, also as kept in the interface's language.
 */
export const isVaultMissing = text =>
  [NO_VAULT, t('Choose an Obsidian vault folder first.')].includes(String(text || ''));

/**
 * A task's error as shown: a lost permission or a missing vault in the interface's language.
 *
 * @param {string} [text] The stored error.
 * @returns {string} The message, or empty.
 */
export const shownError = text =>
  isPermissionFailure(text)
    ? t(
        'Lectrail needs your permission to write to the vault folder again. Choose Reconnect vault in the Lectrail study window. Your notes are safe on this device.'
      )
    : isVaultMissing(text)
      ? t('Choose an Obsidian vault folder first.')
      : String(text || '').trim();

/**
 * Ends a text with a full stop when it has no closing mark.
 *
 * @param {string} text A message.
 * @returns {string} The sentence.
 */
const sentence = text => {
  const clean = String(text || '').trim();
  return /[.!?؟]$/.test(clean) ? clean : clean + '.';
};

/**
 * What to tell the learner when `showDirectoryPicker()` or the permission request after it fails.
 * Chrome's own wording is never shown as it is.
 *
 * @param {*} error Whatever was thrown.
 * @returns {string} The message.
 */
export function pickerMessage(error) {
  const name = error?.name;
  if (name === 'AbortError') return PICKER_CANCELLED;
  if (name === 'SecurityError' || name === 'NotAllowedError') return PICKER_BLOCKED;
  if (error instanceof TypeError || name === 'NotSupportedError') return PICKER_UNSUPPORTED;
  const reason = String(error?.message || '')
    .replace(/^Failed to execute '[^']*' on '[^']*':\s*/, '')
    .trim();
  return reason
    ? t('Lectrail could not connect that folder. {reason} Your vault connection is unchanged.', {
        reason: sentence(reason)
      })
    : t('Lectrail could not connect that folder. Your vault connection is unchanged.');
}

/**
 * The banner shown while the vault folder is connected but Chrome no longer lets Lectrail write to
 * it.
 *
 * @param {object} options What is known.
 * @param {string} options.name The vault folder's name.
 * @param {string} options.state The permission state, such as `denied`.
 * @param {number} [options.waiting] Notes whose save is blocked.
 * @param {boolean} [options.refused] The learner was just asked and it wasn't given.
 * @returns {{ title: string, text: string }} The banner.
 */
export function reconnectBanner({ name, state, waiting = 0, refused = false }) {
  const title = t('Reconnect your vault.');
  const waits = waiting
    ? ' ' +
      tn(waiting, {
        one: '{n} note is waiting to be saved and will be written as soon as you reconnect.',
        other: '{n} notes are waiting to be saved and will be written as soon as you reconnect.'
      })
    : '';
  const why =
    state === 'denied' || refused
      ? t(
          'Your browser is not allowing Lectrail to write to “{name}”. Choose Reconnect vault and allow access. If the browser does not ask, use Change vault to choose the folder again.',
          { name }
        )
      : t(
          'Your browser asks you to allow Lectrail to write to “{name}” again, so new notes cannot be saved to Obsidian yet. Your notes are safe on this device.',
          { name }
        );
  return { title, text: `${why}${waits} ${PERMISSION_TIP}` };
}

/**
 * The key in the `records` store, left out of backups: `{ dismissed }`, the id of the vault whose
 * notice about its folder was dismissed.
 */
export const FOLDER_NOTICE = 'folder-notice';

/**
 * What the notice says about a connected folder that holds no Obsidian settings (vault.js
 * `isObsidianVault`). It is a hint, not a refusal: the folder may be inside a vault, or become one
 * later, and Obsidian lets people rename the settings folder.
 *
 * @param {string} name The folder's name.
 * @returns {string} The sentences.
 */
export const folderNotice = name =>
  t(
    '“{name}” does not look like an Obsidian vault. Notes are saved there, but Open in Obsidian may not find them. Choose the folder that has your vault’s own name, not one above or inside it. If this is a new vault, open this folder in Obsidian as a vault.',
    { name }
  );

/**
 * What to tell the learner when asking the browser to allow the vault folder again fails, for
 * example because the folder was moved or renamed.
 *
 * @param {*} error Whatever was thrown.
 * @returns {string} The message.
 */
export function reconnectErrorMessage(error) {
  if (error?.name === 'NotFoundError')
    return t(
      'Lectrail could not find the vault folder. It may have been moved, renamed or deleted. Use Change vault to choose it again.'
    );
  if (error?.name === 'SecurityError' || error?.name === 'NotAllowedError')
    return t(
      'Your browser would not let Lectrail ask for access just now. Choose Reconnect vault again, or use Change vault to choose the folder again.'
    );
  const reason = String(error?.message || '')
    .replace(/^Failed to execute '[^']*' on '[^']*':\s*/, '')
    .trim();
  return reason
    ? t(
        'Lectrail could not reconnect the vault folder. {reason} Use Change vault to choose it again.',
        {
          reason: sentence(reason)
        }
      )
    : t('Lectrail could not reconnect the vault folder. Use Change vault to choose it again.');
}
