/**
 * @file Saving a lesson (db.js saveSession) while the recorder goes on changing it: a picture taken
 * at any moment of a save is stored, one save stores one state of the lesson, and a course's subject
 * reaches a lesson that has an empty one.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { disk, installFakeIdb, stores } from '../support/fake-idb.mjs';

installFakeIdb();
const { get, patchSession, saveSession, takeCourseNames } =
  await import('../../extension/library/db.js');
disk.slow = true;

const row = key => stores.get('records').rows.get(key);
const turn = () => new Promise(resolve => setImmediate(resolve));
const lesson = (id, fields) => ({
  id,
  platform: 'udemy',
  courseId: 'c',
  course: 'Course',
  lesson: 'One',
  lessonId: id,
  url: 'https://www.udemy.com/course/c/learn/lecture/1',
  cues: [],
  frames: [],
  events: [],
  result: null,
  personalNotes: '',
  ...fields
});
const picture = id => ({ id, seconds: 1, blob: new Blob([id]) });

test('a picture taken at any moment of a save is stored with its image', async () => {
  let at = 0;
  for (let during = true; during; at++) {
    const id = 'moment-' + at,
      live = lesson(id, { frames: [picture('first')] });
    let saved = false;
    const saving = saveSession(live).then(() => (saved = true));
    for (let i = 0; i < at; i++) await turn();
    during = !saved;
    live.frames.push(picture('second'));
    await saving;
    await saveSession(live);
    assert.deepEqual(
      row('session:' + id).frames.map(f => [f.id, f.assetKey, 'blob' in f]),
      [
        ['first', id + ':first', false],
        ['second', id + ':second', false]
      ],
      `taken ${at} turns into the save`
    );
    assert.ok(stores.get('assets').rows.has(id + ':second'));
    assert.ok(live.frames.every(f => !f.blob && f.assetKey));
  }
  assert.ok(at > 4, 'the save took several turns');
});

test('a note that changes during a save is stored by the next one, with the one before kept', async () => {
  const note = text => ({ summary: text, sections: [] });
  for (let at = 0; at < 12; at++) {
    const id = 'note-' + at,
      live = lesson(id, { result: note('one') });
    await saveSession(live);
    const saving = saveSession(live);
    for (let i = 0; i < at; i++) await turn();
    live.result = note('two');
    await saving;
    await saveSession(live, { reason: 'generated' });
    const stored = row('session:' + id);
    assert.equal(stored.result.summary, 'two');
    assert.deepEqual([stored.noteRevision, stored.resultRevision], [2, 2], `at turn ${at}`);
    const kept = [...stores.get('records').rows.keys()].filter(k =>
      k.startsWith(`revision:${id}:`)
    );
    assert.deepEqual(
      kept.map(k => row(k).result.summary),
      ['one'],
      `at turn ${at}`
    );
  }
});

test('a lesson with an empty subject takes its course’s, and one of its own stays', async () => {
  await saveSession(lesson('empty', { subject: '', learningPath: '' }));
  await saveSession(lesson('own', { subject: 'Physics', learningPath: '' }));
  const names = { subject: 'Programming', learningPath: 'Backend' };
  for (const id of ['empty', 'own', 'new']) {
    const live = (await get('session:' + id, false)) || lesson(id);
    await takeCourseNames(live, names);
    await saveSession(live);
  }
  const named = id => [row('session:' + id).subject, row('session:' + id).learningPath];
  assert.deepEqual(named('empty'), ['Programming', 'Backend']);
  assert.deepEqual(named('own'), ['Physics', 'Backend']);
  assert.deepEqual(named('new'), ['Programming', 'Backend']);
  // Cleared by the learner meanwhile: an older copy doesn't bring it back.
  const older = await get('session:empty', false);
  await patchSession('empty', { subject: '' });
  await saveSession(older);
  assert.equal(row('session:empty').subject, '');
});
