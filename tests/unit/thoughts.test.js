/**
 * @file Your thoughts (thoughts.js): typed text and the lesson's own text, which Obsidian, another
 * window or the tutor can change meanwhile. Whatever the order, no text is lost and nothing is
 * stopped.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { installFakeIdb } from '../support/fake-idb.mjs';

installFakeIdb();
const db = await import('../../extension/library/db.js');
const {
  dropDraft,
  keepDraft,
  openThoughts,
  retainThoughts,
  saveThoughts,
  takeVaultThoughts,
  thoughtsStep
} = await import('../../extension/notes/thoughts.js');

let count = 0;
async function lesson(personalNotes = '') {
  const id = `thoughts-${++count}`;
  await db.saveSession({
    id,
    lessonId: id,
    course: 'Course',
    courseId: 'course',
    lesson: 'Lesson ' + count,
    order: count,
    platform: 'youtube',
    url: 'https://www.youtube.com/watch?v=' + id,
    cues: [],
    frames: [],
    result: null,
    personalNotes,
    created: '2026-12-22T00:00:00.000Z'
  });
  return id;
}
const stored = async id => (await db.get('session:' + id, false)).personalNotes;
const draftOf = id => db.get('draft:' + id);
const retained = async id =>
  (await db.allRecords('records', `revision:${id}:draft-`)).map(([, r]) => r.personalNotes);
const earlier = async id =>
  (await db.allRecords('records', `revision:${id}:`))
    .filter(([, r]) => !r.draftConflict)
    .map(([, r]) => r.personalNotes);

test('the box shows the lesson’s text, or a draft typed over that very text', () => {
  assert.deepEqual(openThoughts('A', undefined), { text: 'A', state: 'saved' });
  assert.deepEqual(openThoughts(undefined, undefined), { text: '', state: 'saved' });
  assert.deepEqual(openThoughts('A', { text: 'A', base: '' }), { text: 'A', state: 'saved' });
  assert.deepEqual(openThoughts('A', { text: 'A and more', base: 'A' }), {
    text: 'A and more',
    state: 'draft'
  });
  // Clearing the box is typing too.
  assert.deepEqual(openThoughts('A', { text: '', base: 'A' }), { text: '', state: 'draft' });
});
test('a draft typed over an older text never hides the lesson’s own', () => {
  assert.deepEqual(openThoughts('From Obsidian', { text: 'Mine', base: 'Before' }), {
    text: 'From Obsidian',
    state: 'moved',
    retain: 'Mine'
  });
  assert.deepEqual(openThoughts('From Obsidian', { text: ' ', base: 'Before' }), {
    text: 'From Obsidian',
    state: 'saved'
  });
});
test('a stored draft that does not say what it was typed over', () => {
  // A leftover of what the lesson already held is dropped, a differing one is retained.
  assert.equal(openThoughts('Mine', { text: 'Mine' }).state, 'saved');
  assert.deepEqual(openThoughts('From Obsidian', { text: 'Mine' }), {
    text: 'From Obsidian',
    state: 'moved',
    retain: 'Mine'
  });
  // Typed before anything was saved: still a draft.
  assert.deepEqual(openThoughts('', { text: 'Mine' }), { text: 'Mine', state: 'draft' });
});
test('typed text is written over its base only, unless Save to lesson says so', () => {
  const step = (text, base, now, replace) => thoughtsStep({ text, base, stored: now, replace });
  assert.equal(step('A', 'A', 'B'), 'nothing');
  assert.equal(step('B', 'A', 'B'), 'nothing');
  assert.equal(step('A2', 'A', 'A'), 'write');
  assert.equal(step('A2', 'A', 'B'), 'conflict');
  assert.equal(step('A2', 'A', 'B', true), 'write');
  // An untouched box writes nothing, not even with Save to lesson.
  assert.equal(step('A', 'A', 'B', true), 'nothing');
});
test('a draft is kept while it differs from its base and goes once the lesson has it', async () => {
  const id = await lesson('A');
  await keepDraft(id, 'A2', 'A');
  assert.equal((await draftOf(id)).base, 'A');
  assert.equal((await draftOf(id)).text, 'A2');
  // More was typed while the lesson was being saved: that draft stays.
  await dropDraft(id, 'A');
  assert.equal((await draftOf(id)).text, 'A2');
  await dropDraft(id, 'A2');
  assert.equal(await draftOf(id), undefined);
  // Undone typing leaves no draft.
  await keepDraft(id, 'A3', 'A');
  await keepDraft(id, 'A', 'A');
  assert.equal(await draftOf(id), undefined);
});
test('saving typed text: the lesson has it, and the text before is in History', async () => {
  const id = await lesson('A');
  const { wrote, conflict, saved } = await saveThoughts(id, 'A2', 'A');
  assert.deepEqual([wrote, conflict, saved.personalNotes], [true, false, 'A2']);
  assert.equal(await stored(id), 'A2');
  assert.ok((await earlier(id)).includes('A'));
  assert.deepEqual(await saveThoughts('no-such-lesson', 'A', ''), {
    saved: null,
    wrote: false,
    conflict: false
  });
});
test('a conflict writes nothing and throws nothing; Save to lesson keeps both texts', async () => {
  const id = await lesson('A');
  await db.patchSession(id, { personalNotes: 'From Obsidian' });
  const outcome = await saveThoughts(id, 'Mine', 'A');
  assert.deepEqual([outcome.wrote, outcome.conflict], [false, true]);
  assert.equal(await stored(id), 'From Obsidian');
  assert.equal((await saveThoughts(id, 'Mine', 'A', true)).wrote, true);
  assert.equal(await stored(id), 'Mine');
  assert.ok((await earlier(id)).includes('From Obsidian'), 'the replaced text is in History');
});
test('a change between the check and the write is a conflict, not a lost text', async () => {
  const id = await lesson('A');
  const [first, second] = await Promise.all([
    saveThoughts(id, 'One', 'A'),
    saveThoughts(id, 'Two', 'A')
  ]);
  assert.deepEqual([first.wrote, second.wrote].sort(), [false, true]);
  assert.deepEqual([first.conflict, second.conflict].sort(), [false, true]);
  assert.equal(await stored(id), first.wrote ? 'One' : 'Two');
});
test('a vault save takes an Obsidian edit into the lesson', async () => {
  const id = await lesson('A');
  await takeVaultThoughts(id, 'A', 'A');
  assert.equal(await stored(id), 'A');
  await takeVaultThoughts(id, 'A', 'A plus a page from Obsidian');
  assert.equal(await stored(id), 'A plus a page from Obsidian');
  await takeVaultThoughts(id, 'A plus a page from Obsidian', undefined);
  assert.equal(await stored(id), '', 'cleared in Obsidian');
  assert.deepEqual(await retained(id), []);
});
test('an Obsidian edit taken while you typed here: yours stays, the edit goes to History', async () => {
  const id = await lesson('A');
  // Committed from the box while the vault save ran.
  await db.patchSession(id, { personalNotes: 'Typed here' });
  await takeVaultThoughts(id, 'A', 'From Obsidian');
  assert.equal(await stored(id), 'Typed here');
  assert.deepEqual(await retained(id), ['From Obsidian']);
});
test('a retained draft is your words only, so restoring it leaves the study notes alone', async () => {
  const id = await lesson('A');
  await retainThoughts(id, 'Mine');
  await retainThoughts(id, 'Mine too');
  const records = (await db.allRecords('records', `revision:${id}:draft-`)).map(([, r]) => r);
  assert.equal(records.length, 2, 'two in the same millisecond both stay');
  for (const record of records) {
    assert.equal(record.thoughtsOnly, true);
    assert.equal('result' in record, false);
  }
});
