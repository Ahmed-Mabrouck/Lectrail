/**
 * @file The lecture-end cleanup pass (cleanup.js): one call per lecture once it is
 * left, by reference to the final notes, with lean drafts before it. The fixture lectures are
 * played with their recorded answers, through the real trigger, validation and merge, and their
 * cleanups replayed on both services with no network.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { generate } from '../../extension/ai/providers.js';
import { createReplayFetch } from '../../extension/ai/replay.js';
import {
  CLEANUP,
  CLEANUP_INSTRUCTIONS,
  CLEANUP_MAX_TOKENS,
  applyCleanup,
  cleanupDue,
  cleanupInput,
  cleanupPrompt,
  cleanupSchema,
  evidenceMark
} from '../../extension/ai/cleanup.js';
import { applyRewrite, linesOf, rewritePrompt } from '../../extension/ai/hybrid.js';
import {
  LEAN_NOTE_INSTRUCTIONS,
  NOTE_INSTRUCTIONS,
  notePrompt,
  questionLimit
} from '../../extension/ai/inference.js';
import { noteCoverage, renderLesson } from '../../extension/notes/core.js';
import { settingsFrom } from '../../extension/shared/settings.js';
import { fileStore } from '../support/replay-store.mjs';
import { CLEANUP_MODELS, KEYS, cleanupScenario } from '../support/provider-scenarios.mjs';
import {
  LECTURES,
  LONG_LECTURES,
  applyStep,
  cleanupRequest,
  lectureSession,
  lectureSettings,
  lectureSteps,
  loadLecture,
  playMode,
  recordedAnswer
} from '../support/lecture-scenarios.mjs';

const ALL = [...LECTURES, ...LONG_LECTURES],
  MODES = ['realtime', 'hybrid', 'interval'];

let networkCalls = 0;
const realFetch = globalThis.fetch;
test.beforeEach(() => {
  networkCalls = 0;
  globalThis.fetch = async () => {
    networkCalls++;
    throw Error('Network access is not allowed in cleanup tests.');
  };
});
test.afterEach(() => {
  globalThis.fetch = realFetch;
  assert.equal(networkCalls, 0, 'a test reached the network');
});

// Every request of a lecture played in a mode, with its prompt, applying the recorded answers.
function requests(lecture, mode, options = {}) {
  const session = lectureSession(lecture),
    out = [];
  for (const step of lectureSteps(lecture, { mode, session, ...options })) {
    const prompt =
      step.kind === 'cleanup'
        ? cleanupPrompt(step.input)
        : step.kind === 'rewrite'
          ? rewritePrompt(step.input)
          : notePrompt(step.input);
    out.push({ kind: step.kind, input: step.input, prompt });
    if (step.kind !== 'cleanup') applyStep(session, step, recordedAnswer(lecture, step));
  }
  return out;
}
const cited = session => new Set(session.result.sections.flatMap(s => s.evidenceIds));
const intro = () => cleanupRequest(loadLecture('intro'));
const answerOf = name => structuredClone(loadLecture(name).cleanup.realtime);

/* ------------------------------------ Requests ----------------------------------- */

test('the cleanup has one fixed prompt and schema, and its request holds only the notes', () => {
  const { session, input } = intro(),
    prompt = cleanupPrompt(input),
    sent = JSON.parse(prompt.text);
  assert.equal(prompt.system, CLEANUP_INSTRUCTIONS);
  assert.equal(prompt.schemaName, 'lectrail_cleanup');
  assert.deepEqual(prompt.schema, cleanupSchema());
  assert.deepEqual(prompt.images, []);
  assert.deepEqual(Object.keys(sent), [
    'preferences',
    'course',
    'lesson',
    'questions',
    'questionsWanted',
    'sections'
  ]);
  assert.deepEqual(Object.keys(cleanupSchema().properties), [
    'sections',
    'repeats',
    'terms',
    'tags',
    'summary',
    'questions'
  ]);
  // Every section's lines by their number, as the answer refers to them.
  assert.deepEqual(
    sent.sections.map(s => s.lines),
    session.result.sections.map(s =>
      Object.fromEntries(linesOf(s.body).map((line, i) => [String(i + 1), line.trim()]))
    )
  );
  // Drafts left the summary and questions to it; it may ask the lecture's whole quota.
  assert.equal(session.result.summary, '');
  assert.equal(sent.questionsWanted, questionLimit(session.duration));
  // The instructions ask for what the merge keeps.
  assert.match(CLEANUP_INSTRUCTIONS, /up to ten key terms/);
  assert.equal(CLEANUP.terms, 10);
  assert.match(CLEANUP_INSTRUCTIONS, /three to six lowercase topic tags/);
  assert.equal(CLEANUP.tags, 6);
});

test('a section you edited or have open is never sent', () => {
  const { session } = intro(),
    [, second] = session.result.sections;
  session.userEditedSectionIds = [second.id];
  const input = cleanupInput(session, {}),
    text = cleanupPrompt(input).text;
  assert.ok(!input.sections.some(s => s.id === second.id));
  assert.ok(!text.includes(second.heading));
  assert.ok(!text.includes(linesOf(second.body)[0].trim()));
});

test('with the cleanup pass on, every draft is lean in every mode and one cleanup ends the lecture', () => {
  for (const name of ALL)
    for (const mode of MODES) {
      const lecture = loadLecture(name),
        sent = requests(lecture, mode, {
          settings: lectureSettings(lecture, mode, undefined, { cleanup: true })
        });
      const drafts = sent.filter(r => r.kind === 'draft');
      assert.deepEqual(
        sent.map(r => r.kind),
        [...drafts.map(() => 'draft'), 'cleanup'],
        `${name} ${mode}: drafts, then one cleanup, and no Hybrid rewrite`
      );
      for (const { prompt, input } of drafts) {
        assert.equal(prompt.system, LEAN_NOTE_INSTRUCTIONS, `${name} ${mode}`);
        const text = JSON.parse(prompt.text),
          previous = text.previous || {};
        assert.ok(!('summary' in previous) && !('questions' in previous), `${name} ${mode}`);
        assert.ok(!('questionsAllowed' in text), `${name} ${mode}: a lean call asks no question`);
        assert.equal(input.lean, true);
      }
    }
});

test('with the cleanup pass off, every request is byte-identical to one built without it', () => {
  for (const name of ALL)
    for (const mode of MODES) {
      const lecture = loadLecture(name),
        settings = lectureSettings(lecture, mode);
      assert.equal(settings.cleanupPass, false);
      const off = requests(lecture, mode, { settings }),
        // eslint-disable-next-line no-unused-vars -- rest destructuring drops the setting
        { cleanupPass, ...before } = settings,
        without = requests(lecture, mode, { settings: before, cleanup: null });
      assert.equal(off.length, without.length, `${name} ${mode}`);
      off.forEach((r, i) => {
        assert.notEqual(r.kind, 'cleanup');
        assert.deepEqual(r.prompt, without[i].prompt, `${name} ${mode} request ${i + 1}`);
      });
      // Real-time and Interval keep their full instructions.
      if (mode !== 'hybrid')
        assert.ok(
          off.every(r => r.prompt.system === NOTE_INSTRUCTIONS),
          `${name} ${mode}`
        );
    }
});

test('the question rule names questionsAllowed, which an Interval call sends when it may ask more', () => {
  assert.match(
    NOTE_INSTRUCTIONS,
    /^- questions: at most questionsAllowed \(default 1\), only on material new/m
  );
  const lecture = loadLecture('seminar'),
    sent = requests(lecture, 'interval', { settings: lectureSettings(lecture, 'interval') });
  assert.ok(sent.some(r => JSON.parse(r.prompt.text).questionsAllowed > 1));
});

/* ------------------------------------- When ------------------------------------- */

test('the cleanup is due once the lecture is left, once per evidence it covers', () => {
  const settings = settingsFrom({ noteMode: 'realtime', cleanupPass: true }),
    { session } = intro();
  // The harness marks the request it built as the engine does; before that it is due.
  assert.equal(session.cleanupFor, evidenceMark(session));
  delete session.cleanupFor;
  assert.equal(cleanupDue(session, settings), true);
  assert.equal(cleanupDue(session, settingsFrom({ noteMode: 'realtime' })), false, 'off');
  assert.equal(cleanupDue(session, { ...settings, noteMode: 'off' }), false, 'Note mode Off');
  assert.equal(cleanupDue({ ...session, left: false }, settings), false, 'still being watched');
  assert.equal(cleanupDue(session, settings, { pending: true }), false, 'one in the queue');
  assert.equal(cleanupDue(session, settings, { transcribing: true }), false, 'audio on its way');
  assert.equal(
    cleanupDue({ ...session, sourceKind: 'pdf' }, settings),
    false,
    'a document is not left'
  );
  assert.equal(
    cleanupDue(
      { ...session, userEditedSectionIds: session.result.sections.map(s => s.id) },
      settings
    ),
    false,
    'nothing left to clean'
  );
  // Asked for once; an edit or the cleanup itself doesn't change what the notes cover.
  const asked = { ...session, cleanupFor: evidenceMark(session) };
  assert.equal(cleanupDue(asked, settings), false);
  // New evidence drafted after a resume makes it due again.
  assert.equal(
    cleanupDue({ ...asked, processedCueIds: [...asked.processedCueIds, 'late-cue'] }, settings),
    true
  );
});

/* ------------------------------------ Answers ----------------------------------- */

for (const name of ALL)
  for (const mode of ['realtime', 'interval'])
    test(`the ${name} lecture's ${mode} cleanup replays the same on both services and loses nothing`, async () => {
      const lecture = loadLecture(name),
        { session, input } = cleanupRequest(lecture, mode),
        prompt = cleanupPrompt(input),
        scenario = cleanupPrompt(cleanupRequest(lecture, 'realtime').input).text === prompt.text;
      for (const provider of ['claude', 'openai']) {
        const output = await generate({
          provider,
          apiKey: KEYS[provider],
          model: CLEANUP_MODELS[provider],
          prompt,
          schema: prompt.schema,
          schemaName: prompt.schemaName,
          maxTokens: CLEANUP_MAX_TOKENS,
          fetchImpl: createReplayFetch({ mode: 'replay', store: fileStore() }),
          maxRetries: 0
        });
        assert.deepEqual(output.result, lecture.cleanup[mode], cleanupScenario(name, mode));
      }
      if (mode === 'interval' && scenario)
        assert.deepEqual(lecture.cleanup.interval, lecture.cleanup.realtime);
      const before = structuredClone(session),
        after = { ...session, ...applyCleanup(session, input, lecture.cleanup[mode]) };
      // Every cue cited before is cited after; coverage and the frames used are unchanged.
      assert.deepEqual([...cited(before)].sort(), [...cited(after)].sort());
      assert.deepEqual(noteCoverage(after), noteCoverage(before));
      // Every line of the notes is still there, but for confirmed repeats.
      const text = after.result.sections.map(s => s.body).join('\n'),
        lines = before.result.sections.flatMap(s => linesOf(s.body).map(l => l.trim()));
      const gone = lines.filter(line => !text.includes(line));
      assert.equal(gone.length, (after.repeatsDropped || 0) - (before.repeatsDropped || 0));
      // Images keep their frames, the summary and questions are written, terms and tags kept.
      assert.deepEqual(
        after.result.screenshots.map(f => f.id).sort(),
        before.result.screenshots.map(f => f.id).sort()
      );
      assert.ok(after.result.summary.length > 0);
      assert.ok(after.result.questions.length <= questionLimit(session.duration));
      assert.deepEqual(after.result.terms, lecture.cleanup[mode].terms);
      assert.deepEqual(after.result.tags, lecture.cleanup[mode].tags);
    });

test('on the fixtures the cleanup fixes headings and drops a repeat across sections', () => {
  const faults = playMode(loadLecture('faults'), 'realtime', { cleanup: true }).session;
  // The first section held retries and fixed delays: it is split, each part under its own idea.
  assert.deepEqual(
    faults.result.sections.slice(0, 2).map(s => s.heading),
    ['Retrying failed jobs', 'Fixed delays and the thundering herd']
  );
  const off = playMode(loadLecture('seminar'), 'realtime').session,
    on = playMode(loadLecture('seminar'), 'realtime', { cleanup: true }).session;
  assert.ok(off.result.sections.some(s => s.heading === 'Recap'));
  assert.ok(!on.result.sections.some(s => s.heading === 'Recap'));
  // s7.2 restated s6.5 in another section: the line is gone, its point and its cue stay.
  const restated = '- `argparse` writes a help message for free.';
  assert.equal(
    off.result.sections.flatMap(s => s.body.split('\n')).filter(l => l === restated).length,
    1
  );
  assert.ok(!on.result.sections.some(s => s.body.split('\n').includes(restated)));
  assert.ok(on.result.sections.some(s => s.body.includes('`argparse` also writes a help message')));
  assert.equal(on.repeatsDropped, (off.repeatsDropped || 0) + 1);
  assert.deepEqual([...cited(off)].sort(), [...cited(on)].sort());
});

test('a repeat is dropped only when one other line, in any section, holds all of it', () => {
  const lecture = loadLecture('seminar'),
    { session, input } = cleanupRequest(lecture),
    answer = structuredClone(lecture.cleanup.realtime);
  // s6 and s7 stay apart: s7.2 is still confirmed by s6.5, in another section.
  const joined = answer.sections.findIndex(s => s.lines.includes('s7.1-3'));
  answer.sections.splice(
    joined,
    1,
    { heading: 'argparse subcommands', lines: ['s6.1-6'] },
    { heading: 'Help text for each subcommand', lines: ['s7.1-3'] }
  );
  const apart = applyCleanup(structuredClone(session), input, answer);
  const help = apart.result.sections.find(s => s.heading === 'Help text for each subcommand');
  assert.equal(linesOf(help.body).length, 2);
  assert.equal(apart.repeatsDropped, 1);
  // Hybrid's rewrite checks only the line's own new section, so there it stays.
  const rewrite = applyRewrite(
    structuredClone(session),
    { ...input, summary: '', window: null },
    { sections: answer.sections, repeats: ['s7.2'], summary: '', questions: [] }
  );
  assert.equal(
    linesOf(rewrite.result.sections.find(s => s.heading.startsWith('Help')).body).length,
    3
  );
  // The recap's lines were marked too, but no single line holds all of either: both stay.
  const recap = apart.result.sections.find(s => s.heading === 'What the project brings together');
  assert.equal(linesOf(recap.body).length, 7);
  // A section keeps its last line even when another holds it.
  answer.sections.splice(
    answer.sections.findIndex(s => s.heading === 'Help text for each subcommand'),
    1,
    { heading: 'Help text for each subcommand', lines: ['s7.1', 's7.3'] },
    { heading: 'argparse help for free', lines: ['s7.2'] }
  );
  const alone = applyCleanup(structuredClone(session), input, answer);
  assert.ok(alone.result.sections.some(s => s.heading === 'argparse help for free'));
  assert.equal(alone.repeatsDropped, 0);
});

// The merge drops an identical block. A marked line whose code
// another line holds, whitespace aside, goes with its lead-in; a block one character apart stays.
test('a marked code block another line holds goes; one that differs by a character stays', () => {
  const fence = code => '```python\n' + code + '\n```',
    session = {
      id: 'code-repeat',
      course: 'Course',
      lesson: 'Lesson',
      platform: 'youtube',
      url: 'https://www.youtube.com/watch?v=x',
      duration: 120,
      cues: [
        { id: 'a', start: 0, end: 10, text: 'Print a greeting.' },
        { id: 'b', start: 60, end: 70, text: 'A version with an exclamation mark.' },
        { id: 'c', start: 70, end: 80, text: 'The same call again. Both print a line.' }
      ],
      frames: [],
      result: {
        sessionId: 'code-repeat',
        summary: 'S',
        screenshots: [],
        questions: [],
        uncertainties: [],
        sections: [
          {
            id: 's1',
            seconds: 0,
            heading: 'Printing',
            evidenceIds: ['a'],
            body: `- Print a greeting:\n\n${fence("print('hi')")}`
          },
          {
            id: 's2',
            seconds: 60,
            heading: 'Again',
            evidenceIds: ['b', 'c'],
            body: `- A version with an exclamation mark:\n\n${fence("print('hi!')")}\n\n- The same call again:\n\n${fence("  print('hi')\n")}\n\n- Both print a line.`
          }
        ]
      }
    },
    input = cleanupInput(session, {});
  assert.equal(linesOf(input.sections[1].body).length, 3);
  const done = applyCleanup(structuredClone(session), input, {
    sections: [
      { heading: 'Printing', lines: ['s1.1'] },
      { heading: 'Again', lines: ['s2.1-3'] }
    ],
    repeats: ['s2.1-2'],
    terms: [],
    tags: [],
    summary: '',
    questions: []
  });
  assert.equal(
    done.result.sections[1].body,
    `- A version with an exclamation mark:\n\n${fence("print('hi!')")}\n\n- Both print a line.`
  );
  assert.deepEqual(done.result.sections[1].evidenceIds, ['b', 'c'], 'its cues stay cited');
  assert.equal(done.repeatsDropped, 1);
});

test('a cleanup of another shape is refused, and one that counts lines wrongly is put right', () => {
  const { session, input } = intro(),
    answer = answerOf('intro'),
    refused = (change, pattern) => {
      const bad = structuredClone(answer);
      change(bad);
      assert.throws(() => applyCleanup(structuredClone(session), input, bad), pattern);
    };
  refused(a => a.sections.forEach(s => (s.lines = ['line 1'])), /No line named is in the request/);
  refused(a => (a.sections[0].lines = null), /needs a heading and a list of lines/);
  refused(a => delete a.terms, /required structure/);
  refused(a => (a.terms = [{ term: 'x' }]), /required structure/);
  refused(a => (a.tags = [1]), /required structure/);
  // The lesson is never changed by a refused answer.
  assert.deepEqual(intro().session.result, session.result);
  // One slip in the count costs nothing: the note is the one the right count gives.
  const merged = change => {
      const slip = structuredClone(answer);
      change?.(slip);
      return applyCleanup(structuredClone(session), input, slip).result;
    },
    right = merged();
  for (const change of [
    a => a.sections[0].lines.push('s9.1'),
    a => (a.sections[0].lines = ['s1.1-4']),
    a => (a.sections[0].lines = ['s1.1-2']),
    a => a.sections[1].lines.push('s1.2')
  ])
    assert.deepEqual(merged(change), right);
});

test('an edited section is neither sent nor changed, even by a cleanup that names it', () => {
  const { session } = intro(),
    edited = session.result.sections[1];
  session.userEditedSectionIds = [edited.id];
  const input = cleanupInput(session, {}),
    answer = answerOf('intro');
  // The recorded answer places s2's lines. s2 was not sent, so they are passed over.
  const named = applyCleanup(structuredClone(session), input, answer);
  // The same as without them, and the edited section is byte-identical.
  answer.sections = answer.sections.filter(s => !s.lines.some(l => l.startsWith('s2.')));
  const done = applyCleanup(structuredClone(session), input, answer);
  assert.deepEqual(named, done);
  assert.deepEqual(
    done.result.sections.find(s => s.id === edited.id),
    edited
  );
});

test('notes changed while the cleanup was written make it stale, and nothing is merged', () => {
  const { session, input } = intro();
  for (const change of [
    s => (s.result.sections[0].body += '\n- One more point.'),
    s => (s.userEditedSectionIds = [s.result.sections[2].id]),
    s => (s.result.sections[3].heading = 'Renamed by you')
  ]) {
    const now = structuredClone(session);
    change(now);
    assert.throws(
      () => applyCleanup(now, input, answerOf('intro')),
      error =>
        error.code === 'stale-cleanup' &&
        /Retry cleans the notes as they are now/.test(error.message)
    );
  }
});

test('key terms are kept only when the notes hold them, and the note lists them with the tags', () => {
  const { session, input } = intro(),
    answer = answerOf('intro');
  answer.terms.push(
    { term: 'Quantum annealing', definition: 'Not in this lecture.' },
    { term: 'code along', definition: 'The same term again.' }
  );
  answer.tags = ['Python', '#Data Cleaning', 'python', '2026', 'course-overview'];
  session.tags = ['my-tag'];
  const done = { ...session, ...applyCleanup(session, input, answer) };
  assert.deepEqual(
    done.result.terms.map(t => t.term),
    ['Data-cleaning toolkit', 'Python 3.12', 'Code along']
  );
  assert.deepEqual(done.result.tags, ['python', 'data-cleaning', 'course-overview']);
  const note = renderLesson(done);
  // The course's tag first , then yours, then the cleanup's.
  assert.match(
    note,
    /\ntags: \["course\/python-for-data-work","my-tag","python","data-cleaning","course-overview"\]\n/
  );
  assert.match(
    note,
    /\n## Key terms\n\n- \*\*Data-cleaning toolkit:\*\* The reusable functions[^\n]*\n- \*\*Python 3\.12:\*\*/
  );
  assert.ok(note.indexOf('## Key terms') < note.indexOf('## My notes'));
  // Without the cleanup the note has no Key terms part and only the learner's tags.
  const plain = renderLesson(playMode(loadLecture('intro'), 'realtime').session);
  assert.doesNotMatch(plain, /## Key terms/);
});

test('questions stay within the lecture limit, and an edited summary stays yours', () => {
  const { session, input } = intro(),
    answer = answerOf('intro'),
    limit = questionLimit(session.duration);
  answer.questions = [
    'Why does the course use Python 3.12, and what breaks before 3.10?',
    'How do the six sections build the data-cleaning toolkit?',
    'Why should you code along instead of only watching?',
    'What does each section of the course add to the toolkit?'
  ];
  const done = applyCleanup(structuredClone(session), input, answer);
  assert.equal(done.result.questions.length, limit);
  assert.equal(done.result.summary, answer.summary);
  // Questions already asked count toward the limit; the learner's summary is never replaced.
  const asked = structuredClone(session);
  asked.result.questions = ['An earlier question about the course?'];
  asked.result.summary = 'My own summary.';
  asked.userEditedSummary = true;
  const later = applyCleanup(asked, cleanupInput(asked, {}), answer);
  assert.equal(later.result.questions.length, limit);
  assert.equal(later.result.questions[0], 'An earlier question about the course?');
  assert.equal(later.result.summary, 'My own summary.');
});
