/**
 * @file Permanent delete and the save queue (db.js) against a small in-memory IndexedDB: deleting a
 * lesson from Trash removes everything it owns, leaves other lessons and the usage ledger alone.
 */
import test, { before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { installFakeIdb, stores } from '../support/fake-idb.mjs';

let db;
before(async () => {
  installFakeIdb();
  db = await import('../../extension/library/db.js');
});

const records = () => stores.get('records').rows;
const assets = () => stores.get('assets').rows;
const jobRows = () => [...stores.get('jobs').rows.values()];
const ledger = () => [...stores.get('ledger').rows.values()];

// Everything a lesson can own, written the way the extension writes it.
async function seed(id, { trashed = false } = {}) {
  await db.put('session:' + id, { id, frames: [] });
  await db.put('draft:' + id, { text: 'draft' });
  await db.put('search:' + id, [{ id: `${id}:note:0` }]);
  await db.put(`revision:${id}:0`, { revision: 0 });
  await db.put(`revision:${id}:draft-5`, { draftConflict: true });
  await db.put(`review:${id}:custom`, [{ id: 'card' }]);
  await db.put(`review:${id}:sec-1`, { interval: 2 });
  await db.put(`chat:${id}:lesson:x`, [{ role: 'user', text: 'hi' }]);
  await db.put('flush-pending:' + id, true);
  await db.putAsset(`${id}:frame-1`, new Blob(['one']));
  await db.putAsset(`${id}:frame-2`, new Blob(['two']));
  await db.putAsset('audio-' + id, new Blob(['audio']));
  await db.saveJob({
    id: 'transcribe-' + id,
    kind: 'transcribe',
    sessionId: id,
    payload: { assetKey: 'audio-' + id },
    state: 'blocked'
  });
  await db.saveJob({ id: 'save:' + id, kind: 'save', sessionId: id, payload: {}, state: 'queued' });
  await db.appendLedger({ at: 1, provider: 'claude', lectureId: id, cost: 0.25 });
  await db.appendLedger({ at: 2, provider: 'claude', lectureId: id, cost: 0.5 });
  const index = (await db.get('session-index')) || [];
  await db.put('session-index', [
    { id, lesson: id, ...(trashed ? { deletedAt: '2026-11-30T10:00:00Z' } : {}) },
    ...index
  ]);
}
const owns = id => [
  ...[...records().keys()].filter(key => db.lessonOwnsKey(id, key)),
  ...[...assets().keys()].filter(key => key.startsWith(id + ':') || key === 'audio-' + id),
  ...jobRows()
    .filter(job => job.sessionId === id)
    .map(job => job.id)
];

test('a lesson owns its record, drafts, index, revisions, reviews, chat and screenshots', () => {
  for (const key of [
    'session:a',
    'draft:a',
    'search:a',
    'revision:a:3',
    'review:a:custom',
    'review:a',
    'chat:a:course:k',
    'flush-pending:a',
    'a:frame-1'
  ])
    assert.equal(db.lessonOwnsKey('a', key), true, key);
  for (const key of [
    'session:ab',
    'draft:b',
    'revision:ab:1',
    'settings',
    'vault',
    'usage',
    'ba:x'
  ])
    assert.equal(db.lessonOwnsKey('a', key), false, key);
});

test('permanent delete removes a trashed lesson and everything it owns, and nothing else', async () => {
  await seed('lesson-a', { trashed: true });
  await seed('lesson-b');
  await seed('lesson-c', { trashed: true });
  await db.put('embeddings:text-embedding-3-small', {
    'lesson-a:note:0': { vector: [1] },
    'lesson-b:note:0': { vector: [2] }
  });
  await db.put('settings', { provider: 'claude' });
  await db.put('usage', { '2026-11-30': { requests: 3 } });
  const ledgerBefore = ledger().length;
  assert.equal(ledgerBefore, 6);
  assert.ok(owns('lesson-a').length >= 14);

  assert.equal(await db.deleteLessonsForever(['lesson-a']), 1);

  assert.deepEqual(owns('lesson-a'), [], 'Nothing of the lesson is left');
  assert.equal(records().has('session:lesson-a'), false);
  assert.deepEqual(
    (await db.get('session-index')).map(entry => entry.id).sort(),
    ['lesson-b', 'lesson-c'],
    'It is gone from the lesson index'
  );
  assert.equal(ledger().length, ledgerBefore, 'Usage ledger rows stay');
  assert.equal(ledger().filter(row => row.lectureId === 'lesson-a').length, 2);
  assert.deepEqual(
    Object.keys(await db.get('embeddings:text-embedding-3-small')),
    ['lesson-b:note:0'],
    'Its vectors are removed, other lessons keep theirs'
  );
  assert.ok(owns('lesson-b').length >= 14, 'A lesson that was not in Trash is untouched');
  assert.ok(owns('lesson-c').length >= 14, 'Another trashed lesson is untouched');
  assert.deepEqual(await db.get('settings'), { provider: 'claude' });
  assert.deepEqual(await db.get('usage'), { '2026-11-30': { requests: 3 } });
  assert.equal(assets().has('audio-lesson-a'), false, 'Audio held by a job is removed too');
});

test('a deleted lesson cannot be written back by a save that was already under way', async () => {
  // The vault save in the engine's queue reads a lesson, the lesson is deleted, and the save then
  // writes its copy back. The tombstone left by the delete stops that.
  assert.ok(records().has('deleted:lesson-a'));
  await assert.rejects(
    db.saveSession({ id: 'lesson-a', frames: [], cues: [], result: null }),
    error => error.code === 'lesson-deleted' && /deleted permanently/.test(error.message)
  );
  await assert.rejects(db.patchSession('lesson-a', { watched: true }), /deleted permanently/);
  assert.equal(records().has('session:lesson-a'), false, 'The lesson did not come back');
  assert.equal(
    (await db.get('session-index')).some(entry => entry.id === 'lesson-a'),
    false
  );
  // Other lessons still save.
  assert.equal((await db.patchSession('lesson-b', { watched: true })).watched, true);
});

test('vectors computed for a lesson that was deleted meanwhile are not cached', async () => {
  await db.addEmbeddings('text-embedding-3-small', {
    'lesson-a:note:9': { text: 'x', vector: [9] },
    'lesson-b:note:1': { text: 'y', vector: [1] }
  });
  const cache = await db.get('embeddings:text-embedding-3-small');
  assert.deepEqual(Object.keys(cache).sort(), ['lesson-b:note:0', 'lesson-b:note:1']);
});

test('a lesson that is not in Trash cannot be deleted permanently', async () => {
  const before = owns('lesson-b').length;
  assert.equal(await db.deleteLessonsForever(['lesson-b']), 0);
  assert.equal(owns('lesson-b').length, before);
  assert.equal(await db.deleteLessonsForever(['no-such-lesson']), 0);
});

test('empty trash deletes every trashed lesson and keeps the rest', async () => {
  assert.equal(await db.emptyTrash(), 1);
  assert.deepEqual(owns('lesson-c'), []);
  assert.ok(owns('lesson-b').length >= 14);
  assert.deepEqual(
    (await db.get('session-index')).map(entry => entry.id),
    ['lesson-b']
  );
  assert.equal(ledger().length, 6, 'The usage ledger is never emptied');
  assert.equal(await db.emptyTrash(), 0);
});

test('a lesson that is recording or saving is not deleted', async () => {
  await seed('lesson-r', { trashed: true });
  const before = owns('lesson-r').length;
  // Recording it, according to the engine.
  await db.put('engine-state', { running: true, sessionId: 'lesson-r' });
  await assert.rejects(
    db.deleteLessonsForever(['lesson-r']),
    /“lesson-r” is still recording or saving, so it was not deleted/
  );
  await assert.rejects(db.emptyTrash(), /still recording or saving/);
  assert.equal(owns('lesson-r').length, before);
  // A save that holds a live lease.
  await db.put('engine-state', { running: false, sessionId: 'lesson-r' });
  await db.saveJob({
    id: 'save:lesson-r',
    kind: 'save',
    sessionId: 'lesson-r',
    payload: {},
    state: 'running',
    lease: { owner: 'offscreen:1', until: Date.now() + 60000 }
  });
  await assert.rejects(db.deleteLessonsForever(['lesson-r']), /still recording or saving/);
  assert.equal(owns('lesson-r').length, before);
  // The same job under a dead lease no longer blocks it.
  await db.saveJob({
    id: 'save:lesson-r',
    kind: 'save',
    sessionId: 'lesson-r',
    payload: {},
    state: 'running',
    lease: { owner: 'offscreen:1', until: 1 }
  });
  assert.equal(await db.deleteLessonsForever(['lesson-r']), 1);
  assert.deepEqual(owns('lesson-r'), []);
});

test('queueSave puts one save in the engine’s queue and reuses it', async () => {
  await db.queueSave('lesson-q');
  const [job] = jobRows().filter(j => j.sessionId === 'lesson-q');
  assert.equal(job.id, 'save:lesson-q');
  assert.equal(job.kind, 'save');
  assert.equal(job.state, 'queued');
  // Asking again while one is waiting changes nothing; while one runs it reruns afterwards.
  await db.queueSave('lesson-q');
  assert.equal(jobRows().filter(j => j.sessionId === 'lesson-q').length, 1);
  await db.saveJob({ ...job, state: 'running', lease: { owner: 'offscreen:1', until: 1 } });
  await db.queueSave('lesson-q');
  const running = jobRows().find(j => j.id === 'save:lesson-q');
  assert.equal(running.state, 'running');
  assert.equal(running.rerun, true);
});

// The study window's Save to vault button must never pause or stop a recording: this guards the
// source, and native-smoke.mjs checks it in the real extension while a lesson records.
test('Save to vault does not pause or stop the recording', () => {
  const source = readFileSync(new URL('../../extension/ui/workbench.js', import.meta.url), 'utf8');
  const handler = source.match(/\$\('saveVault'\)\.addEventListener\([\s\S]*?\n\);/)?.[0];
  assert.ok(handler, 'The Save to vault click handler is in workbench.js');
  assert.doesNotMatch(handler, /\bpause\(|engine\('pause'|'tab-closed'/);
  const saving = source.slice(
    source.indexOf('async function saveVault()'),
    source.indexOf("$('responseDialog')")
  );
  assert.doesNotMatch(saving, /\bawait pause\(|engine\('pause'/);
});

// Short ids (inference.js assignHandles) live on the lesson, beside its notes and on its cues and
// frames. A save from an older copy of the lesson (the study window's) must not drop them, or
// they would renumber.
test('a save from an older copy keeps the short ids the engine gave', async () => {
  const lesson = {
    id: 'lesson-h',
    course: 'C',
    lesson: 'L',
    cues: [{ id: 'cue-1', start: 0, end: 4, text: 'One', source: 'caption', h: 'c1' }],
    frames: [{ id: 'frame-1', seconds: 2, h: 'f1' }],
    result: null,
    sectionHandles: { 's-cue-1': 's1' }
  };
  await db.saveSession(structuredClone(lesson));
  const older = structuredClone(lesson);
  delete older.sectionHandles;
  delete older.cues[0].h;
  delete older.frames[0].h;
  older.cues.push({ id: 'cue-2', start: 4, end: 8, text: 'Two', source: 'caption' });
  await db.saveSession(older);
  const saved = await db.get('session:lesson-h', false);
  assert.deepEqual(saved.sectionHandles, { 's-cue-1': 's1' });
  assert.deepEqual(
    saved.cues.map(c => c.h),
    ['c1', undefined]
  );
  assert.equal(saved.frames[0].h, 'f1');
});

// A section open for editing is locked on the lesson (study.js editSection). Only an editing
// step writes the lock (engine.js editLesson saves with `lock`): a save from an older copy of the
// lesson can neither drop a lock nor bring back one that was released.
test('only an editing step writes the edit lock; an older copy keeps the stored one', async () => {
  const lesson = { id: 'lesson-l', course: 'C', lesson: 'L', cues: [], frames: [], result: null };
  await db.saveSession(structuredClone(lesson));
  const older = await db.get('session:lesson-l', false),
    live = await db.get('session:lesson-l', false),
    lock = { sectionId: 's1', token: 'window', at: 1 };
  live.editLock = lock;
  await db.saveSession(live, { lock: true });
  await db.saveSession(older);
  assert.deepEqual((await db.get('session:lesson-l', false)).editLock, lock);
  live.editLock = null;
  await db.saveSession(live, { lock: true });
  older.editLock = lock;
  await db.saveSession(older);
  assert.equal((await db.get('session:lesson-l', false)).editLock, null);
});

// The behavior as it is: a lecture in Trash is not found when it is recorded
// again, so Start makes a new lesson; restoring the old one then leaves two for the lecture.
test('a lecture in Trash is not found again: recording it makes a second lesson', async () => {
  const entry = (id, deletedAt = null) => ({
    id,
    platform: 'udemy',
    courseId: 'c9',
    lessonId: 'lecture-9',
    lesson: id,
    deletedAt
  });
  await db.put('session:first', {
    ...entry('first', '2026-12-01T00:00:00Z'),
    cues: [],
    frames: []
  });
  await db.put('session-index', [entry('first', '2026-12-01T00:00:00Z')]);
  const find = () => db.findLesson('udemy', 'c9', 'lecture-9');
  assert.equal(await find(), undefined);
  await db.put('session-index', [entry('second'), entry('first', '2026-12-01T00:00:00Z')]);
  assert.equal((await find()).id, 'second');
  await db.patchSession('first', { deletedAt: null });
  assert.equal((await db.sessions()).filter(s => s.lessonId === 'lecture-9').length, 2);
  assert.equal((await find()).id, 'second', 'the newer recording goes on being the one used');
});

test('another site’s lesson saved under a longer address is found, and only in its course', async () => {
  const entry = (id, courseId, lessonId) => ({
      id,
      lesson: id,
      platform: 'web',
      courseId,
      lessonId
    }),
    page = { url: 'https://academy.test/watch?lesson=7' },
    now = 'web:' + page.url,
    save = (id, courseId, identity) =>
      db.put('session:' + id, { ...entry(id, courseId, 'old-' + id), identity, frames: [] });
  await save('w8', 'academy.test', 'web:https://academy.test/watch?lesson=8&t=90');
  await save('w7', 'academy.test', now + '&t=90');
  await save('w7-other', 'other.test', now + '&t=90');
  await db.put(
    'session-index',
    [
      ['w7-other', 'other.test'],
      ['w8', 'academy.test'],
      ['w7', 'academy.test']
    ].map(([id, course]) => entry(id, course, 'old-' + id))
  );
  const find = (...rest) => db.findLesson('web', 'academy.test', 'new-hash', ...rest);
  assert.equal((await find(page))?.id, 'w7');
  assert.equal(await find({ url: 'https://academy.test/watch?lesson=9' }), undefined);
  assert.equal(await find(), undefined);
  // The lesson saved under the short address wins once there is one.
  await db.put('session-index', [
    entry('w7', 'academy.test', 'old-w7'),
    entry('short', 'academy.test', 'new-hash')
  ]);
  await save('short', 'academy.test', now);
  assert.equal((await find(page))?.id, 'short');
});

test('lessons a site numbers with t are found by their videos’ lengths', async () => {
  const at = t => `https://numbers.test/watch?t=${t}`,
    entry = (id, t) => ({
      id,
      lesson: id,
      platform: 'web',
      courseId: 'numbers.test',
      lessonId: 'hash-' + t
    });
  for (const [t, duration] of [
    [1, 300],
    [2, 480]
  ])
    await db.put('session:n' + t, {
      ...entry('n' + t, t),
      identity: 'web:' + at(t),
      url: at(t),
      duration,
      frames: []
    });
  await db.put('session-index', [entry('n1', 1), entry('n2', 2)]);
  const find = async (t, duration) =>
    (await db.findLesson('web', 'numbers.test', 'hash-' + t, { url: at(t), duration }))?.id;
  assert.deepEqual([await find(1, 300), await find(2, 480.4)], ['n1', 'n2']);
  assert.equal(await find(3, 600), undefined, 'a third lesson is new');
  // A link to a moment of the first one.
  assert.equal(await find(95, 300), 'n1');
});

test('the same video in another course is offered, the latest first, never one in Trash', async () => {
  const entry = (id, courseId, extra = {}) => ({
    id,
    lesson: id,
    platform: 'youtube',
    courseId,
    lessonId: 'video-hash',
    ...extra
  });
  await db.put('session-index', [
    entry('trashed', 'list-c', { deletedAt: '2026-12-01T00:00:00Z' }),
    entry('latest', 'list-b'),
    entry('older', 'list-a'),
    { ...entry('udemy', 'list-d'), platform: 'udemy' }
  ]);
  assert.equal((await db.findElsewhere('youtube', 'video', 'video-hash'))?.id, 'latest');
  assert.equal((await db.findElsewhere('youtube', 'list-b', 'video-hash'))?.id, 'older');
  assert.equal(await db.findElsewhere('youtube', 'video', 'another-hash'), null);
});
