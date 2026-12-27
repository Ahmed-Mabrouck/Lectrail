/**
 * @file Making room (extension/library/storage-care.js): an image leaves this browser only when the
 * vault holds the very same one and nothing waits for it, and everything that used it goes on from
 * the vault.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULTS, noteScreenshots, renderLesson } from '../../extension/notes/core.js';
import {
  courseHtml,
  lostImagesLine,
  saveToVault,
  unprintedImagesLine,
  vaultFile
} from '../../extension/library/vault.js';
import {
  BACKUP_DAYS,
  VAULT_IMAGES,
  backupDue,
  findSavedImages,
  removeSavedImages,
  vaultImagePath
} from '../../extension/library/storage-care.js';
import { FOLDER_NOTICE } from '../../extension/library/vault-connect.js';
import { Vault } from '../support/fake-vault.mjs';

globalThis.indexedDB ??= { open: () => ({}) };
const { portableKey } = await import('../../extension/library/backup.js');
const VAULT = 'vault-1',
  settings = { ...DEFAULTS, noteMode: 'realtime' };

function lecture(id = 'one', fields = {}) {
  return {
    id,
    course: 'Node.js',
    courseId: 'node',
    lesson: `Middleware ${id}`,
    lessonId: id,
    platform: 'udemy',
    url: `https://www.udemy.com/course/node/learn/lecture/${id}`,
    subject: 'Programming',
    module: 'Middleware',
    sectionNumber: 1,
    lectureInSection: 1,
    updated: '2026-12-12T10:00:00.000Z',
    cues: [{ id: 'c1', start: 10, end: 25, text: 'It wraps the handler.' }],
    processedCueIds: ['c1'],
    // One the note shows, one it doesn't.
    frames: ['shown', 'other'].map(name => ({
      id: `${id}-${name}`,
      seconds: 20,
      assetKey: `${id}:${name}`
    })),
    processedFrameIds: [`${id}-shown`, `${id}-other`],
    result: {
      sessionId: id,
      summary: 'Summary',
      sections: [{ id: 's1', seconds: 10, heading: 'Middleware', body: '- Wraps it.' }],
      screenshots: [{ id: `${id}-shown`, caption: 'The class', sectionId: 's1' }],
      questions: [],
      uncertainties: []
    },
    ...fields
  };
}

// A library whose lectures are saved to a vault, as the study window leaves them.
async function library(...lectures) {
  const records = new Map([['session-index', lectures.map(({ id }) => ({ id }))]]),
    assets = new Map(),
    vault = new Vault(),
    jobs = [];
  for (const s of lectures) {
    for (const f of s.frames) assets.set(f.assetKey, new Blob([`image of ${f.id}`]));
    const open = await hydrated(s);
    await saveToVault(vault, settings, open, [open], VAULT);
    records.set('session:' + s.id, { ...open, frames: s.frames });
  }
  async function hydrated(s) {
    return { ...s, frames: s.frames.map(f => ({ ...f, blob: assets.get(f.assetKey) })) };
  }
  const store = {
    get: async key => structuredClone(records.get(key)),
    put: async (key, value) => void records.set(key, value),
    getAsset: async key => assets.get(key),
    deleteAsset: async key => void assets.delete(key),
    jobs: async () => jobs,
    sessions: async () => records.get('session-index').filter(s => !s.deletedAt),
    withLibraryLock: action => action()
  };
  const options = { vaultId: VAULT, settings, file: path => vaultFile(vault, path) };
  return { records, assets, vault, jobs, store, options, hydrated };
}
const filesOf = vault => [...vault.files.keys()].filter(f => f.endsWith('.jpg'));

test('only the images a saved note shows are found and removed', async () => {
  const l = await library(lecture('one'), lecture('two', { sectionNumber: 2 })),
    found = await findSavedImages(l.store, l.options);
  assert.deepEqual(found.lessons, ['one', 'two']);
  assert.equal(found.images, 2);
  assert.equal(l.assets.size, 4, 'looking changes nothing');
  const removed = await removeSavedImages(l.store, found.lessons, l.options);
  assert.deepEqual(removed, { images: 2, bytes: found.bytes });
  assert.deepEqual([...l.assets.keys()], ['one:other', 'two:other']);
  assert.equal(filesOf(l.vault).length, 2, 'the vault keeps its files');
  assert.deepEqual(await findSavedImages(l.store, l.options), { lessons: [], images: 0, bytes: 0 });
});

const kept = async (name, change) => {
  const l = await library(lecture('one'));
  await change(l);
  const found = await findSavedImages(l.store, l.options);
  assert.equal(found.images, 0, name);
  // The same check stands at the moment of removal, whatever was found before.
  await removeSavedImages(l.store, ['one'], l.options);
  assert.equal(l.assets.size, 2, name);
  assert.equal(l.records.has(VAULT_IMAGES), false, name);
};
const edit = (l, fields) =>
  l.records.set('session:one', { ...l.records.get('session:one'), ...fields });

test('an image stays while the vault does not have the very same one', async () => {
  const image = l => filesOf(l.vault)[0];
  await kept('deleted in the vault', l => l.vault.files.delete(image(l)));
  await kept('another size', l => l.vault.files.set(image(l), 'x'));
  await kept('the same size, other contents', l =>
    l.vault.files.set(image(l), 'image of one-SHOWN')
  );
  await kept('the note was deleted in the vault', l =>
    l.vault.files.delete(l.records.get('session:one').savedPath)
  );
  await kept('another vault is connected', l => (l.options.vaultId = 'vault-2'));
  await kept('never saved', l => edit(l, { savedPath: '', savedRoot: '', savedVaultId: '' }));
});

test('an image stays while anything may still need it', async () => {
  for (const state of ['queued', 'running', 'waiting', 'blocked', 'review'])
    await kept(`a ${state} task`, l => l.jobs.push({ id: 'j', sessionId: 'one', state }));
  await kept('a waiting upload of its course', l =>
    l.jobs.push({ id: 'u', kind: 'upload', courseKey: 'udemy:node', state: 'queued' })
  );
  await kept('it is being recorded', l =>
    l.records.set('engine-state', { running: true, sessionId: 'one' })
  );
  await kept('a screenshot no notes have read yet', l =>
    edit(l, { processedFrameIds: ['one-shown'] })
  );
  await kept('captions no notes have read yet', l => edit(l, { processedCueIds: [] }));
  await kept('in Trash', l => edit(l, { deletedAt: '2026-12-12' }));
});

test('a task that arrives between the question and the answer keeps the image', async () => {
  const l = await library(lecture('one')),
    found = await findSavedImages(l.store, l.options);
  assert.equal(found.images, 1);
  l.jobs.push({ id: 'j', sessionId: 'one', state: 'queued' });
  assert.deepEqual(await removeSavedImages(l.store, found.lessons, l.options), {
    images: 0,
    bytes: 0
  });
  assert.equal(l.assets.size, 2);
});

async function emptied() {
  const l = await library(lecture('one'));
  await removeSavedImages(l.store, ['one'], l.options);
  const open = await l.hydrated(l.records.get('session:one')),
    [shown] = noteScreenshots(open);
  assert.equal(open.frames.find(f => f.id === shown.id).blob, undefined);
  return { ...l, open };
}

test('a later save goes on with the vault’s own copy', async () => {
  const { vault, open } = await emptied(),
    [image] = filesOf(vault),
    bytes = vault.files.get(image);
  open.result.summary = 'Edited';
  const path = await saveToVault(vault, settings, open, [open], VAULT);
  assert.match(await (await vaultFile(vault, path)).text(), /Edited/);
  assert.equal(vault.files.get(image), bytes);
});

test('when the course folder changes, the image moves with the note', async () => {
  const { vault, open } = await emptied(),
    [before] = filesOf(vault);
  open.subject = 'Web';
  await saveToVault(vault, settings, open, [open], VAULT);
  const [after, ...more] = filesOf(vault);
  assert.notEqual(after, before);
  assert.deepEqual(more, []);
  assert.equal(await (await vaultFile(vault, after)).text(), 'image of one-shown');
});

test('another vault, or a lost image, never stops the save: the note keeps its line', async () => {
  const { open, vault } = await emptied(),
    [image] = filesOf(vault),
    bytes = vault.files.get(image),
    other = new Vault();
  // Another vault: the image is in the first one only.
  const there = await (
    await vaultFile(other, await saveToVault(other, settings, { ...open }, [open], 'vault-2'))
  ).text();
  assert.doesNotMatch(there, /one-shown\.jpg/);
  assert.match(there, /\[\\\[0:\d\d\\\]\]\([^)]*\) \*/, 'its time and caption stay');
  assert.deepEqual(filesOf(other), []);
  // Lost from this vault too.
  vault.files.delete(image);
  const path = await saveToVault(vault, settings, open, [open], VAULT),
    text = async () => (await vaultFile(vault, path)).text();
  assert.deepEqual(open.lostImages, ['one-shown']);
  assert.doesNotMatch(await text(), /one-shown\.jpg/);
  // Saved again: the same note, no conflict copy, and nothing to save according to the window.
  assert.equal(await saveToVault(vault, settings, open, [open], VAULT), path);
  assert.equal(open.savedMarkdown, renderLesson(open, settings));
  assert.equal([...vault.files.keys()].filter(f => /conflict/.test(f)).length, 0);
  // The Gemini Notebook source describes images in words, so it doesn't change with a lost one.
  assert.equal(
    renderLesson(open, settings, { text: true }),
    renderLesson({ ...open, lostImages: [] }, settings, { text: true })
  );
  // A screenshot of the learner's own, listed by time in a note without AI notes.
  const own = renderLesson(
    {
      ...open,
      result: null,
      frames: [{ id: 'mine', seconds: 65, reason: 'Manual capture' }],
      lostImages: ['mine']
    },
    settings
  );
  assert.match(own, /^- \[1:05\]\([^)]*\) My screenshot$/m);
  // What the window says after a save and after a printable export.
  assert.equal(lostImagesLine(0), '');
  assert.match(lostImagesLine(1), /^1 image is not in this browser or this vault/);
  assert.match(unprintedImagesLine([open]), /^1 image is not in this browser/);
  assert.equal(unprintedImagesLine([{ ...open, result: null, frames: [] }]), '');
  // It is back in the vault: the next save shows it again.
  vault.files.set(image, bytes);
  await saveToVault(vault, settings, open, [open], VAULT);
  assert.deepEqual(open.lostImages, []);
  assert.match(await text(), /!\[\[one-shown\.jpg/);
});

test('the study window finds a removed image where its course is now', async () => {
  const { records, open } = await emptied(),
    known = records.get(VAULT_IMAGES),
    frame = open.frames[0];
  assert.equal(
    vaultImagePath(known, frame, open, VAULT),
    `${open.savedRoot}/_attachments/one-shown.jpg`
  );
  assert.equal(
    vaultImagePath(known, frame, { ...open, savedRoot: 'Courses/Web/Node.js' }, VAULT),
    'Courses/Web/Node.js/_attachments/one-shown.jpg'
  );
  assert.equal(vaultImagePath(known, frame, open, 'vault-2'), '');
  assert.equal(vaultImagePath(known, open.frames[1], open, VAULT), '', 'never removed');
  assert.equal(vaultImagePath(undefined, frame, open, VAULT), '');
});

test('a printable export keeps the caption of an image that is not in this browser', async () => {
  const { open } = await emptied(),
    html = await courseHtml([open], 'Node.js');
  assert.doesNotMatch(html, /<img/);
  assert.match(html, /<figure><figcaption>The class — <a href/);
});

test('what is only true of this device’s vault is not part of a backup', () => {
  assert.equal(portableKey(VAULT_IMAGES), false);
  assert.equal(portableKey(FOLDER_NOTICE), false);
});

test('the backup line waits a month, and for something a backup does not hold', () => {
  const day = 24 * 3600 * 1000,
    now = Date.parse('2026-12-22T12:00:00Z'),
    ago = days => new Date(now - days * day).toISOString(),
    due = (updated, last) =>
      backupDue(
        updated.map(days => ({ updated: ago(days) })),
        last === undefined ? undefined : { date: ago(last) },
        now
      );
  assert.equal(due([]), false, 'an empty library');
  assert.equal(due([3]), false, 'a new library');
  assert.equal(due([BACKUP_DAYS, 1]), true, 'a month of lessons and no backup');
  assert.equal(due([90, 1], 2), false, 'a backup this month');
  assert.equal(due([90, 1], 40), true, 'an old backup and newer lessons');
  assert.equal(due([90, 60], 40), false, 'nothing new since the backup');
  assert.equal(
    backupDue([{ updated: ago(90), deletedAt: ago(1) }], undefined, now),
    false,
    'only lessons in Trash'
  );
});
