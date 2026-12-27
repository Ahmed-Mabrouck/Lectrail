/**
 * @file The library's full backup: one gzipped file with the lessons, their images and source
 * files, the queued tasks, the usage history and the upload records, then its verification and
 * restore. The pages run it. Two rules: API keys and folder handles never enter a backup, and one
 * damaged lesson is left out and named, never a reason to refuse the rest.
 */

import { snapshotDatabase, mergeBackup, storageHealth } from './db.js';
import { settingsFrom, storedResult } from '../notes/core.js';
import { AI_KINDS, LOCAL_KINDS } from '../shared/jobs.js';
import { storedRow } from '../ai/ledger.js';
import { storedUploads } from '../notebook/uploads.js';
import { t } from '../shared/i18n.js';

/** The largest backup read back, compressed or expanded. */
const MAX_BYTES = 512 * 1024 * 1024;

/** The only type an imported PDF's file may come back with. */
const PDF_TYPE = 'application/pdf';

/**
 * Whether a record belongs in a backup.
 *
 * @param {string} key The record's key.
 * @returns {boolean} True for lessons, their drafts, revisions, review cards, chats and outlines,
 *   and the library's own lists and preferences.
 */
export const portableKey = key =>
  /^(session:|draft:|revision:|review:|chat:|outline:|pack:|resource:)/.test(key) ||
  ['session-index', 'settings', 'profiles', 'course-labels', 'usage', 'journey'].includes(key);

/** The start of a key that belongs to one lesson. */
const LESSON_RECORD = /^(session:|draft:|revision:|review:|chat:)/;

/**
 * Whether a record or an asset belongs to one of the lessons.
 *
 * @param {string[]} ids Lesson ids.
 * @param {string} key A record's or an asset's key.
 * @returns {boolean} True when one of the lessons owns it.
 */
const ownedBy = (ids, key) =>
  ids.some(
    id =>
      key.startsWith(id + ':') ||
      ['session:', 'draft:', 'review:'].some(prefix => key === prefix + id) ||
      ['revision:', 'review:', 'chat:'].some(prefix => key.startsWith(prefix + id + ':'))
  );

/** The kinds of task a backup carries. */
const KINDS = new Set([...AI_KINDS, ...LOCAL_KINDS]);

/**
 * Whether a queued task travels in a backup: it is on one of its lessons and can run again after a
 * restore. A Redraft's task belongs to a run that ends with this Lectrail, so its answer would be
 * paid for and thrown away. An upload's task never travels: its section comes back in the upload
 * records (uploads.js) with what was sent, and Retry sends the rest.
 *
 * @param {import('../shared/types.js').Job} job The task.
 * @param {Set<string>} lessonIds The lessons in the backup.
 * @param {Set<string>} assetKeys The assets in the backup; a transcription needs its audio.
 * @returns {boolean} True when the task goes along.
 */
const restorable = (job, lessonIds, assetKeys) =>
  typeof job?.id === 'string' &&
  !!job.id &&
  KINDS.has(job.kind) &&
  !job.payload?.redraft &&
  lessonIds.has(job.sessionId) &&
  (job.kind !== 'transcribe' || assetKeys.has(job.payload?.assetKey));

/**
 * Whether a value is a string.
 *
 * @param {*} value Anything read from a backup.
 * @returns {boolean} True for a string.
 */
const isText = value => typeof value === 'string';

/**
 * Whether a value is a string or is left out.
 *
 * @param {*} value Anything read from a backup.
 * @returns {boolean} True for a string, undefined or null.
 */
const maybeText = value => value === undefined || value === null || isText(value);

/**
 * The names the library lists and sorts by. They are text, when a lesson or its index entry has
 * them.
 */
// English only: field names
const NAMES = 'course courseId lesson lessonId platform module subject learningPath updated'.split(
  ' '
);

/**
 * Throws unless a stored lesson is one Lectrail can show, save and restore. It checks shape and
 * safety only: a lesson Lectrail wrote passes whatever its times say (core.js `storedResult`).
 *
 * @param {string} key The record's key.
 * @param {import('../shared/types.js').Lesson} s The stored lesson.
 * @param {object|undefined} entry Its entry in the lesson index.
 * @param {Set<string>} assetKeys The assets present.
 * @throws {Error} With what is wrong, in words the learner reads.
 */
function checkLesson(key, s, entry, assetKeys) {
  if (
    !s ||
    !isText(s.id) ||
    !s.id ||
    key !== 'session:' + s.id ||
    !entry ||
    NAMES.some(name => !maybeText(s[name]) || !maybeText(entry[name])) ||
    !isText(s.lesson) ||
    !isText(s.url) ||
    !maybeText(s.personalNotes) ||
    !Array.isArray(s.cues) ||
    s.cues.some(
      c => !c || !isText(c.text) || !Number.isFinite(c.start) || !Number.isFinite(c.end)
    ) ||
    !Array.isArray(s.frames) ||
    // A frame's id names its file in the vault.
    s.frames.some(
      f => !f || !isText(f.id) || !f.id || /[/\\]/.test(f.id) || !Number.isFinite(f.seconds)
    )
  )
    throw Error(t('Invalid lesson in backup.'));
  if (
    !URL.canParse(s.url) ||
    !['https:', 'http:', 'chrome-extension:'].includes(new URL(s.url).protocol)
  )
    throw Error(t('Invalid lesson source URL.'));
  // A screenshot whose image was already lost when the backup was made comes back the same way
  // ("Image unavailable."): one lost image must not keep a whole library from being restored.
  if (s.resourceKey && !assetKeys.has(s.resourceKey))
    throw Error(t('Backup is missing a lesson attachment.'));
  if (s.result) storedResult(s);
}

/**
 * Sorts lesson records into the sound ones' ids and the others, each with its name and what is
 * wrong, so one damaged lesson never stops the backup or the restore of the rest.
 *
 * @param {Array<[string, object]>} lessons The lesson records as [key, lesson].
 * @param {object[]} [index] The lesson index.
 * @param {Set<string>} assetKeys The assets present.
 * @returns {{ ids: Set<string>, leftOut: { lesson: string, reason: string }[] }} The sound lessons'
 *   ids, and the lessons left out.
 */
function sortLessons(lessons, index, assetKeys) {
  const entries = new Map((Array.isArray(index) ? index : []).map(entry => [entry?.id, entry])),
    ids = new Set(),
    leftOut = [];
  for (const [key, s] of lessons)
    try {
      checkLesson(key, s, entries.get(s?.id), assetKeys);
      ids.add(s.id);
    } catch (error) {
      const name = [s?.lesson, s?.id, key].find(value => isText(value) && value.trim());
      leftOut.push({ lesson: name, reason: error.message });
    }
  return { ids, leftOut };
}

/**
 * A SHA-256 checksum.
 *
 * @param {BufferSource} bytes The data.
 * @returns {Promise<string>} Hexadecimal.
 */
async function digest(bytes) {
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))]
    .map(b => b.toString(16).padStart(2, '0'))
    .join('');
}

/**
 * Writes bytes as base64, in chunks so that a large file doesn't overflow the call stack.
 *
 * @param {Uint8Array} bytes The data.
 * @returns {string} Base64.
 */
function encode(bytes) {
  let value = '';
  for (let i = 0; i < bytes.length; i += 32768)
    value += String.fromCharCode(...bytes.subarray(i, i + 32768));
  return btoa(value);
}

/**
 * Reads base64 back into bytes.
 *
 * @param {string} value Base64.
 * @returns {Uint8Array} The data.
 */
function decode(value) {
  return Uint8Array.from(atob(value), c => c.charCodeAt(0));
}

/**
 * Writes one backup file. Preferences are cleaned first, and where a lesson was saved in a vault is
 * left behind.
 *
 * @param {object} [snapshot] The stores as `snapshotDatabase` reads them; read now when left out.
 *   Its record list is narrowed in place.
 * @returns {Promise<Blob>} Gzipped JSON with a checksum.
 * @throws {Error} When the assets are too large for one backup.
 */
export async function createBackup(snapshot = null) {
  snapshot ||= await snapshotDatabase();
  snapshot.records = snapshot.records.filter(([k]) => portableKey(k));
  if (snapshot.assets.reduce((n, [, b]) => n + b.size, 0) > MAX_BYTES / 1.5)
    throw Error(
      t(
        'This library is too large for a single browser backup. Export source packs and keep original media before reducing stored media.'
      )
    );
  const assets = [];
  for (const [key, blob] of snapshot.assets) {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    assets.push({
      key,
      type: blob.type,
      bytes: bytes.length,
      sha256: await digest(bytes),
      data: encode(bytes)
    });
  }
  // Browser folder handles and API keys never enter the archive.
  const records = snapshot.records.map(([k, v]) => {
    if (k === 'settings') return [k, settingsFrom(v)];
    if (k.startsWith('session:')) {
      // Where the lesson was saved belongs to that vault, not to the archive.
      const lesson = { ...v };
      for (const key of [
        'savedMarkdown',
        'savedRoot',
        'savedNoteName',
        'savedPath',
        'savedPlace',
        'savedVaultId',
        'lostImages'
      ])
        delete lesson[key];
      return [k, lesson];
    }
    return [k, v];
  });
  const lessonIds = new Set(
      records.filter(([k]) => k.startsWith('session:')).map(([k]) => k.slice('session:'.length))
    ),
    assetKeys = new Set(assets.map(asset => asset.key)),
    jobs = snapshot.jobs.filter(job => restorable(job, lessonIds, assetKeys));
  // The usage history and the upload records are the library's, not a lesson's, so every part of a
  // backup carries them, as it does the preferences; restoring adds each only once.
  const ledger = (snapshot.ledger || []).map(row => storedRow(row)).filter(Boolean),
    uploads = (snapshot.uploads || []).map(storedUploads).filter(Boolean);
  const payload = JSON.stringify({ records, assets, jobs, ledger, uploads });
  const envelope = JSON.stringify({
    format: 'lectrail-backup',
    version: 1,
    created: new Date().toISOString(),
    checksum: await digest(new TextEncoder().encode(payload)),
    payload
  });
  return new Response(
    new Blob([envelope]).stream().pipeThrough(new CompressionStream('gzip'))
  ).blob();
}

/**
 * Writes the library as several backups, each restorable on its own. This avoids one huge base64
 * allocation for a library with years of screenshots and videos. A lesson that could not be
 * restored (its saved data is damaged) is left out of the parts and added to `leftOut`, for the
 * window to name.
 *
 * @param {number} [targetBytes] About how many bytes of assets one part holds.
 * @param {{ lesson: string, reason: string }[]} [leftOut] Filled with the lessons left out.
 * @returns {AsyncGenerator<{ number: number, blob: Blob }>} The parts, numbered from 1. There is at
 *   least one, even for an empty library.
 */
export async function* createBackupParts(targetBytes = 120 * 1024 * 1024, leftOut = []) {
  const snapshot = await snapshotDatabase(),
    index = snapshot.records.find(([key]) => key === 'session-index')?.[1],
    sorted = sortLessons(
      snapshot.records.filter(([key]) => key.startsWith('session:')),
      index,
      new Set(snapshot.assets.map(([key]) => key))
    );
  leftOut.push(...sorted.leftOut);
  let ids = [],
    size = 0,
    part = 0;
  const encodePart = async selected => {
    const records = snapshot.records
      .filter(([key]) => portableKey(key) && (!LESSON_RECORD.test(key) || ownedBy(selected, key)))
      .map(([key, value]) =>
        // Each lesson once: a lesson listed twice would make the file refused on restore.
        key === 'session-index'
          ? [key, selected.map(id => value.find(entry => entry.id === id))]
          : [key, value]
      );
    return createBackup({
      records,
      assets: snapshot.assets.filter(([key]) => ownedBy(selected, key)),
      jobs: snapshot.jobs.filter(j => selected.includes(j.sessionId)),
      ledger: snapshot.ledger,
      uploads: snapshot.uploads
    });
  };
  for (const id of sorted.ids) {
    const bytes = snapshot.assets
      .filter(([key]) => key.startsWith(id + ':'))
      .reduce((n, [, b]) => n + b.size, 0);
    if (ids.length && size + bytes > targetBytes) {
      yield { number: ++part, blob: await encodePart(ids) };
      ids = [];
      size = 0;
    }
    ids.push(id);
    size += bytes;
  }
  // eslint-disable-next-line no-useless-assignment -- the ++ side effect is read by the object literal, harmless
  if (ids.length || !part) yield { number: ++part, blob: await encodePart(ids) };
}

/**
 * Reads and verifies a backup file without restoring anything: size, format, checksums, structure
 * and each lesson. An imported PDF comes back typed as a PDF, and an imported source's page address
 * is set to this install's.
 *
 * @param {File|Blob} file The backup.
 * @returns {Promise<object>} Its records, assets, tasks, usage rows and upload records, ready for
 *   `restoreBackup`, with `created`, `lessonCount`, `leftOut`, `bytes` and `verified`.
 * @throws {Error} When the file is too large, damaged or not a Lectrail backup, or holds only
 *   damaged lessons.
 */
export async function inspectBackup(file) {
  if (file.size > MAX_BYTES)
    throw Error(t('Backup is larger than the supported 512 MB import limit.'));
  const chunks = [];
  let total = 0,
    envelope = null;
  try {
    const reader = file.stream().pipeThrough(new DecompressionStream('gzip')).getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.length;
        if (total > MAX_BYTES) break;
        chunks.push(value);
      }
    } finally {
      await reader.cancel().catch(() => {});
    }
    if (total <= MAX_BYTES) envelope = JSON.parse(await new Blob(chunks).text());
  } catch {
    // Not a backup at all, or cut short: refused below in plain words.
  }
  if (total > MAX_BYTES) throw Error(t('Expanded backup exceeds the 512 MB safety limit.'));
  if (
    envelope?.format !== 'lectrail-backup' ||
    envelope.version !== 1 ||
    typeof envelope.payload !== 'string'
  )
    throw Error(t('Unsupported Lectrail backup.'));
  if ((await digest(new TextEncoder().encode(envelope.payload))) !== envelope.checksum)
    throw Error(t('Backup integrity check failed. No data was restored.'));
  const data = JSON.parse(envelope.payload);
  if (!Array.isArray(data.records) || !Array.isArray(data.assets) || !Array.isArray(data.jobs))
    throw Error(t('Invalid backup structure.'));
  const keys = new Set();
  for (const entry of data.records) {
    if (
      !Array.isArray(entry) ||
      entry.length !== 2 ||
      typeof entry[0] !== 'string' ||
      !portableKey(entry[0]) ||
      keys.has(entry[0])
    )
      throw Error(t('Invalid or duplicate backup record.'));
    keys.add(entry[0]);
    if (entry[0] === 'settings') entry[1] = settingsFrom(entry[1]);
  }
  const assetKeys = new Set(),
    decoded = [];
  for (const asset of data.assets) {
    if (
      typeof asset.key !== 'string' ||
      assetKeys.has(asset.key) ||
      typeof asset.data !== 'string' ||
      typeof asset.type !== 'string'
    )
      throw Error(t('Invalid backup asset.'));
    const bytes = decode(asset.data);
    if (bytes.length !== asset.bytes || (await digest(bytes)) !== asset.sha256)
      throw Error(t('A backup image or source file is damaged.'));
    assetKeys.add(asset.key);
    decoded.push([asset.key, new Blob([bytes], { type: asset.type })]);
  }
  const lessons = data.records.filter(([k]) => k.startsWith('session:')),
    index = data.records.find(([k]) => k === 'session-index')?.[1];
  if (
    !Array.isArray(index) ||
    index.some(entry => !keys.has('session:' + entry?.id)) ||
    new Set(index.map(entry => entry.id)).size !== index.length ||
    index.length !== lessons.length
  )
    throw Error(t('Backup lesson index is incomplete.'));
  // A damaged lesson is left out, with its tasks, and named: the others still come back. A file
  // with nothing but damaged lessons is refused with what is wrong.
  const { ids, leftOut } = sortLessons(lessons, index, assetKeys);
  if (leftOut.length && !ids.size) throw Error(leftOut[0].reason);
  for (const [, s] of lessons.filter(([, s]) => ids.has(s?.id))) {
    // An imported PDF is shown in a frame of Lectrail's source page (resource.js), so it comes
    // back as a PDF whatever type the archive gave it: never a page of its own in Lectrail's
    // origin.
    if (s.sourceKind === 'pdf' && s.resourceKey) {
      const entry = decoded.find(([key]) => key === s.resourceKey);
      if (entry[1].type !== PDF_TYPE) entry[1] = new Blob([entry[1]], { type: PDF_TYPE });
    }
    if (
      s.sourceKind &&
      new URL(s.url).protocol === 'chrome-extension:' &&
      globalThis.chrome?.runtime?.getURL
    )
      s.url = chrome.runtime.getURL('resource.html?id=' + encodeURIComponent(s.id));
  }
  return {
    ...data,
    records: data.records.filter(
      ([key]) => !key.startsWith('session:') || ids.has(key.slice('session:'.length))
    ),
    assets: decoded,
    // Tasks that can't run again after a restore never come back, even when a file holds them: a
    // Redraft's, and one of a kind this Lectrail doesn't know.
    jobs: data.jobs.filter(job => restorable(job, ids, assetKeys)),
    // A file may hold neither.
    ledger: (Array.isArray(data.ledger) ? data.ledger : [])
      .map(row => storedRow(row))
      .filter(Boolean),
    uploads: [
      ...new Map(
        (Array.isArray(data.uploads) ? data.uploads : [])
          .map(storedUploads)
          .filter(Boolean)
          .map(record => [record.id, record])
      ).values()
    ],
    created: envelope.created,
    lessonCount: ids.size,
    leftOut,
    bytes: decoded.reduce((n, [, b]) => n + b.size, 0),
    verified: true
  };
}

/**
 * Adds a verified backup to the library.
 *
 * @param {object} backup What `inspectBackup` returned.
 * @returns {Promise<{ added: number, skipped: number, history?: boolean }>} From `mergeBackup`.
 * @throws {Error} When it wasn't verified or the storage is too full.
 */
export async function restoreBackup(backup) {
  if (!backup?.verified) throw Error(t('Verify the backup before restoring.'));
  const storage = await storageHealth();
  if (storage.quota && storage.quota - storage.usage < backup.bytes * 1.2)
    throw Error(t('There is not enough free storage for this restore.'));
  return mergeBackup(backup.records, backup.assets, backup.jobs, backup);
}
