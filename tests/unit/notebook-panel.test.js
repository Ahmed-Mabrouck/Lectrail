/**
 * @file Course & export → Gemini Notebook (notebook-panel.js uploadPanelView): each
 * section with its lectures and their status, its state with a full sentence, its error, the
 * buttons it offers, the old sources to delete, the link, and what it says when upload is off,
 * Google isn't connected or the sign-in ended.
 */
import test, { before } from 'node:test';
import assert from 'node:assert/strict';
import { installFakeIdb } from '../support/fake-idb.mjs';
import { memoryStore } from '../support/notebook-fixture.mjs';
import { COURSE, KEY, lecture, structure } from '../support/upload-lectures.mjs';
import { settingsFrom, DEFAULTS } from '../../extension/shared/settings.js';
import { UPLOAD_TEXT, courseUploads, uploadJobId } from '../../extension/notebook/uploads.js';

let view, STATES, REASONS, ACTIONS, PANEL, header, banner, files, sectionOfLecture;
before(async () => {
  // The panel's module reads IndexedDB in the page; the view itself never does.
  installFakeIdb();
  ({
    uploadPanelView: view,
    UPLOAD_STATES: STATES,
    LECTURE_REASONS: REASONS,
    LECTURE_ACTIONS: ACTIONS,
    PANEL_TEXT: PANEL,
    notebookHeader: header,
    uploadBanner: banner,
    sectionFiles: files,
    sectionOfLecture
  } = await import('../../extension/ui/notebook-panel.js'));
});

const settings = (fields = {}) => settingsFrom({ ...DEFAULTS, notebookUpload: true, ...fields });
const connected = { connected: true };
async function stateOf({ sessions, record, jobs = [] }) {
  const store = memoryStore({ settings: settings(), sessions, structure });
  if (record) store.uploads.set(KEY, { id: KEY, ...COURSE, log: [], ...record });
  for (const job of jobs) store.jobsMap.set(job.id, job);
  return courseUploads(store, COURSE, { settings: settings() });
}
const job = (number, state, fields = {}) => ({
  id: uploadJobId(KEY, number),
  kind: 'upload',
  courseKey: KEY,
  payload: { section: { number } },
  state,
  ...fields
});
const section = (state, fields = {}) => ({
  number: '01',
  title: '01 Introduction',
  state,
  error: '',
  sources: [{ part: 1, hash: 'h', name: 'notebooks/nb1/sources/s1', state: 'active' }],
  old: [],
  ...fields
});

test('sections with notes, their lectures and status, before anything is uploaded', async () => {
  const sessions = [lecture(1, 1), lecture(1, 2, { left: false })];
  const v = view({ state: await stateOf({ sessions }), settings: settings(), google: connected });
  assert.equal(v.notice, '');
  assert.match(v.summary, /notebook “Node\.js: The Complete Guide” in Gemini Notebook/);
  assert.deepEqual(v.link, {
    href: 'https://notebook.google.com',
    title: 'Opens Gemini Notebook in a new tab.'
  });
  assert.equal(v.sections.length, 1);
  assert.equal(v.more, 2, 'sections without notes are counted, not listed');
  const [one] = v.sections;
  assert.equal(one.title, '01 Introduction');
  assert.equal(one.key, 'open');
  assert.equal(one.label, 'Not finished yet');
  assert.match(one.help, /^This section goes to Gemini Notebook when you start a lecture/);
  assert.deepEqual(
    one.lectures.map(l => [l.name, l.status]),
    [
      ['01 Lecture 1.1', 'Final'],
      ['02 Lecture 1.2', 'Draft']
    ]
  );
  assert.deepEqual(one.actions, {
    upload: true,
    update: false,
    pictures: false,
    again: false,
    retry: false
  });
  // The learner moved on: waiting for notes, then ready once they are final.
  const next = { ...lecture(2, 1), result: null, left: false };
  const waiting = view({
    state: await stateOf({ sessions: [...sessions, next] }),
    settings: settings(),
    google: connected
  });
  assert.equal(waiting.sections[0].label, 'Waiting for notes');
  const ready = view({
    state: await stateOf({ sessions: [lecture(1, 1), lecture(1, 2), next] }),
    settings: settings(),
    google: connected
  });
  assert.equal(ready.sections[0].label, 'Not uploaded');
  assert.equal(ready.sections[0].actions.upload, true);
});

test('each upload state has a short label, a full sentence, its error and its button', async () => {
  const sessions = [lecture(1, 1)];
  const cases = [
    [{ jobs: [job('01', 'queued')] }, 'Queued', {}],
    [
      { jobs: [job('01', 'running')], record: { sections: { '01': section('uploading') } } },
      'Uploading',
      {}
    ],
    [
      { jobs: [job('01', 'running')], record: { sections: { '01': section('processing') } } },
      'Processing',
      {}
    ],
    [
      { jobs: [job('01', 'queued')], record: { sections: { '01': section('processing') } } },
      'Processing',
      {}
    ],
    [
      { record: { sections: { '01': section('active', { uploadedAt: 1 }) } } },
      'Active',
      { again: true }
    ],
    [
      {
        jobs: [
          job('01', 'blocked', { error: 'Gemini Notebook accepts only personal Google accounts.' })
        ],
        record: { sections: { '01': section('failed') } }
      },
      'Failed',
      { retry: true }
    ],
    [
      { record: { sections: { '01': section('failed', { error: UPLOAD_TEXT.stopped }) } } },
      'Failed',
      { retry: true }
    ],
    [{ record: { sections: { '01': section('uploading') } } }, 'Stopped', { retry: true }],
    [
      { record: { sections: { '01': section('changed', { uploadedAt: 1 }) } } },
      'Changed since upload',
      { update: true }
    ]
  ];
  for (const [given, label, actions] of cases) {
    const v = view({
      state: await stateOf({ sessions, ...given }),
      settings: settings(),
      google: connected
    });
    const [x] = v.sections;
    assert.equal(x.label, label, JSON.stringify(given));
    const { help } = Object.values(STATES).find(s => s.label === label);
    assert.equal(x.help, actions.again ? `${help} ${PANEL.againHelp}` : help);
    assert.deepEqual(
      x.actions,
      { upload: false, update: false, pictures: false, again: false, retry: false, ...actions },
      label
    );
  }
  const failed = view({
    state: await stateOf({
      sessions,
      jobs: [
        job('01', 'blocked', { error: 'Gemini Notebook accepts only personal Google accounts.' })
      ],
      record: { sections: { '01': section('failed') } }
    }),
    settings: settings(),
    google: connected
  }).sections[0];
  assert.equal(failed.error, 'Gemini Notebook accepts only personal Google accounts.');
  // Uploaded and marked active, but the notes changed since: Changed since upload.
  const changed = view({
    state: await stateOf({
      sessions,
      record: { sections: { '01': section('active', { uploadedAt: 1 }) } }
    }),
    changed: { '01': true },
    settings: settings(),
    google: connected
  }).sections[0];
  assert.equal(changed.label, 'Changed since upload');
  assert.equal(changed.actions.update, true);
});

test('old sources are named for deleting by hand, and the notebook’s own link is used', async () => {
  const at = new Date(2026, 11, 10).getTime();
  const v = view({
    state: await stateOf({
      sessions: [lecture(1, 1)],
      record: {
        notebook: {
          name: 'notebooks/nb1',
          displayName: COURSE.course,
          url: 'https://notebook.google.com/notebook/nb1'
        },
        sections: {
          '01': section('active', {
            uploadedAt: 2,
            old: [
              {
                name: 'notebooks/nb1/sources/s0',
                displayName: '01 Introduction · Node.js: The Complete Guide',
                uploadedAt: at,
                reason: 'replaced'
              },
              { name: 'notebooks/nb1/sources/s9', displayName: 'x', reason: 'failed' }
            ]
          })
        }
      }
    }),
    settings: settings(),
    google: connected
  });
  assert.deepEqual(v.sections[0].old, [
    {
      name: '01 Introduction · Node.js: The Complete Guide',
      when: 'uploaded 10 Dec 2026',
      reason: 'replaced by a newer version'
    },
    { name: 'x', when: '', reason: 'Gemini Notebook could not process it' }
  ]);
  assert.equal(v.link.href, 'https://notebook.google.com/notebook/nb1');
  assert.match(v.link.title, /notebook “Node\.js: The Complete Guide”/);
});

test('upload off, Google not connected or the sign-in ended: it says why and offers no upload', async () => {
  const state = await stateOf({ sessions: [lecture(1, 1)], jobs: [job('01', 'queued')] });
  const off = view({ state, settings: settings({ notebookUpload: false }), google: connected });
  assert.equal(off.notice, '', 'copying and the files need no upload, so off is no warning');
  assert.equal(off.summary, '');
  assert.deepEqual(off.sections[0].actions, {
    upload: false,
    update: false,
    pictures: false,
    again: false,
    retry: false
  });
  const idle = view({
    state: await stateOf({ sessions: [lecture(1, 1)] }),
    settings: settings({ notebookUpload: false }),
    google: null
  }).sections[0];
  assert.equal(idle.label, 'Not uploaded');
  assert.equal(idle.help, PANEL.offSection, 'nothing says the section goes up by itself');
  const signedOut = view({ state, settings: settings(), google: { connected: false } });
  assert.equal(signedOut.notice, UPLOAD_TEXT.notConnected);
  const pause = { code: 'google-signin', message: UPLOAD_TEXT.paused };
  const paused = view({ state, settings: settings(), google: { renewable: true }, pause });
  assert.equal(paused.notice, UPLOAD_TEXT.paused);
  assert.equal(paused.sections[0].label, 'Paused');
  assert.equal(paused.sections[0].error, '', 'the notice says it once');
  // No lesson open: nothing to list.
  assert.deepEqual(view({ state: null, settings: settings(), google: connected }).sections, []);
});

/* ------------------- Why a section waits ------------------- */

// AI notes on, so a lecture's notes are a draft while evidence waits; lecture() has one caption.
const notesOn = () => settings({ noteMode: 'realtime' });
const drafted = (section, place, fields = {}) =>
  lecture(section, place, { processedCueIds: ['c1'], ...fields });
const next = () => ({ ...lecture(2, 1), result: null, cues: [], left: false });
async function onState({ sessions, record, jobs = [] }) {
  const store = memoryStore({ settings: notesOn(), sessions, structure });
  if (record) store.uploads.set(KEY, { id: KEY, ...COURSE, log: [], ...record });
  for (const job of jobs) store.jobsMap.set(job.id, job);
  return courseUploads(store, COURSE, { settings: notesOn() });
}
const task = (state, fields = {}) => ({
  id: 'task-1',
  kind: 'generate',
  sessionId: 'lec-1-2',
  payload: {},
  state,
  ...fields
});
const first = async given => {
  const state = await onState(given),
    v = view({ state, settings: notesOn(), google: connected });
  return { state, v, x: v.sections[0], row: v.sections[0].lectures[1] };
};

test('a waiting section names each lecture holding it back, why, and what to do', async () => {
  // Still being recorded: the section waits for it, by name.
  const recording = await first({
    sessions: [drafted(1, 1), drafted(1, 2, { left: false }), next()]
  });
  assert.equal(recording.x.key, 'waiting');
  assert.deepEqual(recording.x.holding, ['02 Lecture 1.2']);
  assert.equal(recording.row.reason, 'recording');
  assert.equal(recording.row.label, 'Not left yet');
  assert.equal(recording.row.why, REASONS.recording.help);
  assert.equal(recording.row.action, '');
  assert.equal(recording.x.actions.upload, true, 'Upload now stays available');
  assert.equal(
    header(recording.v, sectionOfLecture(recording.state, { id: 'lec-1-2' })).text,
    'Gemini Notebook: 01 Introduction · Waiting for 02 Lecture 1.2'
  );
  // Notes being written; a task waiting with a reason says it.
  const writing = await first({
    sessions: [drafted(1, 1), drafted(1, 2), next()],
    jobs: [task('queued', { error: 'AI is paused for Claude until the budget resets.' })]
  });
  assert.equal(writing.x.key, 'waiting');
  assert.equal(writing.row.reason, 'writing');
  assert.equal(
    writing.row.why,
    `${REASONS.writing.help} Waiting: AI is paused for Claude until the budget resets.`
  );
  // Settled: the section is finished, and each draft lecture says what can be done in place.
  const cases = [
    [task('blocked', { kind: 'rewrite' }), 'attention', 'retry', 'Retry'],
    [task('review'), 'review', 'review', 'Review in Activity'],
    [null, 'undrafted', 'generate', 'Update notes now']
  ];
  for (const [job, reason, action, button] of cases) {
    const settled = await first({
      sessions: [drafted(1, 1), lecture(1, 2), next()],
      jobs: job ? [job] : []
    });
    assert.equal(settled.x.key, 'ready', reason);
    assert.deepEqual(settled.x.holding, []);
    assert.equal(settled.row.status, 'Draft');
    assert.equal(settled.row.reason, reason);
    assert.equal(settled.row.why, REASONS[reason].help);
    assert.equal(settled.row.action, action);
    assert.equal(ACTIONS[action].label, button);
    assert.match(ACTIONS[action].help, /\.$/, 'a full sentence for the button');
  }
  // Final notes say nothing more.
  const final = await first({ sessions: [drafted(1, 1), drafted(1, 2), next()] });
  assert.deepEqual(
    final.v.sections[0].lectures.map(l => [l.status, l.reason, l.why, l.action]),
    [
      ['Final', 'final', '', ''],
      ['Final', 'final', '', '']
    ]
  );
});

test('an upload shows its steps in its row, and an Active section opens its notebook', async () => {
  const sessions = [lecture(1, 1)],
    steps = x => x.steps.map(s => `${s.label}${s.current ? '*' : s.done ? '+' : ''}`).join(' ');
  const at = async given =>
    view({ state: await stateOf({ sessions, ...given }), settings: settings(), google: connected })
      .sections[0];
  assert.equal(
    steps(await at({ jobs: [job('01', 'queued')] })),
    'Queued* Uploading Processing Active'
  );
  assert.equal(
    steps(
      await at({
        jobs: [job('01', 'running')],
        record: { sections: { '01': section('uploading') } }
      })
    ),
    'Queued+ Uploading* Processing Active'
  );
  assert.equal(
    steps(
      await at({
        jobs: [job('01', 'running')],
        record: { sections: { '01': section('processing') } }
      })
    ),
    'Queued+ Uploading+ Processing* Active'
  );
  const notebook = {
    name: 'notebooks/nb1',
    displayName: COURSE.course,
    url: 'https://notebook.google.com/notebook/nb1'
  };
  const active = await at({
    record: { notebook, sections: { '01': section('active', { uploadedAt: 1 }) } }
  });
  assert.deepEqual(active.steps, []);
  assert.deepEqual(active.notebook, {
    href: 'https://notebook.google.com/notebook/nb1',
    title: 'Opens the notebook “Node.js: The Complete Guide” in Gemini Notebook in a new tab.'
  });
  assert.equal(PANEL.open, 'Open in Gemini Notebook');
  assert.equal((await at({})).notebook, null, 'only an Active section links to it');
  assert.match(PANEL.upload, /^Merges this section’s lecture notes into one source/);
});

test('the Notes header names the open lecture’s section and its state', async () => {
  const state = await stateOf({
      sessions: [lecture(1, 1)],
      record: { sections: { '01': section('active', { uploadedAt: 1 }) } }
    }),
    open = sectionOfLecture(state, { id: 'lec-1-1' });
  assert.equal(open.number, '01');
  assert.equal(
    sectionOfLecture(state, { id: 'unknown', sectionNumber: 1, module: 'Introduction' }).number,
    '01',
    'found by its section number too'
  );
  const active = header(view({ state, settings: settings(), google: connected }), open);
  assert.equal(active.text, 'Gemini Notebook: 01 Introduction · Active');
  assert.equal(active.key, 'active');
  assert.match(active.help, /^This section is in the course’s notebook.*Course & export/);
  const off = header(
    view({ state, settings: settings({ notebookUpload: false }), google: connected }),
    open
  );
  assert.equal(off.text, 'Gemini Notebook: 01 Introduction · Upload off');
  assert.ok(off.help.startsWith(UPLOAD_TEXT.off));
  assert.equal(
    header(view({ state, settings: settings(), google: { connected: false } }), open).text,
    'Gemini Notebook: 01 Introduction · Not connected'
  );
  const pause = { code: 'google-signin', message: UPLOAD_TEXT.paused },
    none = { number: '02', title: '02 Middleware' };
  assert.equal(
    header(view({ state, settings: settings(), google: {}, pause }), none).text,
    'Gemini Notebook: 02 Middleware · Paused'
  );
  // A section with no notes yet, upload on: nothing to say. No lecture open: no line.
  assert.equal(header(view({ state, settings: settings(), google: connected }), none), null);
  assert.equal(header(view({ state, settings: settings(), google: connected }), null), null);
});

/* ---------------- No setup first, and one update per batch ---------------- */

test('a batched automatic update says it waits and offers Upload update, until its time comes', async () => {
  const at = 1_000_000,
    waiting = job('01', 'queued', {
      nextAt: at + 60_000,
      payload: { section: { number: '01' }, batch: { since: at, changedAt: at } }
    }),
    state = await stateOf({
      sessions: [lecture(1, 1)],
      jobs: [waiting],
      record: { sections: { '01': section('queued', { uploadedAt: 1 }) } }
    }),
    shown = fields =>
      view({ state, settings: settings(), google: connected, now: at, ...fields }).sections[0];
  assert.equal(shown().label, 'Update waiting');
  assert.match(shown().help, /30 minutes, or when you start a lecture in another section/);
  assert.deepEqual(shown().actions, {
    upload: false,
    update: true,
    pictures: false,
    again: false,
    retry: false
  });
  assert.deepEqual(shown().steps, []);
  assert.equal(shown({ now: at + 60_000 }).label, 'Queued');
  assert.equal(shown({ pause: { message: UPLOAD_TEXT.paused } }).label, 'Paused');
  assert.equal(shown({ settings: settings({ notebookUpload: false }) }).actions.update, false);
});

test('a section’s _notebook files: in its latest saved lecture’s course folder, one per part', () => {
  const saved = (id, savedRoot, updated, savedVaultId = 'v1') => ({
      lecture: { id, savedRoot, savedPath: `${savedRoot}/x/${id}.md`, savedVaultId, updated }
    }),
    x = {
      number: '04',
      title: '04 Middleware',
      name: 'Middleware',
      entries: [
        saved('a', 'Courses/Unsorted/Node', '2026-12-01'),
        saved('b', 'Courses/Web/Node', '2026-12-02'),
        saved('c', 'Courses/Other/Node', '2026-12-03', 'v2'),
        {}
      ]
    };
  assert.deepEqual(files(x, 'v1'), ['Courses/Web/Node/_notebook/04 Middleware.md']);
  assert.deepEqual(files(x, 'v1', 2), [
    'Courses/Web/Node/_notebook/04 Middleware.md',
    'Courses/Web/Node/_notebook/04 Middleware (part 2).md'
  ]);
  assert.deepEqual(files(x, 'v3'), [], 'nothing saved in this vault');
  assert.deepEqual(files({ entries: [{ lecture: { savedRoot: 'C' } }] }, undefined), []);
});

test('an uploaded section whose screenshots are not there says so and offers to send them', async () => {
  const sessions = [lecture(1, 1)],
    on = settings(),
    record = { sections: { '01': section('active', { uploadedAt: 1 }) } },
    state = await stateOf({ sessions, record }),
    first = options => view({ state, settings: on, google: connected, ...options }).sections[0];
  const missing = first({ pictures: { '01': 3 } });
  assert.equal(missing.key, 'active');
  assert.equal(missing.pictures, 'It is there as text. Its notes also show 3 screenshots.');
  assert.deepEqual([missing.actions.pictures, missing.actions.again], [true, false]);
  const one = first({ pictures: { '01': 1 } }).pictures;
  assert.equal(one, 'It is there as text. Its notes also show a screenshot.');
  // All there, changed since (Upload update sends it all), or Google not connected.
  for (const options of [
    { pictures: { '01': 0 } },
    { pictures: { '01': 2 }, changed: { '01': 1 } }
  ]) {
    const x = first(options);
    assert.deepEqual([x.pictures, x.actions.pictures], ['', false]);
  }
  const { actions, help } = first({ google: { connected: false } });
  assert.deepEqual([actions.pictures, actions.again], [false, false]);
  assert.doesNotMatch(help, /Upload again/);
  // The summary says what a section goes up as.
  assert.match(
    view({ state, settings: on, google: connected }).summary,
    /as one source, with its notes and the screenshots they show/
  );
  const off = settings({ notebookPictures: false });
  assert.match(
    view({ state, settings: off, google: connected }).summary,
    /as one source\. Nothing/
  );
});

test('a failed section says why and offers Retry, with its task, without one, or without a notebook', async () => {
  const sessions = [lecture(1, 1)],
    blocked = job('01', 'blocked', {
      error: 'Why.',
      payload: { section: { number: '01' }, sources: [{ part: 1, hash: 'h' }] }
    });
  for (const [entry, jobs, error] of [
    [section('failed', { uploadedAt: 1 }), [blocked], 'Why.'],
    [section('failed', { uploadedAt: 1 }), [], ''],
    [section('failed', { uploadedAt: null, sources: [], pictures: [] }), [], '']
  ]) {
    const state = await stateOf({ sessions, record: { sections: { '01': entry } }, jobs }),
      [shown] = view({
        state,
        settings: settings(),
        google: connected
      }).sections;
    assert.deepEqual([shown.key, shown.error || '', shown.actions.retry], ['failed', error, true]);
    assert.match(shown.help, /did not reach Gemini Notebook/);
  }
});

test('a failed upload shows on Notes with its reason, whichever section of the course it is', async () => {
  const sessions = [lecture(1, 1), lecture(2, 1), lecture(3, 1)],
    failed = section('failed', { uploadedAt: null, sources: [], error: 'Google refused it.' }),
    shown = async (sections, options = {}) =>
      banner(
        view({
          state: await stateOf({ sessions, record: { sections } }),
          settings: settings(),
          google: connected,
          ...options
        })
      );
  assert.deepEqual(await shown({ '01': failed }), {
    number: '01',
    section: '01 Introduction',
    title: '01 Introduction is not in Gemini Notebook.',
    text: 'Google refused it.',
    retry: true
  });
  assert.equal(
    (await shown({ '01': failed, '02': failed, '03': failed })).text,
    'Google refused it. 2 more sections of this course aren’t there either.'
  );
  // Without a connection Retry can do nothing yet: it says what to do first.
  const signedOut = await shown({ '01': failed }, { google: { connected: false } });
  assert.equal(signedOut.retry, false);
  assert.equal(signedOut.text, `Google refused it. ${UPLOAD_TEXT.notConnected}`);
  // An upload that ended without a word, as when Chrome closed on it.
  assert.equal((await shown({ '01': section('uploading') })).retry, true);
  // Sent, canceled by the learner, or upload turned off: nothing to say.
  for (const [entry, options] of [
    [section('active', { uploadedAt: 1 })],
    [{ ...failed, error: UPLOAD_TEXT.stopped }],
    [failed, { settings: settings({ notebookUpload: false }) }]
  ])
    assert.equal(await shown({ '01': entry }, options), null);
});
