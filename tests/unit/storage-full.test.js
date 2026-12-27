/**
 * @file Storage full (db.js), against the small in-memory IndexedDB answering as Chrome does: every
 * write is refused with an error that has no message of its own, and nothing stored is lost.
 */
import test, { before, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { disk, installFakeIdb } from '../support/fake-idb.mjs';

let db;
before(async () => {
  installFakeIdb();
  db = await import('../../extension/library/db.js');
});
afterEach(() => {
  disk.full = false;
});

const FULL =
  'Storage is full, so recording stops and nothing new is saved. Everything saved so far is kept. Back up your library, free device storage, then try again.';
const lesson = extra => ({
  id: 'full-lesson',
  course: 'Course',
  courseId: 'course',
  lesson: 'Lesson',
  lessonId: 'lesson',
  platform: 'youtube',
  cues: [{ id: 'cue-1', start: 0, end: 5, text: 'Stored before.', source: 'captions' }],
  frames: [],
  events: [],
  result: null,
  personalNotes: 'My own words.',
  ...extra
});

test('every write refused for lack of storage says so, and what to do, in plain words', async () => {
  await db.saveJob({ id: 'job', kind: 'save', state: 'queued' });
  disk.full = true;
  for (const [name, write] of Object.entries({
    put: () => db.put('engine-state', { running: false }),
    putAsset: () => db.putAsset('image', new Blob(['x'])),
    saveJob: () => db.saveJob({ id: 'other', kind: 'save', state: 'queued' }),
    updateJob: () => db.updateJob('job', job => ({ ...job, state: 'running' })),
    updateProfiles: () => db.updateProfiles(() => true),
    updateUploads: () => db.updateUploads('youtube:course', () => ({ sections: {} })),
    appendLedger: () => db.appendLedger({ at: 1, provider: 'claude', cost: 0.1 }),
    saveSession: () => db.saveSession(lesson())
  }))
    await assert.rejects(write, error => {
      assert.equal(error.message, FULL, name);
      assert.ok(db.storageFull(error), `${name} can be told apart`);
      return true;
    });
  // Making room still works.
  await db.remove('engine-state');
});

test('a lesson save refused for lack of storage leaves the stored lesson whole', async () => {
  await db.saveSession(lesson());
  const before = await db.get('session:full-lesson', false),
    index = await db.sessions();
  disk.full = true;
  const next = lesson({
    cues: [
      ...before.cues,
      { id: 'cue-2', start: 5, end: 9, text: 'Too late.', source: 'captions' }
    ],
    frames: [{ id: 'frame-1', seconds: 6, blob: new Blob(['image']) }]
  });
  await assert.rejects(() => db.saveSession(next), { message: FULL });
  assert.deepEqual(await db.get('session:full-lesson', false), before);
  assert.deepEqual(await db.sessions(), index);
  assert.equal(await db.getAsset('full-lesson:frame-1'), undefined, 'no image without its lesson');
  // With room again the same lesson is saved, the screenshot it still held included.
  disk.full = false;
  await db.saveSession(next);
  assert.equal((await db.get('session:full-lesson', false)).cues.length, 2);
  assert.ok((await db.getAsset('full-lesson:frame-1')).size > 0);
});

test('only a storage error counts as storage full', () => {
  assert.equal(db.storageFull(Error('Anything else')), false);
  assert.equal(db.storageFull(null), false);
});
