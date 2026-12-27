/**
 * @file Room in this browser, and what the learner loses without a backup: when to ask for one, and
 * which screenshots can be removed because the vault holds them. Every function takes the store
 * (db.js) and the vault's file reader as arguments; the wording and the buttons are
 * storage-panel.js's.
 *
 * One rule: only an image a saved note shows, whose file in the connected vault holds the very same
 * bytes, of a lecture that needs nothing more (not recording, no task, no evidence waiting for
 * notes) is removed. All of it is checked again for each lecture under the library's write lock
 * (db.js) right before its images go. `VAULT_IMAGES` remembers where each one is, so the study
 * window can still show it from the vault, and a later save of the note uses the vault's own copy
 * (vault.js).
 */

import { COURSE_FILES, noteScreenshots, noteStatus } from '../notes/core.js';
import { courseKey, effectiveSettings } from './knowledge.js';

/**
 * The record in `records`, left out of backups, of the removed images:
 * `{ [assetKey]: { vaultId, path, bytes, at } }`.
 */
export const VAULT_IMAGES = 'vault-images';

/** One day in milliseconds. */
const DAY = 24 * 3600 * 1000;

/** Days after which a change without a backup brings the reminder. */
export const BACKUP_DAYS = 30;

/* --------------------------------- Backup --------------------------------- */

/**
 * Whether to remind the learner of a backup: the library has something no backup from the last
 * month holds, and has had it for a month.
 *
 * @param {object[]} entries The lesson index.
 * @param {{ date: string }} [last] The `last-backup` record.
 * @param {number} [now] Epoch milliseconds.
 * @returns {boolean} True when the reminder is due.
 */
export function backupDue(entries, last, now = Date.now()) {
  const times = entries
    .filter(e => !e.deletedAt)
    .map(e => Date.parse(e.updated))
    .filter(Number.isFinite);
  if (!times.length) return false;
  const made = Date.parse(last?.date);
  if (Number.isFinite(made)) return now - made >= BACKUP_DAYS * DAY && Math.max(...times) > made;
  return now - Math.min(...times) >= BACKUP_DAYS * DAY;
}

/* ------------------------------- Screenshots ------------------------------- */

/**
 * The images a saved note shows, with the file each has in the vault.
 *
 * @param {import('../shared/types.js').Lesson} [session] The lesson.
 * @returns {{ id: string, assetKey: string, path: string }[]} Empty when the note was never saved.
 */
export function savedImages(session) {
  if (!session?.savedRoot) return [];
  const frames = new Map((session.frames || []).map(f => [f.id, f]));
  return noteScreenshots(session)
    .filter(f => frames.get(f.id)?.assetKey)
    .map(f => ({
      id: f.id,
      assetKey: frames.get(f.id).assetKey,
      path: imagePath(session.savedRoot, f.id)
    }));
}

/**
 * Where a screenshot's file is in the vault.
 *
 * @param {string} root The course's folder.
 * @param {string} id The frame's id.
 * @returns {string} The path from the vault's root.
 */
const imagePath = (root, id) => `${root}/${COURSE_FILES.attachments}/${id}.jpg`;

/**
 * Why a lecture's images stay for now.
 *
 * @param {import('../shared/types.js').Lesson} [session] The lesson.
 * @param {object} facts What is known now: `vaultId` (the connected vault), `engine` (the
 *   recorder's state), `jobs` (every task) and `settings` (the lesson's).
 * @returns {string} `trash`, `not-saved`, `recording`, `task` or `draft`; empty when they can go.
 */
function imageHold(session, { vaultId, engine, jobs, settings }) {
  if (!session || session.deletedAt) return 'trash';
  if (!session.savedPath || !session.savedRoot || session.savedVaultId !== vaultId)
    return 'not-saved';
  if (engine?.running && engine.sessionId === session.id) return 'recording';
  // Any task in any state: a waiting note request or Redraft reads the images, a waiting save
  // writes them, and an upload of the course may be made again from its notes.
  if (jobs.some(j => j.sessionId === session.id || j.courseKey === courseKey(session)))
    return 'task';
  return noteStatus(session, settings) === 'final' ? '' : 'draft';
}

/**
 * Whether two files hold the same bytes.
 *
 * @param {Blob|null} [a] One file.
 * @param {Blob|null} [b] The other.
 * @returns {Promise<boolean>} False when either is missing.
 */
async function sameBytes(a, b) {
  if (!a || !b || a.size !== b.size) return false;
  const [x, y] = await Promise.all([a.arrayBuffer(), b.arrayBuffer()]),
    left = new Uint8Array(x),
    right = new Uint8Array(y);
  return left.every((byte, i) => byte === right[i]);
}

/**
 * Reads what `imageHold` needs, fresh from the store.
 *
 * @param {object} store The library (db.js).
 * @param {import('../shared/types.js').Lesson} session The lesson.
 * @param {string} vaultId The connected vault.
 * @param {import('../shared/types.js').Settings} settings The preferences, before the course's and
 *   subject's profiles.
 * @returns {Promise<object>} The facts, with the lesson's own settings.
 */
const facts = async (store, session, vaultId, settings) => ({
  vaultId,
  engine: await store.get('engine-state'),
  jobs: await store.jobs(),
  settings: effectiveSettings(settings, session, (await store.get('profiles')) || {})
});

/**
 * The images of one lecture that can go now.
 *
 * @param {object} store The library (db.js).
 * @param {import('../shared/types.js').Lesson} session The lesson.
 * @param {object} options What the vault side gives.
 * @param {string} options.vaultId The connected vault.
 * @param {import('../shared/types.js').Settings} options.settings The preferences.
 * @param {(path: string) => Promise<Blob|null>} options.file Resolves with the vault's file, or
 *   null.
 * @returns {Promise<{ assetKey: string, path: string, bytes: number }[]>} The images.
 */
async function removable(store, session, { vaultId, settings, file }) {
  if (imageHold(session, await facts(store, session, vaultId, settings))) return [];
  // The note itself has to be there: a file the learner deleted in the vault is not a saved note.
  if (!(await file(session.savedPath))) return [];
  const found = [];
  for (const { assetKey, path } of savedImages(session)) {
    const local = await store.getAsset(assetKey);
    if (local && (await sameBytes(local, await file(path))))
      found.push({ assetKey, path, bytes: local.size });
  }
  return found;
}

/**
 * What removal would free. Nothing is changed.
 *
 * @param {object} store The library (db.js).
 * @param {object} options `vaultId`, `settings` and `file`, as `removable` takes them.
 * @returns {Promise<{ lessons: string[], images: number, bytes: number }>} The lessons with images
 *   to remove, and the totals.
 */
export async function findSavedImages(store, options) {
  const found = { lessons: [], images: 0, bytes: 0 };
  for (const { id } of await store.sessions()) {
    const images = await removable(store, await store.get('session:' + id, false), options);
    if (!images.length) continue;
    found.lessons.push(id);
    found.images += images.length;
    found.bytes += images.reduce((n, x) => n + x.bytes, 0);
  }
  return found;
}

/**
 * Removes them, lecture by lecture, each checked again under the write lock.
 *
 * @param {object} store The library (db.js).
 * @param {string[]} lessons Lesson ids, as `findSavedImages` listed them.
 * @param {object} options `vaultId`, `settings` and `file`, as `removable` takes them.
 * @returns {Promise<{ images: number, bytes: number }>} What was actually removed.
 */
export async function removeSavedImages(store, lessons, options) {
  const removed = { images: 0, bytes: 0 };
  for (const id of lessons)
    await store.withLibraryLock(async () => {
      const images = await removable(store, await store.get('session:' + id, false), options);
      if (!images.length) return;
      // Where each one is goes first: a stop in between leaves an image too many, never one lost.
      const known = (await store.get(VAULT_IMAGES)) || {};
      for (const { assetKey, path, bytes } of images)
        known[assetKey] = { vaultId: options.vaultId, path, bytes, at: Date.now() };
      await store.put(VAULT_IMAGES, known);
      for (const { assetKey, bytes } of images) {
        await store.deleteAsset(assetKey);
        removed.images++;
        removed.bytes += bytes;
      }
    });
  return removed;
}

/**
 * Where a removed image can be read from the vault. The course's folder may have moved since; its
 * lesson knows where it is now.
 *
 * @param {object} [known] The `VAULT_IMAGES` record.
 * @param {import('../shared/types.js').Frame} frame The frame.
 * @param {import('../shared/types.js').Lesson} [session] Its lesson.
 * @param {string} vaultId The connected vault.
 * @returns {string} The path, or empty for another vault or an image never removed.
 */
export function vaultImagePath(known, frame, session, vaultId) {
  const at = known?.[frame.assetKey];
  if (!at || at.vaultId !== vaultId) return '';
  return session?.savedRoot && session.savedVaultId === vaultId
    ? imagePath(session.savedRoot, frame.id)
    : at.path;
}
