/**
 * @file The library's backup and restore through db.js, against a small in-memory IndexedDB: what
 * waits in the queue, lessons whose stored times or data are odd, and a file someone wrote by hand.
 */
import test, { before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { installFakeIdb, stores } from '../support/fake-idb.mjs';
import { AI_KINDS } from '../../extension/shared/jobs.js';
import { DEFAULTS } from '../../extension/notes/core.js';
import * as uploads from '../../extension/notebook/uploads.js';

const { UPLOAD_KIND } = uploads;

let db, backup;
before(async () => {
  installFakeIdb();
  Object.defineProperty(globalThis.navigator, 'storage', {
    value: { estimate: async () => ({ usage: 0, quota: 1e9 }) },
    configurable: true
  });
  db = await import('../../extension/library/db.js');
  backup = await import('../../extension/library/backup.js');
  await db.get('settings');
});
beforeEach(() => stores.forEach(store => store.rows.clear()));

const lesson = (id, over = {}) => ({
  id,
  lessonId: id,
  course: 'Course',
  courseId: 'c1',
  lesson: `Lecture ${id}`,
  platform: 'udemy',
  url: `https://www.udemy.com/course/c1/learn/lecture/${id}`,
  order: 1,
  duration: 600,
  updated: '2026-12-01T10:00:00Z',
  cues: [{ id: 'q1', start: 300, end: 310, text: 'The idea.' }],
  frames: [],
  result: {
    sessionId: id,
    summary: 'A summary.',
    sections: [
      { id: 's1', seconds: 300, heading: 'Idea', body: '- A point.', evidenceIds: ['q1'] }
    ],
    screenshots: [],
    questions: [],
    uncertainties: []
  },
  ...over
});
async function library(...lessons) {
  for (const s of lessons) await db.put('session:' + s.id, s);
  await db.put(
    'session-index',
    lessons.map(({ id, course, lesson, updated }) => ({ id, course, lesson, updated }))
  );
}
// Every part, checked as the study window checks it before the download.
async function backUp() {
  const parts = [],
    leftOut = [];
  for await (const part of backup.createBackupParts(undefined, leftOut))
    parts.push(await backup.inspectBackup(part.blob));
  return { parts, leftOut, lessons: parts.reduce((n, part) => n + part.lessonCount, 0) };
}
const wipe = () => stores.forEach(store => store.rows.clear());
// A backup file with any contents, as someone could write it by hand.
async function handMade(change) {
  const blob = await backup.createBackup(),
    text = await new Response(blob.stream().pipeThrough(new DecompressionStream('gzip'))).text(),
    envelope = JSON.parse(text),
    data = JSON.parse(envelope.payload);
  change(data);
  envelope.payload = JSON.stringify(data);
  const sum = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(envelope.payload));
  envelope.checksum = [...new Uint8Array(sum)].map(b => b.toString(16).padStart(2, '0')).join('');
  return new Response(
    new Blob([JSON.stringify(envelope)]).stream().pipeThrough(new CompressionStream('gzip'))
  ).blob();
}

test('a full backup carries every kind of waiting task, and restores it blocked', async () => {
  for (const kind of [...AI_KINDS, 'save']) {
    wipe();
    await library(lesson('a'));
    const payload = kind === 'transcribe' ? { assetKey: 'a:audio:1' } : { input: {} };
    if (kind === 'transcribe') await db.putAsset('a:audio:1', new Blob(['sound']));
    await db.saveJob({ id: 'job', kind, sessionId: 'a', payload, state: 'queued', attempts: 0 });
    const { parts, leftOut } = await backUp();
    assert.deepEqual(leftOut, [], kind);
    assert.deepEqual(
      parts.flatMap(part => part.jobs.map(j => j.kind)),
      [kind],
      kind
    );
    wipe();
    assert.deepEqual(await backup.restoreBackup(parts[0]), { added: 1, skipped: 0 });
    const [job] = await db.jobs();
    assert.deepEqual([job.kind, job.state], [kind, 'blocked']);
    assert.match(job.error, /then retry/);
  }
});

test('an upload never travels in a backup, and never stops one', async () => {
  await library(lesson('a'));
  await db.saveJob({ id: 'up', kind: UPLOAD_KIND, courseKey: 'udemy:c1', state: 'queued' });
  assert.deepEqual((await backUp()).parts[0].jobs, []);
  assert.equal((await backup.inspectBackup(await backup.createBackup())).lessonCount, 1);
});

test('a Redraft task is neither backed up nor restored from an older file', async () => {
  await library(lesson('a'));
  const redraft = {
      id: 'redraft:run:1',
      kind: 'generate',
      sessionId: 'a',
      payload: { input: {}, redraft: { run: 'run', call: 1 } },
      state: 'blocked'
    },
    save = { id: 'save:a', kind: 'save', sessionId: 'a', payload: {}, state: 'queued' };
  await db.saveJob(redraft);
  await db.saveJob(save);
  const { parts } = await backUp();
  assert.deepEqual(
    parts[0].jobs.map(j => j.id),
    ['save:a']
  );
  // A backup file may hold a Redraft's task.
  const older = await backup.inspectBackup(
    await handMade(data => data.jobs.splice(0, data.jobs.length, redraft, save))
  );
  wipe();
  await backup.restoreBackup(older);
  assert.deepEqual(
    (await db.jobs()).map(j => j.id),
    ['save:a']
  );
});

test('a restored subject suggestion never replaces, or repeats, the one the library has', async () => {
  const suggestion = {
      id: 'organize:udemy:c1',
      kind: 'organize',
      sessionId: 'a',
      payload: { courseKey: 'udemy:c1' },
      state: 'blocked'
    },
    take = async () => {
      wipe();
      await library(lesson('a'));
      await db.saveJob(suggestion);
      const [part] = (await backUp()).parts;
      wipe();
      await library(lesson('b'));
      return part;
    };
  // The same course's task is running here for another lesson.
  let part = await take();
  await db.saveJob({ ...suggestion, sessionId: 'b', state: 'running' });
  await backup.restoreBackup(part);
  assert.deepEqual(
    (await db.jobs()).map(j => [j.sessionId, j.state]),
    [['b', 'running']]
  );
  // The course was asked about here, and its answer came long ago.
  part = await take();
  await db.put('profiles', { courses: { 'udemy:c1': { subject: 'Web', organizeAsked: 1 } } });
  assert.equal((await backup.restoreBackup(part)).added, 1);
  assert.deepEqual(await db.jobs(), []);
});

test('a section later than the stored length stops neither the backup nor the restore', async () => {
  await library(
    lesson('a'),
    lesson('short', { duration: 120 }),
    lesson('none', { duration: 0 }),
    // Its captions changed since the notes were written.
    lesson('moved', { cues: [{ id: 'q9', start: 10, end: 12, text: 'Another caption.' }] })
  );
  const { parts, leftOut, lessons } = await backUp();
  assert.deepEqual([lessons, leftOut], [4, []]);
  const kept = await db.get('session:short', false);
  wipe();
  assert.deepEqual(await backup.restoreBackup(parts[0]), { added: 4, skipped: 0 });
  assert.deepEqual(await db.get('session:short', false), kept);
});

test('one damaged lesson never stops the backup of the others, and is named', async () => {
  const damage = {
    'no address': { url: 'not an address' },
    'no captions list': { cues: null },
    'notes that are not notes': { result: { sessionId: 'bad', summary: 'x', sections: 'x' } },
    'a section with no time': {
      result: { ...lesson('bad').result, sections: [{ heading: 'x', body: 'x' }] }
    },
    'a lost source file': { sourceKind: 'pdf', resourceKey: 'bad:source' }
  };
  for (const [name, over] of Object.entries(damage)) {
    wipe();
    await library(lesson('a'), lesson('bad', over), lesson('b'));
    await db.saveJob({ id: 'save:bad', kind: 'save', sessionId: 'bad', payload: {} });
    const { parts, leftOut, lessons } = await backUp();
    assert.equal(lessons, 2, name);
    assert.deepEqual(
      leftOut.map(x => x.lesson),
      ['Lecture bad'],
      name
    );
    assert.ok(leftOut[0].reason, name);
    assert.equal(
      JSON.stringify([parts[0].records, parts[0].jobs]).includes('bad'),
      false,
      `${name}: nothing of it is in the file`
    );
  }
  // With no other lesson, the preferences and profiles are still backed up.
  wipe();
  await library(lesson('bad', { url: '' }));
  await db.put('profiles', { subjects: {}, courses: {} });
  const { parts, lessons } = await backUp();
  assert.deepEqual([parts.length, lessons], [1, 0]);
  assert.ok(parts[0].records.some(([key]) => key === 'profiles'));
});

test('a hand-made file: its unsafe lessons stay out, the others come back', async () => {
  await library(lesson('a'), lesson('b'));
  await db.saveJob({ id: 'save:b', kind: 'save', sessionId: 'b', payload: {}, state: 'queued' });
  const frame = { id: 'f1', seconds: 5, assetKey: 'b:f1' };
  const unsafe = {
    'a script as its address': s => (s.url = 'javascript:alert(1)'),
    'a frame named as a path': s => (s.frames = [{ ...frame, id: '../../note' }]),
    'a course that is not text': s => (s.course = { toString: 1 }),
    'a caption that is not text': s => (s.cues[0].text = 5),
    'a caption with no time': s => (s.cues[0].start = '1'),
    'an image that is not there': s => (s.result.screenshots = [{ id: 'f1', caption: 'x' }]),
    'a heading that is not text': s => (s.result.sections[0].heading = {}),
    'a time before the start': s => (s.result.sections[0].seconds = -1),
    'evidence that is not a list': s => (s.result.sections[0].evidenceIds = 'q1'),
    'a text of a million letters': s => (s.result.sections[0].body = 'x'.repeat(1000001)),
    'too many questions': s => (s.result.questions = Array(10001).fill('?')),
    'notes of another lesson': s => (s.result.sessionId = 'a'),
    'key terms that are not text': s => (s.result.terms = [{ term: 'x' }])
  };
  for (const [name, change] of Object.entries(unsafe)) {
    const file = await handMade(data =>
        change(data.records.find(([key]) => key === 'session:b')[1])
      ),
      checked = await backup.inspectBackup(file);
    assert.equal(checked.lessonCount, 1, name);
    assert.deepEqual(
      checked.leftOut.map(x => x.lesson),
      ['Lecture b'],
      name
    );
    assert.deepEqual(checked.jobs, [], `${name}: nor its tasks`);
    assert.equal(
      checked.records.some(([key]) => key === 'session:b'),
      false,
      name
    );
  }
  // The file itself is still refused when it is not whole.
  await assert.rejects(
    async () =>
      backup.inspectBackup(
        await handMade(data => {
          data.records = data.records.filter(([key]) => key !== 'session:b');
        })
      ),
    /index is incomplete/
  );
});

test('nothing of a left-out lesson is restored: not its list entry, history or images', async () => {
  await library(lesson('a'), lesson('b'));
  for (const id of ['a', 'b']) {
    for (const key of [`draft:${id}`, `revision:${id}:1`, `review:${id}:custom`, `chat:${id}:x`])
      await db.put(key, []);
    await db.putAsset(`${id}:f1`, new Blob(['x']));
  }
  const file = await handMade(data => {
    data.records.find(([key]) => key === 'session:b')[1].url = 'javascript:alert(1)';
  });
  wipe();
  const { added } = await backup.restoreBackup(await backup.inspectBackup(file));
  assert.equal(added, 1);
  assert.deepEqual(
    (await db.sessions(true)).map(s => s.id),
    ['a']
  );
  assert.deepEqual(
    (await db.allRecords()).map(([key]) => key).sort(),
    ['chat:a:x', 'draft:a', 'review:a:custom', 'revision:a:1', 'session-index', 'session:a'],
    'only the sound lesson’s records'
  );
  assert.deepEqual(
    (await db.allRecords('assets')).map(([key]) => key),
    ['a:f1']
  );
});

test('a file that is no backup, or was cut short, is refused in plain words', async () => {
  await library(lesson('a'));
  const whole = await backup.createBackup();
  for (const file of [
    new Blob(['{"root":"Courses"}']),
    new Blob([]),
    whole.slice(0, whole.size / 2),
    await new Response(
      new Blob(['not JSON']).stream().pipeThrough(new CompressionStream('gzip'))
    ).blob()
  ])
    await assert.rejects(backup.inspectBackup(file), { message: 'Unsupported Lectrail backup.' });
});

// One AI call as the runner records it (ledger.js ledgerRow).
const call = (at, over = {}) => ({
  at,
  provider: 'claude',
  model: 'claude-haiku-5-5',
  step: 'draft',
  course: 'Course',
  courseId: 'c1',
  lecture: 'Lecture a',
  lectureId: 'a',
  input: 1000,
  output: 200,
  cacheRead: 50,
  cacheWrite: 0,
  audioSeconds: 0,
  images: 1,
  cost: 0.25,
  priced: true,
  ...over
});
const spent = async () => (await db.ledgerRows()).reduce((sum, row) => sum + row.cost, 0);
const DAY = 86400000;

test('usage history comes back once, however often and in however many parts it is restored', async () => {
  const now = Date.now(),
    rows = [
      call(now - 40 * DAY),
      call(now - DAY),
      // Two calls alike in everything stay two.
      call(now - DAY),
      call(now - 1000, { provider: 'openai', model: 'gpt-6-luna', cost: 0.5 })
    ];
  await library(lesson('a'), lesson('b'), lesson('c'));
  for (const id of ['a', 'b', 'c']) await db.putAsset(id + ':image', new Blob(['x'.repeat(100)]));
  for (const row of rows) await db.appendLedger(row);
  const parts = [];
  for await (const part of backup.createBackupParts(150))
    parts.push(await backup.inspectBackup(part.blob));
  assert.equal(parts.length, 3);
  // In the same library nothing is added.
  for (const part of parts) assert.equal((await backup.restoreBackup(part)).history, undefined);
  assert.equal((await db.ledgerRows()).length, 4);
  // In an empty one every part, twice, still gives each row once: the budget counts what was spent.
  wipe();
  for (const part of [...parts, ...parts]) await backup.restoreBackup(part);
  const back = await db.ledgerRows();
  back.forEach(row => delete row.id);
  assert.deepEqual(back, rows);
  assert.equal(await spent(), 1.25);
  // A library that went on working since keeps its own calls and gets the missing ones.
  wipe();
  await db.appendLedger(rows[1]);
  await db.appendLedger(call(now, { cost: 2 }));
  assert.equal((await backup.restoreBackup(parts[0])).history, true);
  assert.deepEqual(
    (await db.ledgerRows()).map(row => row.cost),
    [0.25, 0.25, 0.25, 0.5, 2]
  );
});

test('a section already in Gemini Notebook is not sent again after a restore', async () => {
  const course = { platform: 'udemy', courseId: 'c1' },
    settings = { ...DEFAULTS, notebookUpload: true, uploadUpdates: 'auto' },
    // Saved in the vault, which a backup leaves out: the section's text must not depend on it.
    saved = {
      sectionNumber: 1,
      lectureInSection: 1,
      left: true,
      savedPath: 'Courses/Web/Course/01 Start/01 Lecture a.md',
      savedVaultId: 'v1',
      lostImages: ['f9'],
      processedCueIds: ['q1']
    },
    decide = async () => {
      const state = await uploads.courseUploads(db, course, { settings }),
        sources = await uploads.sourcesOf(state, 1);
      return {
        action: uploads.uploadAction(state.record?.sections?.['01'], sources, { updates: 'auto' }),
        sources
      };
    };
  await library(lesson('a', saved), lesson('b', { sectionNumber: 2, left: true }));
  const first = await decide();
  assert.equal(first.action, 'upload');
  const record = {
    ...uploads.newRecord({ ...course, course: 'Course' }),
    notebook: {
      name: 'notebooks/abc_1',
      displayName: 'Course',
      createdAt: 5,
      url: 'https://notebook.google.com/notebook/abc_1'
    },
    sections: {
      '01': {
        ...uploads.newSection({ number: '01', title: 'Start' }),
        state: 'active',
        uploadedAt: 9,
        format: uploads.SOURCE_FORMAT,
        sources: first.sources.map(({ part, hash, fileName, bytes, words }) => ({
          part,
          hash,
          fileName,
          bytes,
          words,
          name: 'notebooks/abc_1/sources/s-1',
          displayName: '01 Start · Course',
          state: 'active',
          startedAt: 7,
          createdAt: 8,
          settledAt: 9,
          replaces: null
        })),
        old: [{ name: 'notebooks/abc_1/sources/s-0', displayName: 'Older', reason: 'replaced' }]
      }
    },
    log: [{ at: 9, section: '01', part: 1, action: 'source', result: 'active' }],
    updated: 9
  };
  await db.updateUploads(record.id, () => record);
  assert.equal((await decide()).action, 'none');
  const { parts } = await backUp();
  wipe();
  assert.deepEqual(await backup.restoreBackup(parts[0]), { added: 2, skipped: 0, history: true });
  assert.deepEqual(await db.getUploads(record.id), record, 'the record, whole');
  assert.equal((await decide()).action, 'none', 'nothing goes up a second time');
  // A record the library has is newer than any file.
  await db.updateUploads(record.id, x => ({ ...x, updated: 99 }));
  await backup.restoreBackup(parts[0]);
  assert.equal((await db.getUploads(record.id)).updated, 99);
});

test('a hand-made file brings in no odd usage row, upload record or link', async () => {
  await library(lesson('a'));
  const good = {
      ...uploads.newRecord({ platform: 'udemy', courseId: 'c1', course: 'Course' }),
      notebook: { name: 'notebooks/abc', displayName: 'Course', url: 'https://evil.test/x' }
    },
    section = over => ({
      ...good,
      id: 'udemy:c2',
      courseId: 'c2',
      sections: { '01': { ...uploads.newSection({ number: '01', title: 'x' }), ...over } }
    }),
    file = await handMade(data => {
      data.ledger = [
        call(5, { cost: -3, input: 'many', id: 77, note: 'extra', model: { toString: 1 } }),
        call(NaN),
        call(Date.now() + 40 * DAY),
        call(9e15),
        call(6, { provider: 'other' }),
        null,
        'row'
      ];
      data.uploads = [
        good,
        { ...good, id: 'udemy:other' },
        { ...good, id: 'udemy:c3', courseId: 'c3', notebook: { name: '../../v1/evil' } },
        section({ sources: [{ part: 1, name: 'notebooks/a/../b' }] }),
        section({ sources: 'none' }),
        section({ number: '02' }),
        section({ error: { html: '<b>' } }),
        { ...good, id: 'udemy:c4', courseId: 'c4', sections: null },
        null
      ];
    }),
    checked = await backup.inspectBackup(file);
  assert.deepEqual(checked.ledger, [call(5, { cost: 0, input: 0, model: '' })]);
  assert.deepEqual(
    checked.uploads.map(x => [x.id, x.notebook.name, x.notebook.url]),
    [['udemy:c1', 'notebooks/abc', '']]
  );
  // A file from before both were saved restores as it did.
  const older = await backup.inspectBackup(
    await handMade(data => {
      delete data.ledger;
      delete data.uploads;
    })
  );
  assert.deepEqual([older.ledger, older.uploads], [[], []]);
  wipe();
  assert.deepEqual(await backup.restoreBackup(older), { added: 1, skipped: 0 });
});

test('no key and no sign-in enters a backup with the usage history and upload records', async () => {
  await library(lesson('a'));
  await db.appendLedger({ ...call(5), apiKey: 'sk-ant-PLANTED', accessToken: 'ya29.PLANTED' });
  await db.updateUploads('udemy:c1', () => ({
    ...uploads.newRecord({ platform: 'udemy', courseId: 'c1', course: 'Course' }),
    accessToken: 'ya29.PLANTED'
  }));
  let held;
  await handMade(data => (held = data));
  assert.equal(held.ledger.length, 1);
  assert.equal(held.uploads.length, 1);
  assert.doesNotMatch(JSON.stringify(held), /PLANTED/);
});
