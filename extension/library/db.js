/**
 * @file The extension's local database, IndexedDB, used by the service worker, the offscreen
 * document and the pages. Its stores are `records` (lessons, settings and indexes by key), `assets`
 * (images and audio), `jobs`, `ledger` (AI usage) and `uploads` (Gemini Notebook).
 *
 * Two rules: a lesson deleted for good is never written back (see `DELETED_PREFIX`), and writes
 * that read before they write run under one library lock or inside one transaction.
 */

import { sameLesson } from '../notes/core.js';
import { evidenceChunks } from './knowledge.js';
import { indexTopics } from '../notes/related.js';
import { budgetState, missingRows, periodEnd, periodStart } from '../ai/ledger.js';
import { LEASE_MS, leaseJob } from '../shared/jobs.js';
import { structureKey } from './structure.js';
import { locale, t, uiLanguage } from '../shared/i18n.js';

/** The open database, shared by every call. It rejects when an older window blocks an upgrade. */
const database = new Promise((resolve, reject) => {
  const request = indexedDB.open('course-notes-companion', 4);
  // Every version only adds stores, so the upgrade creates what is missing and keeps every store
  // and record already there.
  request.onupgradeneeded = () => {
    const db = request.result;
    if (!db.objectStoreNames.contains('records')) db.createObjectStore('records');
    if (!db.objectStoreNames.contains('assets')) db.createObjectStore('assets');
    if (!db.objectStoreNames.contains('jobs')) db.createObjectStore('jobs', { keyPath: 'id' });
    // Version 3: per-response usage ledger.
    if (!db.objectStoreNames.contains('ledger'))
      db.createObjectStore('ledger', { keyPath: 'id', autoIncrement: true }).createIndex(
        'at',
        'at'
      );
    // Version 4: the Gemini Notebook upload ledger (upload-runner.js), one record per course,
    // keyed `platform:courseId`.
    if (!db.objectStoreNames.contains('uploads'))
      db.createObjectStore('uploads', { keyPath: 'id' });
  };
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
  request.onblocked = () =>
    reject(Error(t('Close older companion windows to upgrade local storage.')));
});

/**
 * Reads one value.
 *
 * @param {string} store The object store.
 * @param {string|number} key Its key.
 * @returns {Promise<*>} Undefined when nothing is stored there.
 */
async function read(store, key) {
  const db = await database;
  return new Promise((resolve, reject) => {
    const request = db.transaction(store).objectStore(store).get(key);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

/**
 * Reads an image or audio file from `assets`. Resolves with undefined when it isn't there.
 *
 * @param {string} key The asset's key.
 * @returns {Promise<Blob|undefined>} The file.
 */
export const getAsset = key => read('assets', key);

/**
 * Reads a record. A lesson's cues without an id get one that stays the same from read to read.
 *
 * @param {string} key The record's key, such as `session:<id>` or `settings`.
 * @param {boolean} [hydrate=true] For a lesson, also load each frame's image into `blob`.
 * @returns {Promise<*>} Undefined when nothing is stored there.
 */
export async function get(key, hydrate = true) {
  const value = await read('records', key);
  if (value?.cues && key.startsWith('session:'))
    value.cues.forEach((c, i) => {
      c.id ||= `cue-${value.id}-${i}`;
    });
  if (hydrate && value?.frames && key.startsWith('session:')) {
    value.frames = await Promise.all(
      value.frames.map(async f => ({
        ...f,
        blob: f.blob || (f.assetKey ? await getAsset(f.assetKey) : undefined)
      }))
    );
  }
  return value;
}

/**
 * Whether an error says the device's storage is full. Chrome then refuses every transaction that
 * puts anything, however small, with a QuotaExceededError that has no message. Deletions still
 * work, and what was stored stays as it was: a refused transaction changes nothing.
 *
 * @param {Error} [error] What a transaction rejected with.
 * @returns {boolean} True for a QuotaExceededError.
 */
export const storageFull = error => error?.name === 'QuotaExceededError';

/**
 * What a write transaction that failed rejects with. It aborts after any failed request, which is
 * when `tx.error` is known (an `error` event comes before it), so this is the one place to look.
 *
 * @param {DOMException|null} error The transaction's `error`.
 * @returns {Error} A full storage gets words the learner reads; the name stays
 *   `QuotaExceededError`.
 */
const writeError = error =>
  storageFull(error)
    ? Object.assign(
        Error(
          t(
            'Storage is full, so recording stops and nothing new is saved. Everything saved so far is kept. Back up your library, free device storage, then try again.'
          ),
          { cause: error }
        ),
        { name: error.name }
      )
    : error || Error(t('Local save interrupted.'));

/**
 * Runs one readwrite transaction.
 *
 * @param {string[]} stores The object stores it may write.
 * @param {(tx: IDBTransaction) => void} action Queues the requests. It must be synchronous.
 * @returns {Promise<void>} Resolves when the transaction is committed.
 * @throws {Error} When the transaction aborts.
 */
async function transact(stores, action) {
  const db = await database;
  return new Promise((resolve, reject) => {
    const tx = db.transaction(stores, 'readwrite');
    action(tx);
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(writeError(tx.error));
  });
}

/**
 * Stores a record.
 *
 * @param {string} key The record's key.
 * @param {*} value Anything IndexedDB can clone.
 * @returns {Promise<void>} Resolves once committed.
 */
export const put = (key, value) =>
  transact(['records'], tx => tx.objectStore('records').put(value, key));

/**
 * Deletes a record.
 *
 * @param {string} key The record's key.
 * @returns {Promise<void>} Resolves once committed.
 */
export const remove = key => transact(['records'], tx => tx.objectStore('records').delete(key));

/**
 * Stores an image or audio file.
 *
 * @param {string} key The asset's key.
 * @param {Blob} value The file.
 * @returns {Promise<void>} Resolves once committed.
 */
export const putAsset = (key, value) =>
  transact(['assets'], tx => tx.objectStore('assets').put(value, key));

/**
 * Deletes an image or audio file.
 *
 * @param {string} key The asset's key.
 * @returns {Promise<void>} Resolves once committed.
 */
export const deleteAsset = key => transact(['assets'], tx => tx.objectStore('assets').delete(key));

/**
 * The lesson index: one short entry per lesson, the latest saved first.
 *
 * @param {boolean} [includeDeleted=false] Also list the lessons in Trash.
 * @returns {Promise<object[]>} Index entries, not full lessons.
 */
export async function sessions(includeDeleted = false) {
  const items = (await get('session-index')) || [];
  return includeDeleted ? items : items.filter(s => !s.deletedAt);
}

/**
 * Runs an action while holding the lock shared by every context that writes the library.
 *
 * @param {() => *} action Runs once the lock is free; the lock is held until it settles.
 * @returns {*} A promise of the action's result, or the result itself where Web Locks are missing.
 */
export const withLibraryLock = action =>
  navigator.locks ? navigator.locks.request('lectrail-library-write', action) : action();

/**
 * Changes the subject and course profiles. This is the one writer of the `profiles` record.
 * `change` gets them as stored at that moment, always with both groups, and changes that object;
 * answering false leaves the stored ones as they are. The read and the write are one transaction
 * under the library lock, so a form saved while the AI's suggestion lands loses neither.
 *
 * @param {(profiles: { subjects: object, courses: object }) => *} change Must be synchronous.
 * @returns {Promise<*>} Change's answer.
 */
export const updateProfiles = change =>
  withLibraryLock(async () => {
    const db = await database;
    return new Promise((resolve, reject) => {
      const tx = db.transaction(['records'], 'readwrite'),
        store = tx.objectStore('records'),
        request = store.get('profiles');
      let answer;
      request.onsuccess = () => {
        const profiles = { ...request.result };
        for (const group of ['subjects', 'courses']) profiles[group] = { ...profiles[group] };
        try {
          answer = change(profiles);
        } catch (error) {
          tx.abort();
          reject(error);
          return;
        }
        if (answer !== false) store.put(profiles, 'profiles');
      };
      tx.oncomplete = () => resolve(answer);
      tx.onabort = () => reject(writeError(tx.error));
    });
  });

/** The queue that keeps this context's lesson saves in order. */
let writes = Promise.resolve();

/**
 * Saves a lesson, its frames' images, its search excerpts and its index entry in one transaction.
 * What another writer changed meanwhile is kept: the learner's notes and labels, a newer note
 * result and the short ids in AI requests. The note that is replaced is kept as a revision.
 *
 * @param {import('../shared/types.js').Lesson} session The lesson. It is changed in place.
 * @param {object} [options] How to save.
 * @param {string} [options.reason='edited'] What kind of revision to keep: `edited` keeps up to
 *   100, `generated` up to 30.
 * @param {(current: object) => object} [options.updateResult] Returns the new note result from the
 *   stored lesson, inside the write lock, so fresh cues, frames and playback state are never
 *   replaced.
 * @param {(current: import('../shared/types.js').Lesson) => object} [options.update] Returns the
 *   fields to change on the stored lesson, inside the write lock (a Redraft's result and coverage);
 *   it never replaces fresh cues or frames.
 * @param {boolean} [options.lock=false] This save is an editing step (engine.js `editLesson`), the
 *   one writer of the lesson's edit lock. Every other save keeps the stored lock, so an older copy
 *   of the lesson can neither drop a lock nor bring back a released one (study.js `editSection`).
 * @returns {Promise<import('../shared/types.js').Lesson>} The lesson; its stored frames no longer
 *   hold their blobs.
 * @throws {Error} When the lesson was deleted for good, or storage fails.
 */
export function saveSession(
  session,
  { reason = 'edited', updateResult, update, lock = false } = {}
) {
  const write = async () => {
    await assertNotDeleted(session.id);
    const current = await get('session:' + session.id, false),
      index = await sessions(true);
    // Result-only updates run inside the same lock as capture writes. Never
    // replace fresh cues, frames or playback state with an earlier result snapshot.
    if (updateResult) {
      if (!current || current.deletedAt) throw Error(t('This lesson is unavailable.'));
      session = { ...current, result: updateResult(current) };
    }
    if (update) {
      if (!current || current.deletedAt) throw Error(t('This lesson is unavailable.'));
      session = { ...current, ...update(current) };
    }
    if (current) {
      for (const key of [
        'personalNotes',
        'subject',
        'learningPath',
        'tags',
        'concepts',
        'watched',
        'reviewed',
        'deletedAt',
        ...(lock ? [] : ['editLock'])
      ])
        if (key in current) session[key] = current[key];
      // Short ids the engine gave (inference.js assignHandles) survive a save from an older
      // copy, so they never renumber.
      if (current.sectionHandles)
        session.sectionHandles = { ...current.sectionHandles, ...session.sectionHandles };
      for (const key of ['cues', 'frames']) {
        const handles = new Map((current[key] || []).filter(x => x.h).map(x => [x.id, x.h]));
        if (handles.size)
          for (const item of session[key] || [])
            if (!item.h && handles.has(item.id)) item.h = handles.get(item.id);
      }
      if ((current.resultRevision || 0) > (session.resultRevision || 0)) {
        session.result = current.result;
        session.userEditedSectionIds = current.userEditedSectionIds;
        session.userEditedSummary = current.userEditedSummary;
      }
    }
    session.updated = new Date().toISOString();
    session.resultRevision =
      (current?.resultRevision || 0) +
      (JSON.stringify(current?.result) !== JSON.stringify(session.result) ? 1 : 0);
    const fingerprint = JSON.stringify([
      session.result,
      session.personalNotes || '',
      session.course,
      session.lesson
    ]);
    if (session.noteFingerprint !== fingerprint) {
      session.noteUpdated = session.updated;
      session.noteFingerprint = fingerprint;
    }
    const changed =
      current &&
      JSON.stringify([current.result, current.personalNotes]) !==
        JSON.stringify([session.result, session.personalNotes]);
    session.noteRevision = (current?.noteRevision || 0) + (changed || !current ? 1 : 0);
    // What is stored: the lesson as it is now. The recorder goes on changing it in memory.
    const record = { ...session };
    const revisions = changed
      ? (await allRecords('records', 'revision:' + session.id + ':'))
          .filter(([, v]) => (v.reason || 'edited') === reason && !v.draftConflict)
          .sort((a, b) => a[1].revision - b[1].revision)
      : [];
    const discard = revisions.slice(
      0,
      Math.max(0, revisions.length - (reason === 'generated' ? 30 : 100) + 1)
    );
    const entry = {
      id: session.id,
      course: session.course,
      courseId: session.courseId,
      lesson: session.lesson,
      lessonId: session.lessonId,
      platform: session.platform,
      order: session.order,
      module: session.module,
      updated: session.updated,
      subject: session.subject || '',
      learningPath: session.learningPath || '',
      tags: session.tags || [],
      concepts: session.concepts || [],
      watched: !!session.watched,
      reviewed: !!session.reviewed,
      lastSeconds: session.lastSeconds || 0,
      // Preferences works out the ledger's cost per hour of each note mode from these two.
      playClock: session.playClock || 0,
      noteMode: session.noteMode || '',
      deletedAt: session.deletedAt,
      sourceKind: session.sourceKind || 'video',
      result: !!session.result,
      personal: !!session.personalNotes?.trim(),
      // Related notes in other courses (related.js) read where the note is saved and the labels it
      // is about. An entry without them is linked once its lesson is saved again.
      savedPath: session.savedPath || '',
      savedVaultId: session.savedVaultId || '',
      topics: indexTopics(session)
    };
    const stored = f => {
      // eslint-disable-next-line no-unused-vars -- rest destructuring drops blob from the stored frame
      const { blob, ...meta } = f;
      return { ...meta, assetKey: f.assetKey || `${session.id}:${f.id}` };
    };
    const held = [...record.frames],
      frames = held.map(stored);
    await transact(['records', 'assets'], tx => {
      const records = tx.objectStore('records'),
        assets = tx.objectStore('assets');
      held.forEach((f, i) => {
        if (f.blob) assets.put(f.blob, frames[i].assetKey);
      });
      discard.forEach(([key]) => records.delete(key));
      if (changed)
        records.put(
          {
            reason,
            result: current.result,
            personalNotes: current.personalNotes,
            userEditedSectionIds: current.userEditedSectionIds,
            userEditedSummary: current.userEditedSummary,
            revision: current.noteRevision || 0,
            updated: current.noteUpdated
          },
          `revision:${session.id}:${current.noteRevision || 0}`
        );
      records.put({ ...record, frames }, 'session:' + session.id);
      records.put(evidenceChunks(record), 'search:' + session.id);
      records.put([entry, ...index.filter(s => s.id !== session.id)], 'session-index');
    });
    // A picture taken while this was written keeps its image for the next save.
    session.frames = session.frames.map(f => (held.includes(f) ? stored(f) : f));
    return session;
  };
  const next = writes.then(() => withLibraryLock(write));
  writes = next.catch(() => {});
  return next;
}

/**
 * Writes a generated result to a stored lesson, leaving its evidence as it is.
 *
 * @param {string} id The lesson's id.
 * @param {(current: object) => object} updateResult Returns the new note result from the stored
 *   lesson.
 * @returns {Promise<import('../shared/types.js').Lesson>} The stored lesson.
 */
export const updateSessionResult = (id, updateResult) =>
  saveSession({ id }, { reason: 'generated', updateResult });

/**
 * All lessons of one course, those in Trash left out. Index entries without a platform are checked
 * against their stored lesson.
 *
 * @param {{ platform: string, courseId: string }} s Any lesson of the course.
 * @param {boolean} [hydrate=true] Also load the frames' images.
 * @returns {Promise<import('../shared/types.js').Lesson[]>} The course's lessons.
 */
export async function courseSessions(s, hydrate = true) {
  const index = await sessions();
  const entries = index.filter(x => x.platform === s.platform && x.courseId === s.courseId);
  const legacy = index.filter(x => !x.platform);
  const candidates = await Promise.all(
    [...entries, ...legacy].map(x => get('session:' + x.id, hydrate))
  );
  return candidates.filter(x => x?.platform === s.platform && x.courseId === s.courseId);
}

/**
 * What is known of a course's outline (course-index.js): its detected sections and lectures
 * (structure.js) and an outline the learner imported, which wins.
 *
 * @param {{ platform: string, courseId: string }} s Any lesson of the course.
 * @returns {Promise<{ structure: object|undefined, outline: object|undefined }>} Either may be
 *   missing.
 */
export async function courseOutline(s) {
  const [structure, outline] = await Promise.all([
    get(structureKey(s.platform, s.courseId), false),
    get(`outline:${s.platform}:${s.courseId}`, false)
  ]);
  return { structure, outline };
}

/**
 * A course's lesson by its id.
 *
 * @param {string} platform The course's platform.
 * @param {string} courseId The platform's id of the course.
 * @param {string} lessonId The platform's id of the lecture.
 * @param {{ url: string, duration?: number|null }|null} [page] The player reading. On other sites
 *   (`web`) it also finds a lesson saved under a longer address of the same page, with a time or a
 *   campaign tag in it, and leaves out one whose video is another (core.js `sameLesson`).
 * @returns {Promise<object|undefined>} The index entry, or undefined.
 */
export async function findLesson(platform, courseId, lessonId, page = null) {
  const index = await sessions();
  const found = index.find(
    s => s.platform === platform && s.courseId === courseId && s.lessonId === lessonId
  );
  const shown = async item => sameLesson(await get('session:' + item.id, false), page);
  if (found && (platform !== 'web' || !page || (await shown(found)))) return found;
  for (const item of index.filter(s => !s.platform)) {
    const legacy = await get('session:' + item.id, false);
    if (
      legacy?.platform === platform &&
      legacy.courseId === courseId &&
      legacy.lessonId === lessonId
    )
      return { ...item, platform, courseId, lessonId };
  }
  if (platform !== 'web' || !page) return undefined;
  for (const item of index.filter(s => s.platform === platform && s.courseId === courseId))
    if (await shown(item)) return item;
}

/**
 * The same video saved in another course, the latest first: a YouTube video recorded in a playlist
 * and now opened on its own, or in another playlist.
 *
 * @param {string} platform The video's platform.
 * @param {string} courseId The course to leave out.
 * @param {string} lessonId The platform's id of the video.
 * @returns {Promise<object|null>} The index entry, or null.
 */
export const findElsewhere = async (platform, courseId, lessonId) =>
  (await sessions()).find(
    s => s.platform === platform && s.lessonId === lessonId && s.courseId !== courseId
  ) || null;

/**
 * Every queued, running, blocked and held task.
 *
 * @returns {Promise<import('../shared/types.js').Job[]>} In key order.
 */
export async function jobs() {
  const db = await database;
  return new Promise((resolve, reject) => {
    const request = db.transaction('jobs').objectStore('jobs').getAll();
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

/**
 * Stores a task, replacing one with the same id.
 *
 * @param {import('../shared/types.js').Job} job The task.
 * @returns {Promise<void>} Resolves once committed.
 */
export const saveJob = job => transact(['jobs'], tx => tx.objectStore('jobs').put(job));

/**
 * Reads one job and writes `change(job)` in the same readwrite transaction, so the service worker
 * and the offscreen document never act on a stale copy.
 *
 * @param {string} id The job's id.
 * @param {(job: import('../shared/types.js').Job|undefined) => *} change Must be synchronous. A job
 *   object replaces the stored one, null deletes it (with a transcribe job's audio), and undefined
 *   leaves it alone.
 * @returns {Promise<*>} Change's answer.
 */
export async function updateJob(id, change) {
  const db = await database;
  return new Promise((resolve, reject) => {
    const tx = db.transaction(['jobs', 'assets'], 'readwrite'),
      store = tx.objectStore('jobs');
    let answer;
    const request = store.get(id);
    request.onsuccess = () => {
      const job = request.result;
      try {
        answer = change(job);
      } catch (error) {
        tx.abort();
        reject(error);
        return;
      }
      if (answer === null && job) {
        store.delete(id);
        if (job.kind === 'transcribe' && job.payload?.assetKey)
          tx.objectStore('assets').delete(job.payload.assetKey);
      } else if (answer) store.put(answer);
    };
    tx.oncomplete = () => resolve(answer);
    tx.onabort = () => reject(writeError(tx.error));
  });
}

/**
 * Leases a job for `owner` when it is queued and due, or running under a dead lease (jobs.js).
 *
 * @param {string} id The job's id.
 * @param {string} owner This context's owner id.
 * @param {number} [now] Epoch milliseconds.
 * @param {number} [ttl] How long the lease holds, in milliseconds.
 * @returns {Promise<import('../shared/types.js').Job|undefined>} The claimed job, or undefined when
 *   someone else holds it.
 */
export const claimJob = (id, owner, now = Date.now(), ttl = LEASE_MS) =>
  updateJob(id, job => leaseJob(job, owner, now, ttl) ?? undefined);

/**
 * Deletes a task, and the audio a transcribe task holds.
 *
 * @param {string} id The job's id.
 * @returns {Promise<void>} Resolves once committed.
 */
export async function deleteJob(id) {
  const job = await read('jobs', id);
  await transact(['jobs', 'assets'], tx => {
    tx.objectStore('jobs').delete(id);
    if (job?.kind === 'transcribe' && job.payload?.assetKey)
      tx.objectStore('assets').delete(job.payload.assetKey);
  });
}

/**
 * Reads every store in one transaction, for a backup.
 *
 * @returns {Promise<object>} `records` and `assets` as [key, value] pairs; `jobs`, `ledger` and
 *   `uploads` as values.
 */
export async function snapshotDatabase() {
  const db = await database;
  return new Promise((resolve, reject) => {
    const tx = db.transaction(['records', 'assets', 'jobs', 'ledger', 'uploads']),
      snapshot = { records: [], assets: [], jobs: [], ledger: [], uploads: [] };
    for (const name of Object.keys(snapshot)) {
      const request = tx.objectStore(name).openCursor();
      request.onsuccess = () => {
        const cursor = request.result;
        if (cursor) {
          snapshot[name].push(
            ['records', 'assets'].includes(name) ? [cursor.key, cursor.value] : cursor.value
          );
          cursor.continue();
        }
      };
    }
    tx.oncomplete = () => resolve(snapshot);
    tx.onerror = () => reject(tx.error);
  });
}

/**
 * Reads the entries of a store whose key starts with a prefix.
 *
 * @param {string} [store='records'] The object store.
 * @param {string} [prefix=''] Empty for every entry.
 * @returns {Promise<Array<[string|number, *]>>} [key, value] pairs in key order.
 */
export async function allRecords(store = 'records', prefix = '') {
  const db = await database;
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store),
      entries = [],
      request = tx
        .objectStore(store)
        .openCursor(prefix ? IDBKeyRange.bound(prefix, prefix + '\uffff') : undefined);
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) return;
      entries.push([cursor.key, cursor.value]);
      cursor.continue();
    };
    tx.oncomplete = () => resolve(entries);
    tx.onerror = () => reject(tx.error);
  });
}

/**
 * A lesson deleted permanently leaves a tombstone, `deleted:<id>`. A save that began before the
 * delete (the vault save in the engine's queue, say) finishes later and would otherwise write the
 * lesson back, so `saveSession` and `patchSession` refuse a tombstoned id.
 */
export const DELETED_PREFIX = 'deleted:';

/**
 * Refuses to write a lesson that was deleted permanently.
 *
 * @param {string} [id] The lesson's id.
 * @returns {Promise<void>} Resolves when the lesson may be written.
 * @throws {Error} With `code` `lesson-deleted`.
 */
async function assertNotDeleted(id) {
  if (id && (await read('records', DELETED_PREFIX + id)))
    throw Object.assign(Error(t('This lesson was deleted permanently.')), {
      code: 'lesson-deleted'
    });
}

/**
 * Asks the offscreen document's save lane (engine.js) to write a lesson to the vault, the same way
 * automatic saving does. While a lesson is recording, the engine owns its live copy, so the study
 * window queues the save instead of writing the vault from an older copy of the lesson. A save
 * already queued or running is reused (a running one runs again when it finishes).
 *
 * @param {string} sessionId The lesson's id.
 * @returns {Promise<string>} The save job's id.
 */
export async function queueSave(sessionId) {
  const id = 'save:' + sessionId;
  const kept = await updateJob(id, current =>
    current
      ? {
          ...current,
          rerun: current.state === 'running',
          state: current.state === 'running' ? 'running' : 'queued',
          nextAt: 0,
          attempts: 0
        }
      : undefined
  );
  if (!kept)
    await saveJob({
      id,
      kind: 'save',
      sessionId,
      payload: {},
      state: 'queued',
      attempts: 0,
      nextAt: 0,
      created: Date.now()
    });
  return id;
}

/**
 * Whether a stored key (a record or an asset) belongs to the lesson `id`: its record, draft, search
 * index, revisions, review cards, tutor chat, pending-flush marker and screenshots.
 *
 * @param {string} id The lesson's id.
 * @param {*} key A stored key; only strings can belong to a lesson.
 * @returns {boolean} True when the lesson owns it.
 */
export const lessonOwnsKey = (id, key) =>
  typeof key === 'string' &&
  (key.startsWith(id + ':') ||
    ['session:', 'draft:', 'search:', 'review:', 'flush-pending:'].some(p => key === p + id) ||
    ['revision:', 'review:', 'chat:'].some(p => key.startsWith(p + id + ':')));

/**
 * Every key of a store, without reading the values.
 *
 * @param {string} store The object store.
 * @returns {Promise<Array<string|number>>} In key order.
 */
async function keysOf(store) {
  const db = await database;
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store),
      keys = [],
      request = tx.objectStore(store).openKeyCursor();
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) return;
      keys.push(cursor.key);
      cursor.continue();
    };
    tx.oncomplete = () => resolve(keys);
    tx.onerror = () => reject(tx.error);
  });
}

/**
 * Adds vectors to a model's embedding cache. The read-modify-write runs under the library lock, the
 * same lock the permanent delete takes, so a delete cannot be undone by a search that was computing
 * vectors at the time. Vectors for a lesson that was deleted meanwhile are dropped.
 *
 * @param {string} model The embedding model.
 * @param {object} entries Vectors by excerpt id, which starts with the lesson's id and a colon.
 * @returns {Promise<object>} The model's whole cache.
 */
export async function addEmbeddings(model, entries) {
  return withLibraryLock(async () => {
    const key = 'embeddings:' + model,
      cache = (await read('records', key)) || {},
      kept = {};
    for (const [id, entry] of Object.entries(entries)) {
      const lesson = id.split(':')[0];
      if (!(await read('records', DELETED_PREFIX + lesson))) kept[id] = entry;
    }
    Object.assign(cache, kept);
    await transact(['records'], tx => tx.objectStore('records').put(cache, key));
    return cache;
  });
}

/**
 * Permanently deletes lessons that are in Trash: their record, drafts, search index, revisions,
 * review cards, chat, screenshots, queued jobs (and any audio a job holds), their vector-cache
 * entries and their place in the lesson index. Lessons that are not in Trash are left alone. The
 * usage ledger is never touched, so spending history stays. Obsidian files are not touched either.
 *
 * @param {string[]} ids The lessons' ids.
 * @returns {Promise<number>} The number of lessons deleted.
 * @throws {Error} When one of them is still recording, or has a job running; nothing is deleted.
 */
export async function deleteLessonsForever(ids) {
  return withLibraryLock(async () => {
    const index = await sessions(true),
      allJobs = await jobs();
    const doomed = index
      .filter(entry => ids.includes(entry.id) && entry.deletedAt)
      .map(entry => entry.id);
    if (!doomed.length) return 0;
    // A lesson that is recording, or has a save or note job in progress, is not deleted: the
    // work would write it back, or fail. Wait for it to finish first.
    const state = await read('records', 'engine-state'),
      now = Date.now(),
      working = id =>
        (state?.running && state.sessionId === id) ||
        allJobs.some(
          job => job.sessionId === id && job.state === 'running' && Number(job.lease?.until) > now
        );
    const busy = doomed.filter(working);
    if (busy.length) {
      const names = busy.map(id => `“${index.find(e => e.id === id)?.lesson || id}”`).join(', ');
      throw Error(
        t(
          '{names} is still recording or saving, so it was not deleted. Pause recording, wait for the save to finish, then try again.',
          { names }
        )
      );
    }
    const owned = key => doomed.some(id => lessonOwnsKey(id, key));
    const recordKeys = (await keysOf('records')).filter(owned),
      assetKeys = (await keysOf('assets')).filter(owned),
      queued = (await jobs()).filter(job => doomed.includes(job.sessionId));
    // Vector caches are keyed by model; each entry is keyed by an excerpt id that starts with
    // the lesson id.
    const caches = [];
    for (const key of (await keysOf('records')).filter(k => String(k).startsWith('embeddings:'))) {
      const cache = await read('records', key);
      const kept = Object.fromEntries(
        Object.entries(cache || {}).filter(
          ([id]) => !doomed.some(lesson => id.startsWith(lesson + ':'))
        )
      );
      if (Object.keys(kept).length !== Object.keys(cache || {}).length) caches.push([key, kept]);
    }
    await transact(['records', 'assets', 'jobs'], tx => {
      const records = tx.objectStore('records'),
        assets = tx.objectStore('assets'),
        queue = tx.objectStore('jobs');
      recordKeys.forEach(key => records.delete(key));
      doomed.forEach(id => records.put({ at: now }, DELETED_PREFIX + id));
      assetKeys.forEach(key => assets.delete(key));
      for (const job of queued) {
        queue.delete(job.id);
        if (job.payload?.assetKey) assets.delete(job.payload.assetKey);
      }
      for (const [key, cache] of caches) records.put(cache, key);
      records.put(
        index.filter(entry => !doomed.includes(entry.id)),
        'session-index'
      );
    });
    return doomed.length;
  });
}

/**
 * Permanently deletes every lesson in Trash.
 *
 * @returns {Promise<number>} The number of lessons deleted.
 */
export async function emptyTrash() {
  const trashed = (await sessions(true)).filter(entry => entry.deletedAt).map(entry => entry.id);
  return trashed.length ? deleteLessonsForever(trashed) : 0;
}

/**
 * Gives a lesson its course's subject and learning path where it has none. A stored lesson gets
 * them by name: a plain save keeps what is stored, even an empty one.
 *
 * @param {import('../shared/types.js').Lesson} lesson The lesson; it is changed in place.
 * @param {{ subject?: string, learningPath?: string }} [names] The course's.
 * @returns {Promise<void>} Resolves once stored; the caller saves the rest.
 */
export async function takeCourseNames(lesson, names = {}) {
  const fields = Object.fromEntries(
    ['subject', 'learningPath'].filter(k => !lesson[k] && names[k]).map(k => [k, names[k]])
  );
  if (!Object.keys(fields).length) return;
  Object.assign(lesson, fields);
  if (await get('session:' + lesson.id, false)) await patchSession(lesson.id, fields);
}

/**
 * Changes the learner's own fields of a stored lesson (notes, labels, watched, reviewed, Trash).
 * Replaced personal notes are kept as a revision, at most 100 of them.
 *
 * @param {string} id The lesson's id.
 * @param {object} fields The new values. Any other field is refused.
 * @param {object} [expected] With `personalNotes`, the text the caller read; a different stored
 *   text means someone else changed it, and nothing is written.
 * @returns {Promise<import('../shared/types.js').Lesson>} The stored lesson.
 * @throws {Error} When the lesson is missing or deleted, a field isn't allowed, or `code` is
 *   `thoughts-changed`.
 */
export async function patchSession(id, fields, expected = {}) {
  return withLibraryLock(async () => {
    await assertNotDeleted(id);
    const current = await get('session:' + id, false);
    if (!current) throw Error(t('Lesson not found.'));
    if (
      Object.hasOwn(expected, 'personalNotes') &&
      (current.personalNotes || '') !== expected.personalNotes
    )
      throw Object.assign(
        Error(
          t('Personal notes changed elsewhere. Reopen the lesson and compare your retained draft.')
        ),
        { code: 'thoughts-changed' }
      );
    const allowed = [
      'personalNotes',
      'subject',
      'learningPath',
      'tags',
      'concepts',
      'watched',
      'reviewed',
      'deletedAt'
    ];
    if (Object.keys(fields).some(k => !allowed.includes(k)))
      throw Error(t('Unsupported lesson change.'));
    const next = { ...current, ...fields, updated: new Date().toISOString() };
    const noteChanged = Object.keys(fields).some(
      k => !['deletedAt'].includes(k) && JSON.stringify(current[k]) !== JSON.stringify(next[k])
    );
    if (noteChanged) {
      next.noteUpdated = next.updated;
      next.noteRevision = (current.noteRevision || 0) + 1;
      next.noteFingerprint = JSON.stringify([
        next.result,
        next.personalNotes || '',
        next.course,
        next.lesson
      ]);
    }
    const index = await sessions(true);
    const revisions =
      'personalNotes' in fields
        ? (await allRecords('records', 'revision:' + id + ':'))
            .filter(([, v]) => (v.reason || 'edited') === 'edited' && !v.draftConflict)
            .sort((a, b) => a[1].revision - b[1].revision)
        : [];
    await transact(['records'], tx => {
      const records = tx.objectStore('records');
      if ('personalNotes' in fields && current.personalNotes !== fields.personalNotes) {
        revisions
          .slice(0, Math.max(0, revisions.length - 99))
          .forEach(([key]) => records.delete(key));
        records.put(
          {
            result: current.result,
            personalNotes: current.personalNotes,
            userEditedSectionIds: current.userEditedSectionIds,
            userEditedSummary: current.userEditedSummary,
            revision: current.noteRevision || 0,
            updated: current.noteUpdated
          },
          `revision:${id}:${current.noteRevision || 0}`
        );
      }
      records.put(next, 'session:' + id);
      records.put(evidenceChunks(next), 'search:' + id);
      records.put(
        index.map(e =>
          e.id === id
            ? { ...e, ...fields, personal: !!next.personalNotes?.trim(), updated: next.updated }
            : e
        ),
        'session-index'
      );
    });
    return next;
  });
}

/**
 * The search excerpts of every lesson outside Trash. A lesson without them gets them here.
 *
 * @returns {Promise<object[]>} Excerpts from knowledge.js `evidenceChunks`.
 */
export async function searchIndex() {
  const entries = await sessions(),
    chunks = [];
  for (const entry of entries) {
    let found = await get('search:' + entry.id);
    if (!found) {
      const s = await get('session:' + entry.id, false);
      if (!s) continue;
      found = evidenceChunks(s);
      await put('search:' + entry.id, found);
    }
    chunks.push(...found);
  }
  return chunks;
}

/**
 * Adds a backup's content to the library. The library's own wins: an existing lesson is never
 * overwritten, a usage row it has is not added again, and a course's upload record is taken only
 * when it has none. Restored tasks come back blocked, waiting for Retry.
 *
 * @param {Array<[string, *]>} records The backup's records.
 * @param {Array<[string, Blob]>} assets Its images and source files.
 * @param {import('../shared/types.js').Job[]} queuedJobs Its tasks.
 * @param {object} [history] What belongs to the library rather than to a lesson.
 * @param {import('../shared/types.js').LedgerRow[]} [history.ledger] Usage rows.
 * @param {import('../shared/types.js').UploadRecord[]} [history.uploads] Upload records.
 * @returns {Promise<{ added: number, skipped: number, history?: boolean }>} Lessons added and left
 *   as they were; `history` is true when usage rows or upload records were new.
 */
export async function mergeBackup(records, assets, queuedJobs, { ledger = [], uploads = [] } = {}) {
  return withLibraryLock(async () => {
    const rows = missingRows(await ledgerRows(), ledger);
    let history = rows.length > 0;
    const existing = new Map(await allRecords()),
      knownAssets = new Map(await allRecords('assets')),
      knownJobs = new Set((await jobs()).map(j => j.id)),
      // A course's subject suggestion is the course's, not the lesson's: one this library already
      // asked for is never paid for again (organize.js).
      asked = j =>
        j.kind === 'organize' &&
        !!existing.get('profiles')?.courses?.[j.payload?.courseKey]?.organizeAsked;
    // Restore only missing lessons. Existing lessons are never overwritten.
    const added = records
      .filter(([key]) => key.startsWith('session:') && !existing.has(key))
      .map(([, s]) => s.id);
    const owned = key =>
      added.some(
        id =>
          key === 'session:' + id ||
          key === 'draft:' + id ||
          key.startsWith(id + ':') ||
          ['search:', 'revision:', 'review:', 'chat:'].some(
            prefix => key === prefix + id || key.startsWith(prefix + id + ':')
          )
      );
    const selected = records.filter(
      ([key]) =>
        key !== 'session-index' &&
        !existing.has(key) &&
        (!/^(search:|draft:|revision:|review:|chat:|session:)/.test(key) || owned(key))
    );
    const combined = [
      ...(existing.get('session-index') || []),
      ...(records.find(([k]) => k === 'session-index')?.[1] || []).filter(s => added.includes(s.id))
    ];
    await transact(['records', 'assets', 'jobs', 'ledger', 'uploads'], tx => {
      const store = tx.objectStore('records'),
        kept = tx.objectStore('uploads');
      rows.forEach(row => tx.objectStore('ledger').add(row));
      uploads.forEach(record => {
        const found = kept.get(record.id);
        found.onsuccess = () => {
          if (found.result) return;
          kept.put(record);
          history = true;
        };
      });
      selected.forEach(([k, v]) => store.put(v, k));
      // A restored lesson is wanted again, so its permanent-delete tombstone goes.
      added.forEach(id => store.delete(DELETED_PREFIX + id));
      store.put(combined, 'session-index');
      assets
        .filter(([key]) => !knownAssets.has(key) && owned(key))
        .forEach(([k, v]) => tx.objectStore('assets').put(v, k));
      queuedJobs
        .filter(j => added.includes(j.sessionId) && !knownJobs.has(j.id) && !asked(j))
        .forEach(j =>
          tx.objectStore('jobs').put({
            ...j,
            state: 'blocked',
            error: t('Restored job. Reconnect the provider and vault, then retry.'),
            nextAt: 0
          })
        );
    });
    return {
      added: added.length,
      skipped: records.filter(([k]) => k.startsWith('session:')).length - added.length,
      // Usage history or upload records this library didn't have.
      ...(history ? { history } : {})
    };
  });
}

/**
 * The browser's storage estimate for Lectrail.
 *
 * @returns {Promise<object>} `usage` and `quota` in bytes, `persistent`, and `pressure` (over 85%
 *   of the quota used).
 */
export async function storageHealth() {
  const estimate = await navigator.storage.estimate();
  return {
    ...estimate,
    persistent: (await navigator.storage.persisted?.()) || false,
    pressure: !!estimate.quota && estimate.usage / estimate.quota > 0.85
  };
}

/**
 * Adds to today's counts in the daily usage record. The day is the UTC date.
 *
 * @param {object} value Amounts to add to `requests`, `input`, `output`, `audioSeconds`,
 *   `failures`.
 * @returns {Promise<object>} Today's counts after the change.
 */
export async function recordUsage(value) {
  return withLibraryLock(async () => {
    const date = new Date().toISOString().slice(0, 10),
      ledger = (await get('usage')) || {};
    const day = ledger[date] || { requests: 0, input: 0, output: 0, audioSeconds: 0, failures: 0 };
    for (const k of Object.keys(day)) day[k] += Number(value[k]) || 0;
    ledger[date] = day;
    await put('usage', ledger);
    return day;
  });
}

/**
 * Counts one AI request against today's limit, before it is sent.
 *
 * @param {number} [limit=0] Requests per day; 0 means no limit.
 * @returns {Promise<void>} Resolves when the request may be sent.
 * @throws {Error} When the limit is reached. It is not retryable.
 */
export async function reserveRequest(limit = 0) {
  return withLibraryLock(async () => {
    const date = new Date().toISOString().slice(0, 10),
      ledger = (await get('usage')) || {};
    const day = ledger[date] || { requests: 0, input: 0, output: 0, audioSeconds: 0, failures: 0 };
    if (limit && day.requests >= limit)
      throw Object.assign(
        Error(
          t(
            'Daily AI request limit reached. Evidence and saving continue. Increase the limit or retry tomorrow.'
          )
        ),
        { retryable: false }
      );
    day.requests++;
    ledger[date] = day;
    await put('usage', ledger);
  });
}

/**
 * The Gemini Notebook upload ledger (uploads.js) holds one record per course, `platform:courseId`,
 * with its notebook, each section's sources and their states, and a log of what was sent. This
 * reads one.
 *
 * @param {string} id `<platform>:<courseId>`.
 * @returns {Promise<import('../shared/types.js').UploadRecord|undefined>} The course's record.
 */
export const getUploads = id => read('uploads', id);

/**
 * Every course's upload record.
 *
 * @returns {Promise<import('../shared/types.js').UploadRecord[]>} The records.
 */
export async function allUploads() {
  const db = await database;
  return new Promise((resolve, reject) => {
    const request = db.transaction('uploads').objectStore('uploads').getAll();
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

/**
 * Reads a course's upload record and writes `change(record)` in the same readwrite transaction, as
 * `updateJob` does, so the service worker's runner and the pages that queue uploads never overwrite
 * each other.
 *
 * @param {string} id `<platform>:<courseId>`.
 * @param {(record: import('../shared/types.js').UploadRecord|undefined) => *} change Must be
 *   synchronous. A record replaces the stored one (its `id` is kept), null deletes it and undefined
 *   leaves it alone.
 * @returns {Promise<*>} Change's answer.
 */
export async function updateUploads(id, change) {
  const db = await database;
  return new Promise((resolve, reject) => {
    const tx = db.transaction(['uploads'], 'readwrite'),
      store = tx.objectStore('uploads');
    let answer;
    const request = store.get(id);
    request.onsuccess = () => {
      try {
        answer = change(request.result);
      } catch (error) {
        tx.abort();
        reject(error);
        return;
      }
      if (answer === null) store.delete(id);
      else if (answer) store.put({ ...answer, id });
    };
    tx.oncomplete = () => resolve(answer);
    tx.onabort = () => reject(writeError(tx.error));
  });
}

/**
 * Adds one billed AI response to the usage ledger (ledger.js). It is separate from the daily usage
 * record.
 *
 * @param {import('../shared/types.js').LedgerRow} row The response.
 * @returns {Promise<number>} The row's key.
 */
export async function appendLedger(row) {
  const db = await database;
  return new Promise((resolve, reject) => {
    const tx = db.transaction('ledger', 'readwrite');
    const request = tx.objectStore('ledger').add(row);
    tx.oncomplete = () => resolve(request.result);
    tx.onabort = () => reject(writeError(tx.error));
  });
}

/**
 * Usage rows with `at` in [from, to), oldest first.
 *
 * @param {object} [range] Either bound may be omitted.
 * @param {number} [range.from] Epoch milliseconds, included.
 * @param {number} [range.to] Epoch milliseconds, excluded.
 * @returns {Promise<import('../shared/types.js').LedgerRow[]>} The rows.
 */
export async function ledgerRows({ from, to } = {}) {
  const db = await database;
  const range =
    from === undefined && to === undefined
      ? undefined
      : from === undefined
        ? IDBKeyRange.upperBound(to, true)
        : to === undefined
          ? IDBKeyRange.lowerBound(from)
          : IDBKeyRange.bound(from, to, false, true);
  return new Promise((resolve, reject) => {
    const request = db.transaction('ledger').objectStore('ledger').index('at').getAll(range);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

/** The AI services as the learner knows them. */
const PROVIDER_NAMES = { claude: 'Claude', openai: 'OpenAI' };

/** Month names for the English reset date. */
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/**
 * Lets an AI call go ahead only within the service's budget.
 *
 * @param {import('../shared/types.js').Settings} settings The preferences with the budgets.
 * @param {'claude'|'openai'} provider The AI service.
 * @param {number} [now] Epoch milliseconds.
 * @returns {Promise<object>} The budget state, so callers can show the 80% warning.
 * @throws {Error} When no credit is entered (`code` `budget-missing`), or the whole cap is spent in
 *   the current budget period (`budget-paused`). Neither is retryable.
 */
export async function assertBudget(settings, provider, now = Date.now()) {
  const name = PROVIDER_NAMES[provider] || provider;
  const resetDay = settings.budgets?.[provider]?.resetDay ?? 1;
  const rows = await ledgerRows({ from: periodStart(now, resetDay).getTime() });
  const spent = rows.reduce((sum, row) => sum + (row.provider === provider ? row.cost || 0 : 0), 0);
  const state = budgetState(settings, provider, spent);
  if (state.state === 'none')
    throw Object.assign(
      Error(
        t(
          'No budget is set for {name}. Enter your credit in Preferences under AI notes to start AI notes. Captions, screenshots and your notes keep working.',
          { name }
        )
      ),
      { code: 'budget-missing', retryable: false, provider }
    );
  if (state.state === 'paused') {
    const resumes = periodEnd(now, resetDay);
    const date =
      uiLanguage() === 'en'
        ? `${resumes.getDate()} ${MONTHS[resumes.getMonth()]} ${resumes.getFullYear()}`
        : new Intl.DateTimeFormat(locale(), { dateStyle: 'medium' }).format(resumes);
    throw Object.assign(
      Error(
        t(
          'AI notes are paused for {name} until the budget resets on {date}. Captions, screenshots and your notes keep working.',
          { name, date }
        )
      ),
      { code: 'budget-paused', retryable: false, provider }
    );
  }
  return state;
}
