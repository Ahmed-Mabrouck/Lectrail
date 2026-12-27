/**
 * @file Copy diagnostics (extension/ui/diagnostics.js): secrets, names and texts planted everywhere
 * the report looks never come out, and errors still say what happened.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { extensionFiles, readExtension } from '../../scripts/extension-files.mjs';
import { DEFAULTS, settingsFrom } from '../../extension/shared/settings.js';
import {
  describeText,
  diagnosticsReport,
  sentenceBook,
  sentencesIn
} from '../../extension/ui/diagnostics.js';

const sources = extensionFiles('.js').map(readExtension),
  sentences = sources.flatMap(sentencesIn),
  book = sentenceBook(sentences);
const say = text => describeText(text, book);

// Made-up, never real: what must not come out.
const PLANTED = {
  claudeKey: 'sk-ant-' + 'api03-PLANTEDclaudekey0000000000AA',
  openaiKey: 'sk-' + 'proj-PLANTEDopenaikey1111111111BB',
  token: 'ya' + '29.PLANTEDgoogletoken22222222CC',
  clientId: '123456789012-plantedclient.apps.googleusercontent.com',
  course: 'Zebra Cryptography Masterclass',
  courseId: 'zebra-cryptography-masterclass',
  lesson: 'Quokka Exchange Protocol',
  lessonId: 'quokka-lecture-77',
  section: 'Narwhal Basics',
  subject: 'Wombat Studies',
  path: 'Platypus Path',
  tag: 'axolotl-tag',
  vault: 'Capybara Vault',
  root: 'Pangolin Root',
  caption: 'The okapi handshake begins with a nonce.',
  note: 'Remember the ocelot rule before the exam.',
  personal: 'I should ask Marguerite about this.',
  policy: 'Always keep the tapir diagrams.',
  email: 'marguerite@example.org',
  address: 'https://www.udemy.com/course/zebra-cryptography-masterclass/learn/lecture/77',
  model: 'ft:gpt-6:marguerite-org:meerkat'
};
const secrets = Object.values(PLANTED);
const all = secrets.join(' ');

function planted() {
  const settings = structuredClone(DEFAULTS);
  Object.assign(settings, {
    root: PLANTED.root,
    language: PLANTED.note,
    screenshotPolicy: PLANTED.policy,
    extraInstructions: PLANTED.personal,
    folderPattern: PLANTED.course,
    sectionPattern: PLANTED.section,
    notePattern: PLANTED.lesson,
    googleClientId: PLANTED.clientId,
    provider: PLANTED.claudeKey,
    detail: PLANTED.note,
    noteMode: 'realtime',
    platforms: ['udemy', PLANTED.address],
    noteInterval: PLANTED.note,
    unknownField: PLANTED.claudeKey
  });
  settings.models.openai.draft = PLANTED.model;
  settings.models.claude.draft = PLANTED.claudeKey;
  settings.budgets.claude.credit = 987654;
  settings.prices[PLANTED.model] = { input: 1 };
  const session = {
    id: PLANTED.lessonId,
    platform: 'udemy',
    course: PLANTED.course,
    courseId: PLANTED.courseId,
    lesson: PLANTED.lesson,
    lessonId: PLANTED.lessonId,
    module: PLANTED.section,
    subject: PLANTED.subject,
    url: PLANTED.address,
    noteMode: PLANTED.note,
    personalNotes: PLANTED.personal,
    sectionNumber: 3,
    lectureInSection: 4,
    playedRanges: [[0, 60]],
    transcription: { trigger: PLANTED.note, at: PLANTED.token, seconds: 4 },
    cues: [
      { id: 'c1', start: 1, end: 20, text: PLANTED.caption, source: 'player captions' },
      { id: 'c2', start: 20, end: 30, text: PLANTED.caption, source: PLANTED.course }
    ],
    processedCueIds: ['c1', 'c2'],
    frames: [{ id: 'f1', seconds: 5, reason: PLANTED.note }],
    events: [PLANTED.note],
    result: {
      sessionId: PLANTED.lessonId,
      summary: PLANTED.note,
      sections: [{ id: 's1', seconds: 1, heading: PLANTED.note, body: '- ' + PLANTED.note }],
      screenshots: [{ id: 'f1', caption: PLANTED.note, sectionId: 's1' }],
      questions: [PLANTED.note],
      uncertainties: [PLANTED.note],
      terms: [{ term: PLANTED.note, definition: PLANTED.note }]
    }
  };
  const errors = [
    `Unknown path field: ${PLANTED.lessonId}`,
    `Could not copy the capture report: ${all}`,
    `Unexpected token 'R', "${PLANTED.note}" is not valid JSON`,
    `invalid x-api-key: ${PLANTED.claudeKey}`,
    `Redrafted “${PLANTED.lesson}” in ${PLANTED.course}. ${PLANTED.note}`,
    all,
    ...secrets
  ];
  return {
    book,
    now: Date.parse('2026-12-22T12:00:00Z'),
    version: '0.8.0',
    browser: { name: PLANTED.note, version: PLANTED.token, system: 'macOS', language: 'ar-EG' },
    view: { language: 'ar', docked: true, width: 360, height: 900, scale: 2 },
    settings,
    keys: { claude: true, openai: PLANTED.openaiKey },
    vault: PLANTED.vault,
    lessons: [
      { ...session, result: true, personal: true, tags: [PLANTED.tag], learningPath: PLANTED.path },
      { id: 'x', platform: PLANTED.course, deletedAt: '2026-12-01T00:00:00Z' }
    ],
    jobs: errors.map((error, i) => ({
      id: PLANTED.lessonId + i,
      kind: i % 2 ? 'generate' : PLANTED.course,
      state: i % 3 ? 'blocked' : PLANTED.note,
      attempts: 2,
      sessionId: PLANTED.lessonId,
      created: Date.parse('2026-12-22T11:00:00Z') + i,
      payload: { input: PLANTED.caption, vaultName: PLANTED.vault },
      error
    })),
    uploads: [
      {
        id: PLANTED.courseId,
        course: PLANTED.course,
        notebook: { name: PLANTED.token, displayName: PLANTED.course },
        sections: {
          [PLANTED.section]: { title: PLANTED.section, state: 'failed', error: all },
          '04': { title: PLANTED.section, state: PLANTED.token }
        },
        log: [{ displayName: PLANTED.course, result: all }]
      }
    ],
    ledger: [
      { provider: 'claude', model: PLANTED.model, course: PLANTED.course, step: PLANTED.note },
      { provider: PLANTED.openaiKey, lectureId: PLANTED.lessonId, step: 'draft', cost: 0.01 }
    ],
    usage: { '2026-12-21': { failures: 3 }, [PLANTED.note]: { failures: PLANTED.token } },
    storage: { usage: 5e6, quota: 1e10, persistent: true },
    engine: {
      running: true,
      error: true,
      updated: Date.parse('2026-12-22T11:59:00Z'),
      sessionId: PLANTED.lessonId,
      message: `Recording ${all}`
    },
    pauses: {
      claude: { code: PLANTED.token, message: all },
      [PLANTED.openaiKey]: { message: all }
    },
    lastBackup: { date: '2026-12-12T12:00:00.000Z' },
    shownErrors: errors.map(text => ({ at: 1, text, place: PLANTED.address })),
    lecture: { session, outlineCount: 5, structure: { sections: [{ title: PLANTED.section }] } }
  };
}

test('no key, token, address, name or text comes out, wherever it was planted', () => {
  const text = JSON.stringify(diagnosticsReport(planted()));
  for (const [name, secret] of Object.entries(PLANTED)) {
    assert.ok(!text.includes(secret), `${name} came out`);
    // Nor a word of it that only the planted text has.
    for (const word of secret.match(/[A-Za-z]{6,}/g) || [])
      if (
        /zebra|quokka|narwhal|wombat|platypus|axolotl|capybara|pangolin|okapi|ocelot|marguerite|tapir|planted|meerkat|cryptography/i.test(
          word
        )
      )
        assert.ok(!text.toLowerCase().includes(word.toLowerCase()), `${word} came out`);
  }
  assert.doesNotMatch(text, /987654/, 'the credit you entered');
  assert.doesNotMatch(text, /sk-|ya29|https?:|@|googleusercontent/);
});

test('what helps with a bug is there', () => {
  const report = diagnosticsReport(planted());
  assert.equal(report.version, '0.8.0');
  assert.deepEqual(report.browser, {
    name: 'other',
    version: '',
    system: 'macOS',
    language: 'ar-EG'
  });
  assert.equal(report.window.docked, true);
  assert.deepEqual(report.keySaved, { claude: true, openai: false });
  assert.equal(report.settings.noteMode, 'realtime');
  assert.equal(report.settings.provider, 'other');
  assert.equal(report.settings.models.openai.draft, 'other');
  assert.equal(report.settings.models.claude.cleanup, DEFAULTS.models.claude.cleanup);
  assert.deepEqual(report.settings.budgets, { claude: { set: true }, openai: { set: false } });
  assert.ok(report.settings.changedFromDefault.includes('extraInstructions'));
  assert.deepEqual(report.library, {
    lessons: 1,
    courses: 1,
    withNotes: 1,
    withPersonalNotes: 1,
    inTrash: 1,
    byPlatform: { udemy: 1 },
    daysSinceBackup: 10
  });
  assert.equal(report.tasks.total, planted().jobs.length);
  assert.deepEqual(report.requests.failedByDay, { '2026-12-21': 3 });
  assert.equal(report.lecture.captions.cueCount, 2);
  assert.deepEqual(report.lecture.captions.sources, { 'player captions': 1, other: 1 });
  assert.equal(report.lecture.numbers.sectionNumber, 3);
  assert.equal(report.lecture.notes.sections, 1);
  assert.equal(report.lecture.titles, undefined);
  assert.ok(report.errors.length > 0 && report.errors.length <= 20);
  assert.ok(report.errors.some(e => e.text === 'Unknown path field: {field}'));
});

test('an error that came back is said once, with how many times', () => {
  const now = Date.parse('2026-12-22T12:00:00Z'),
    error = 'Unknown path field: a',
    job = (minutes, kind = 'save') => ({ kind, created: now - minutes * 60000, error }),
    { errors } = diagnosticsReport({ book, now, jobs: [job(9), job(3), job(5, 'generate')] });
  assert.deepEqual(errors, [
    { from: 'task', kind: 'save', minutesAgo: 3, text: 'Unknown path field: {field}', times: 2 },
    { from: 'task', kind: 'generate', minutesAgo: 5, text: 'Unknown path field: {field}', times: 1 }
  ]);
});

test('a fresh install has a report too', () => {
  const report = diagnosticsReport({ settings: settingsFrom(undefined) });
  assert.equal(report.library.lessons, 0);
  assert.equal(report.lecture, null);
  assert.equal(report.recorder, null);
  assert.deepEqual(report.settings.changedFromDefault, []);
  // Every default is one of the known choices: none reads "other".
  assert.doesNotMatch(JSON.stringify(report.settings), /other/);
});

test('an error keeps Lectrail’s own sentence and loses its values', () => {
  assert.equal(say('Unknown path field: frame-12'), 'Unknown path field: {field}');
  assert.equal(
    say('Redrafting “Loops”: call 3, up to 12:40 of the lecture.'),
    'Redrafting “{lesson}”: call 3, up to {time} of the lecture.'
  );
  // An error inside another is described the same way, and one it doesn't know is only counted.
  assert.equal(
    say('Could not copy the capture report: Failed to fetch'),
    'Could not copy the capture report: “Failed to fetch”'
  );
  assert.equal(
    say('Could not copy the capture report: my lecture'),
    'Could not copy the capture report: “[other text, 10 characters]”'
  );
  assert.equal(say('Something a server made up'), '[other text, 26 characters]');
  assert.equal(say(''), '');
  // Two of its sentences put together, and one with a stranger beside it.
  assert.equal(
    say('Vault reconnected. New notes will be saved to Obsidian.'),
    'Vault reconnected. New notes will be saved to Obsidian.'
  );
  assert.equal(
    say('Vault reconnected. My course is great.'),
    'Vault reconnected. [other text, 19 characters]'
  );
  assert.equal(
    say('x.query is not a function New notes will be saved to Obsidian.'),
    'x.query is not a function New notes will be saved to Obsidian.'
  );
});

test('Chrome’s own errors keep the name in the code, and no more', () => {
  for (const text of [
    'figure.append is not a function',
    "Cannot read properties of undefined (reading 'frames')",
    'Uncaught TypeError: x.y is not iterable',
    'Failed to fetch'
  ])
    assert.equal(say(text), text);
  assert.equal(
    say("Failed to execute 'put' on 'IDBObjectStore': My note could not be cloned"),
    "Failed to execute 'put' on 'IDBObjectStore'"
  );
  assert.match(say('Unexpected token \'M\', "My note" is not valid JSON'), /^\[other text/);
});

test('an Arabic error is told in English', () => {
  const arabic = sentenceBook(['Could not copy the capture report: {message}'], text => [
    text,
    'تعذّر نسخ تقرير الالتقاط: {message}'
  ]);
  assert.equal(
    describeText('تعذّر نسخ تقرير الالتقاط: \u2068Failed to fetch\u2069', arabic),
    'Could not copy the capture report: “Failed to fetch”'
  );
});
