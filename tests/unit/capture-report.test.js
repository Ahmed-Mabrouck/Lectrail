/**
 * @file The capture report (capture-report.js): what Copy capture report holds for a lecture or a
 * course, and that it leaves out text, images and keys.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  captureReport,
  captionCoverage,
  courseCaptureReport
} from '../../extension/capture/capture-report.js';

const PHRASE = 'zebra-quartz distinctive spoken phrase';
const session = {
  id: 's1',
  lessonId: 'lec-1',
  platform: 'udemy',
  courseId: 'c9',
  course: 'Course',
  module: 'Basics',
  lesson: 'Intro',
  url: 'https://example.test/course/c9/lecture/1',
  sectionNumber: 1,
  lectureNumber: 1,
  lectureInSection: 1,
  cues: [
    { id: 'a', start: 4.25, end: 6, text: PHRASE, source: 'player captions' },
    { id: 'b', start: 6, end: 9, text: 'more', source: 'player captions' }
  ],
  frames: [
    { id: 'f1', dataUrl: 'data:image/png;base64,AAAA' },
    { id: 'f2', excluded: true },
    { id: 'f3' },
    { id: 'f4' }
  ],
  processedFrameIds: ['f1', 'f3'],
  unusedFrameIds: ['f3'],
  result: { sections: [{ evidenceIds: ['a'], body: PHRASE }], screenshots: [{ id: 'f1' }] }
};
const rows = [
  {
    lectureId: 'lec-1',
    step: 'live',
    images: 4,
    input: 100,
    output: 20,
    cacheRead: 50,
    cost: 0.01
  },
  { lectureId: 'lec-1', step: 'interval', input: 200, output: 30, cacheRead: 0, cost: 0.02 },
  { lectureId: 'lec-1', step: 'transcription', cost: 0.003 },
  { lectureId: 'other', step: 'live', images: 8, input: 999, cost: 5 }
];

test('captureReport summarises one lecture and leaves out text, images and keys', () => {
  const r = captureReport({
    session,
    settings: { audio: true, apiKey: 'sk-ant-secret' },
    ledgerRows: rows,
    outlineCount: 12,
    version: '0.5.0',
    now: Date.UTC(2026, 0, 2)
  });
  assert.equal(r.platform, 'udemy');
  assert.equal(r.outlineCount, 12);
  assert.deepEqual(r.captions, {
    cueCount: 2,
    sources: { 'player captions': 2 },
    firstCueSeconds: 4.3,
    playedCoverage: {
      playedSeconds: null,
      coveredSeconds: null,
      percent: null,
      gapCount: 0,
      gaps: []
    }
  });
  assert.deepEqual(r.frames, { captured: 4, excluded: 1, sentToAi: 2, inNote: 1, unused: 1 });
  assert.equal(r.drm, 'unknown');
  assert.deepEqual(r.transcription, {
    audioOn: true,
    ran: true,
    calls: 1,
    started: null,
    startedAt: null,
    startedAtSeconds: null,
    fromSeconds: null,
    starts: 0,
    stoppedByCaptionsAtSeconds: null
  });
  assert.deepEqual(r.ai, {
    calls: 2,
    imagesPerCallMax: 4,
    imagesPerCallMean: 2,
    inputTokens: 300,
    outputTokens: 50,
    cachedTokens: 50,
    costUsd: 0.033
  });
  assert.equal(r.titles.lectureProvisional, false);
  assert.equal(r.version, '0.5.0');
  const json = JSON.stringify(r);
  assert.ok(!json.includes(PHRASE));
  assert.ok(!json.includes('data:image'));
  assert.ok(
    !/sk-|secret|apikey|api_key|token(?!s)/i.test(json.replace(/(input|output|cached)Tokens/g, ''))
  );
});

test('captureReport gives the DRM state the engine recorded on the lesson', () => {
  const drm = extra => captureReport({ session: { ...session, ...extra } }).drm;
  assert.equal(drm({}), 'unknown', 'never sampled');
  assert.equal(drm({ playerProtected: false }), 'none');
  assert.equal(drm({ playerProtected: true }), 'protected');
  assert.equal(drm({ playerProtected: true, screenshotsBlocked: { since: 5 } }), 'blocked');
  assert.equal(
    drm({ playerProtected: true, screenshotsBlocked: { since: 5, until: 65 } }),
    'blocked',
    'blocked for part of the lesson'
  );
});

test('captureReport says what started the transcription fallback, and when', () => {
  const transcription = captureReport({
    session: {
      ...session,
      transcription: {
        trigger: 'button',
        at: '2026-12-02T10:15:30.000Z',
        seconds: 95.2,
        from: 64.8,
        starts: 2,
        stoppedAt: 180.5
      }
    },
    settings: { audio: false },
    ledgerRows: rows
  }).transcription;
  assert.deepEqual(transcription, {
    audioOn: false,
    ran: true,
    calls: 1,
    started: 'button',
    startedAt: '2026-12-02T10:15:30.000Z',
    startedAtSeconds: 95.2,
    fromSeconds: 64.8,
    starts: 2,
    stoppedByCaptionsAtSeconds: 180.5
  });
});

test('captureReport flags a provisional title and needs a lesson', () => {
  assert.equal(
    captureReport({ session: { ...session, pendingTitle: { lesson: 'x' } } }).titles
      .lectureProvisional,
    true
  );
  assert.throws(() => captureReport({}));
});

// A lesson with notes: three sections (one with an embedded heading and one without a time), two
// own screenshots, cues the notes skipped, carried and left uncovered.
const SECRET_NOTE = 'quokka-nebula private note text';
const cue = (id, start, end) => ({ id, start, end, text: `cue ${id}`, source: 'player captions' });
const noted = {
  ...session,
  duration: 100,
  noteMode: 'interval',
  cleanupFor: 'mark',
  playedRanges: [
    [0, 40],
    [60, 100]
  ],
  cues: [cue('a', 0, 10), cue('b', 10, 20), cue('c', 20, 30), cue('d', 30, 38), cue('e', 70, 90)],
  frames: [
    { id: 'f1', seconds: 5 },
    { id: 'f2', seconds: 25, reason: 'Manual capture' },
    { id: 'f3', seconds: 75, reason: 'Region snip' },
    { id: 'f4', seconds: 80 }
  ],
  processedFrameIds: ['f1', 'f4'],
  unusedFrameIds: ['f4'],
  processedCueIds: ['a', 'b', 'c', 'd', 'e'],
  skippedCueIds: ['b'],
  carriedCueIds: ['c'],
  uncoveredCueIds: ['d'],
  repeatsDropped: 3,
  result: {
    summary: 'x',
    sections: [
      {
        id: 's1',
        seconds: 0,
        heading: 'One',
        body: `- a\n- b ${SECRET_NOTE}\n  - nested\n- c`,
        evidenceIds: ['a']
      },
      {
        id: 's2',
        seconds: 20,
        heading: 'Two',
        body: 'para\n\n## Stray heading\n\n- d\n```\n# comment\n```',
        evidenceIds: ['c']
      },
      { id: 's3', seconds: NaN, heading: 'Three', body: '- only', evidenceIds: ['e'] }
    ],
    screenshots: [{ id: 'f1', caption: 'c', sectionId: 's1' }],
    questions: ['q1', 'q2'],
    uncertainties: ['u1'],
    terms: [{ term: 'T', definition: 'D' }]
  }
};
const noteRows = [
  { lectureId: 'lec-1', step: 'draft', input: 10, output: 2, cacheRead: 5, cost: 0.1 },
  { lectureId: 'lec-1', step: 'draft', input: 10, output: 2, cacheRead: 5, cost: 0.1 },
  { lectureId: 'lec-1', step: 'interval', input: 7, output: 1, cost: 0.05 },
  { lectureId: 'lec-1', step: 'cleanup', input: 100, output: 20, cacheRead: 1, cost: 0.2 },
  { lectureId: 'lec-1', step: 'transcription', cost: 0.01 },
  { lectureId: 'lec-1', step: 'escalation', input: 3, cost: 0.02 }
];

test('captureReport has a notes block with the shape, coverage and cost of the notes', () => {
  const { notes } = captureReport({
    session: noted,
    settings: { cleanupPass: true },
    ledgerRows: noteRows
  });
  assert.equal(notes.mode, 'interval');
  assert.deepEqual(notes.cleanup, { on: true, ran: true, done: false });
  // The cleanup's answer tidied the notes (engine.js cleanedAt), not only asked for.
  assert.deepEqual(
    captureReport({
      session: { ...noted, cleanedAt: 1 },
      settings: { cleanupPass: true },
      ledgerRows: noteRows
    }).notes.cleanup,
    { on: true, ran: true, done: true }
  );
  assert.deepEqual(notes.steps.draft, {
    calls: 2,
    inputTokens: 20,
    outputTokens: 4,
    cachedTokens: 10,
    costUsd: 0.2
  });
  assert.equal(notes.steps.interval.calls, 1);
  assert.equal(notes.steps.cleanup.inputTokens, 100);
  assert.equal(notes.steps.transcription.calls, 1);
  assert.equal(notes.steps.other.calls, 1, 'escalation is counted, not lost');
  assert.equal(notes.sections, 3);
  // s1: three bullets (the nested line stays with its bullet); s2: paragraph, stray heading,
  // bullet and code block; s3: one.
  assert.equal(notes.bulletsPerSectionMax, 4);
  assert.equal(notes.bulletsPerSectionMean, 2.67);
  assert.deepEqual(notes.longestSection, { startSeconds: 20, bullets: 4, seconds: 80 });
  assert.equal(notes.headingsWithoutTime, 2, 'a heading in a body, and a section with no time');
  assert.equal(notes.repeatsDropped, 3);
  assert.deepEqual(notes.cues, { skipped: 1, carried: 1, uncovered: 1 });
  assert.equal(notes.unusedFrames, 1);
  assert.deepEqual(notes.images, {
    inNote: 3,
    chosenByAi: 1,
    hiddenAsDuplicates: 0,
    movedToTheirTime: 0,
    own: 2,
    ownFramesTaken: 2
  });
  assert.equal(notes.questions, 2);
  assert.equal(notes.doubts, 1);
  assert.equal(notes.keyTerms, 1);
  // The Coverage line's own figure and stretches, from core.js noteCoverage.
  assert.equal(typeof notes.coveragePercent, 'number');
  assert.ok(Array.isArray(notes.uncoveredStretches));
});

test('an empty lesson still gets a notes block', () => {
  const { notes } = captureReport({ session: { ...session, result: null, noteMode: '' } });
  assert.equal(notes.mode, 'off');
  assert.equal(notes.sections, 0);
  assert.equal(notes.longestSection, null);
  assert.equal(notes.cleanup.ran, false);
});

test('caption coverage is the played time inside cue spans, with the gaps named', () => {
  const c = captionCoverage(noted);
  // Played 0-40 and 60-100 (80 s). Cues span 0-38 and 70-90, so 38-40, 60-70 and 90-100 are gaps.
  assert.equal(c.playedSeconds, 80);
  assert.deepEqual(c.gaps, [
    [38, 40],
    [60, 70],
    [90, 100]
  ]);
  assert.equal(c.coveredSeconds, 58);
  assert.equal(c.percent, 72.5);
  assert.equal(c.gapCount, 3);
});

test('a pause between cues within three seconds is not a gap; no played range gives nulls', () => {
  const c = captionCoverage({ playedRanges: [[0, 20]], cues: [cue('a', 0, 8), cue('b', 10, 20)] });
  assert.equal(c.percent, 100);
  assert.deepEqual(c.gaps, []);
  assert.deepEqual(captionCoverage({ cues: [cue('a', 0, 8)] }), {
    playedSeconds: null,
    coveredSeconds: null,
    percent: null,
    gapCount: 0,
    gaps: []
  });
});

const five = [3, 1, 5, 2, 4].map(n => ({
  ...noted,
  id: `s${n}`,
  lessonId: `lec-${n}`,
  lesson: `Lesson ${n}`,
  sectionNumber: n > 3 ? 2 : 1,
  lectureInSection: n > 3 ? n - 3 : n,
  lectureNumber: n
}));

test('courseCaptureReport lists every lesson in lecture order with course totals', () => {
  const r = courseCaptureReport({
    sessions: five,
    settings: { cleanupPass: true },
    ledgerRows: [1, 2, 3, 4, 5].flatMap(n =>
      noteRows.map(row => ({ ...row, lectureId: `lec-${n}` }))
    ),
    outlineCount: 5,
    version: '0.5.0'
  });
  assert.equal(r.report, 'lectrail-capture-course');
  assert.deepEqual(
    r.lessons.map(l => l.titles.lecture),
    ['Lesson 1', 'Lesson 2', 'Lesson 3', 'Lesson 4', 'Lesson 5']
  );
  assert.equal(r.totals.lessons, 5);
  assert.equal(r.totals.sections, 15);
  assert.equal(r.totals.headingsWithoutTime, 10);
  assert.equal(r.totals.repeatsDropped, 15);
  assert.equal(r.totals.steps.draft.calls, 10);
  assert.equal(r.totals.ai.inputTokens, 5 * 130);
  assert.equal(r.totals.playedSeconds, 400);
  assert.equal(r.totals.captionCoveragePercent, 72.5);
  assert.equal(r.totals.lessonsWithoutPlayedRange, 0);
  assert.throws(() => courseCaptureReport({ sessions: [] }));
});

test('the notes block and the course report hold no captions, note text, images or keys', () => {
  const json = JSON.stringify([
    captureReport({ session: noted, settings: { apiKey: 'sk-ant-secret' }, ledgerRows: noteRows }),
    courseCaptureReport({ sessions: five, settings: { apiKey: 'sk-ant-secret' } })
  ]);
  for (const text of [SECRET_NOTE, 'cue a', 'para', 'Stray heading', 'q1', 'u1', 'definition'])
    assert.ok(!json.includes(text), text);
  assert.ok(!json.includes('data:image') && !json.includes('sk-ant'));
});

/* -------------------------- Quality measures -------------------------- */

// A lesson whose notes say more than its speech and repeat a code block and an image caption.
const said = (id, start, text) => ({ id, start, end: start + 10, text, source: 'player captions' });
const fence = code => '```python\n' + code + '\n```';
const wordy = {
  id: 'q1',
  lessonId: 'lec-q',
  platform: 'udemy',
  courseId: 'c9',
  noteMode: 'realtime',
  cues: [
    said('a', 0, 'Count the words with a dictionary.'),
    said('b', 30, 'Then use get.'),
    said('c', 200, 'Not sent yet, so not counted at all.')
  ],
  frames: [
    { id: 'f1', seconds: 5 },
    { id: 'f2', seconds: 35 },
    { id: 'f3', seconds: 36, reason: 'Manual capture' },
    { id: 'f4', seconds: 37, reason: 'Manual capture' }
  ],
  processedCueIds: ['a'],
  carriedCueIds: ['b'],
  result: {
    sessionId: 'q1',
    summary: 'Not counted.',
    sections: [
      {
        id: 's1',
        seconds: 0,
        heading: 'Counting words',
        body: `- Count each word in a [dict](https://example.test/a/b/c).\n\n${fence('counts = {}\nfor w in words:\n    counts[w] = counts.get(w, 0) + 1')}`,
        evidenceIds: ['a']
      },
      {
        id: 's2',
        seconds: 30,
        heading: 'Using get',
        body: `- The same loop, shorter:\n\n${fence('counts = {}\nfor w in words:\n  counts[w] = counts.get(w, 0) + 1')}`,
        evidenceIds: ['b']
      }
    ],
    screenshots: [
      { id: 'f1', caption: 'Editor with the counting loop', sectionId: 's1' },
      { id: 'f2', caption: 'Editor with the counting loop', sectionId: 's2' }
    ],
    questions: [],
    uncertainties: []
  }
};

test('the quality measures compare the notes with their speech, count repeats and flag them plainly', () => {
  const { quality } = captureReport({ session: wordy }).notes;
  // Spoken: the cues the notes were written from (sent or waiting for another chance), 9 words.
  // Notes: headings and bodies outside code, link targets aside, 14 words.
  assert.deepEqual(quality, {
    noteWords: 14,
    spokenWords: 9,
    wordsRatio: 1.56,
    duplicateCodeBlocks: 1,
    duplicateImageCaptions: 1,
    flagged: true,
    reasons: [
      'The notes are longer than the speech they were written from.',
      'The notes repeat a code block.',
      'Some images in the notes have the same caption.'
    ]
  });
  // The learner's own screenshots' captions ("My screenshot") are not repeats; nor is a block one
  // character apart, and notes shorter than their speech raise no flag.
  const lean = structuredClone(wordy);
  lean.result.sections[1].body = fence(
    'counts = {}\nfor w in words:\n  counts[w] = counts.get(w, 0) + 2'
  );
  lean.result.sections[0].body = '- Count words.';
  lean.result.screenshots[1].caption = 'Editor with the get call';
  assert.deepEqual(captureReport({ session: lean }).notes.quality, {
    noteWords: 6,
    spokenWords: 9,
    wordsRatio: 0.67,
    duplicateCodeBlocks: 0,
    duplicateImageCaptions: 0,
    flagged: false,
    reasons: []
  });
  // The ratio alone raises the flag; with nothing sent there is no ratio.
  const long = structuredClone(lean);
  long.result.sections[0].body = '- Count every word of the text with a plain dictionary first.';
  assert.deepEqual(captureReport({ session: long }).notes.quality.reasons, [
    'The notes are longer than the speech they were written from.'
  ]);
  const unsent = captureReport({ session: { ...wordy, processedCueIds: [], carriedCueIds: [] } })
    .notes.quality;
  assert.equal(unsent.wordsRatio, null);
  assert.equal(unsent.flagged, true, 'the repeats still count');
  // An empty lesson measures nothing.
  assert.deepEqual(captureReport({ session: { ...wordy, result: null } }).notes.quality, {
    noteWords: 0,
    spokenWords: 9,
    wordsRatio: 0,
    duplicateCodeBlocks: 0,
    duplicateImageCaptions: 0,
    flagged: false,
    reasons: []
  });
});

test('the course report sums the quality measures and counts the lessons flagged', () => {
  const lean = structuredClone(wordy);
  lean.id = 'q2';
  lean.lessonId = 'lec-q2';
  lean.result.sessionId = 'q2';
  lean.result.sections[1].body = '- Shorter.';
  lean.result.screenshots.pop();
  const { totals } = courseCaptureReport({ sessions: [wordy, lean] });
  assert.equal(totals.noteWords, 14 + 11);
  assert.equal(totals.spokenWords, 18);
  assert.equal(totals.wordsRatio, 1.39);
  assert.equal(totals.duplicateCodeBlocks, 1);
  assert.equal(totals.duplicateImageCaptions, 1);
  assert.equal(totals.lessonsFlagged, 2);
  // Counts and fixed sentences only: no note, caption or cue text.
  const json = JSON.stringify(totals) + JSON.stringify(captureReport({ session: wordy }));
  for (const text of ['Count the words', 'counting loop', 'counts.get', 'example.test'])
    assert.ok(!json.includes(text), text);
});

test('played ranges join touching ticks and ignore backwards or missing positions', async () => {
  const { addPlayedRange } = await import('../../extension/capture/played.js');
  let r = addPlayedRange(undefined, 0, 1);
  r = addPlayedRange(r, 1, 2.2);
  r = addPlayedRange(r, 10, 12);
  r = addPlayedRange(r, 5, 4);
  r = addPlayedRange(r, NaN, 9);
  assert.deepEqual(r, [
    [0, 2.2],
    [10, 12]
  ]);
});
