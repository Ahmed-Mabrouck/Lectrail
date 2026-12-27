/**
 * @file "What's new" after an update: one line in the study window, once, linking to the guide's
 * list. The service worker records the update when Chrome installs it; a fresh install records
 * nothing. Pure functions, with no browser APIs.
 */

/**
 * The key in the `records` store, left out of backups: `{ from, to, at, shownAt, dismissed }`, the
 * times in epoch milliseconds.
 */
export const WHATS_NEW = 'whats-new';
/** Where the guide lists what changed. */
export const WHATS_NEW_PAGE = 'guide.html#section-17';
/** Without Dismiss, the line goes this long after it was first shown: one day, in milliseconds. */
export const SHOWN_MS = 24 * 3600 * 1000;

/**
 * The record to store when the extension is installed or updated.
 *
 * @param {{ reason: string, previousVersion?: string }} details Chrome's
 *   `runtime.onInstalled` details.
 * @param {string} version The version now installed.
 * @param {number} [now] Epoch milliseconds.
 * @returns {{ from: string, to: string, at: number }|null} Null when there is nothing new: a fresh
 *   install, an update of Chrome itself, or the same version loaded again.
 */
export function updateRecord(details, version, now = Date.now()) {
  const from = String(details?.previousVersion || '');
  return details?.reason === 'update' && from && from !== version
    ? { from, to: version, at: now }
    : null;
}
/**
 * Whether the line shows now.
 *
 * @param {{ to?: string, dismissed?: boolean, shownAt?: number }|undefined} record The stored
 *   record.
 * @param {number} [now] Epoch milliseconds.
 * @returns {boolean} True until it is dismissed or a day has passed since it was first shown.
 */
export const whatsNewDue = (record, now = Date.now()) =>
  !!record?.to && !record.dismissed && (!record.shownAt || now - record.shownAt < SHOWN_MS);
