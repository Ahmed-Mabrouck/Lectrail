/**
 * @file The recorder (capture/engine.js) when two things happen at once: a save in the window or a
 * pause while an answer is applied, going back to a lecture whose note is being saved, a capture
 * that opens after a pause, a start that is refused, a save that storage refuses, and a screenshot as
 * the next lecture opens or recording stops.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  answered,
  boot,
  db,
  env,
  jobs,
  lesson,
  playing,
  preferences,
  pump,
  row,
  send,
  speech,
  start,
  tick,
  turns,
  until,
  video
} from '../support/engine-harness.mjs';
import { disk } from '../support/fake-idb.mjs';
import { Vault } from '../support/fake-vault.mjs';
import { COURSE, lecture, structure } from '../support/upload-lectures.mjs';

const { structureKey } = await import('../../extension/library/structure.js');

// Named courses, so no lecture waits for a suggested subject.
const COURSES = [
  'notes',
  'back',
  'audio',
  'closed',
  'late',
  'refused',
  'arabic',
  'empty',
  'next',
  'full',
  'picture'
];
await db.put('profiles', {
  subjects: {},
  courses: Object.fromEntries(
    COURSES.map(id => [
      'udemy:' + id,
      {
        subject: 'Programming',
        learningPath: 'Backend',
        ...(id === 'arabic' ? { language: 'Arabic' } : {})
      }
    ])
  )
});
await boot();

const own = { subject: 'Programming', learningPath: 'Backend' };
const stored = (course, n) => row(`session:${course}-${n}`);
const drafts = id => jobs(job => job.kind === 'generate' && job.sessionId === id);
const headings = (course, n) => stored(course, n).result?.sections.map(s => s.heading) || [];
/** Records a lecture until its first draft is queued, and answers it. */
async function drafted(course, n, heading) {
  await db.saveSession(lesson(course, n, own));
  env.sample = () => playing(course, n, 8, speech(1));
  assert.deepEqual(await start(course, n), { ok: true });
  await send('generate', { sessionId: `${course}-${n}` });
  return answered(await until(() => drafts(`${course}-${n}`)[0]), heading);
}

test('a change saved in the window at any moment of an answer never costs its notes', async () => {
  for (let at = 0; at < 60; at += 2) {
    const id = 'notes-' + (at + 1),
      hand = await drafted('notes', at + 1, 'Alpha');
    const applying = hand();
    await turns(at);
    assert.deepEqual(await send('changed', { sessionId: id }), { ok: true });
    assert.deepEqual(await applying, { ok: true });
    await tick();
    const { result, processedCueIds } = row('session:' + id);
    assert.equal(processedCueIds.length, 2);
    assert.equal(result?.sections[0].heading, 'Alpha', `sent ${at} turns into the answer`);
    await send('pause');
  }
});

test('a pause at any moment of an answer: its captions are used once, and the lecture is left', async () => {
  env.openai = true;
  for (const [course, end] of [
    ['audio', () => send('pause')],
    ['closed', () => send('tab-closed', { tabId: 1 })]
  ])
    for (let at = 0; at < 60; at += 3) {
      const id = `${course}-${at + 1}`,
        hand = await drafted(course, at + 1, 'Alpha');
      // Closing the sound takes a while; the answer arrives meanwhile.
      env.closeAudio = () => turns(30);
      const ending = end();
      await turns(at);
      assert.deepEqual(await hand(), { ok: true });
      await ending;
      await turns(60);
      env.closeAudio = () => {};
      const { result, processedCueIds, left } = row('session:' + id);
      assert.equal(result?.sections[0].heading, 'Alpha');
      assert.equal(processedCueIds?.length, 2, `${course}, answered ${at} turns into the pause`);
      assert.equal(drafts(id).length, 0);
      if (course === 'closed') assert.equal(left, true, `answered ${at} turns into the pause`);
    }
  env.openai = false;
});

test('a start during a pause waits for it, and its own capture stays open', async () => {
  env.openai = true;
  await drafted('late', 1, 'Alpha');
  await db.saveSession(lesson('late', 2, own));
  let close;
  env.closeAudio = () => new Promise(resolve => (close = resolve));
  const ending = send('pause');
  await until(() => close);
  env.sample = () => playing('late', 2, 3);
  const starting = start('late', 2);
  await turns(50);
  env.closeAudio = () => {};
  close();
  await ending;
  assert.deepEqual(await starting, { ok: true });
  // The pause took nothing of the new recording: its capture, its picture and the badge.
  assert.equal(env.tracks.at(-1).stopped, false);
  assert.ok(video.srcObject);
  assert.equal(env.messages.filter(m => m.type === 'RECORDING').at(-1).running, true);
  assert.equal(row('engine-state').running, true);
  await send('pause');
  assert.equal(env.tracks.at(-1).stopped, true);
  env.openai = false;
});

test('a capture that opens after the pause is closed again', async () => {
  await db.saveSession(lesson('late', 3, { ...own, lastSeconds: 5 }));
  env.sample = () => playing('late', 3, 6);
  // Resumed after a restart from captions alone; the toolbar click then opens the capture.
  await send('start', { sessionId: 'late-3', tabId: 1, resume: true, streamId: null });
  let open;
  env.openCapture = () => new Promise(resolve => (open = resolve));
  const attaching = send('attach', { tabId: 1, streamId: 'stream' });
  await until(() => open);
  await send('pause');
  env.openCapture = () => {};
  open();
  assert.deepEqual(await attaching, { ok: true, attached: false });
  assert.equal(env.tracks.at(-1).stopped, true);
  const told = env.messages.filter(m => m.type === 'RECORDING');
  assert.equal(told.at(-1).running, false);
  assert.match(row('engine-state').message, /paused/);
});

test('what a full storage refused is saved by the next pause, or before the next start', async () => {
  for (const [n, again] of [
    [1, () => send('pause')],
    [2, () => start('full', 2)]
  ]) {
    await db.saveSession(lesson('full', n, own));
    env.sample = () => playing('full', n, 5);
    await start('full', n);
    disk.full = true;
    env.sample = () => playing('full', n, 8, speech(1));
    await tick();
    await until(() => env.lines.some(line => /Storage is full/.test(line)));
    await until(() => env.messages.filter(m => m.type === 'RECORDING').at(-1).running === false);
    await turns(100);
    assert.equal(stored('full', n).cues.length, 0);
    disk.full = false;
    env.sample = () => playing('full', n, 9);
    assert.deepEqual(await again(), { ok: true });
    assert.equal(stored('full', n).cues.length, 2);
    await send('pause');
    env.lines.length = 0;
  }
});

/** Records a lecture whose captions a full storage refuses, which ends its recording. */
async function refused(n, at) {
  env.lines.length = 0;
  env.messages.length = 0;
  env.sample = () => playing('full', n, at + 6, speech(at));
  await tick();
  await until(() => env.messages.some(m => m.type === 'RECORDING' && !m.running));
  await turns(100);
  assert.ok(env.lines.some(line => /Storage is full/.test(line)));
}
const starts = (course, n) => stored(course, n).cues.map(cue => cue.start);

test('started again with storage still full, a lecture goes on from what was kept of it', async () => {
  await db.saveSession(lesson('full', 3, own));
  env.sample = () => playing('full', 3, 1);
  await start('full', 3);
  disk.full = key => key === 'session:full-3';
  await refused(3, 2);
  env.sample = () => playing('full', 3, 9);
  await start('full', 3);
  await turns(200);
  // The start itself could not save: recording ended, and the first part is still held.
  assert.equal(row('engine-state').running, false);
  assert.deepEqual(starts('full', 3), []);
  // This time the page has something new before the save is refused again.
  env.sample = () => playing('full', 3, 26, speech(20));
  await start('full', 3);
  await turns(200);
  disk.full = false;
  assert.deepEqual(await send('pause'), { ok: true });
  assert.deepEqual(starts('full', 3), [2, 5, 20, 23]);
});

test('an answer a full storage refused is in the notes once, whoever tries again first', async () => {
  for (const [n, resumed] of [
    [1, false],
    [2, true]
  ]) {
    const hand = await drafted('twice', n, 'Alpha');
    disk.full = true;
    // The answer stays on its task: the runner hands it over again later.
    assert.match((await hand()).error, /Storage is full/);
    env.sample = () => playing('twice', n, 9);
    await tick();
    await until(() => env.messages.filter(m => m.type === 'RECORDING').at(-1).running === false);
    await turns(100);
    assert.deepEqual(headings('twice', n), []);
    disk.full = false;
    if (resumed) assert.deepEqual(await start('twice', n), { ok: true });
    assert.deepEqual(await hand(), { ok: true });
    await send('pause');
    assert.deepEqual(headings('twice', n), ['Alpha']);
    assert.deepEqual(
      drafts(`twice-${n}`).filter(job => job.state === 'review'),
      []
    );
    env.lines.length = 0;
  }
});

test('a refused save leaves nothing of an edit in the copy that is saved later', async () => {
  const hand = await drafted('twice', 3, 'Alpha');
  assert.deepEqual(await hand(), { ok: true });
  const id = 'twice-3',
    sectionId = stored('twice', 3).result.sections[0].id,
    { heading, body } = stored('twice', 3).result.sections[0],
    edit = (op, fields = {}) =>
      send('edit-section', { sessionId: id, edit: { op, sectionId, token: 'e1', ...fields } });
  const before = structuredClone(stored('twice', 3).result);
  assert.ok(!(await edit('lock')).error);
  // The recording's own copy is the one edited.
  disk.full = key => key === `session:${id}`;
  assert.match(
    (await edit('save', { before: { heading, body }, heading: 'Omega', body: '- Mine.' })).error,
    /Storage is full/
  );
  disk.full = false;
  env.sample = () => playing('twice', 3, 9);
  await tick();
  await send('pause');
  assert.deepEqual(stored('twice', 3).result, before);
});

test('captions imported after a full storage stopped the recording outlive the next start', async () => {
  await db.saveSession(lesson('full', 6, own));
  env.sample = () => playing('full', 6, 1);
  await start('full', 6);
  disk.full = key => key === 'session:full-6';
  await refused(6, 2);
  // The window changes nothing while the copy still can't be saved (workbench.js pause).
  const save = sessionId => send('save-held', { sessionId });
  assert.match((await save('full-6')).error, /Storage is full/);
  // Another lesson is free to change.
  assert.deepEqual(await save('full-5'), { ok: true });
  disk.full = false;
  assert.deepEqual(await save('full-6'), { ok: true });
  assert.deepEqual(starts('full', 6), [2, 5]);
  await db.saveSession(stored('full', 6), {
    update: current => ({
      cues: [...current.cues, { id: 'vtt-1', start: 100, end: 104, text: 'An imported caption.' }]
    })
  });
  env.sample = () => playing('full', 6, 9);
  await start('full', 6);
  await send('pause');
  assert.deepEqual(starts('full', 6), [2, 5, 100]);
});

test('two lectures that could not be saved are both kept, whichever is saved first', async () => {
  for (const n of [4, 5]) await db.saveSession(lesson('full', n, own));
  env.sample = () => playing('full', 4, 1);
  await start('full', 4);
  disk.full = key => key === 'session:full-4';
  await refused(4, 2);
  // The next lecture fits, and is recorded and saved while the one before still doesn't.
  env.sample = () => playing('full', 5, 1);
  assert.deepEqual(await start('full', 5), { ok: true });
  env.sample = () => playing('full', 5, 8, speech(2));
  await tick();
  assert.deepEqual([starts('full', 4), starts('full', 5)], [[], [2, 5]]);
  // Then neither fits.
  disk.full = key => /^session:full-[45]$/.test(key);
  await refused(5, 20);
  disk.full = false;
  assert.deepEqual(await send('pause'), { ok: true });
  assert.deepEqual(
    [starts('full', 4), starts('full', 5)],
    [
      [2, 5],
      [2, 5, 20, 23]
    ]
  );
  assert.equal(stored('full', 4).left, true);
});

/** Lets the recorder's waits pass 50 times as fast while `run` runs. */
async function hurried(run) {
  const real = globalThis.setTimeout;
  globalThis.setTimeout = (then, ms, ...rest) => real(then, ms / 50, ...rest);
  try {
    await run(ms => new Promise(resolve => real(resolve, ms / 50)));
  } finally {
    globalThis.setTimeout = real;
  }
}
/** Holds the encoding of the next picture; resolves with what lets it go once it has begun. */
const encoding = () =>
  new Promise(began => {
    env.encode = () =>
      new Promise(done => {
        env.encode = () => {};
        began(done);
      });
  });

test('a picture still being encoded when recording is paused is kept, however long it takes', () =>
  hurried(async pass => {
    await preferences({ screenshots: 'changes' });
    for (const [n, wait] of [
      [1, 1000],
      [2, 4000]
    ]) {
      await db.saveSession(lesson('picture', n, own));
      env.sample = () => playing('picture', n, 5);
      await start('picture', n);
      const begun = encoding();
      await tick();
      const done = await begun,
        pausing = send('pause');
      await pass(wait);
      // A pause never waits for longer than three seconds.
      if (wait > 3000) await pausing;
      done();
      await pausing;
      await turns(100);
      assert.equal(stored('picture', n).frames.length, 1, `encoded for ${wait} ms`);
    }
    await preferences();
  }));

test('a screenshot or snip that ends after a pause never puts an older copy back', () =>
  hurried(async () => {
    let n = 2;
    for (const take of ['capture', 'snip']) {
      const id = 'picture-' + ++n,
        hand = await drafted('picture', n, 'Alpha'),
        begun = encoding();
      let taking;
      if (take === 'capture') taking = send('capture');
      else {
        assert.equal((await send('snip')).ok, true);
        const { token } = env.messages.findLast(m => m.type === 'SNIP');
        taking = send(
          'snipped',
          { token, rect: { x: 100, y: 100, width: 400, height: 300 } },
          { id: 'lectrail', tab: { id: 1 } }
        );
      }
      const done = await begun,
        pausing = send('pause');
      await pausing;
      assert.deepEqual(await hand(), { ok: true });
      done();
      await taking;
      await turns(100);
      const { frames, processedCueIds, result } = row('session:' + id);
      assert.deepEqual([frames.length, processedCueIds.length], [1, 2], take);
      assert.equal(result.sections[0].heading, 'Alpha');
    }
  }));

test('a picture encoded while the player moves on stays in its own lecture', async () => {
  for (const n of [7, 8]) await db.saveSession(lesson('picture', n, own));
  env.sample = () => playing('picture', 7, 5);
  await start('picture', 7);
  const begun = encoding(),
    taking = send('capture'),
    done = await begun;
  env.sample = () => playing('picture', 8, 1);
  await tick();
  assert.equal(row('engine-state').sessionId, 'picture-8');
  done();
  assert.deepEqual(await taking, { ok: true });
  await turns(100);
  assert.deepEqual(
    [7, 8].map(n => stored('picture', n).frames.length),
    [1, 0]
  );
  await send('pause');
});

test('a refused start leaves a finished lecture finished', async () => {
  const done = { ...own, left: true, generationPaused: true, lastSeconds: 599 };
  await db.saveSession(lesson('refused', 1, done));
  const as = () => [stored('refused', 1).left, stored('refused', 1).generationPaused];
  // The tab shows another lecture.
  env.sample = () => playing('refused', 2, 5);
  assert.match((await start('refused', 1)).error, /Connect the matching lesson/);
  assert.deepEqual(as(), [true, true]);
  // Chrome refuses the capture.
  env.sample = () => playing('refused', 1, 5);
  env.openCapture = () => Promise.reject(Error('Permission dismissed'));
  assert.match((await start('refused', 1)).error, /Permission dismissed/);
  env.openCapture = () => {};
  assert.deepEqual(as(), [true, true]);
  assert.equal(row('engine-state').running, false);
  // Started, it is being recorded again.
  assert.deepEqual(await start('refused', 1), { ok: true });
  await tick();
  assert.deepEqual(as(), [false, false]);
  await send('pause');
});

test('the page is asked for captions in the course’s own note language', async () => {
  await preferences({ language: 'English' });
  await db.saveSession(lesson('arabic', 1, own));
  env.sample = () => playing('arabic', 1, 5);
  env.messages.length = 0;
  await start('arabic', 1);
  await tick();
  const asked = env.messages.filter(m => m.type === 'SAMPLE' && m.captions);
  assert.ok(asked.length >= 2);
  assert.deepEqual([...new Set(asked.map(m => m.captions.language))], ['Arabic']);
  await send('pause');
});

test('playback going back to a lecture with an empty subject gives it the course’s', async () => {
  await db.saveSession(lesson('empty', 1, { subject: '', learningPath: '' }));
  await db.saveSession(lesson('empty', 2, own));
  env.sample = () => playing('empty', 2, 5);
  await start('empty', 2);
  env.sample = () => playing('empty', 1, 40);
  await tick();
  await until(() => row('engine-state').sessionId === 'empty-1');
  await until(() => stored('empty', 1).subject);
  assert.deepEqual(
    [stored('empty', 1).subject, stored('empty', 1).learningPath],
    ['Programming', 'Backend']
  );
  await send('pause');
});

test('a screenshot asked for as the next lecture opens goes to neither, and no caption is lost', async () => {
  await db.saveSession(lesson('next', 1, own));
  env.sample = () => playing('next', 1, 598);
  await start('next', 1);
  // The player moved on; the tick that follows it there hasn't run yet.
  env.sample = () => playing('next', 2, 1, speech(1));
  env.messages.length = 0;
  assert.match((await send('capture')).error, /Try again in a moment/);
  assert.match((await send('snip')).error, /Try again in a moment/);
  await tick();
  const id = await until(
    () => row('engine-state').sessionId !== 'next-1' && row('engine-state').sessionId
  );
  await turns(100);
  assert.deepEqual([stored('next', 1).frames.length, stored('next', 1).cues.length], [0, 0]);
  assert.equal(row('session:' + id).cues.length, 2);
  // Asked for again under a new recording, the page hands over the captions it gave already.
  const asked = env.messages.filter(m => m.type === 'SAMPLE' && m.captions);
  assert.notEqual(asked[0].captions.recording, asked.at(-1).captions.recording);
  await send('capture');
  assert.equal(row('session:' + id).frames.length, 1);
  await send('pause');
});

test('on a site that numbers its lessons with t, each lesson keeps its own captions', async () => {
  const at = t => 'https://numbers.test/watch?t=' + t,
    web = { platform: 'web', courseId: 'numbers.test' },
    shows = (t, seconds, duration, cues) => ({
      ...playing('numbers', t, seconds, cues),
      ...web,
      url: at(t),
      duration
    }),
    texts = id => row('session:' + id).cues.map(cue => cue.text),
    said = (seconds, words) => [{ start: seconds, end: seconds + 2, text: words }];
  await db.saveSession(
    lesson('numbers', 1, { ...own, ...web, url: at(1), identity: 'web:' + at(1), duration: 300 })
  );
  env.sample = () => shows(1, 200, 300, said(199, 'The first lesson speaks of locks.'));
  await start('numbers', 1);
  await tick();
  // A page that writes the moment into its address as it plays is still the same lesson.
  env.sample = () => shows(201, 201, 300, said(200, 'A lock is held by one thread.'));
  await tick();
  // The next lesson's address, before its video has loaded: nothing is taken yet.
  env.sample = () => shows(2, 0, null, said(1, 'Too early to tell.'));
  await tick();
  assert.equal(row('engine-state').sessionId, 'numbers-1');
  assert.equal(row('session:numbers-1').duration, 300);
  env.sample = () => shows(2, 3, 480, said(2, 'The second lesson speaks of queues.'));
  await tick();
  const id = await until(
    () => row('engine-state').sessionId !== 'numbers-1' && row('engine-state').sessionId
  );
  await turns(100);
  await tick();
  assert.deepEqual(texts('numbers-1'), [
    'The first lesson speaks of locks.',
    'A lock is held by one thread.'
  ]);
  assert.deepEqual(texts(id), ['The second lesson speaks of queues.']);
  assert.equal(row('session:' + id).identity, 'web:' + at(2));
  // Back to the first: its own lesson goes on.
  env.sample = () => shows(1, 202, 300, said(201, 'Then it is released.'));
  await tick();
  await until(() => row('engine-state').sessionId === 'numbers-1');
  await tick();
  await send('pause');
  assert.equal(texts('numbers-1').at(-1), 'Then it is released.');
  assert.equal(texts(id).length, 1);
});
test('an upload that ended has its own section looked at again, and sends no other', async () => {
  env.google = true;
  await preferences({ notebookUpload: true, noteMode: 'off' });
  await db.put(structureKey(COURSE.platform, COURSE.courseId), structure);
  for (const section of [1, 2, 3])
    for (const place of [1, 2]) await db.saveSession(lecture(section, place));
  const waiting = () =>
      jobs(job => job.kind === 'upload')
        .map(job => job.payload.section.number)
        .sort(),
    changed = ended =>
      send('course-index', { ...COURSE, ...(ended === undefined ? {} : { ended }) });
  // A change of the upload states alone starts no check.
  await changed();
  await turns(300);
  assert.deepEqual(waiting(), []);
  // Two uploads end while a check runs: each of their sections is looked at, the third is not.
  await Promise.all([changed('03'), changed('02'), changed('03')]);
  await until(() => waiting().length === 2);
  await turns(300);
  assert.deepEqual(waiting(), ['02', '03']);
  env.google = false;
  await preferences();
});

test('going back to a lecture while its note is saved: the note goes on being updated', async () => {
  await preferences({ autoSave: true });
  const vault = new Vault();
  let writing = null,
    hold = false;
  const open = Vault.prototype.getFileHandle;
  // The disk takes its time with one note.
  Vault.prototype.getFileHandle = async function (name, options) {
    const file = await open.call(this, name, options);
    if (!hold || !options?.create || !/Lecture 1/.test(name)) return file;
    hold = false;
    await new Promise(resolve => (writing = resolve));
    return file;
  };
  await db.put('vault', vault);
  await db.put('vault-id', 'vault');
  const saved = () =>
    until(() => (pump(), !jobs(j => j.id === 'save:back-1').length), 'the vault save');
  const note = () => vault.paths().filter(p => /Lecture 1.*\.md$/.test(p) && !p.includes('_'));
  const text = () => String(vault.files.get(note()[0]));

  const first = await drafted('back', 1, 'Alpha');
  await db.saveSession(lesson('back', 2, own));
  await first();
  await saved();
  assert.match(text(), /Alpha/);
  // Playback moves on; the last draft of lecture 1 is answered and its note is being saved.
  env.sample = () => playing('back', 1, 20, speech(12));
  await tick();
  env.sample = () => playing('back', 2, 1);
  await tick();
  await until(() => row('engine-state').sessionId === 'back-2');
  await (
    await answered(await until(() => drafts('back-1')[0]), 'Beta')
  )();
  hold = true;
  pump();
  await until(() => writing, 'the note being written');
  // The learner clicks back to it.
  env.sample = () => playing('back', 1, 21);
  await tick();
  writing();
  await until(() => row('engine-state').sessionId === 'back-1');
  await saved();
  await tick();
  env.sample = () => playing('back', 1, 40, speech(30));
  await tick();
  await send('generate', { sessionId: 'back-1' });
  await (
    await answered(await until(() => drafts('back-1')[0]), 'Gamma')
  )();
  await saved();
  assert.equal(note().length, 1, note().join(', '));
  for (const heading of ['Alpha', 'Beta', 'Gamma']) assert.match(text(), new RegExp(heading));
  await send('pause');
  Vault.prototype.getFileHandle = open;
});
