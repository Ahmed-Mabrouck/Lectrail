/**
 * @file Gemini Notebook upload rules (uploads.js): when a section is finished,
 * what a section's notes call for against the upload ledger, the source names, the states
 * _Course.md shows, and the automatic check and the manual upload against an in-memory store.
 * No network and no AI call.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { courseSections } from '../../extension/library/course-index.js';
import { noteStatus, DEFAULTS } from '../../extension/notes/core.js';
import { sectionSources } from '../../extension/notebook/notebook-source.js';
import { settingsFrom } from '../../extension/shared/settings.js';
import { closeWindow } from '../../extension/ai/hybrid.js';
import {
  batchWaiting,
  NAME_MAX,
  UPDATE_QUIET_MS,
  UPLOAD_KIND,
  UPLOAD_TEXT,
  checkCourse,
  courseListed,
  dateLabel,
  googleReady,
  joinChecks,
  lectureState,
  notebookStates,
  notebookUrl,
  sameSources,
  sectionProgress,
  settleDue,
  sourceName,
  uploadAction,
  uploadJobId,
  uploadSection
} from '../../extension/notebook/uploads.js';
import { memoryStore } from '../support/notebook-fixture.mjs';
import { COURSE, KEY, lecture, structure } from '../support/upload-lectures.mjs';

const settings = (fields = {}) =>
  settingsFrom({ ...DEFAULTS, notebookUpload: true, uploadUpdates: 'ask', ...fields });
const progressOf = (lectures, options = {}) =>
  sectionProgress(courseSections(lectures, { structure }), {
    started: lectures,
    listed: true,
    statusOf: s => noteStatus(s, DEFAULTS),
    ...options
  });

/* ------------------------------ Section finished ------------------------------ */

test('a section is finished once you start a lecture in a later section and its notes are final', () => {
  const done = [lecture(1, 1), lecture(1, 2)],
    next = { ...lecture(2, 1), result: null, cues: [], left: false };
  assert.deepEqual(progressOf(done), { '01': 'open', '02': 'empty', '03': 'empty' });
  assert.deepEqual(progressOf([...done, next]), {
    '01': 'finished',
    '02': 'empty',
    '03': 'empty'
  });
  // A lecture still recording in section 1 keeps it waiting, however far the learner went.
  const drafting = [lecture(1, 1), lecture(1, 2, { left: false }), next];
  assert.equal(progressOf(drafting)['01'], 'waiting');
  // Skipping ahead finishes every earlier section with notes; going back doesn't undo it.
  const skipped = [lecture(1, 1), { ...lecture(3, 1), result: null, left: false }];
  assert.equal(progressOf(skipped)['01'], 'finished');
  // A lecture in Trash doesn't count as started.
  assert.equal(progressOf([...done, { ...next, deletedAt: 'x' }])['01'], 'open');
});

test('the course’s last lecture ending finishes the last sections, only when the outline lists it', () => {
  const all = [lecture(1, 1), lecture(1, 2), lecture(2, 1), lecture(3, 1), lecture(3, 2)];
  assert.equal(progressOf(all)['03'], 'finished');
  assert.equal(progressOf(all)['02'], 'finished');
  // The last lecture is still playing: not ended.
  const playing = [...all.slice(0, 4), lecture(3, 2, { left: false })];
  assert.equal(progressOf(playing)['03'], 'open');
  assert.equal(progressOf(playing)['02'], 'finished', 'a later section was started');
  // Without an outline listing the lectures, the last lecture isn't known.
  const sections = courseSections(all, {});
  assert.equal(courseListed({}), false);
  assert.equal(
    sectionProgress(sections, { started: all, listed: false, statusOf: () => 'final' })['03'],
    'open'
  );
  // The platform says the last section has more lectures than it lists.
  const more = {
    ...structure,
    sections: structure.sections.map(x => (x.number === 3 ? { ...x, count: 5 } : x))
  };
  assert.equal(
    sectionProgress(courseSections(all, { structure: more }), {
      started: all,
      listed: true,
      statusOf: () => 'final'
    })['03'],
    'open'
  );
  assert.equal(courseListed({ structure }), true);
  assert.equal(
    courseListed({ outline: { source: 'imported', items: [{ title: 'One', url: '' }] } }),
    true
  );
  assert.equal(courseListed({ outline: { source: 'detected', items: [{ title: 'One' }] } }), false);
});

/* ------------------------------- What to upload ------------------------------- */

test('a section’s notes against its ledger: new, the same, changed, and failed', () => {
  const sources = [{ part: 1, hash: 'a' }],
    active = { state: 'active', uploadedAt: 1, sources: [{ part: 1, hash: 'a' }] };
  assert.equal(uploadAction(undefined, sources), 'upload');
  assert.equal(uploadAction(active, sources), 'none');
  assert.equal(sameSources(active, sources), true);
  assert.equal(sameSources(active, [...sources, { part: 2, hash: 'b' }]), false);
  const changed = [{ part: 1, hash: 'b' }];
  assert.equal(uploadAction(active, changed, { updates: 'ask' }), 'ask');
  assert.equal(uploadAction({ ...active, state: 'changed' }, changed), 'none', 'asked once');
  assert.equal(uploadAction(active, changed, { updates: 'auto' }), 'update');
  assert.equal(uploadAction(active, changed, { manual: true }), 'update');
  assert.equal(uploadAction({ ...active, state: 'changed' }, sources), 'unchanged');
  // A failed upload waits for Retry; Retry sends it again, the same notes too.
  const failed = { state: 'failed', sources: [{ part: 1, hash: 'a' }] };
  assert.equal(uploadAction(failed, sources), 'none');
  assert.equal(uploadAction(failed, changed), 'none');
  assert.equal(uploadAction(failed, sources, { manual: true }), 'upload');
  // An upload that stopped half way is sent again by hand; one on its way is left alone.
  assert.equal(uploadAction({ state: 'uploading', sources }, sources), 'none');
  assert.equal(uploadAction({ state: 'uploading', sources }, sources, { manual: true }), 'upload');
  assert.equal(uploadAction(active, sources, { manual: true }), 'none');
});

test('source names: section and course, parts, updates with the date, at most 500 characters', () => {
  assert.equal(
    sourceName({ section: '04 Middleware', course: COURSE.course }),
    '04 Middleware · Node.js: The Complete Guide'
  );
  assert.equal(
    sourceName({ section: '04 Middleware', course: 'Course', part: 2, parts: 3 }),
    '04 Middleware (part 2) · Course'
  );
  const at = new Date(2026, 11, 12, 14, 5).getTime();
  const updated = sourceName({ section: '04 Middleware', course: 'Course', updated: at });
  assert.equal(updated, '04 Middleware · Course (updated 12 Dec 2026)');
  assert.equal(dateLabel(at), '12 Dec 2026');
  // A second update the same day gets the time, so every name is told apart.
  assert.equal(
    sourceName({ section: '04 Middleware', course: 'Course', updated: at, taken: [updated] }),
    '04 Middleware · Course (updated 12 Dec 2026, 14:05)'
  );
  const long = sourceName({ section: '04 Middleware', course: 'x'.repeat(900), updated: at });
  assert.ok(Array.from(long).length <= NAME_MAX);
  assert.ok(long.startsWith('04 Middleware · xxx') && long.endsWith('(updated 12 Dec 2026)'));
});

test('the states _Course.md shows, the Google connection and the notebook link', () => {
  assert.deepEqual(
    notebookStates({
      sections: {
        '01': { state: 'active' },
        '02': { state: 'changed' },
        '03': { state: 'processing' },
        '04': { state: '' }
      }
    }),
    { '01': 'active', '02': 'changed since upload', '03': 'processing' }
  );
  assert.deepEqual(notebookStates(null), {});
  assert.equal(googleReady({ connected: true }), true);
  assert.equal(googleReady({ renewable: true, ended: false }), true);
  assert.equal(googleReady({ renewable: true, ended: true }), false);
  assert.equal(googleReady({ ok: true }), false);
  assert.equal(googleReady(null), false);
  assert.equal(
    notebookUrl({ url: 'https://notebook.google.com/notebook/abc' }),
    'https://notebook.google.com/notebook/abc'
  );
  assert.equal(notebookUrl({ url: 'https://evil.example.com/' }), '');
  assert.equal(notebookUrl({}), '');
});

/* ------------------------- The automatic check and by hand ------------------------- */

const finishedCourse = () => [
  lecture(1, 1),
  lecture(1, 2),
  { ...lecture(2, 1), result: null, cues: [], left: false }
];

test('the check queues a finished section once, with the Markdown the vault writes', async () => {
  const store = memoryStore({ settings: settings(), sessions: finishedCourse(), structure });
  // Upload off, or Google not connected: nothing is queued.
  assert.deepEqual(
    await checkCourse(store, COURSE, {
      settings: settings({ notebookUpload: false }),
      connected: true
    }),
    { queued: [], batched: [], changed: [], marked: false }
  );
  assert.deepEqual(
    (await checkCourse(store, COURSE, { settings: settings(), connected: false })).queued,
    []
  );
  assert.equal(store.jobsMap.size, 0);
  const outcome = await checkCourse(store, COURSE, {
    settings: settings(),
    connected: true,
    now: 5
  });
  assert.deepEqual(outcome.queued, ['01']);
  const job = store.jobsMap.get(uploadJobId(KEY, '01'));
  assert.equal(job.kind, UPLOAD_KIND);
  assert.equal(job.courseKey, KEY);
  assert.equal(job.state, 'queued');
  assert.deepEqual(job.payload.section, {
    number: '01',
    name: 'Introduction',
    title: '01 Introduction'
  });
  const expected = await sectionSources(store.sessions, 1, {
    structure,
    settingsFor: () => settings()
  });
  assert.deepEqual(
    job.payload.sources.map(x => [x.part, x.fileName, x.markdown, x.hash]),
    expected.map((x, i) => [i + 1, x.fileName, x.markdown, x.hash])
  );
  assert.equal(store.uploads.get(KEY).sections['01'].state, 'queued');
  assert.equal(store.uploads.get(KEY).course, COURSE.course);
  // A second check finds the job waiting with the same notes: nothing new.
  const memo = new Map();
  assert.deepEqual(
    (await checkCourse(store, COURSE, { settings: settings(), connected: true, memo })).queued,
    []
  );
  assert.equal(store.jobsMap.size, 1);
});

test('checks asked for while one runs join: the whole course wins, sections add up', async () => {
  const check = (only, started = null) => ({ lecture: COURSE, started, only });
  assert.deepEqual(joinChecks(null, check(['01'])), check(['01']));
  assert.deepEqual(joinChecks(check(['01']), check(['02'])), check(['01', '02']));
  assert.deepEqual(joinChecks(check(null, COURSE), check(['02'])), check(null, COURSE));
  assert.deepEqual(joinChecks(check(['02']), check(null, COURSE)), check(null, COURSE));
  // The check of one section leaves the others, and what it skipped is still found later.
  const store = memoryStore({ settings: settings(), sessions: finishedCourse(), structure }),
    memo = new Map(),
    queued = async only =>
      (await checkCourse(store, COURSE, { settings: settings(), connected: true, memo, only }))
        .queued;
  assert.deepEqual(await queued(['03']), []);
  assert.deepEqual(await queued(['1']), ['01']);
});

test('the same notes already uploaded are never queued again', async () => {
  const store = memoryStore({ settings: settings(), sessions: finishedCourse(), structure });
  const [source] = await sectionSources(store.sessions, 1, {
    structure,
    settingsFor: () => settings()
  });
  store.uploads.set(KEY, {
    id: KEY,
    ...COURSE,
    notebook: { name: 'notebooks/nb1' },
    sections: {
      '01': {
        number: '01',
        title: '01 Introduction',
        state: 'active',
        uploadedAt: 1,
        sources: [
          { part: 1, hash: source.hash, name: 'notebooks/nb1/sources/s1', state: 'active' }
        ],
        old: []
      }
    },
    log: []
  });
  const outcome = await checkCourse(store, COURSE, { settings: settings(), connected: true });
  assert.deepEqual(outcome, { queued: [], batched: [], changed: [], marked: false });
  assert.equal(store.jobsMap.size, 0);
  // By hand: nothing new either.
  assert.equal(
    await uploadSection(store, COURSE, 1, { settings: settings(), connected: true }),
    'none'
  );
  assert.equal(store.jobsMap.size, 0);
});

test('a section changed after its upload: Ask first marks it, Upload automatically queues it', async () => {
  const sessions = finishedCourse();
  const store = memoryStore({ settings: settings(), sessions, structure });
  const [source] = await sectionSources(sessions, 1, { structure, settingsFor: () => settings() });
  const uploaded = {
    id: KEY,
    ...COURSE,
    notebook: { name: 'notebooks/nb1' },
    sections: {
      '01': {
        number: '01',
        title: '01 Introduction',
        state: 'active',
        uploadedAt: 1,
        sources: [
          { part: 1, hash: source.hash, name: 'notebooks/nb1/sources/s1', state: 'active' }
        ],
        old: []
      }
    },
    log: []
  };
  store.uploads.set(KEY, structuredClone(uploaded));
  store.sessions[0] = { ...store.sessions[0], personalNotes: 'My own addition.', noteRevision: 2 };
  const asked = await checkCourse(store, COURSE, { settings: settings(), connected: true, now: 9 });
  assert.deepEqual(asked, { queued: [], batched: [], changed: ['01'], marked: true });
  assert.equal(store.uploads.get(KEY).sections['01'].state, 'changed');
  assert.equal(store.uploads.get(KEY).sections['01'].changedAt, 9);
  assert.equal(store.jobsMap.size, 0, 'Ask first sends nothing');
  // Asked once: the next check leaves it marked.
  assert.deepEqual(
    (await checkCourse(store, COURSE, { settings: settings(), connected: true })).changed,
    []
  );
  // The notes go back to what was uploaded: the mark goes.
  store.sessions[0] = { ...store.sessions[0], personalNotes: '', noteRevision: 3 };
  const back = await checkCourse(store, COURSE, { settings: settings(), connected: true });
  assert.deepEqual(back, { queued: [], batched: [], changed: [], marked: true });
  assert.equal(store.uploads.get(KEY).sections['01'].state, 'active');
  // Changed again, then Upload update, by hand.
  store.sessions[0] = { ...store.sessions[0], personalNotes: 'My own addition.', noteRevision: 4 };
  assert.deepEqual(
    (await checkCourse(store, COURSE, { settings: settings(), connected: true })).changed,
    ['01']
  );
  assert.equal(
    await uploadSection(store, COURSE, '01', { settings: settings(), connected: true }),
    'update'
  );
  assert.equal(store.jobsMap.get(uploadJobId(KEY, '01')).state, 'queued');
  assert.equal(store.uploads.get(KEY).sections['01'].state, 'queued');
  store.jobsMap.clear();
  // Upload automatically: the change waits as one update (UPDATE_QUIET_MS), then goes.
  store.uploads.set(KEY, structuredClone(uploaded));
  store.sessions[0] = { ...store.sessions[0], personalNotes: 'Another addition.', noteRevision: 5 };
  const auto = await checkCourse(store, COURSE, {
    settings: settings({ uploadUpdates: 'auto' }),
    connected: true,
    now: 1000
  });
  assert.deepEqual(auto, { queued: [], batched: ['01'], changed: [], marked: false });
  assert.equal(store.jobsMap.get(uploadJobId(KEY, '01')).nextAt, 1000 + UPDATE_QUIET_MS);
  assert.equal(store.uploads.get(KEY).sections['01'].state, 'queued');
});

// Section 01 uploaded, then edited with Upload automatically on: one update waits in the queue.
async function waitingUpdate() {
  const sessions = finishedCourse(),
    store = memoryStore({ settings: settings(), sessions, structure }),
    [source] = await sectionSources(sessions, 1, { structure, settingsFor: () => settings() }),
    original = store.sessions[0];
  store.uploads.set(KEY, {
    id: KEY,
    ...COURSE,
    notebook: { name: 'notebooks/nb1' },
    sections: {
      '01': {
        number: '01',
        title: '01 Introduction',
        state: 'active',
        uploadedAt: 1,
        sources: [
          { part: 1, hash: source.hash, name: 'notebooks/nb1/sources/s1', state: 'active' }
        ],
        old: []
      }
    },
    log: []
  });
  const auto = settings({ uploadUpdates: 'auto' }),
    id = uploadJobId(KEY, '01'),
    memo = new Map(),
    check = (now, fields = auto) =>
      checkCourse(store, COURSE, { settings: fields, connected: true, now, memo });
  store.sessions[0] = { ...original, personalNotes: 'An edit.', noteRevision: 2 };
  assert.deepEqual((await check(1000)).batched, ['01']);
  assert.equal(batchWaiting(store.jobsMap.get(id), 1000), true);
  return { store, check, id, auto, original, section: () => store.uploads.get(KEY).sections['01'] };
}

test('Ask first chosen while an update waits: it is withdrawn, and only Upload update sends it', async () => {
  const { store, check, id, section } = await waitingUpdate(),
    ask = settings({ uploadUpdates: 'ask' });
  const outcome = await check(2000, ask);
  assert.deepEqual(outcome, { queued: [], batched: [], changed: ['01'], marked: true });
  assert.equal(store.jobsMap.has(id), false);
  assert.equal(section().state, 'changed');
  await check(3000, ask);
  assert.equal(store.jobsMap.has(id), false, 'it stays out');
  assert.equal(
    await uploadSection(store, COURSE, '01', { settings: ask, connected: true, now: 4000 }),
    'update'
  );
  assert.equal(store.jobsMap.get(id).payload.batch, undefined, 'yours to send, not a batch');
  await check(5000, ask);
  assert.equal(store.jobsMap.has(id), true, 'an update you asked for is never withdrawn');
});

test('an edit undone while its update waits: nothing is sent, and the section is Active again', async () => {
  const undone = async () => {
    const x = await waitingUpdate();
    x.store.sessions[0] = { ...x.original, noteRevision: 3 };
    return x;
  };
  const a = await undone();
  assert.deepEqual(await a.check(2000), { queued: [], batched: [], changed: [], marked: true });
  assert.equal(a.store.jobsMap.has(a.id), false);
  assert.equal(a.section().state, 'active');
  // The same by Upload update.
  const b = await undone();
  assert.equal(
    await uploadSection(b.store, COURSE, '01', { settings: b.auto, connected: true, now: 2000 }),
    'none'
  );
  assert.equal(b.store.jobsMap.has(b.id), false);
  assert.equal(b.section().state, 'active');
});

test('Upload automatically batches a section’s changes into one update', async () => {
  const sessions = finishedCourse();
  const store = memoryStore({ settings: settings(), sessions, structure });
  const [source] = await sectionSources(sessions, 1, { structure, settingsFor: () => settings() });
  const uploaded = () => ({
    id: KEY,
    ...COURSE,
    notebook: { name: 'notebooks/nb1' },
    sections: {
      '01': {
        number: '01',
        title: '01 Introduction',
        state: 'active',
        uploadedAt: 1,
        sources: [
          { part: 1, hash: source.hash, name: 'notebooks/nb1/sources/s1', state: 'active' }
        ],
        old: []
      }
    },
    log: []
  });
  store.uploads.set(KEY, uploaded());
  const auto = settings({ uploadUpdates: 'auto' }),
    id = uploadJobId(KEY, '01'),
    edit = (n, text) =>
      (store.sessions[0] = { ...store.sessions[0], personalNotes: text, noteRevision: n });
  const check = (now, options = {}) =>
    checkCourse(store, COURSE, { settings: auto, connected: true, now, ...options });
  // A first change: one update waits UPDATE_QUIET_MS.
  edit(2, 'First edit.');
  assert.deepEqual(await check(1000), { queued: [], batched: ['01'], changed: [], marked: false });
  const first = store.jobsMap.get(id);
  assert.equal(first.nextAt, 1000 + UPDATE_QUIET_MS);
  assert.deepEqual(first.payload.batch, { since: 1000, changedAt: 1000 });
  assert.equal(batchWaiting(first, 1000), true);
  assert.equal(batchWaiting(first, 1000 + UPDATE_QUIET_MS), false, 'due once the quiet ends');
  // Another change in the same section: the same update, with the new notes, waits again.
  edit(3, 'Second edit.');
  assert.deepEqual(await check(5000), { queued: [], batched: [], changed: [], marked: false });
  const second = store.jobsMap.get(id);
  assert.equal(store.jobsMap.size, 1, 'Still one update for the section');
  assert.equal(second.nextAt, 5000 + UPDATE_QUIET_MS);
  assert.deepEqual(second.payload.batch, { since: 1000, changedAt: 5000 });
  assert.notEqual(second.payload.sources[0].hash, first.payload.sources[0].hash);
  // A check with nothing new leaves the wait as it is.
  await check(9000);
  assert.equal(store.jobsMap.get(id).nextAt, 5000 + UPDATE_QUIET_MS);
  // The learner starts a lecture in another section: the update goes now.
  const later = { ...lecture(3, 1), left: false };
  assert.deepEqual((await check(12000, { started: later, current: later })).queued, ['01']);
  assert.equal(store.jobsMap.get(id).nextAt, 12000);
  assert.equal(batchWaiting(store.jobsMap.get(id), 12000), false);
  // Another update waits; then the learner goes back to a lecture of that very section: the update
  // is withdrawn, the section marked changed, until the learner moves on.
  store.jobsMap.clear();
  store.uploads.set(KEY, uploaded());
  edit(4, 'Third edit.');
  await check(20000);
  assert.equal(batchWaiting(store.jobsMap.get(id), 20000), true);
  // (The engine passes the lecture it records as `current`, so the section waits while it records.)
  const again = { ...store.sessions[0], left: false };
  const back = await check(21000, { started: again, current: again });
  assert.equal(back.marked, true);
  assert.equal(store.jobsMap.has(id), false);
  assert.equal(store.uploads.get(KEY).sections['01'].state, 'changed');
  // Moving on from it sends the update at once.
  const moved = await check(30000, { started: later, current: later });
  assert.deepEqual(moved.queued, ['01']);
  assert.equal(store.jobsMap.get(id).nextAt, 0);
  assert.equal(store.jobsMap.get(id).payload.batch, undefined);
  // Upload update sends a waiting update at once.
  store.jobsMap.clear();
  store.uploads.set(KEY, uploaded());
  edit(5, 'Fourth edit.');
  await check(40000);
  assert.equal(batchWaiting(store.jobsMap.get(id), 40000), true);
  assert.equal(
    await uploadSection(store, COURSE, '01', { settings: auto, connected: true, now: 41000 }),
    'update'
  );
  assert.equal(store.jobsMap.get(id).nextAt, 0);
  assert.equal(store.jobsMap.get(id).payload.batch, undefined);
  // A job queued to go at once stays so when the notes change again before it runs.
  edit(6, 'Fifth edit.');
  await check(42000);
  assert.equal(store.jobsMap.get(id).nextAt, 0);
  // A first upload is never batched, whatever the setting.
  store.jobsMap.clear();
  store.uploads.clear();
  assert.deepEqual((await check(50000)).queued, ['01']);
  assert.equal(store.jobsMap.get(id).nextAt, 0);
});

test('a waiting or open section is left to the rule; by hand any section with notes goes up', async () => {
  const sessions = [lecture(1, 1), lecture(1, 2, { left: false })];
  const store = memoryStore({ settings: settings(), sessions, structure });
  assert.deepEqual(
    (await checkCourse(store, COURSE, { settings: settings(), connected: true })).queued,
    []
  );
  await assert.rejects(
    uploadSection(store, COURSE, 1, {
      settings: settings({ notebookUpload: false }),
      connected: true
    }),
    error => error.message === UPLOAD_TEXT.off
  );
  await assert.rejects(
    uploadSection(store, COURSE, 1, { settings: settings(), connected: false }),
    error => error.message === UPLOAD_TEXT.notConnected
  );
  await assert.rejects(
    uploadSection(store, COURSE, 2, { settings: settings(), connected: true }),
    error => error.message === UPLOAD_TEXT.noNotes
  );
  assert.equal(
    await uploadSection(store, COURSE, 1, { settings: settings(), connected: true }),
    'upload'
  );
  const job = store.jobsMap.get(uploadJobId(KEY, '01'));
  assert.match(job.payload.sources[0].markdown, /## 02 Lecture 1\.2 \(draft\)/);
  // A blocked upload is left for Retry by the check, and replaced by a manual one.
  store.jobsMap.set(job.id, { ...job, state: 'blocked', error: 'Workspace account.' });
  store.sessions[1] = { ...store.sessions[1], left: true };
  store.sessions.push({ ...lecture(2, 1), result: null, left: false });
  assert.deepEqual(
    (await checkCourse(store, COURSE, { settings: settings(), connected: true })).queued,
    []
  );
  assert.equal(store.jobsMap.get(job.id).state, 'blocked');
  await uploadSection(store, COURSE, 1, { settings: settings(), connected: true });
  assert.equal(store.jobsMap.get(job.id).state, 'queued');
});

test('a lecture whose draft is still being written keeps its section waiting', async () => {
  const store = memoryStore({ settings: settings(), sessions: finishedCourse(), structure });
  // Its evidence counts as drafted while the call runs, so its notes alone look final.
  store.jobsMap.set('draft-1', {
    id: 'draft-1',
    kind: 'generate',
    sessionId: 'lec-1-2',
    payload: {},
    state: 'running'
  });
  assert.deepEqual(
    (await checkCourse(store, COURSE, { settings: settings(), connected: true })).queued,
    []
  );
  // A failed chunk waiting for Retry, or a Redraft, doesn't hold the section.
  store.jobsMap.set('draft-1', { ...store.jobsMap.get('draft-1'), state: 'blocked' });
  store.jobsMap.set('redraft-1', {
    id: 'redraft-1',
    kind: 'generate',
    sessionId: 'lec-1-1',
    payload: { redraft: { call: 1 } },
    state: 'queued'
  });
  assert.deepEqual(
    (await checkCourse(store, COURSE, { settings: settings(), connected: true })).queued,
    ['01']
  );
});

/* ------------------- Settled lectures ------------------- */

// AI notes on, so a lecture's notes are a draft while evidence waits. lecture() has one caption,
// c1; `drafted` marks it drafted.
const notesOn = (fields = {}) => settings({ noteMode: 'realtime', ...fields });
const drafted = (section, place, fields = {}) =>
  lecture(section, place, { processedCueIds: ['c1'], ...fields });
const noteTask = (state, fields = {}) => ({
  id: 'task-1',
  kind: 'generate',
  sessionId: 'lec-1-2',
  payload: {},
  state,
  ...fields
});

test('where a lecture stands: what holds its section, and why its notes are still a draft', () => {
  const on = notesOn(),
    state = (s, jobs = []) => lectureState(s, { status: noteStatus(s, on), jobs });
  // Holding: not left yet, or a task of it waiting or running (a transcription too).
  assert.deepEqual(state(drafted(1, 2, { left: false })), { hold: true, reason: 'recording' });
  assert.deepEqual(state(lecture(1, 2), [noteTask('queued')]), { hold: true, reason: 'writing' });
  assert.deepEqual(state(drafted(1, 2), [noteTask('running', { kind: 'transcribe' })]), {
    hold: true,
    reason: 'writing'
  });
  assert.deepEqual(
    state(drafted(1, 2), [noteTask('running', { kind: 'rewrite' })]),
    { hold: true, reason: 'writing' },
    'final-looking notes still wait for a call that runs'
  );
  // Settled: final, or left with nothing waiting or running.
  assert.deepEqual(state(drafted(1, 2)), { hold: false, reason: 'final' });
  assert.deepEqual(state(lecture(1, 2), [noteTask('blocked', { chunkFailed: true })]), {
    hold: false,
    reason: 'attention'
  });
  assert.deepEqual(state(lecture(1, 2), [noteTask('blocked', { kind: 'rewrite' })]), {
    hold: false,
    reason: 'attention'
  });
  assert.deepEqual(state(lecture(1, 2), [noteTask('review')]), { hold: false, reason: 'review' });
  assert.deepEqual(state(lecture(1, 2)), { hold: false, reason: 'undrafted' });
  assert.deepEqual(
    state(drafted(1, 2, { frames: [{ id: 'f1', seconds: 3, reason: 'Visual change' }] })),
    { hold: false, reason: 'undrafted' }
  );
  const stretch = { from: 0, committed: true, sectionIds: ['s1'], rewriting: null, lean: 1 };
  assert.deepEqual(state(drafted(1, 2, { hybrid: stretch })), { hold: false, reason: 'draft' });
  // A Redraft's tasks and another lecture's never count.
  assert.deepEqual(
    state(drafted(1, 2), [
      noteTask('running', { payload: { redraft: { call: 1 } } }),
      noteTask('running', { id: 'task-2', sessionId: 'lec-1-1' })
    ]),
    { hold: false, reason: 'final' }
  );
});

test('a section you moved past goes up once its lectures are settled, drafts marked as such', async () => {
  const on = notesOn(),
    next = { ...lecture(2, 1), result: null, cues: [], left: false };
  // An answer held for review and a failed chunk waiting for Retry don't hold the section.
  for (const task of [noteTask('review'), noteTask('blocked', { chunkFailed: true })]) {
    const store = memoryStore({
      settings: on,
      sessions: [drafted(1, 1), lecture(1, 2), next],
      structure
    });
    store.jobsMap.set(task.id, task);
    const outcome = await checkCourse(store, COURSE, { settings: on, connected: true });
    assert.deepEqual(outcome.queued, ['01'], task.state);
    const [source] = store.jobsMap.get(uploadJobId(KEY, '01')).payload.sources;
    assert.match(source.markdown, /## 02 Lecture 1\.2 \(draft\)/, 'the source marks the draft');
    assert.doesNotMatch(source.markdown, /## 01 Lecture 1\.1 \(draft\)/);
  }
  // Still waiting: a lecture not left yet, or a task of it waiting or running.
  const recording = memoryStore({
    settings: on,
    sessions: [drafted(1, 1), drafted(1, 2, { left: false }), next],
    structure
  });
  assert.deepEqual(
    (await checkCourse(recording, COURSE, { settings: on, connected: true })).queued,
    []
  );
  const writing = memoryStore({
    settings: on,
    sessions: [drafted(1, 1), drafted(1, 2), next],
    structure
  });
  writing.jobsMap.set('task-1', noteTask('queued'));
  assert.deepEqual(
    (await checkCourse(writing, COURSE, { settings: on, connected: true })).queued,
    []
  );
  // Its task ends (it failed and waits for Retry): the section goes up.
  writing.jobsMap.set('task-1', noteTask('blocked'));
  assert.deepEqual((await checkCourse(writing, COURSE, { settings: on, connected: true })).queued, [
    '01'
  ]);
});

test('a lecture between one note task and the next still holds its section', async () => {
  // The engine is applying an answer of it, or deciding its next pass (the next part of a flush,
  // a Hybrid rewrite): no task of it waits, yet more notes are on their way.
  const on = notesOn(),
    next = { ...lecture(2, 1), result: null, cues: [], left: false },
    store = memoryStore({
      settings: on,
      sessions: [drafted(1, 1), lecture(1, 2), next],
      structure
    });
  assert.deepEqual(lectureState(lecture(1, 2), { status: 'draft', busy: true }), {
    hold: true,
    reason: 'writing'
  });
  const asked = [],
    settled = [];
  const busy = s => (asked.push(s.id), s.id === 'lec-1-2');
  const outcome = await checkCourse(store, COURSE, {
    settings: on,
    connected: true,
    busy,
    settle: async s => void settled.push(s.id)
  });
  assert.deepEqual(outcome.queued, []);
  assert.ok(asked.includes('lec-1-2'));
  assert.deepEqual(settled, [], 'a busy lecture is left to its own pass');
  // Idle again, with nothing waiting: settled, and the section goes up.
  assert.deepEqual(
    (await checkCourse(store, COURSE, { settings: on, connected: true, busy: () => false })).queued,
    ['01']
  );
});

test('the check first settles a left lecture whose rewrite ended, so its section goes up final', async () => {
  const on = notesOn({ noteMode: 'hybrid' }),
    stretch = {
      from: 0,
      committed: true,
      sectionIds: ['s1'],
      savedUsd: 0,
      lean: 1,
      catchUp: false,
      rewriting: 0,
      drafts: 1,
      firstAt: 0
    },
    stuck = drafted(1, 2, { hybrid: stretch }),
    next = { ...lecture(2, 1), result: null, cues: [], left: false },
    failed = noteTask('blocked', {
      id: 'rewrite-1',
      kind: 'rewrite',
      payload: { input: { window: 0 } },
      error: 'Bad request.'
    });
  assert.equal(noteStatus(stuck, on), 'draft', 'every caption drafted, yet a draft: the real run');
  assert.equal(settleDue(stuck, [failed], on), true);
  assert.equal(settleDue(stuck, [{ ...failed, state: 'running' }], on), false);
  assert.equal(settleDue({ ...stuck, left: false }, [failed], on), false);
  assert.equal(settleDue(drafted(1, 1), [], on), false, 'final notes need nothing');
  assert.equal(settleDue(stuck, [failed], settings()), false, 'notes off: final already');
  const store = memoryStore({ settings: on, sessions: [drafted(1, 1), stuck, next], structure });
  store.jobsMap.set(failed.id, failed);
  // The engine closes the stretch (engine.js settleLecture); here the test does.
  const settled = [];
  const settle = async lecture => {
    settled.push(lecture.id);
    const i = store.sessions.findIndex(s => s.id === lecture.id);
    store.sessions[i] = {
      ...store.sessions[i],
      hybrid: closeWindow(store.sessions[i]),
      updated: '2026-12-21T09:00:00.000Z'
    };
  };
  const outcome = await checkCourse(store, COURSE, { settings: on, connected: true, settle });
  assert.deepEqual(settled, ['lec-1-2']);
  assert.deepEqual(outcome.queued, ['01']);
  const [source] = store.jobsMap.get(uploadJobId(KEY, '01')).payload.sources;
  assert.doesNotMatch(source.markdown, /\(draft\)/, 'it went up final');
  // Settled once: the next check has nothing to settle.
  await checkCourse(store, COURSE, { settings: on, connected: true, settle });
  assert.deepEqual(settled, ['lec-1-2']);
});

test('Retry of a failed upload whose notes are in Gemini Notebook already just clears it', async () => {
  const store = memoryStore({ settings: settings(), sessions: finishedCourse(), structure });
  const [source] = await sectionSources(store.sessions, 1, {
    structure,
    settingsFor: () => settings()
  });
  store.uploads.set(KEY, {
    id: KEY,
    ...COURSE,
    sections: {
      '01': {
        number: '01',
        title: '01 Introduction',
        state: 'active',
        uploadedAt: 1,
        sources: [
          { part: 1, hash: source.hash, name: 'notebooks/nb1/sources/s1', state: 'active' }
        ],
        old: []
      }
    },
    log: []
  });
  const id = uploadJobId(KEY, '01');
  store.jobsMap.set(id, { id, kind: UPLOAD_KIND, courseKey: KEY, state: 'blocked', payload: {} });
  assert.equal(
    await uploadSection(store, COURSE, 1, { settings: settings(), connected: true }),
    'none'
  );
  assert.equal(store.jobsMap.has(id), false);
});

test('a section queued by hand takes later changes along, rather than being asked about again', async () => {
  const sessions = finishedCourse();
  const store = memoryStore({ settings: settings(), sessions, structure });
  const [source] = await sectionSources(sessions, 1, { structure, settingsFor: () => settings() });
  store.uploads.set(KEY, {
    id: KEY,
    ...COURSE,
    sections: {
      '01': {
        number: '01',
        title: '01 Introduction',
        state: 'changed',
        uploadedAt: 1,
        sources: [
          { part: 1, hash: source.hash, name: 'notebooks/nb1/sources/s1', state: 'active' }
        ],
        old: []
      }
    },
    log: []
  });
  store.sessions[0] = { ...store.sessions[0], personalNotes: 'First change.', noteRevision: 2 };
  assert.equal(
    await uploadSection(store, COURSE, 1, { settings: settings(), connected: true }),
    'update'
  );
  store.sessions[0] = { ...store.sessions[0], personalNotes: 'Second change.', noteRevision: 3 };
  const outcome = await checkCourse(store, COURSE, { settings: settings(), connected: true });
  assert.deepEqual(outcome, { queued: ['01'], batched: [], changed: [], marked: false });
  assert.equal(store.uploads.get(KEY).sections['01'].state, 'queued');
  assert.match(
    store.jobsMap.get(uploadJobId(KEY, '01')).payload.sources[0].markdown,
    /Second change\./
  );
});
