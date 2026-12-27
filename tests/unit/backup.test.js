/**
 * @file A backup restored from a file.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

// db.js opens IndexedDB when imported; the stub never opens a database.
globalThis.indexedDB ??= { open: () => ({}) };
const { createBackup, inspectBackup } = await import('../../extension/library/backup.js');

// A library with one imported PDF, its file stored with `type`.
const library = type => {
  const lesson = {
    id: 'doc-1',
    lessonId: 'doc-1',
    course: 'Independent learning',
    courseId: 'Independent learning',
    lesson: 'Handout',
    platform: 'local',
    url: 'chrome-extension://ajinmmbiomoebmholhnbgpeeijffjnpb/resource.html?id=doc-1',
    sourceKind: 'pdf',
    resourceKey: 'doc-1:source',
    cues: [{ id: 'passage-1', start: 1, end: 1, page: 1, text: 'Page one.' }],
    frames: []
  };
  return {
    records: [
      ['session:doc-1', lesson],
      ['session-index', [{ id: 'doc-1' }]]
    ],
    assets: [['doc-1:source', new Blob(['<h1>not a PDF</h1>'], { type })]],
    jobs: []
  };
};

test('a restored PDF comes back as a PDF, whatever type the archive gave it', async () => {
  for (const type of ['text/html', 'image/svg+xml', '', 'application/pdf']) {
    const restored = await inspectBackup(await createBackup(library(type)));
    const [[key, blob]] = restored.assets;
    assert.equal(key, 'doc-1:source');
    assert.equal(blob.type, 'application/pdf', type || 'no type');
    // The bytes are the archive's.
    assert.equal(await blob.text(), '<h1>not a PDF</h1>');
  }
});

test('other assets keep their own type', async () => {
  const snapshot = library('text/html');
  snapshot.records[0][1] = { ...snapshot.records[0][1], sourceKind: 'article' };
  const restored = await inspectBackup(await createBackup(snapshot));
  assert.equal(restored.assets[0][1].type, 'text/html');
});

test('one lost screenshot image does not keep a backup from being restored', async () => {
  const snapshot = library('application/pdf'),
    frame = (id, seconds) => ({ id, seconds, assetKey: `doc-1:${id}`, reason: 'Visual change' });
  snapshot.records[0][1].frames = [frame('frame-lost', 3), frame('frame-kept', 9)];
  snapshot.assets.push(['doc-1:frame-kept', new Blob(['kept'], { type: 'image/jpeg' })]);
  const restored = await inspectBackup(await createBackup(snapshot)),
    lesson = restored.records.find(([key]) => key === 'session:doc-1')[1];
  assert.deepEqual(
    lesson.frames.map(f => f.id),
    ['frame-lost', 'frame-kept']
  );
  assert.deepEqual(
    restored.assets.map(([key]) => key),
    ['doc-1:source', 'doc-1:frame-kept']
  );
});

test('a backup without an imported document itself is still refused', async () => {
  const snapshot = library('application/pdf');
  snapshot.assets = [];
  await assert.rejects(
    async () => inspectBackup(await createBackup(snapshot)),
    /missing a lesson attachment/
  );
});
