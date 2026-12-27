/**
 * @file A library stored by an earlier build, opened by the current code: every lesson, setting,
 * note, task, upload record and usage row must read as it was stored, and a backup of it must
 * restore. The fixture, tests/fixtures/stored-library.json, never changes: a test that fails here
 * means an update would lose or misread something somebody has.
 */
import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { installFakeIdb, stores } from '../support/fake-idb.mjs';
import { Vault } from '../support/fake-vault.mjs';

const library = JSON.parse(
    readFileSync(new URL('../fixtures/stored-library.json', import.meta.url), 'utf8')
  ),
  blob = ({ type, base64 }) => new Blob([Buffer.from(base64, 'base64')], { type }),
  file = base64 => new Blob([Buffer.from(base64, 'base64')], { type: 'application/gzip' }),
  rows = () => ({
    records: { rows: structuredClone(library.records) },
    assets: { rows: library.assets.map(([key, value]) => [key, blob(value)]) },
    jobs: { keyPath: 'id', rows: structuredClone(library.jobs) },
    ledger: { keyPath: 'id', rows: structuredClone(library.ledger) },
    uploads: { keyPath: 'id', rows: structuredClone(library.uploads) }
  });
Object.defineProperty(globalThis, 'navigator', {
  value: { storage: { estimate: async () => ({ usage: 0, quota: 1e9 }) } },
  configurable: true
});
installFakeIdb({ existing: rows() });
const db = await import('../../extension/library/db.js'),
  core = await import('../../extension/notes/core.js'),
  { settingsFrom, DEFAULTS } = await import('../../extension/shared/settings.js'),
  { effectiveSettings, searchChunks } = await import('../../extension/library/knowledge.js'),
  { evidenceChunks } = await import('../../extension/library/knowledge.js'),
  jobRules = await import('../../extension/shared/jobs.js'),
  { checkCourse, courseUploads, notebookStates, sourcesOf, uploadSection } =
    await import('../../extension/notebook/uploads.js'),
  { summarize, toCsv } = await import('../../extension/ai/ledger.js'),
  { upgradeInput } = await import('../../extension/ai/inference.js'),
  { structureItems } = await import('../../extension/library/structure.js'),
  { saveToVault } = await import('../../extension/library/vault.js'),
  { AI_KINDS, LOCAL_KINDS } = jobRules,
  { createBackup, createBackupParts, inspectBackup, restoreBackup } =
    await import('../../extension/library/backup.js'),
  { jobLabel } = await import('../../extension/library/study.js'),
  { dropDraft, openThoughts, retainThoughts, saveThoughts } =
    await import('../../extension/notes/thoughts.js');
await db.sessions(true); // waits for the database to open

const stored = new Map(library.records),
  tasks = new Map(library.jobs),
  course = { platform: 'udemy', courseId: 'signals-101', course: 'Signals from scratch' };
// Each test starts from the stored library, or an empty one.
function fill(from) {
  for (const [name, { rows: entries }] of Object.entries(from))
    stores.get(name).rows = new Map(entries);
}
const empty = () => fill(Object.fromEntries(Object.keys(rows()).map(name => [name, { rows: [] }])));
beforeEach(() => fill(rows()));

test('opening it changes nothing', async () => {
  await db.sessions(true);
  assert.deepEqual([...stores.get('records').rows], library.records);
  assert.deepEqual([...stores.get('jobs').rows], library.jobs);
  assert.deepEqual([...stores.get('ledger').rows], library.ledger);
  assert.deepEqual([...stores.get('uploads').rows], library.uploads);
  assert.deepEqual(
    [...stores.get('assets').rows.keys()],
    library.assets.map(([key]) => key)
  );
});

test('every setting keeps its value; the ones since then arrive at their defaults', () => {
  const before = stored.get('settings'),
    now = settingsFrom(structuredClone(before));
  for (const [key, value] of Object.entries(before))
    if (key !== 'schemaVersion') assert.deepEqual(now[key], value, key);
  for (const key of Object.keys(now).filter(key => !(key in before)))
    assert.deepEqual(now[key], DEFAULTS[key], key);
  // Every stored setting differs from its default, so a reset one would show.
  assert.ok(Object.keys(before).filter(k => k !== 'schemaVersion').length >= 30);
});

test('every lesson reads back whole, with its screenshots', async () => {
  const index = await db.sessions(true);
  assert.deepEqual(index.map(s => s.id).sort(), Object.keys(library.lessons).sort());
  assert.equal((await db.sessions()).length, index.length - 1, 'one is in Trash');
  for (const { id } of index) {
    const lesson = await db.get('session:' + id);
    for (const f of lesson.frames) assert.ok(f.blob?.size, `${id} ${f.id}`);
    const { frames, ...rest } = lesson,
      { frames: before, ...was } = stored.get('session:' + id);
    assert.deepEqual(rest, was);
    assert.deepEqual(
      // eslint-disable-next-line no-unused-vars -- the image is compared above
      frames.map(({ blob, ...meta }) => meta),
      before
    );
  }
});

test('each note renders as it was stored, in the same place in the vault', async () => {
  const settings = settingsFrom(stored.get('settings')),
    profiles = stored.get('profiles');
  for (const [id, was] of Object.entries(library.lessons)) {
    const s = await db.get('session:' + id, false),
      own = effectiveSettings(settings, s, profiles);
    assert.deepEqual(core.notePlace(s, settings), was.place, id);
    if (!was.markdown) {
      assert.equal(core.hasNotes(s), false, id);
      continue;
    }
    // Three differences are on purpose: the Code part is off here, the frontmatter has no
    // `subject` (category says the same), and an image stands after the list it illustrates,
    // not inside it. Every other line of the note must still be there. Lectrail's own words
    // follow the Note language (one lesson here is in French) while the stored note has them in
    // English, so it is rendered in English for the comparison.
    const without = {
        ...own,
        language: 'English',
        noteParts: { ...own.noteParts, code: false }
      },
      lines = text =>
        text
          .split('\n')
          .filter(line => line.trim() && !line.startsWith('subject: '))
          .sort();
    assert.deepEqual(lines(core.renderLesson(s, without)), lines(was.markdown), id);
  }
});

test('saving a lesson again keeps its versions, labels, own notes and edits', async () => {
  const lesson = await db.get('session:lesson-1');
  await db.saveSession({ ...lesson, lastSeconds: 295 });
  const now = await db.get('session:lesson-1', false),
    was = stored.get('session:lesson-1');
  for (const key of [
    'result',
    'personalNotes',
    'subject',
    'learningPath',
    'tags',
    'concepts',
    'watched',
    'reviewed',
    'userEditedSectionIds',
    'userEditedSummary',
    'savedPath',
    'savedVaultId',
    'savedMarkdown',
    'noteRevision',
    'cues'
  ])
    assert.deepEqual(now[key], was[key], key);
  const entry = (await db.sessions(true)).find(s => s.id === 'lesson-1');
  assert.equal(entry.savedPath, was.savedPath);
  for (const key of ['revision:lesson-1:1', 'revision:lesson-1:2', 'draft:lesson-1'])
    assert.deepEqual(await db.get(key), stored.get(key), key);
  for (const key of [...stored.keys()].filter(k => /^(review|chat):/.test(k)))
    assert.deepEqual(await db.get(key), stored.get(key), key);
});

// A stored draft of Your thoughts doesn't say what it was typed over (thoughts.js `base`). These
// are the study window's own steps when it opens the lesson (workbench.js openLessonThoughts).
async function openLesson(id) {
  const lesson = await db.get('session:' + id, false),
    draft = await db.get('draft:' + id),
    box = openThoughts(lesson.personalNotes, draft);
  if (box.retain) await retainThoughts(id, box.retain);
  if (box.state !== 'draft' && draft) await dropDraft(id, draft.text);
  return box;
}
const typed = stored.get('draft:lesson-1').text;
test('a draft typed over a lesson’s own text goes to its History, and both texts are kept', async () => {
  assert.equal(stored.get('draft:lesson-1').base, undefined);
  const own = stored.get('session:lesson-1').personalNotes;
  assert.ok(typed && own && typed !== own);
  assert.equal((await openLesson('lesson-1')).text, own);
  assert.equal((await db.get('session:lesson-1', false)).personalNotes, own);
  const kept = [...stores.get('records').rows]
    .filter(([key]) => key.startsWith('revision:lesson-1:draft-'))
    .map(([, revision]) => revision.personalNotes);
  assert.deepEqual(kept, [typed]);
  // Once: opening it again files nothing more.
  await openLesson('lesson-1');
  assert.equal(
    [...stores.get('records').rows.keys()].filter(k => k.startsWith('revision:lesson-1:draft-'))
      .length,
    1
  );
});
test('a draft of a lesson without own text is back in the box, and saves into the lesson', async () => {
  await db.patchSession('lesson-1', { personalNotes: '' });
  const box = await openLesson('lesson-1');
  assert.deepEqual(box, { text: typed, state: 'draft' });
  assert.equal((await db.get('draft:lesson-1')).text, typed, 'still a draft until it is saved');
  await saveThoughts('lesson-1', box.text, '');
  assert.equal((await db.get('session:lesson-1', false)).personalNotes, typed);
});

test('search, the course outline and the reviews still work on the old records', async () => {
  const index = await db.searchIndex();
  assert.ok(searchChunks(index, 'even steps').length);
  assert.ok(!index.some(c => c.sessionId === 'video-1'), 'nothing from Trash');
  assert.deepEqual(
    // Through JSON, as the fixture went.
    JSON.parse(JSON.stringify(evidenceChunks(stored.get('session:lesson-2')))),
    stored.get('search:lesson-2'),
    'the stored index is what today would write'
  );
  const outline = await db.courseOutline(course);
  assert.equal(outline.outline.items.length, 3);
  assert.equal(structureItems(outline.structure.sections).length, 3);
});

test('each waiting task is taken up in its state, and none is unknown', async () => {
  for (const [id, job] of tasks) {
    assert.ok([...AI_KINDS, ...LOCAL_KINDS, 'upload'].includes(job.kind), job.kind);
    assert.ok(!jobLabel(job).includes('undefined'), jobLabel(job));
    const claimed = await db.claimJob(id, 'sw:new', job.created + 1000);
    // A queued task runs; a running one resumes once its worker is gone; the rest wait for the
    // learner.
    const runs = job.state === 'queued';
    assert.equal(!!claimed, runs, `${job.kind} ${job.state}`);
    if (!runs) assert.deepEqual(stores.get('jobs').rows.get(id), job);
  }
  const save = tasks.get('job-save');
  assert.ok(await db.claimJob('job-save', 'offscreen:new', save.created + 1000));
});

test('a waiting note request keeps its evidence for today’s prompt', () => {
  const { input } = tasks.get('job-generate').payload,
    now = upgradeInput(structuredClone(input), stored.get('session:lesson-3'));
  assert.deepEqual(
    now.cues.map(c => c.id),
    input.cues.map(c => c.id)
  );
  assert.deepEqual(now.images, input.images);
});

// Section 1 as the stored library has it uploaded, its lectures finished and nothing waiting.
async function finished(updates) {
  stores.get('jobs').rows.clear();
  const settings = { ...settingsFrom(stored.get('settings')), uploadUpdates: updates };
  // Moving on to section 2 is what finishes section 1.
  const started = await db.get('session:lesson-3', false),
    check = () => checkCourse(db, course, { settings, connected: true, started });
  return { settings, check };
}
const [[uploadKey, uploaded]] = library.uploads;
for (const updates of ['auto', 'ask'])
  test(`what was uploaded is not sent again because Lectrail was updated (${updates})`, async () => {
    assert.deepEqual(await db.getUploads(uploadKey), uploaded);
    assert.equal(Object.values(notebookStates(uploaded)).length, 1);
    const { settings, check } = await finished(updates),
      state = await courseUploads(db, course, { settings }),
      [source] = await sourcesOf(state, 1),
      was = uploaded.sections['01'];
    assert.equal(state.progress['01'], 'finished');
    // The current text for the same notes differs; without that this test would prove nothing.
    assert.notEqual(source.hash, was.sources[0].hash);
    const { queued, batched, changed } = await check();
    assert.deepEqual([queued, batched, changed], [[], [], []]);
    assert.equal((await db.jobs()).length, 0);
    const now = await db.getUploads(uploadKey);
    assert.equal(now.sections['01'].state, 'active');
    assert.equal(now.sections['01'].sources[0].name, was.sources[0].name);
    assert.deepEqual(now.notebook, uploaded.notebook);
    assert.deepEqual(now.log, uploaded.log);
    // By hand there is nothing new in the notes either: only their screenshots, unless those are
    // turned off.
    const byHand = fields =>
      uploadSection(db, course, 1, { settings: { ...settings, ...fields }, connected: true });
    assert.equal(await byHand({ notebookPictures: false }), 'none');
    assert.equal(await byHand({}), 'pictures');
  });
test('a note changed after the update still goes up', async () => {
  const { check } = await finished('auto');
  await check();
  await db.patchSession('lesson-2', { personalNotes: 'Written after the update.' });
  assert.deepEqual((await check()).queued, ['01']);
});
test('a note changed before the first check after the update goes up too', async () => {
  const { check } = await finished('auto');
  // The same number of words, so only the time of the change tells.
  await db.patchSession('lesson-1', {
    personalNotes: 'My own line, with a [[Link]] and **more**.'
  });
  assert.deepEqual((await check()).queued, ['01']);
});

test('usage keeps its rows, cost and columns', async () => {
  const kept = await db.ledgerRows();
  assert.deepEqual(
    kept,
    library.ledger.map(([, row]) => row)
  );
  assert.equal(toCsv(kept).trim().split('\n').length, kept.length + 1);
  const cost = kept.reduce((sum, row) => sum + row.cost, 0);
  assert.ok(cost > 0);
  assert.equal(
    Object.values(summarize(kept).providers).reduce((sum, p) => sum + p.cost, 0),
    cost
  );
  assert.deepEqual(await db.get('usage'), stored.get('usage'));
});

test('a backup made by an earlier build restores into an empty Lectrail, tasks included', async () => {
  empty();
  const result = await restoreBackup(await inspectBackup(file(library.backup)));
  assert.deepEqual(result, { added: Object.keys(library.lessons).length, skipped: 0 });
  for (const id of Object.keys(library.lessons)) {
    const s = await db.get('session:' + id);
    assert.deepEqual(s.result, stored.get('session:' + id).result, id);
    assert.equal(s.personalNotes, stored.get('session:' + id).personalNotes, id);
    for (const f of s.frames) assert.ok(f.blob?.size, f.id);
  }
  for (const key of [...stored.keys()].filter(k =>
    /^(draft|revision|review|chat|outline|pack):|^(profiles|course-labels|usage|journey|settings)$/.test(
      k
    )
  ))
    assert.ok(await db.get(key), key);
  const waiting = await db.jobs();
  assert.deepEqual(waiting.map(j => j.kind).sort(), [
    'cleanup',
    'generate',
    'organize',
    'rewrite',
    'save',
    'transcribe'
  ]);
  assert.ok(waiting.every(j => j.state === 'blocked'));
});

test('today’s own backup of that library restores as well', async () => {
  const whole = await createBackup(),
    parts = [];
  for await (const part of createBackupParts()) parts.push(part.blob);
  for (const made of [whole, ...parts]) {
    empty();
    const checked = await inspectBackup(made);
    assert.equal(checked.lessonCount, Object.keys(library.lessons).length);
    assert.equal((await restoreBackup(checked)).added, checked.lessonCount);
  }
});

test('a note saved by an earlier build is saved again in place: no second file, no conflict copy', async () => {
  const vault = new Vault();
  for (const [path, text] of library.vault) vault.put(path, text);
  const before = vault.paths(),
    settings = settingsFrom(stored.get('settings')),
    profiles = stored.get('profiles');
  for (const id of ['lesson-1', 'lesson-2']) {
    const s = await db.get('session:' + id);
    assert.ok(before.includes(s.savedPath), s.savedPath);
    await saveToVault(
      vault,
      effectiveSettings(settings, s, profiles),
      s,
      await db.courseSessions(s, false),
      'vault-one',
      { ...(await db.courseOutline(s)), settingsFor: x => effectiveSettings(settings, x, profiles) }
    );
    assert.equal(s.savedPath, stored.get('session:' + id).savedPath);
    assert.equal(vault.files.get(s.savedPath), s.savedMarkdown);
  }
  assert.deepEqual(vault.paths(), before);
});
