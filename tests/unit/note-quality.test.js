/**
 * @file Note quality without spending credits: the reference lectures in tests/fixtures/lectures/
 * are played second by second through the real trigger, request, validation, merge and rendering
 * code, with each draft's answer replayed from Claude and from OpenAI, and the rendered notes must
 * match the golden notes, which model the target study-note quality. Run with UPDATE_GOLDEN=1 after
 * a deliberate change to the fixtures or the rendering.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { generate } from '../../extension/ai/providers.js';
import { createReplayFetch } from '../../extension/ai/replay.js';
import {
  NOTE_INSTRUCTIONS,
  isChatter,
  placeImages,
  withoutChatter,
  withoutFraming,
  NOTE_MAX_TOKENS,
  LIMITS,
  applyDraft,
  assignHandles,
  inferenceInput,
  fixAccepted,
  isBoilerplate,
  matchCues,
  mergeGenerated,
  notePrompt,
  previousNotes,
  questionLimit,
  resultSchema,
  similar,
  upgradeInput,
  validateGenerated,
  withoutRepeats
} from '../../extension/ai/inference.js';
import {
  DRAFT_RULES,
  FRAME_BUDGET,
  advancePlayClock,
  cueVersion,
  draftDue,
  draftFrames,
  draftPlan,
  notesCurrent,
  recordedLecture
} from '../../extension/capture/live.js';
import { hybridInput, leanInput } from '../../extension/ai/hybrid.js';
import { intervalInput } from '../../extension/ai/interval.js';
import { addCue } from '../../extension/notes/core.js';
import { closeFence } from '../../extension/notes/fences.js';
import {
  noteCoverage,
  noteCoverageText,
  provisionalTitle,
  renderLesson,
  startingTitle,
  updateTitle,
  validateResult
} from '../../extension/notes/core.js';
import { mergeCaptions } from '../../extension/library/study.js';
import { PROFILE_TEMPLATES } from '../../extension/library/knowledge.js';
import { fileStore } from '../support/replay-store.mjs';
import {
  KEYS,
  LECTURE_MODELS,
  SCENARIOS,
  lectureScenario,
  noteInput
} from '../support/provider-scenarios.mjs';
import {
  FRAME,
  LECTURES,
  LONG_LECTURES,
  STUDY_LECTURES,
  applyChunk,
  lectureDrafts,
  loadLecture,
  playRecorded
} from '../support/lecture-scenarios.mjs';

const golden = name => new URL(`../fixtures/golden/${name}.md`, import.meta.url);

let networkCalls = 0;
const realFetch = globalThis.fetch;
test.beforeEach(() => {
  networkCalls = 0;
  globalThis.fetch = async () => {
    networkCalls++;
    throw Error('Network access is not allowed in note-quality tests.');
  };
});
test.afterEach(() => {
  globalThis.fetch = realFetch;
  assert.equal(networkCalls, 0, 'a test reached the network');
});

// Plays one lecture through replayed calls on one provider, as real-time mode would.
async function playLecture(name, provider = 'claude') {
  const lecture = loadLecture(name),
    bodies = [];
  const inner = createReplayFetch({ mode: 'replay', store: fileStore() });
  const fetchImpl = (url, init = {}) => {
    bodies.push(JSON.parse(init.body));
    return inner(url, init);
  };
  let session;
  for (const step of lectureDrafts(lecture)) {
    const prompt = notePrompt(step.input);
    const { args } = SCENARIOS[lectureScenario(name, step.index, provider)].call;
    assert.equal(args.model, LECTURE_MODELS[provider]);
    const output = await generate({
      provider,
      apiKey: KEYS[provider],
      model: args.model,
      prompt,
      schema: prompt.schema,
      schemaName: prompt.schemaName,
      maxTokens: NOTE_MAX_TOKENS,
      fetchImpl,
      maxRetries: 0
    });
    applyChunk(step.session, step.input, output.result);
    session = step.session;
  }
  return { lecture, session, bodies, markdown: renderLesson(session) };
}

for (const name of LECTURES)
  test(`the ${name} lecture replays draft by draft into its golden study note on both providers`, async () => {
    const claude = await playLecture(name, 'claude'),
      openai = await playLecture(name, 'openai');
    assert.equal(claude.bodies.length, claude.lecture.answers.length, 'one request per draft');
    assert.equal(openai.bodies.length, claude.bodies.length);
    assert.equal(openai.markdown, claude.markdown, 'the same notes from either provider');
    if (process.env.UPDATE_GOLDEN) await writeFile(golden(name), claude.markdown);
    assert.equal(claude.markdown, await readFile(golden(name), 'utf8'));
  });

test('the instructions and schema are the same bytes for every call, lecture, preference and provider', async () => {
  const claudeSystems = new Set(),
    claudeSchemas = new Set(),
    openaiSystems = new Set(),
    openaiSchemas = new Set();
  for (const name of LECTURES) {
    for (const body of (await playLecture(name, 'claude')).bodies) {
      claudeSystems.add(JSON.stringify(body.system));
      claudeSchemas.add(JSON.stringify(body.output_config.format.schema));
    }
    for (const body of (await playLecture(name, 'openai')).bodies) {
      openaiSystems.add(body.instructions);
      openaiSchemas.add(JSON.stringify(body.text.format.schema));
    }
  }
  const other = notePrompt({
    ...noteInput(),
    settings: {
      language: 'Arabic',
      detail: 'concise',
      screenshotPolicy: 'x',
      extraInstructions: 'y'
    }
  });
  claudeSystems.add(
    JSON.stringify([{ type: 'text', text: other.system, cache_control: { type: 'ephemeral' } }])
  );
  openaiSystems.add(other.system);
  for (const set of [claudeSystems, claudeSchemas, openaiSystems, openaiSchemas])
    assert.equal(set.size, 1, 'one system prompt and one schema per provider');
  assert.deepEqual(JSON.parse([...claudeSystems][0])[0].text, NOTE_INSTRUCTIONS);
  assert.equal([...openaiSystems][0], NOTE_INSTRUCTIONS, 'the same instructions on OpenAI');
  assert.equal([...claudeSchemas][0], [...openaiSchemas][0], 'the same schema on both');
  assert.equal([...claudeSchemas][0], JSON.stringify(resultSchema()));
  // The learner's preferences travel in the user message instead.
  assert.deepEqual(JSON.parse(other.text).preferences, {
    language: 'Arabic',
    detail: 'concise',
    screenshotPolicy: 'x',
    guidance: 'y'
  });
  assert.doesNotMatch(NOTE_INSTRUCTIONS, /Arabic|replay-session|Gradient|Taskloom/);
  // The schema asks for an explicit action and accounts for skipped cues; Lectrail fills in the
  // lesson and the start times itself.
  const section = resultSchema().properties.sections.items;
  assert.deepEqual(section.properties.action.enum, ['new', 'add', 'fix']);
  assert.ok(!('seconds' in section.properties) && !('sessionId' in resultSchema().properties));
  assert.ok('skipped' in resultSchema().properties);
});

// Phrases that describe the source instead of teaching. None may appear in the notes.
const AUDIT_FRAMING =
  /presenter|instructor (?:says|explains|states)|according to the captions|source statement|visual interpretation|caption|transcript|approximate|timing|sweater|living room|metadata|practical (?:use|effect|application)|(?:^|[\n.!?]\s*(?:[-*]\s+)?)(?:the|this) (?:lecture|course|video|speaker) (?:also )?(?:says|presents|describes|frames|covers)\b|the course is titled|course logistics|this segment|not demonstrated/i;
const LABELS =
  /^\s*(?:[-*]\s*)?(?:\*\*)?(?:Source statement|Qualification|Uncertainty|Note|Practical (?:use|effect|application))(?:\*\*)?\s*:/im;

// The 20-minute lecture (Hybrid's) is held to the same rules.
for (const name of [...STUDY_LECTURES, ...LONG_LECTURES])
  test(`the ${name} note reads as study notes, not an evidence audit`, async () => {
    const { lecture, session, markdown } = await playLecture(name);
    const r = session.result;
    for (const text of [
      r.summary,
      ...r.sections.flatMap(s => [s.heading, s.body]),
      ...r.questions,
      ...r.screenshots.map(f => f.caption)
    ]) {
      assert.doesNotMatch(text, AUDIT_FRAMING, text);
      assert.doesNotMatch(text, LABELS, text);
    }
    assert.doesNotMatch(markdown, LABELS);
    assert.ok(r.uncertainties.length <= LIMITS.uncertainties);
    assert.ok(!r.uncertainties.some(isBoilerplate));
    assert.ok(r.questions.length <= questionLimit(lecture.session.duration));
    // Talking-head and loading frames are never selected or cited.
    const ignored = new Set(
      lecture.frames.filter(f => ['talking head', 'loading'].includes(f.kind)).map(f => f.id)
    );
    assert.ok(!r.screenshots.some(f => ignored.has(f.id)));
    assert.ok(!r.sections.some(s => s.evidenceIds.some(id => ignored.has(id))));
    // At most one image per section, with a short caption, never the same screen twice.
    const perSection = new Set();
    for (const image of r.screenshots) {
      assert.ok(!perSection.has(image.sectionId), 'one image per section');
      perSection.add(image.sectionId);
      assert.ok(image.caption.split(/\s+/).length <= 12, image.caption);
    }
    // Each section opens at its earliest cited evidence.
    for (const section of r.sections) {
      const starts = section.evidenceIds.map(
        id =>
          lecture.cues.find(c => c.id === id)?.start ??
          lecture.frames.find(f => f.id === id).seconds
      );
      assert.equal(section.seconds, Math.min(...starts), section.heading);
    }
    // One section per topic: far fewer sections than drafts' worth of fragments.
    assert.ok(r.sections.length <= Math.max(1, Math.ceil(lecture.session.duration / 30)));
  });

test('the 35-second clip is one section, and an intro keeps its middle part', async () => {
  const clip = (await playLecture('clip')).session.result;
  assert.equal(clip.sections.length, 1);
  assert.ok(clip.questions.length <= 1);
  // The overview's case studies and challenges come after the outline and are easy to drop.
  const overview = (await playLecture('overview')).markdown;
  for (const point of ['1930s brick terrace', 'airtightness', 'best payback', 'afternoon'])
    assert.match(overview, new RegExp(point));
  // The demo's spoken middle part survives screenshots of the same board arriving meanwhile.
  const demo = (await playLecture('demo')).markdown;
  for (const point of ['house move', 'removal company', 'conversation', 'checklists'])
    assert.match(demo, new RegExp(point));
  assert.equal((demo.match(/^!\[/gm) || []).length, 4, 'one image of the board, not five');
});

// An image is an Obsidian embed by its file name: Obsidian finds it
// anywhere in the vault and shows it in Live Preview too. Its moment is linked on the caption
// line under it.
test('images are Obsidian embeds with their moment and a short italic caption, and no extra heading', async () => {
  const { markdown } = await playLecture('dictionaries');
  assert.doesNotMatch(markdown, /^#### /m);
  assert.doesNotMatch(markdown, /Open lesson\]/);
  assert.doesNotMatch(markdown, /\[!\[/, 'no image inside a link');
  assert.match(
    markdown,
    /\n!\[\[frame-dict-088\.jpg\|Code: counting with counts\.get\(word, 0\)\]\]\n\n\[\\\[1:28\\\]\]\([^)]+lt=88\) \*Code: counting with counts\.get\(word, 0\)\*\n/
  );
});

/* ------------------------------------ Coverage ------------------------------------ */

for (const name of LECTURES)
  test(`every cue of the ${name} lecture is cited, skipped, carried or recorded uncovered`, () => {
    const lecture = loadLecture(name),
      { session } = playRecorded(lecture);
    const cited = new Set(session.result.sections.flatMap(s => s.evidenceIds)),
      skipped = new Set(session.skippedCueIds),
      carried = new Set(session.carriedCueIds),
      uncovered = new Set(session.uncoveredCueIds);
    for (const cue of lecture.cues)
      assert.ok(
        cited.has(cue.id) || skipped.has(cue.id) || carried.has(cue.id) || uncovered.has(cue.id),
        `${cue.id} was dropped silently`
      );
    // The recorded answers account for every cue.
    assert.deepEqual([carried.size, uncovered.size], [0, 0]);
    assert.equal(noteCoverage(session).percent, 100);
  });

// A lesson with the given cues heard so far, handles assigned.
function lesson(cues, extra = {}) {
  const session = {
    id: 'lesson-x',
    course: 'Course',
    lesson: 'Lesson',
    url: 'https://www.youtube.com/watch?v=x&list=c',
    platform: 'youtube',
    duration: 600,
    cues,
    frames: [],
    events: [],
    result: null,
    processedCueIds: [],
    processedFrameIds: [],
    userEditedSectionIds: [],
    ...extra
  };
  assignHandles(session);
  return session;
}
const said = (id, start, end, text = 'Point ' + id) => ({ id, start, end, text });
const draft = (session, images = []) => {
  assignHandles(session);
  return inferenceInput(session, {}, images);
};
const answer = (sections = [], extra = {}) => ({
  sections,
  screenshots: [],
  skipped: [],
  summary: '',
  questions: [],
  uncertainties: [],
  ...extra
});
const section = (action, id, evidenceIds, body = 'Body', heading = 'Heading') => ({
  action,
  id,
  heading,
  body,
  evidenceIds
});

test('a cue left out goes into the next chunk once, then is recorded as uncovered', () => {
  const s = lesson([said('a', 0, 20), said('b', 20, 40), said('c', 40, 50)]);
  // The model cites a, skips nothing and leaves b and c out.
  let input = draft(s);
  applyChunk(s, input, answer([section('new', 'n1', ['c1'])], { summary: 'S' }));
  assert.deepEqual(s.processedCueIds, ['a']);
  assert.deepEqual(s.carriedCueIds, ['b', 'c'], 'not processed: they wait for another chance');
  // Carried cues never start a draft on their own while the lecture plays…
  assert.equal(draftDue(s, 45, { now: 1e9 }), false);
  // A pause flushes only new evidence: they ride free with the next chunk on resume…
  assert.equal(draftDue(s, 45, { flush: true }), false);
  // …but a lesson that was left (video end, next lecture, tab closed) gives them their pass.
  assert.equal(draftDue({ ...s, left: true }, 45, { flush: true }), true);
  // They ride with the next chunk, under the handles they already had.
  s.cues.push(said('d', 50, 100));
  assert.equal(draftDue(s, 45), true);
  input = draft(s);
  const sent = JSON.parse(notePrompt(input).text).cues.map(c => c.id);
  assert.deepEqual(sent, ['c2', 'c3', 'c4']);
  // This time b is cited and c is left out again: c is processed and recorded as uncovered.
  applyChunk(s, input, answer([section('new', 'n1', ['c2', 'c4'])]));
  assert.deepEqual(s.carriedCueIds, []);
  assert.deepEqual(s.uncoveredCueIds, ['c']);
  assert.deepEqual(s.processedCueIds, ['a', 'b', 'c', 'd']);
  const coverage = noteCoverage(s);
  assert.ok(coverage.percent < 100 && coverage.percent >= 85, JSON.stringify(coverage));
  assert.deepEqual(coverage.stretches, [[40, 50]]);
});

test('skipped cues count as accounted for, and an answer with no sections loses nothing', () => {
  const s = lesson([said('hi', 0, 4, 'Hello and welcome.'), said('x', 4, 50)]);
  let input = draft(s);
  // Nothing written yet: an answer that skips the greeting and leaves the rest is valid.
  applyChunk(s, input, answer([], { skipped: ['c1'] }));
  assert.equal(s.result, null, 'no notes yet');
  assert.deepEqual(s.processedCueIds, ['hi']);
  assert.deepEqual(s.skippedCueIds, ['hi']);
  assert.deepEqual(s.carriedCueIds, ['x']);
  input = draft(s);
  applyChunk(s, input, answer([section('new', 'n1', ['c2'])], { summary: 'S' }));
  assert.equal(noteCoverage(s).percent, 100);
  assert.equal(noteCoverage(s).skipped, 1);
  // Unknown ids in skipped are ignored rather than failing the chunk.
  assert.doesNotThrow(() => validateGenerated(answer([], { skipped: ['c99'] }), draft(s), s));
});

/* ------------------------------- Append, fix, edits ------------------------------- */

// A lesson with one section written from two cues, and a third cue heard since.
function withNotes() {
  const later = said('c', 45, 90),
    s = lesson([said('a', 0, 20), said('b', 20, 45)]);
  applyChunk(
    s,
    draft(s),
    answer(
      [
        section(
          'new',
          'n1',
          ['c1', 'c2'],
          '- First point.\n- Second point with **detail**.\n- Third point.',
          'Topic'
        )
      ],
      { summary: 'Summary one.' }
    )
  );
  s.cues.push(later);
  return s;
}

test('extending a section appends only the new material and never loses earlier points', () => {
  const s = withNotes(),
    before = structuredClone(s.result.sections[0]);
  const input = draft(s);
  assert.equal(input.previous.latestSectionId, 's1');
  assert.deepEqual(input.previous.sections[0], {
    id: 's1',
    heading: 'Topic',
    body: before.body
  });
  applyChunk(
    s,
    input,
    answer([section('add', 's1', ['c3'], '- Fourth point.', 'Topic, extended')])
  );
  const after = s.result.sections[0];
  assert.equal(s.result.sections.length, 1);
  assert.equal(after.body, before.body + '\n- Fourth point.', 'the list continues');
  assert.equal(after.heading, 'Topic, extended', 'a better heading replaces the old one');
  assert.equal(after.seconds, 0, 'the section still opens where the idea began');
  assert.deepEqual(after.evidenceIds, ['a', 'b', 'c']);
  assert.equal(s.result.summary, 'Summary one.', 'an empty summary keeps the previous one');
  // A paragraph after a list starts a paragraph of its own.
  const prose = withNotes();
  applyChunk(prose, draft(prose), answer([section('add', 's1', ['c3'], 'A closing remark.')]));
  assert.equal(prose.result.sections[0].body, before.body + '\n\nA closing remark.');
  // A model that returns the whole section as "add" does not write it twice.
  const again = withNotes();
  applyChunk(
    again,
    draft(again),
    answer([section('add', 's1', ['c3'], before.body + '\n- Fourth point.')])
  );
  assert.equal(again.result.sections[0].body, before.body + '\n- Fourth point.');
});

test('a fix replaces a section only when it keeps its substance', () => {
  const s = withNotes(),
    original = s.result.sections[0].body;
  // Much shorter than the original: refused, and the cue it cited goes to the next chunk.
  applyChunk(s, draft(s), answer([section('fix', 's1', ['c3'], '- First point.')]));
  assert.equal(s.result.sections[0].body, original);
  assert.deepEqual(s.carriedCueIds, ['c']);
  // A full corrected body is applied.
  const fixed = original.replace('Second point', 'Second point, corrected,');
  applyChunk(s, draft(s), answer([section('fix', 's1', ['c3'], fixed)]));
  assert.equal(s.result.sections[0].body, fixed);
  assert.ok(s.result.sections[0].evidenceIds.includes('c'));
  assert.equal(LIMITS.fixShare, 0.7);
});

test('sections the learner edited never change; new material lands in a section of its own', () => {
  const s = withNotes();
  s.result.sections[0].body = 'My own explanation.';
  s.userEditedSectionIds = ['s1'];
  const input = draft(s);
  assert.equal(input.previous.sections[0].edited, true);
  assert.equal(input.previous.latestSectionId, '', 'an edited section is never offered to extend');
  s.frames.push({ id: 'frame-z', seconds: 60 });
  assignHandles(s);
  const withFrame = inferenceInput(s, {}, [{ id: 'frame-z', seconds: 60, dataUrl: FRAME }]);
  applyChunk(
    s,
    withFrame,
    answer([section('add', 's1', ['c3', 'f1'], '- Fourth point.')], {
      screenshots: [{ id: 'f1', caption: 'A diagram', sectionId: 's1' }]
    })
  );
  assert.equal(s.result.sections[0].body, 'My own explanation.');
  assert.equal(s.result.sections.length, 2);
  assert.equal(s.result.sections[1].body, '- Fourth point.');
  assert.equal(s.result.screenshots.at(-1).sectionId, s.result.sections[1].id);
  // A fix of an edited section is dropped, and its cue waits for another chance.
  const t = withNotes();
  t.userEditedSectionIds = ['s1'];
  applyChunk(t, draft(t), answer([section('fix', 's1', ['c3'], 'Rewritten '.repeat(20))]));
  assert.equal(t.result.sections[0].body, withNotes().result.sections[0].body);
  assert.deepEqual(t.carriedCueIds, ['c']);
});

test('only a framing opening goes from a line, and the rest is capitalised', () => {
  assert.equal(
    withoutFraming(
      [
        '- The lecture says that jitter spreads retries.',
        '2. This video presents the formula `a = b`.',
        'The speaker also explains why it matters.',
        '- The course uses Python 3.12.',
        'Why the lecture says so stays: the lecture says so.',
        '```',
        'The lecture says keep code as written',
        '```'
      ].join('\n')
    ),
    [
      '- Jitter spreads retries.',
      '2. The formula `a = b`.',
      'Why it matters.',
      '- The course uses Python 3.12.',
      'Why the lecture says so stays: the lecture says so.',
      '```',
      'The lecture says keep code as written',
      '```'
    ].join('\n')
  );
  assert.match(NOTE_INSTRUCTIONS, /the lecture, course, video or speaker says, presents/);
});

// The framing filter also drops whole lines that only
// narrate the recording. Conservative: a line holding any lecture content stays.
test('a line that only narrates the recording goes; a line with any lecture content stays', () => {
  for (const line of [
    'Next step: go to the Solution Explorer.',
    "- Now let's switch back to the browser.",
    "Let's get started.",
    'Let me zoom in.',
    "So let's take a look at the code.",
    "- We'll head over to Visual Studio.",
    "That's it for this video.",
    'See you in the next lecture.',
    'Welcome back.'
  ])
    assert.ok(isChatter(line), line);
  for (const line of [
    // A place of the subject, not of the recording.
    'Then move to the next node.',
    'Go to the left child.',
    'Jump to the end of the loop.',
    'Go to the next page.',
    // Anything more: a file name, a step, code, a bold term, a number, a lead-in.
    'Go to the Startup.cs file.',
    'Next step: go to the Solution Explorer and add a class named Logger.',
    "Let's take a look at how dict.get works.",
    'Navigate to `/admin`.',
    'Go to **Solution Explorer**.',
    'Next, go to the browser tab 2.',
    "Let's take a look:",
    // Opening a tool is a step the learner repeats.
    'Open the Package Manager Console.'
  ])
    assert.ok(!isChatter(line), line);
  assert.equal(
    withoutFraming(
      [
        'Next step: go to the Solution Explorer.',
        '',
        '- Middleware runs in the order it is added.',
        "- Let's switch back to the browser.",
        '- `app.Use` adds inline middleware.',
        '',
        "The lecture says we'll go back to the code.",
        '```',
        "Let's get started.",
        '```',
        'To find it:',
        '- Go to the Solution Explorer.',
        '1. Go to the browser.',
        '- Go to the editor.',
        '  - It is on the left.'
      ].join('\n')
    ),
    [
      '- Middleware runs in the order it is added.',
      '- `app.Use` adds inline middleware.',
      '',
      '```',
      "Let's get started.",
      '```',
      'To find it:',
      '- Go to the Solution Explorer.',
      '1. Go to the browser.',
      '- Go to the editor.',
      '  - It is on the left.'
    ].join('\n')
  );
  // A body of nothing else is kept as written, so a section never loses its only text.
  assert.equal(
    withoutChatter("- Let's get started.\n- Welcome back."),
    "- Let's get started.\n- Welcome back."
  );
  // The cues of a dropped line stay cited by its section.
  const s = lesson([
    said('a', 0, 4, 'Next step, go to the Solution Explorer.'),
    said('b', 4, 50, 'Middleware runs in the order it is added.')
  ]);
  applyChunk(
    s,
    draft(s),
    answer(
      [
        section(
          'new',
          'n1',
          ['c1', 'c2'],
          '- Next step: go to the Solution Explorer.\n- Middleware runs in the order it is added.'
        )
      ],
      { summary: 'S' }
    )
  );
  assert.equal(s.result.sections[0].body, '- Middleware runs in the order it is added.');
  assert.deepEqual(s.result.sections[0].evidenceIds, ['a', 'b']);
  assert.deepEqual([s.carriedCueIds, s.uncoveredCueIds], [[], []]);
});

// An image goes after the bullet whose cues are nearest its time, which keeps that bullet's list,
// or its code and the explanation after it, whole: the image goes after it, and the AI's images
// keep time order through the section.
test('an image goes after the list or code group holding the bullet nearest its time, else at the start', () => {
  const cues = [
    { id: 'a', start: 0, end: 10, text: 'Retries use a growing delay.' },
    { id: 'b', start: 10, end: 20, text: 'Jitter randomises the delay slightly.' },
    { id: 'c', start: 20, end: 30, text: 'Dead letters hold permanent failures.' }
  ];
  const session = {
    cues,
    frames: [
      { id: 'f1', seconds: 12 },
      { id: 'f2', seconds: 29 },
      { id: 'f3', seconds: 5 }
    ]
  };
  const body =
    '- Retries use a growing delay.\n- Jitter randomises the delay slightly.\n- Dead letters hold permanent failures.';
  const image = id => ({ id, caption: id });
  const placed = text =>
    placeImages(
      { body: text, evidenceIds: ['a', 'b', 'c'] },
      [image('f2'), image('f1'), image('f3')],
      session
    );
  // One list: no image between its bullets; all three after it, by time.
  const list = placed(body);
  assert.deepEqual(list.start, []);
  assert.deepEqual(
    list.parts.map(p => [p.text, p.images.map(i => i.id)]),
    [[body, ['f3', 'f1', 'f2']]]
  );
  // Paragraphs apart: each image after the one whose cues are nearest its time.
  assert.deepEqual(
    placed(body.replace(/^- /gm, '').replace(/\n/g, '\n\n')).parts.map(p => [
      p.text,
      p.images.map(i => i.id)
    ]),
    [
      ['Retries use a growing delay.', ['f3']],
      ['Jitter randomises the delay slightly.', ['f1']],
      ['Dead letters hold permanent failures.', ['f2']]
    ]
  );
  // Paragraphs written out of time order: the AI's images still go down the section in time
  // order, where they move least in all (here all three after the middle paragraph).
  const shuffled = placed(
    'Dead letters hold permanent failures.\n\nJitter randomises the delay slightly.\n\nRetries use a growing delay.'
  );
  assert.deepEqual(
    shuffled.parts.map(p => [p.text, p.images.map(i => i.id)]),
    [
      [
        'Dead letters hold permanent failures.\n\nJitter randomises the delay slightly.',
        ['f3', 'f1', 'f2']
      ],
      ['Retries use a growing delay.', []]
    ]
  );
  // No bullet holds a cue: the image opens the section, and the body is whole.
  const none = placeImages({ body, evidenceIds: [] }, [image('f1')], session);
  assert.deepEqual(
    none.start.map(i => i.id),
    ['f1']
  );
  assert.deepEqual(none.parts, [{ text: body, images: [] }]);
  // Without an image the body is untouched.
  assert.deepEqual(placeImages({ body, evidenceIds: ['a'] }, [], session).parts, [
    { text: body, images: [] }
  ]);
  // A numbered list stays whole, and a code block with its lead-in keeps the explanation after it.
  const mixed =
    '1. One\n2. Two\n3. Three\n\nRun it like this:\n\n```js\nrun();\n```\n\nDone.\n\nNext topic.';
  const near = placeImages({ body: mixed, evidenceIds: ['a', 'b', 'c'] }, [image('f1')], {
    cues: [
      { id: 'a', start: 0, end: 10, text: 'Two things' },
      { id: 'b', start: 10, end: 20, text: 'Run it like this' },
      { id: 'c', start: 20, end: 30, text: 'Next topic' }
    ],
    frames: [{ id: 'f1', seconds: 14 }]
  });
  assert.deepEqual(
    near.parts.map(p => [p.text, p.images.map(i => i.id)]),
    [
      ['1. One\n2. Two\n3. Three\n\nRun it like this:\n\n```js\nrun();\n```\n\nDone.', ['f1']],
      ['Next topic.', []]
    ]
  );
  // A bold label (a heading inside a body becomes one) stays with the list it introduces.
  const labelled = placeImages(
    { body: 'Intro text.\n\n**Two things**\n\n- One\n- Two', evidenceIds: ['a', 'b', 'c'] },
    [image('f1')],
    {
      cues: [
        { id: 'a', start: 0, end: 10, text: 'Intro text' },
        { id: 'b', start: 10, end: 20, text: 'Two things' },
        { id: 'c', start: 20, end: 30, text: 'One' }
      ],
      frames: [{ id: 'f1', seconds: 14 }]
    }
  );
  assert.deepEqual(
    labelled.parts.map(p => [p.text, p.images.map(i => i.id)]),
    [['Intro text.\n\n**Two things**\n\n- One\n- Two', ['f1']]]
  );
});

test('the vault note puts each image after the list of its bullet, and the panel uses the same function', async () => {
  const { markdown } = await playLecture('faults');
  const lines = markdown.split('\n');
  const at = lines.findIndex(l => l.includes('frame-faults-012'));
  // Its bullet ("A worker's job can fail") opens the section's one list: it follows the list.
  assert.match(lines[at - 2], /^- If a thousand jobs fail together/, 'after the whole list');
  assert.match(lines[at + 4], /^### Exponential backoff/, 'which ends the section');
  const exp = lines.findIndex(l => l.includes('frame-faults-125'));
  assert.match(lines[exp - 2], /^- The formula/);
  const panel = await readFile(new URL('../../extension/ui/workbench.js', import.meta.url), 'utf8');
  assert.match(panel, /placeImages\(/);
  assert.match(
    await readFile(new URL('../../extension/notes/core.js', import.meta.url), 'utf8'),
    /placeImages\(/
  );
});

test('an add takes the heading it gives, and an edited section keeps its own', () => {
  const s = withNotes();
  applyChunk(s, draft(s), answer([section('add', 's1', ['c3'], '- Added.', 'Covers it all now')]));
  assert.equal(s.result.sections[0].heading, 'Covers it all now');
  const t = withNotes(),
    old = t.result.sections[0].heading;
  t.userEditedSectionIds = ['s1'];
  applyChunk(t, draft(t), answer([section('add', 's1', ['c3'], '- Added.', 'A new heading')]));
  assert.equal(t.result.sections[0].heading, old, 'the learner’s section keeps its heading');
  assert.match(
    NOTE_INSTRUCTIONS,
    /heading that covers the whole section after your addition/,
    'the add rule asks for a covering heading'
  );
});

test('answers that cite evidence or sections that were not supplied are rejected', () => {
  const s = withNotes(),
    input = draft(s);
  assert.throws(
    () => validateGenerated(answer([section('new', 'n1', ['c9'])]), input, s),
    /cites missing evidence/
  );
  assert.throws(
    () => validateGenerated(answer([section('new', 'n1', ['c1'])]), input, s),
    /cites missing evidence/,
    'earlier evidence that was not supplied again'
  );
  assert.throws(
    () => validateGenerated(answer([section('add', 's7', ['c3'])]), input, s),
    /not in previous\.sections/
  );
  assert.throws(() => validateGenerated(answer([section('new', 'n1', [])]), input, s), /must cite/);
  assert.throws(
    () =>
      validateGenerated(
        answer([section('new', 'n1', ['c3'])], {
          screenshots: [{ id: 'f1', caption: 'x', sectionId: 'n1' }]
        }),
        input,
        s
      ),
    /not one of the supplied frames/
  );
  assert.throws(
    () => validateGenerated({ ...answer(), sections: [{ action: 'rewrite' }] }, input, s),
    /action/
  );
});

// Models sometimes write a picture into the text by its short id, which leads nowhere in a note.
test('a picture written into the text is shown with the others, and its short id never stays', () => {
  const s = withNotes(),
    input = draft(s);
  input.images = [
    { id: 'frame-a', h: 'f4', seconds: 41 },
    { id: 'frame-b', h: 'f5', seconds: 44 }
  ];
  const take = (body, screenshots = []) =>
    validateGenerated(
      answer([{ ...section('new', 'n1', ['c3']), body }], { screenshots }),
      input,
      s
    );
  const listed = { id: 'f4', caption: 'The meta system', sectionId: 'n1' };

  // On a line of its own, listed or not: the line goes, and the fuller description stays.
  const own = take('- One.\n\n![Meta system above the systems](f4)\n\n- Two.', [listed]);
  assert.equal(own.sections[0].body, '- One.\n\n- Two.');
  assert.deepEqual(own.screenshots, [
    { id: 'frame-a', caption: 'Meta system above the systems', sectionId: own.sections[0].id }
  ]);
  const more = take('- One.\n- ![A chart](screenshot:f5)\n- Two.', [listed]);
  assert.equal(more.sections[0].body, '- One.\n- Two.');
  assert.deepEqual(
    more.screenshots.map(x => [x.id, x.caption]),
    [
      ['frame-a', 'The meta system'],
      ['frame-b', 'A chart']
    ]
  );
  assert.equal(take('- One.\n\n![[f4|The board]]\n').screenshots[0].caption, 'The board');

  // Its words stay where a sentence needs them, where nothing else was said, and when the frame
  // isn't one of the request's.
  assert.equal(
    take('- The board ![Plan](f4) has three columns.').sections[0].body,
    '- The board Plan has three columns.'
  );
  assert.equal(take('![Only a picture](f4.jpg)').sections[0].body, 'Only a picture');
  const lost = take('- One.\n\n![An older slide](f99)');
  assert.equal(lost.sections[0].body, '- One.\n\nAn older slide');
  assert.deepEqual(lost.screenshots, []);

  // Code that teaches Markdown, and real addresses, stay as written.
  for (const body of [
    '- Write `![alt](f4)` for a picture.',
    '```markdown\n![alt](f4)\n```',
    '- See ![logo](https://example.com/f4.png) and ![x](images/f4.png).'
  ]) {
    assert.equal(take(body).sections[0].body, body);
    assert.deepEqual(take(body).screenshots, []);
  }
});

/* ------------------------------------ Short ids ------------------------------------ */

test('the model sees short ids that stay the same for the lesson and map back to full ids', () => {
  const lecture = loadLecture('demo'),
    { session, inputs } = playRecorded(lecture);
  for (const input of inputs) {
    const text = notePrompt(input).text;
    // No 40-character ids reach the model: not the lesson's, not a cue's or a frame's.
    assert.doesNotMatch(text, /demo-c\d\d|frame-demo|lecture-demo/);
    for (const c of JSON.parse(text).cues) assert.match(c.id, /^c\d+$/);
  }
  // Handles follow the lecture: the n-th cue is c<n> and the n-th frame f<n>, for good.
  lecture.cues.forEach((cue, i) =>
    assert.equal(session.cues.find(c => c.id === cue.id).h, 'c' + (i + 1))
  );
  lecture.frames.forEach((frame, i) =>
    assert.equal(session.frames.find(f => f.id === frame.id).h, 'f' + (i + 1))
  );
  // Stored notes cite full ids; sections Lectrail creates are named by their handle.
  assert.deepEqual(
    session.result.sections.map(s => s.id),
    ['s1', 's2', 's3', 's4', 's5', 's6', 's7']
  );
  assert.ok(
    session.result.sections.every(s => s.evidenceIds.every(id => /^(demo-c|frame-demo)/.test(id)))
  );
  assert.ok(session.result.screenshots.every(f => f.id.startsWith('frame-demo')));
  // A caption import sorts the cues; every cue keeps its handle.
  const sorted = mergeCaptions(session.cues, [said('late', 1, 2, 'An earlier line.')]);
  assert.equal(sorted[1].id, 'late', 'sorted by time');
  for (const cue of session.cues) assert.equal(sorted.find(c => c.id === cue.id).h, cue.h);
  const s = { ...session, cues: sorted };
  assert.equal(assignHandles(s), true);
  assert.equal(
    s.cues.find(c => c.id === 'late').h,
    'c' + (lecture.cues.length + 1),
    'a new cue takes the next handle'
  );
  assert.equal(assignHandles(s), false, 'nothing left to assign');
});

// A lesson whose notes were written before short ids: a section named after its evidence.
function olderLesson() {
  const s = lesson([
    said('cue-aaaa', 0, 30, 'Keys must be hashable.'),
    said('cue-bbbb', 30, 60, 'Collisions share a bucket.')
  ]);
  s.result = {
    sessionId: s.id,
    summary: 'S',
    sections: [
      {
        id: 's-cue-aaaa',
        seconds: 0,
        heading: 'Old',
        body: 'Old body about hashing keys.',
        evidenceIds: ['cue-aaaa']
      }
    ],
    screenshots: [],
    questions: [],
    uncertainties: []
  };
  s.processedCueIds = ['cue-aaaa'];
  s.processedCueVersions = { 'cue-aaaa': cueVersion(s.cues[0]) };
  return s;
}

test('older notes get stable handles without changing the notes, so no revision is recorded', () => {
  const s = olderLesson(),
    notes = JSON.stringify(s.result);
  assert.equal(assignHandles(s), true);
  assert.equal(
    JSON.stringify(s.result),
    notes,
    'the notes are untouched (engine.js saves no revision)'
  );
  assert.deepEqual(s.sectionHandles, { 's-cue-aaaa': 's1' });
  assert.equal(previousNotes(s).latestSectionId, 's1');
  assert.equal(assignHandles(s), false);
  const input = draft(s);
  applyChunk(
    s,
    input,
    answer([section('add', 's1', ['c2'], 'More.'), section('new', 'n1', ['c2'])])
  );
  assert.deepEqual(
    s.result.sections.map(x => [x.id, x.body]),
    [
      ['s-cue-aaaa', 'Old body about hashing keys.\n\nMore.'],
      ['s2', 'Body']
    ]
  );
});

// What a job saved before short ids holds: full ids, notes with full section ids.
function olderInput(s) {
  return {
    sessionId: s.id,
    course: s.course,
    lesson: s.lesson,
    sourceKind: 'video',
    cues: [{ ...s.cues[1], h: undefined }],
    images: [],
    previous: {
      summary: 'S',
      sections: [{ ...s.result.sections[0] }],
      latestSectionId: 's-cue-aaaa',
      questions: [],
      uncertainties: [],
      contextIsPartial: false
    },
    events: [],
    settings: {}
  };
}

test('an answer saved on a job from before short ids applies without a paid retry', () => {
  const s = olderLesson();
  // The earlier schema: the lesson id, start times, a full rewrite of the latest section that
  // restates its own earlier evidence, no actions and no skipped list.
  const saved = {
    sessionId: s.id,
    summary: 'S2',
    sections: [
      {
        id: 's-cue-aaaa',
        seconds: 0,
        heading: 'Old',
        body: 'Old body about hashing keys. More about collisions.',
        evidenceIds: ['cue-aaaa', 'cue-bbbb']
      }
    ],
    screenshots: [],
    questions: [],
    uncertainties: []
  };
  applyChunk(s, olderInput(s), saved);
  assert.equal(s.result.sections[0].body, 'Old body about hashing keys. More about collisions.');
  assert.deepEqual(s.processedCueIds, ['cue-aaaa', 'cue-bbbb']);
  // A current job must still list what it skipped.
  const t = olderLesson();
  const { skipped, ...missing } = answer([section('add', 's1', ['c2'], 'More.')]);
  assert.deepEqual(skipped, []);
  assert.throws(() => validateGenerated(missing, draft(t), t), /skipped must be a list/);
});

test('a job queued before short ids is sent with short ids and the notes as they are now', () => {
  const s = olderLesson(),
    queued = olderInput(s);
  assert.match(notePrompt(queued).text, /cue-bbbb|s-cue-aaaa/, 'as queued it would leak long ids');
  const upgraded = upgradeInput(queued, s);
  const text = notePrompt(upgraded).text;
  assert.doesNotMatch(text, /cue-aaaa|cue-bbbb|lesson-x/);
  assert.deepEqual(
    JSON.parse(text).cues.map(c => c.id),
    ['c2']
  );
  assert.equal(JSON.parse(text).previous.sections[0].id, 's1');
  assert.equal(upgradeInput(upgraded, s), upgraded, 'once is enough');
  assert.equal(s.sectionHandles, undefined, 'the lesson itself is not changed');
  // Its answer maps back through the same ids.
  applyChunk(s, upgraded, answer([section('add', 's1', ['c2'], 'More.')]));
  assert.equal(s.result.sections[0].body, 'Old body about hashing keys.\n\nMore.');
});

/* ------------------------------------- Trigger ------------------------------------- */

test('speech starts a draft; screenshots wait for it, for 20 quiet seconds, for 6 frames or a flush', () => {
  const at = seconds => seconds * 1000;
  const s = lesson([said('a', 0, 20), said('b', 20, 30)], { lastCueAt: at(30) });
  const frame = (id, seconds) => ({ id, seconds, capturedAt: at(seconds) });
  // A new screenshot does not start a draft while the lecture is speaking.
  s.frames.push(frame('f-12', 12));
  assert.equal(draftDue(s, 45, { now: at(31) }), false);
  s.cues.push(said('c', 30, 46));
  s.lastCueAt = at(46);
  assert.equal(draftDue(s, 45, { now: at(46) }), true, '46 s of new speech');
  // The screenshot rides with that draft.
  assert.deepEqual(
    draftFrames(s).map(f => f.id),
    ['f-12']
  );
  s.processedCueIds = ['a', 'b', 'c'];
  s.processedCueVersions = Object.fromEntries(s.cues.map(c => [c.id, cueVersion(c)]));
  s.processedFrameIds = ['f-12'];
  // A silent demo: frames wait until 20 s pass with no new speech.
  s.frames.push(frame('f-50', 50));
  assert.equal(draftDue(s, 45, { now: at(66) }), false, '16 s of quiet');
  assert.equal(
    draftDue(s, 45, { now: at(70) }),
    true,
    `${DRAFT_RULES.quietSeconds} s of quiet with a frame waiting`
  );
  // While audio is being transcribed the wait is 30 s longer, then cues decide: transcription
  // runs every few seconds even through silence.
  assert.equal(draftDue(s, 45, { now: at(70), transcribing: true }), false);
  assert.equal(draftDue(s, 45, { now: at(99), transcribing: true }), false);
  assert.equal(draftDue(s, 45, { now: at(100), transcribing: true }), true);
  // Speech after the frame resets the wait: the frame joins the next speech draft.
  s.cues.push(said('d', 52, 68));
  s.lastCueAt = at(68);
  assert.equal(draftDue(s, 45, { now: at(70) }), false);
  // Six waiting screenshots start a draft at once, and a draft sends at most the frame budget.
  for (const t of [53, 54, 55, 56, 57]) s.frames.push(frame('f-' + t, t));
  assert.equal(draftDue(s, 45, { now: at(70) }), true);
  s.frames.push(frame('f-58', 58));
  // A draft sends everything waiting up to the frame budget, and the rest waits.
  assert.equal(draftFrames(s).length, 7);
  for (const t of [59, 60, 61]) s.frames.push(frame('f-' + t, t));
  assert.equal(draftFrames(s).length, FRAME_BUDGET);
  // A flush drafts whatever is left, frames included.
  const tail = lesson([said('a', 0, 5)], { lastCueAt: at(5), frames: [frame('f', 3)] });
  assert.equal(draftDue(tail, 45, { now: at(6) }), false);
  assert.equal(draftDue(tail, 45, { flush: true }), true);
  const framesOnly = {
    ...tail,
    processedCueIds: ['a'],
    processedCueVersions: { a: cueVersion(tail.cues[0]) }
  };
  assert.equal(draftDue(framesOnly, 45, { flush: true }), true, 'a waiting frame alone');
  // Excluded screenshots never count.
  assert.equal(
    draftDue({ ...framesOnly, frames: [{ ...frame('f', 3), excluded: true }] }, 45, {
      flush: true
    }),
    false
  );
});

test('after a rewind, replayed speech is quiet: the wait runs on the play clock, not the player position', () => {
  // Heard up to 10:00, rewound to 1:40; a screenshot waits while known captions replay.
  const s = lesson([said('late', 590, 594)], {
    processedCueIds: ['late'],
    lastCueAt: 1_000_000,
    lastSeconds: 160,
    frames: [{ id: 'shot', seconds: 100, capturedAt: 1_005_000 }]
  });
  s.processedCueVersions = { late: cueVersion(s.cues[0]) };
  // Replaying a cue the lesson already holds brings nothing new, so the quiet clock keeps going.
  assert.equal(addCue(s.cues, { ...s.cues[0] }), false);
  assert.equal(addCue(s.cues, said('new', 161, 165, 'A new line.')), true);
  s.cues.pop();
  assert.equal(draftDue(s, 45, { now: 1_020_000 }), false, '15 s after the screenshot');
  assert.equal(draftDue(s, 45, { now: 1_025_000 }), true, '20 s after it');
});

test('quiet counts only while the video plays, so a paused video starts no draft', () => {
  const tick = (wall, paused = false) => ({ wall, paused });
  // Playing: the clock follows the wall clock; paused, or between recordings, it stands still.
  assert.equal(advancePlayClock(0, null, tick(1000), 1000), 0, 'the first tick of a recording');
  assert.equal(advancePlayClock(0, tick(1000), tick(2000), 2000), 1000);
  assert.equal(advancePlayClock(5000, tick(1000), tick(2000, true), 2000), 5000, 'paused');
  assert.equal(advancePlayClock(5000, tick(1000, true), tick(2000), 2000), 5000, 'resuming');
  assert.equal(advancePlayClock(5000, tick(1000), tick(600000), 600000), 8000, 'after a sleep');
  // A screenshot waits; the learner pauses the video for a minute. No draft starts.
  const s = lesson([said('a', 0, 10)], {
    processedCueIds: ['a'],
    lastCueAt: 10000,
    playClock: 12000,
    frames: [{ id: 'shot', seconds: 12, capturedAt: 12000 }]
  });
  s.processedCueVersions = { a: cueVersion(s.cues[0]) };
  let previous = tick(0);
  for (let wall = 1000; wall <= 60000; wall += 1000) {
    s.playClock = advancePlayClock(s.playClock, previous, tick(wall, true), wall);
    previous = tick(wall, true);
  }
  assert.equal(s.playClock, 12000);
  assert.equal(draftDue(s, 45), false, 'a paused video is not quiet');
  // The frames go with the flush when recording pauses or the lecture ends…
  assert.equal(draftDue(s, 45, { flush: true }), true);
  // …or, once the video plays on, with the next draft after 20 s of playing without new speech.
  for (let wall = 61000; wall <= 81000; wall += 1000) {
    s.playClock = advancePlayClock(s.playClock, previous, tick(wall), wall);
    previous = tick(wall);
  }
  assert.equal(s.playClock, 32000);
  assert.equal(draftDue(s, 45), true);
});

test('only a recorded lecture that stopped recording drafts what is left after an answer', () => {
  assert.equal(recordedLecture({ lastSeconds: 120 }), true, 'a recorded video lecture');
  assert.equal(recordedLecture({ sourceKind: 'video', lastSeconds: 0 }), true);
  for (const sourceKind of ['pdf', 'text', 'article'])
    assert.equal(recordedLecture({ sourceKind, lastSeconds: 3 }), false, sourceKind);
  assert.equal(
    recordedLecture({ sourceKind: 'video' }),
    false,
    'a lesson never recorded (imported captions only) keeps one draft per Update notes now'
  );
});

test('a flush never drops screenshots: more than six are drafted six at a time', () => {
  const frames = Array.from({ length: 9 }, (_, i) => ({ id: 'shot-' + i, seconds: i + 1 }));
  const lecture = {
    session: {
      id: 'many',
      course: 'C',
      lesson: 'L',
      duration: 12,
      platform: 'youtube',
      url: 'https://www.youtube.com/watch?v=m'
    },
    settings: {},
    cues: [said('only', 0, 12, 'A short silent demo.')],
    frames: frames.map(f => ({ ...f, kind: 'screen', shows: 'A screen.' })),
    answers: []
  };
  const sent = [];
  for (const step of lectureDrafts(lecture)) {
    sent.push(step.input.images.map(f => f.id));
    applyChunk(
      step.session,
      step.input,
      answer(
        [
          section('new', 'n1', [
            ...step.input.cues.map(c => c.h),
            ...step.input.images.map(f => f.h)
          ])
        ],
        { summary: 'S' }
      )
    );
  }
  assert.deepEqual(
    sent.map(x => x.length),
    [6, 3]
  );
  assert.deepEqual(sent.flat().sort(), frames.map(f => f.id).sort());
});

test('the trigger cuts the reference lectures into far fewer drafts than one per screenshot', () => {
  const counts = Object.fromEntries(LECTURES.map(name => [name, loadLecture(name).answers.length]));
  assert.deepEqual(counts, { intro: 3, dictionaries: 7, overview: 3, demo: 5, clip: 1, faults: 7 });
  // The demo's silent stretch while the assistant works ends in a draft of its own.
  const demo = loadLecture('demo');
  const at = [];
  for (const step of lectureDrafts(demo)) {
    applyChunk(step.session, step.input, demo.answers[step.index]);
    at.push(step.seconds);
  }
  assert.deepEqual(at, [50, 96, 130, 175, 205]);
  // A remembered flush still drafts once the open chunk is applied (engine.js).
  const s = lesson([said('a', 0, 50), said('b', 50, 55)], {
    processedCueIds: ['a'],
    flushPending: true
  });
  s.processedCueVersions = { a: cueVersion(s.cues[0]) };
  assert.equal(draftPlan(s, [], 45).due, true);
});

/* ------------------------------ Lecture-wide limits ------------------------------ */

test('review questions and doubts are capped for the whole lecture, never per call only', () => {
  const empty = {
    sessionId: 's',
    summary: 'S',
    sections: [],
    screenshots: [],
    questions: [],
    uncertainties: []
  };
  const delta = extra => ({ ...empty, sections: [], screenshots: [], ...extra });
  // At most one new question per call.
  let notes = mergeGenerated(null, delta({ questions: ['Q1 about alpha?', 'Q2 about beta?'] }), {
    duration: 3600
  });
  assert.deepEqual(notes.questions, ['Q1 about alpha?']);
  // About one per two minutes of lecture, at most eight.
  assert.deepEqual(
    [questionLimit(38), questionLimit(130), questionLimit(285), questionLimit(3600)],
    [1, 2, 3, 8]
  );
  for (let i = 2; i < 12; i++)
    notes = mergeGenerated(
      notes,
      delta({ questions: [`Why does case ${'x'.repeat(i)} differ?`] }),
      { duration: 3600 }
    );
  assert.equal(notes.questions.length, LIMITS.questions);
  const short = mergeGenerated(null, delta({ questions: ['A?'] }), { duration: 100 });
  assert.deepEqual(
    mergeGenerated(short, delta({ questions: ['B?'] }), { duration: 100 }).questions,
    ['A?'],
    'a 100 s clip keeps one'
  );
  // Earlier questions, the learner's included, are never dropped, even past the limit.
  const many = { ...empty, questions: Array.from({ length: 10 }, (_, i) => `Mine ${i}?`) };
  assert.equal(
    mergeGenerated(many, delta({ questions: ['New?'] }), { duration: 60 }).questions.length,
    10
  );
  // A rewording of an earlier question is a repeat.
  const asked = {
    ...empty,
    questions: [
      'What advantage might an interactive audio overview offer over a passive one for interview preparation?'
    ]
  };
  const reworded =
    'Why might an interactive audio overview help more than a passive one when preparing for an interview?';
  assert.equal(similar(asked.questions[0], reworded), true);
  assert.deepEqual(
    mergeGenerated(asked, delta({ questions: [reworded] }), { duration: 600 }).questions,
    asked.questions
  );
  assert.equal(
    similar('What does Counter(words) return?', 'What does counts.get(word, 0) return?'),
    false
  );
  // Needs verification: at most three for the lecture.
  let doubts = empty;
  for (const doubt of [
    'The term "pie thon" is probably "Python".',
    'The claimed O(n log n) cost of the loop looks wrong; a single pass is O(n).',
    'Insertion order is guaranteed from Python 3.7, not 3.6.',
    'A fourth real doubt about the merge step being cut off.'
  ])
    doubts = mergeGenerated(doubts, delta({ uncertainties: [doubt] }), { duration: 600 });
  assert.equal(doubts.uncertainties.length, LIMITS.uncertainties);
});

test('doubts that are not about the content are dropped; real ones are kept', () => {
  for (const boilerplate of [
    'Caption timings are approximate.',
    'The course title is metadata, not lesson content.',
    'How the export feature works was not demonstrated in this segment.',
    'The claim that it saves hours is the presenter’s; no measurement was shown.',
    'The figure of 30 minutes is the speaker’s own description.',
    'The seek at about 15.1 seconds may have skipped content.',
    'The exact steps after the name form were not shown and should be checked on the current page.',
    'The available options may change over time, so confirm them on the current page.',
    'The segment does not verify the accuracy of the generated summary.',
    'The time saved was not measured.',
    'Check the current sign-up flow before relying on these steps.'
  ])
    assert.equal(isBoilerplate(boilerplate), true, boilerplate);
  for (const doubt of [
    'The term "pie thon" is probably "Python".',
    'The claimed O(n log n) cost of the loop looks wrong; a single pass is O(n).',
    'Insertion order is guaranteed from Python 3.7, not 3.6.',
    'The EXIF metadata field is DateTimeOriginal, not DateTaken.',
    'The time complexity is described as approximately O(n), but the nested loop makes it O(n²).',
    'The explanation of the merge step is cut off before the final comparison.',
    'The code on screen calls fetchAll() but the narration says fetch_all(); one of them is wrong.',
    'The --save-dev flag shown is outdated; current npm uses -D.'
  ])
    assert.equal(isBoilerplate(doubt), false, doubt);
});

/* ------------------------------- Templates and titles ------------------------------- */

test('the default and visual templates ask for no audit labels', () => {
  assert.equal(
    PROFILE_TEMPLATES.general,
    'Explain each idea clearly with the examples the lecture uses.'
  );
  assert.equal(
    PROFILE_TEMPLATES.visual,
    'Describe only visible steps, tools and changes. Do not infer hidden actions, speech or intent from screenshots.'
  );
  for (const template of Object.values(PROFILE_TEMPLATES))
    assert.doesNotMatch(
      template,
      /source statements?|uncertainty|label .*interpretation|qualifications/i
    );
});

test('a lecture named after its course keeps a provisional title until the page names it', () => {
  const course = 'Home Energy Audits';
  assert.equal(provisionalTitle({ course, lesson: course }), true, 'the course title');
  assert.equal(
    provisionalTitle({ course, lesson: 'Welcome', lessonProvisional: true }),
    true,
    'the document title'
  );
  assert.equal(provisionalTitle({ course, lesson: 'Welcome', lessonProvisional: false }), false);
  // A video on its own is named after itself: the page says that is no stand-in.
  assert.equal(provisionalTitle({ course, lesson: course, lessonProvisional: false }), false);
  // Started while the sidebar has not marked the lecture yet: provisional.
  const early = { course, lesson: course, lessonProvisional: true };
  assert.deepEqual(
    startingTitle({ typed: course, detected: course, sample: early, module: 'Intro' }),
    {
      lesson: course,
      pendingTitle: {
        lesson: course,
        numbers: {},
        provisional: course,
        module: 'Intro',
        standIn: true
      }
    }
  );
  // The sidebar caught up between connecting and starting: the lecture's own title is used.
  const named = { course, lesson: 'Welcome to the course', lessonProvisional: false };
  assert.deepEqual(startingTitle({ typed: course, detected: course, sample: named }), {
    lesson: 'Welcome to the course'
  });
  // A title the learner typed is always kept.
  assert.deepEqual(startingTitle({ typed: 'My title', detected: course, sample: early }), {
    lesson: 'My title'
  });
  // A lecture saved under the course title is fixed on its next start; any other keeps its own.
  assert.equal(
    startingTitle({
      typed: course,
      detected: course,
      sample: named,
      stored: { course, lesson: course }
    }).lesson,
    'Welcome to the course'
  );
  assert.deepEqual(
    startingTitle({
      typed: 'Renamed',
      detected: 'Renamed',
      sample: named,
      stored: { course, lesson: 'Renamed' }
    }),
    { lesson: 'Renamed' }
  );
});

test('the stored notes still validate after every draft', () => {
  for (const name of LECTURES) {
    const { session } = playRecorded(loadLecture(name));
    assert.doesNotThrow(() => validateResult(session.result, session), name);
    assert.ok(!('h' in session.result), name);
  }
  // The engine's whole step, used by the tests too.
  const s = lesson([said('a', 0, 50)]);
  const fields = applyDraft(s, draft(s), answer([section('new', 'n1', ['c1'])], { summary: 'S' }));
  assert.deepEqual(Object.keys(fields).sort(), [
    'carriedCueIds',
    'processedCueIds',
    'processedCueVersions',
    'processedFrameIds',
    'repeatsDropped',
    'result',
    'skippedCueIds',
    'uncoveredCueIds',
    'unusedFrameIds'
  ]);
});

/* ------------------------------ Held answers and guards ------------------------------ */

// Two chunks built against the same notes; the second waits for review while the first, which
// had failed, is retried and applied. Merging the second then must keep the first's text.
test('a reviewed answer merges into the notes as they are when it is merged', () => {
  const s = lesson([
    said('a', 0, 10, 'Keys must be hashable.'),
    said('b', 10, 20, 'Collisions share a bucket.'),
    said('c', 20, 30, 'get returns a default.'),
    said('d', 30, 40, 'Other topic.')
  ]);
  s.result = {
    sessionId: s.id,
    summary: 'S',
    sections: [
      {
        id: 's1',
        seconds: 0,
        heading: 'Hashing',
        body: 'Point A about hashing keys.',
        evidenceIds: ['a']
      },
      { id: 's2', seconds: 30, heading: 'Other', body: 'Other topic.', evidenceIds: ['d'] }
    ],
    screenshots: [],
    questions: [],
    uncertainties: []
  };
  s.processedCueIds = ['a', 'd'];
  s.processedCueVersions = { a: cueVersion(s.cues[0]), d: cueVersion(s.cues[3]) };
  const only = id => ({ ...s, cues: s.cues.filter(c => c.id === id) });
  const inputA = draft(only('b')),
    inputB = draft(only('c'));
  const answerA = answer([
      section('add', 's1', ['c2'], 'Point B about collisions.'),
      section('new', 'n1', ['c2'], 'Chunk A material on tuples as keys.', 'Topic from chunk A')
    ]),
    answerB = answer([
      section('add', 's1', ['c3'], 'Point C about get defaults.'),
      section('new', 'n1', ['c3'], 'Chunk B material on sets.', 'Topic from chunk B')
    ]);
  // The learner edits s2 meanwhile, so B is held for review (engine.js stores the answer).
  s.result.sections[1].body = 'My own words on the other topic.';
  s.userEditedSectionIds = ['s2'];
  // A is retried and applied first.
  applyChunk(s, inputA, answerA);
  // B is merged later, through the same checks, into the notes as they are now.
  const preview = validateGenerated(answerB, inputB, s);
  assert.deepEqual(
    preview.sections.map(x => [x.action, x.id]),
    [
      ['add', 's1'],
      ['new', 's4']
    ]
  );
  applyChunk(s, inputB, answerB);
  const byId = Object.fromEntries(s.result.sections.map(x => [x.id, x]));
  assert.equal(
    byId.s1.body,
    'Point A about hashing keys.\n\nPoint B about collisions.\n\nPoint C about get defaults.'
  );
  assert.equal(byId.s3.heading, 'Topic from chunk A', "A's section is not overwritten");
  assert.equal(byId.s4.heading, 'Topic from chunk B', 'B takes a new id');
  assert.equal(byId.s2.body, 'My own words on the other topic.');
  assert.deepEqual(byId.s1.evidenceIds, ['a', 'b', 'c']);
});

test('cues the last chunk of a lecture leaves out get their second pass at the flush', () => {
  const lecture = {
    session: {
      id: 'end',
      course: 'C',
      lesson: 'L',
      duration: 30,
      platform: 'youtube',
      url: 'https://www.youtube.com/watch?v=e'
    },
    settings: {},
    cues: [said('a', 0, 10), said('b', 10, 20), said('c', 20, 30)],
    frames: [],
    answers: []
  };
  const sent = [];
  let session;
  for (const step of lectureDrafts(lecture)) {
    sent.push(step.input.cues.map(c => c.h));
    // The model cites the first two cues and leaves the last one out, twice.
    const cited = step.input.cues.map(c => c.h).filter(h => h !== 'c3');
    applyChunk(
      step.session,
      step.input,
      answer(cited.length ? [section('new', 'n1', cited)] : [], { summary: 'S' })
    );
    session = step.session;
  }
  assert.deepEqual(sent, [['c1', 'c2', 'c3'], ['c3']]);
  assert.deepEqual(session.uncoveredCueIds, ['c']);
  assert.deepEqual(session.carriedCueIds, []);
});

test('cues that arrive at once (a forward seek, a resumed lecture) are drafted in turn and none is lost', () => {
  // Ten minutes of captions handed over in one sample (content.js: every cue up to the furthest
  // position), into a lesson that already holds its first minute from an earlier recording.
  const caption = i => ({ start: i * 2, end: i * 2 + 2, text: `Sentence ${i}.`, source: 'cc' });
  const s = lesson([]);
  for (let i = 0; i < 30; i++) addCue(s.cues, { ...caption(i), id: 'held-' + i });
  s.processedCueIds = s.cues.map(c => c.id);
  s.processedCueVersions = Object.fromEntries(s.cues.map(c => [c.id, cueVersion(c)]));
  const added = Array.from({ length: 300 }, (_, i) => addCue(s.cues, caption(i)));
  assert.equal(added.filter(Boolean).length, 270, 'what the lesson holds is not added again');
  const sent = [];
  // Each answer cites all but the last cue it was sent, which is carried to the next chunk.
  const reply = input => {
    sent.push(input.cues.map(c => c.id));
    const cited = input.cues.map(c => c.h).slice(0, -1);
    applyChunk(
      s,
      input,
      answer(cited.length ? [section('new', 'n1', cited)] : [], { summary: 'S' })
    );
  };
  // The engine drafts again after each answer while new text spans the window.
  while (draftDue(s, 45)) reply(draft(s));
  assert.deepEqual(
    sent.map(ids => ids.length),
    [160, 111],
    'at most 160 cues a request, the rest in the next'
  );
  // Leaving the lecture gives the last carried cue its pass.
  s.left = true;
  assert.equal(draftDue(s, 45, { flush: true }), true);
  reply(draft(s));
  const fresh = s.cues.slice(30).map(c => c.id);
  assert.deepEqual(new Set(sent.flat()), new Set(fresh), 'every cue of the batch was sent');
  assert.ok(fresh.every(id => s.processedCueIds.includes(id)));
  assert.equal(draftDue(s, 45, { flush: true }), false);
});

test('add and fix may name only sections the request showed', () => {
  const sections = Array.from({ length: 14 }, (_, i) => ({
    id: 's' + (i + 1),
    seconds: i * 10,
    heading: 'H' + i,
    body: `Original content of section ${i} with several important points.`,
    evidenceIds: ['k' + i]
  }));
  const s = lesson(
    Array.from({ length: 16 }, (_, i) => said('k' + i, i * 10, i * 10 + 4)),
    { processedCueIds: Array.from({ length: 14 }, (_, i) => 'k' + i) }
  );
  s.processedCueVersions = Object.fromEntries(s.cues.slice(0, 14).map(c => [c.id, cueVersion(c)]));
  s.result = {
    sessionId: s.id,
    summary: 'x',
    sections,
    screenshots: [],
    questions: [],
    uncertainties: []
  };
  const input = draft(s);
  assert.deepEqual(
    input.previous.sections.map(x => x.id),
    sections.slice(2).map(x => x.id)
  );
  for (const action of ['fix', 'add'])
    assert.throws(
      () =>
        validateGenerated(
          answer([
            section(action, 's1', ['c15'], 'Totally different text about cue fifteen here.')
          ]),
          input,
          s
        ),
      /not in previous\.sections/
    );
});

test('a fix that drops points is refused even when it keeps most of the length', () => {
  const bullets = n =>
    Array.from({ length: n }, (_, i) => `- bullet number ${i} with some explanatory words`).join(
      '\n'
    );
  const s = lesson([said('a', 0, 20), said('b', 20, 40)]);
  s.cues = s.cues.slice(0, 1);
  applyChunk(
    s,
    draft(s),
    answer([section('new', 'n1', ['c1'], bullets(8), 'H')], { summary: 'S' })
  );
  s.cues.push(said('b', 20, 40));
  // Six of the eight bullets: 75% of the length, but two points gone.
  applyChunk(s, draft(s), answer([section('fix', 's1', ['c2'], bullets(6))]));
  assert.equal(s.result.sections[0].body, bullets(8));
  assert.deepEqual(s.carriedCueIds, ['b'], 'its cue waits for another chance');
  assert.equal(fixAccepted({ body: bullets(8) }, { body: bullets(8) + '\n- one more' }), true);
});

test('an empty add credits nothing, and a whole section returned as add is a guarded fix', () => {
  const s = lesson([said('a', 0, 20), said('b', 20, 40), said('c', 40, 60)]);
  s.cues = s.cues.slice(0, 1);
  const body = 'Dictionaries map keys to values. Keys must be hashable.';
  applyChunk(s, draft(s), answer([section('new', 'n1', ['c1'], body, 'Dicts')], { summary: 'S' }));
  s.cues.push(said('b', 20, 40), said('c', 40, 60));
  // An add with no text: a better heading only; its cues are not covered.
  applyChunk(s, draft(s), answer([section('add', 's1', ['c2', 'c3'], '', 'Dictionaries')]));
  assert.deepEqual(
    [s.result.sections[0].heading, s.result.sections[0].body],
    ['Dictionaries', body]
  );
  assert.deepEqual(s.result.sections[0].evidenceIds, ['a']);
  assert.deepEqual(s.carriedCueIds, ['b', 'c']);
  // The whole section again, its first sentence reworded, with one new point: not appended.
  const rewrite =
    'A dictionary maps keys to values. Keys must be hashable. Use get() for defaults.';
  applyChunk(s, draft(s), answer([section('add', 's1', ['c2', 'c3'], rewrite)]));
  assert.equal(s.result.sections[0].body, rewrite);
  assert.deepEqual(s.carriedCueIds, []);
  // Not every sentence again: appended, since a repeat is safer than a loss…
  const long =
    'Dictionaries map keys to values. Keys must be hashable. Lists are not hashable. Tuples of hashable items are.';
  const extend = body => {
    const t = lesson([said('a', 0, 20), said('b', 20, 40)]);
    t.cues = t.cues.slice(0, 1);
    applyChunk(
      t,
      draft(t),
      answer([section('new', 'n1', ['c1'], long, 'Dicts')], { summary: 'S' })
    );
    t.cues.push(said('b', 20, 40));
    applyChunk(t, draft(t), answer([section('add', 's1', ['c2'], body)]));
    return t;
  };
  const partly =
    'Dictionaries map keys to values. Keys must be hashable. Sets are not hashable either.';
  let t = extend(partly);
  assert.equal(t.result.sections[0].body, `${long}\n\n${partly}`);
  assert.deepEqual(t.carriedCueIds, []);
  // …but a line whose every sentence the section already holds is a repeat: it is dropped, and
  // its cue stays cited by the section that says it.
  t = extend('Dictionaries map keys to values. Keys must be hashable. Lists are not hashable.');
  assert.equal(t.result.sections[0].body, long);
  assert.deepEqual(t.result.sections[0].evidenceIds, ['a', 'b']);
  assert.deepEqual([t.carriedCueIds, t.repeatsDropped], [[], 1]);
});

test('a section that grows keeps every image chosen for it; the policy is the prompt’s job', () => {
  const s = lesson([said('a', 0, 20), said('b', 20, 40)]);
  s.cues = s.cues.slice(0, 1);
  s.frames = [{ id: 'shot-1', seconds: 10 }];
  assignHandles(s);
  const one = inferenceInput(s, {}, [{ id: 'shot-1', seconds: 10, dataUrl: FRAME }]);
  applyChunk(
    s,
    one,
    answer([section('new', 'n1', ['c1', 'f1'], 'First code screen.')], {
      summary: 'S',
      screenshots: [{ id: 'f1', caption: 'First code', sectionId: 'n1' }]
    })
  );
  s.cues.push(said('b', 20, 40));
  s.frames.push({ id: 'shot-2', seconds: 30 });
  assignHandles(s);
  const two = inferenceInput(s, {}, [{ id: 'shot-2', seconds: 30, dataUrl: FRAME }]);
  applyChunk(
    s,
    two,
    answer([section('add', 's1', ['c2', 'f2'], 'Second code screen.')], {
      screenshots: [{ id: 'f2', caption: 'Second code', sectionId: 's1' }]
    })
  );
  assert.deepEqual(
    s.result.screenshots.map(f => [f.id, f.sectionId]),
    [
      ['shot-1', 's1'],
      ['shot-2', 's1']
    ]
  );
  assert.match(NOTE_INSTRUCTIONS, /following preferences\.screenshotPolicy/);
});

test('a screenshot left after every caption is noted does not send the captions as new', () => {
  const s = lesson([said('a', 0, 20), said('b', 20, 40)], {
    frames: [{ id: 'x1', seconds: 45 }]
  });
  const shot = [{ id: 'x1', seconds: 45, dataUrl: FRAME }];
  // Before there are notes, the captions go as cues, whatever became of them.
  const before = inferenceInput({ ...s, processedCueIds: ['a', 'b'] }, {}, shot);
  assert.equal(before.cues.length, 2);
  assert.equal('heard' in before, false);
  applyChunk(s, inferenceInput(s, {}, []), answer([section('new', 'n1', ['c1', 'c2'], 'Speech.')]));
  assert.equal(notesCurrent(s), false, 'the screenshot still waits');
  const input = inferenceInput(s, {}, shot),
    sent = JSON.parse(notePrompt(input).text);
  assert.deepEqual(sent.cues, []);
  assert.equal(sent.previous.captionsAlreadyNoted, s.cues.map(c => c.text).join(' '));
  assert.equal(sent.previous.sections.length, 1);
  assert.deepEqual(
    sent.frames.map(f => f.t),
    [45]
  );
  // Interval, a lean draft and Hybrid pass them on too.
  for (const other of [
    intervalInput(input),
    leanInput(input),
    hybridInput(input, { lean: true, savingUsd: 1e-5 }, 0)
  ])
    assert.equal(
      JSON.parse(notePrompt(other).text).previous.captionsAlreadyNoted,
      sent.previous.captionsAlreadyNoted
    );
  // What the screenshot shows is still written, and nothing is carried or left uncovered.
  applyChunk(s, input, answer([section('add', 's1', ['f1'], '- A new slide.')]));
  assert.equal(s.result.sections[0].body, 'Speech.\n\n- A new slide.');
  assert.deepEqual([s.carriedCueIds, s.uncoveredCueIds], [[], []]);
  assert.equal(notesCurrent(s), true);
  assert.equal(notesCurrent({ ...s, generationPaused: true }), false);
  assert.equal(notesCurrent({ ...s, cues: [...s.cues, said('c', 50, 60)] }), false);
  // A new caption brings the ordinary request back.
  s.cues.push(said('c', 50, 60));
  assignHandles(s);
  const next = inferenceInput(s, {}, shot, { whole: true });
  assert.deepEqual(
    next.cues.map(c => c.id),
    ['c']
  );
  assert.equal('captionsAlreadyNoted' in JSON.parse(notePrompt(next).text).previous, false);
});

test('screenshots drafted without speech that the notes do not use are counted', () => {
  const s = lesson([said('a', 0, 20)], {
    processedCueIds: ['a'],
    frames: [
      { id: 'x1', seconds: 30 },
      { id: 'x2', seconds: 40 }
    ]
  });
  s.processedCueVersions = { a: cueVersion(s.cues[0]) };
  applyChunk(s, draft(s), answer([section('new', 'n1', ['c1'], 'Speech.')], { summary: 'S' }));
  const frames = inferenceInput(s, {}, [
    { id: 'x1', seconds: 30, dataUrl: FRAME },
    { id: 'x2', seconds: 40, dataUrl: FRAME }
  ]);
  applyChunk(s, frames, answer());
  assert.deepEqual(s.unusedFrameIds, ['x1', 'x2']);
  assert.deepEqual(s.processedFrameIds, ['x1', 'x2'], 'they do not trigger drafts again');
  assert.equal(noteCoverage(s).unusedFrames, 2);
  assert.equal(
    noteCoverageText(s),
    'Notes cover about 100% of the captions sent so far. 2 screenshots not used in the notes. '
  );
  // Frames sent beside speech count too, whatever the draft: here a talking head and a slide
  // the notes use. No extra call is made for them.
  const t = lesson([said('a', 0, 20)], {
    frames: [
      { id: 'head', seconds: 5 },
      { id: 'slide', seconds: 9 }
    ]
  });
  applyChunk(
    t,
    inferenceInput(t, {}, [
      { id: 'head', seconds: 5, dataUrl: FRAME },
      { id: 'slide', seconds: 9, dataUrl: FRAME }
    ]),
    answer([section('new', 'n1', ['c1', 'f2'])], { summary: 'S' })
  );
  assert.deepEqual(t.unusedFrameIds, ['head']);
  assert.equal(
    noteCoverageText(t),
    'Notes cover about 100% of the captions sent so far. 1 screenshot not used in the notes. '
  );
});

test('a stand-in title clears once the page names the lecture, even with the same words', () => {
  const course = 'Home Energy Audits';
  // The document title stood in, and it was the lecture's own title after all.
  const docTitle = { course, lesson: 'Adding sources', lessonProvisional: true };
  const s = {
    ...startingTitle({ typed: 'Adding sources', detected: 'Adding sources', sample: docTitle })
  };
  assert.equal(s.pendingTitle.standIn, true);
  const sidebar = {
    course,
    lesson: 'Adding sources',
    lessonProvisional: false,
    sectionNumber: 2,
    lectureNumber: 5,
    lectureInSection: 2
  };
  updateTitle(s, docTitle);
  assert.ok(s.pendingTitle, 'a stand-in alone keeps it pending');
  updateTitle(s, sidebar);
  assert.equal(s.pendingTitle, undefined);
  assert.deepEqual([s.lesson, s.sectionNumber, s.lectureNumber], ['Adding sources', 2, 5]);
  // The course title stood in: a document title improves it, the sidebar title ends it.
  const t = {
    ...startingTitle({ typed: course, detected: course, sample: { course, lesson: course } })
  };
  updateTitle(t, { course, lesson: 'Welcome', lessonProvisional: true });
  assert.deepEqual([t.lesson, !!t.pendingTitle], ['Welcome', true]);
  updateTitle(t, {
    course,
    lesson: 'Welcome to the course',
    lessonProvisional: false,
    lectureNumber: 1
  });
  assert.deepEqual(
    [t.lesson, t.pendingTitle, t.lectureNumber],
    ['Welcome to the course', undefined, 1]
  );
  // A title the learner changed meanwhile stays theirs.
  const u = {
    ...startingTitle({ typed: course, detected: course, sample: { course, lesson: course } })
  };
  u.lesson = 'My name for it';
  updateTitle(u, { course, lesson: 'Welcome to the course', lessonProvisional: false });
  assert.deepEqual([u.lesson, u.pendingTitle], ['My name for it', undefined]);
  // Auto-advance: while the sidebar still names the previous lecture, nothing is taken.
  const v = {
    lesson: 'Previous lecture',
    pendingTitle: {
      lesson: 'Previous lecture',
      numbers: { lectureNumber: 4 },
      provisional: 'Previous lecture',
      module: ''
    }
  };
  updateTitle(v, {
    course,
    lesson: 'Previous lecture',
    lessonProvisional: false,
    lectureNumber: 4
  });
  assert.ok(v.pendingTitle);
  assert.equal(v.lectureNumber, undefined);
});

/* --------------------------------- More merge cases --------------------------------- */

// An "add" on the same topic as a short section reuses its words.
test('a genuine add is appended even when it reuses the section’s words', () => {
  const add = (old, body) =>
    mergeGenerated(
      {
        sessionId: 'L',
        summary: '',
        sections: [{ id: 's1', seconds: 0, heading: 'H', body: old, evidenceIds: ['cue-1'] }],
        screenshots: [],
        questions: [],
        uncertainties: []
      },
      {
        sessionId: 'L',
        summary: '',
        sections: [
          { action: 'add', id: 's1', seconds: 9, heading: 'H', body, evidenceIds: ['cue-2'] }
        ],
        screenshots: [],
        questions: [],
        uncertainties: []
      },
      {}
    ).sections[0];
  const get = '`dict.get(key, default)` returns the default value when the key is missing.',
    none =
      'Without a default, `get` returns `None` when the key is missing, while indexing a missing key raises `KeyError`; the default value is never stored in the dict.';
  assert.equal(add(get, none).body, `${get}\n\n${none}`);
  assert.deepEqual(add(get, none).evidenceIds, ['cue-1', 'cue-2']);
  const lists =
      '- A **list** is ordered and mutable.\n- Lists hold items of any type.\n- Index a list from 0.',
    tuples =
      '- A **tuple** is ordered but immutable, unlike a list.\n- Tuples hold items of any type and are indexed from 0 like a list.\n- Use a tuple as a dict key; a list cannot be one.';
  assert.equal(add(lists, tuples).body, `${lists}\n${tuples}`);
  // Only nearly every line again, at least as long, counts as the whole section again.
  const copy = add(
    lists,
    lists.replace('Lists hold', 'Lists can hold') + '\n- Slice with `[a:b]`.'
  );
  assert.equal(
    copy.body,
    lists.replace('Lists hold', 'Lists can hold') + '\n- Slice with `[a:b]`.'
  );
});

test('a fix that corrects a misheard term passes; one that drops a point does not', () => {
  const pass = (before, after) => fixAccepted({ body: before }, { body: after });
  // Corrections that must pass or fail.
  assert.equal(
    pass(
      'Use the **sea panda** library to read CSV files into a data frame.',
      'Use the **pandas** library to read CSV files into a DataFrame.'
    ),
    true
  );
  const torch =
    '- **Pie torch** tensors live on a device.\n- Move a pie torch tensor with `.to()`.\n- Pie torch builds graphs eagerly.';
  assert.equal(pass(torch, torch.replace(/[Pp]ie torch/g, 'PyTorch')), true);
  const hash =
    'The **hash map** stores pairs; lookups use the hash of the key, and collisions chain in a bucket list. Python calls it a dict. Resizing doubles capacity at two thirds load.';
  assert.equal(
    pass(hash, hash.replace('two thirds', 'two-thirds').replace('bucket list', 'bucket')),
    true
  );
  // Dropping a bullet, or a sentence, is refused even when the rest is word for word.
  const greek = ['alpha', 'beta', 'gamma', 'delta', 'epsilon', 'zeta', 'theta', 'kappa'];
  const eight = greek.map(g => `- bullet ${g} explains hashing concept`).join('\n');
  assert.equal(pass(eight, eight.split('\n').slice(0, 6).join('\n')), false);
  const three =
    '- Keys must be hashable.\n- Values can be anything.\n- Lookups take constant time on average.';
  assert.equal(
    pass(
      three,
      three
        .split('\n')
        .filter((_, i) => i !== 1)
        .join('\n')
    ),
    false
  );
  assert.equal(pass(hash, hash.replace(' Python calls it a dict.', '')), false);
  // Rewriting the content in other words is not a correction.
  assert.equal(pass('Keys must be hashable.', 'Values may be anything at all.'), false);
});

test('a pause leaves carried cues for the next chunk; leaving the lecture flushes them', () => {
  const s = lesson([said('a', 0, 20), said('b', 20, 40)]);
  applyChunk(s, draft(s), answer([section('new', 'n1', ['c1'])], { summary: 'S' }));
  assert.deepEqual(s.carriedCueIds, ['b']);
  // Paused: no call for b alone; it rides with the next chunk once the video plays on.
  assert.equal(draftDue(s, 45, { flush: true }), false);
  assert.equal(draftPlan({ ...s, flushPending: true }, [], 45).due, false);
  s.cues.push(said('c', 40, 90));
  assert.equal(draftDue(s, 45), true);
  assert.deepEqual(
    JSON.parse(notePrompt(draft(s)).text).cues.map(c => c.id),
    ['c2', 'c3']
  );
  // Left (the video ended, the next lecture began, the tab closed): b gets its pass.
  assert.equal(draftDue({ ...s, cues: s.cues.slice(0, 2), left: true }, 45, { flush: true }), true);
});

/* ------------------------------- Merged and refused fixes ------------------------------- */

test('a fix may merge bullets into one sentence; dropping one of ten bullets is still refused', () => {
  const pass = (before, after) => fixAccepted({ body: before }, { body: after });
  assert.equal(
    pass(
      '- `append` adds one item to the end of a list.\n- `extend` adds every item of an iterable.',
      '`append` adds one item to the end of a list, while `extend` adds every item of an iterable.'
    ),
    true
  );
  const ten = [
    'Keys must be hashable.',
    'Values can be any object.',
    'Lookups take constant time on average.',
    'Insertion order is preserved.',
    'Missing keys raise KeyError.',
    'Use get to supply a default.',
    'Deleting a key uses del.',
    'Views reflect later changes.',
    'Comprehensions build dicts quickly.',
    'Merging with | returns a new dict.'
  ].map(line => '- ' + line);
  assert.equal(pass(ten.join('\n'), ten.filter((_, i) => i !== 3).join('\n')), false);
  assert.equal(pass(ten.join('\n'), ten.join('\n').replace('constant', 'roughly constant')), true);
});

test('a refused fix keeps the section intact and appends only its new line, crediting its cue', () => {
  const s = lesson([
    said('a', 0, 20, 'Lists keep order.'),
    said('b', 20, 40, 'Sets have no order and no duplicates.'),
    said('c', 40, 60, 'Tuples cannot change.')
  ]);
  s.cues = s.cues.slice(0, 1);
  const body = '- Lists keep their order.\n- Lists can change.\n- Lists allow duplicates.';
  applyChunk(s, draft(s), answer([section('new', 'n1', ['c1'], body, 'Lists')], { summary: 'S' }));
  s.cues.push(said('b', 20, 40, 'Sets have no order and no duplicates.'));
  s.cues.push(said('c', 40, 60, 'Tuples cannot change.'));
  // The fix drops a bullet (refused) and brings one about sets; it also cites c3, which its
  // lines don't hold.
  applyChunk(
    s,
    draft(s),
    answer([
      section(
        'fix',
        's1',
        ['c2', 'c3'],
        '- Lists keep their order.\n- Lists can change.\n- Sets have no order and no duplicates.'
      )
    ])
  );
  assert.equal(s.result.sections[0].body, body + '\n- Sets have no order and no duplicates.');
  assert.deepEqual(s.result.sections[0].evidenceIds, ['a', 'b']);
  assert.ok(s.processedCueIds.includes('b'), 'the appended line covers its cue');
  assert.deepEqual(s.carriedCueIds, ['c'], 'the cue it does not hold waits for another chance');
});

test('a refused fix keeps its code, tables and formulas whole, each after its lead-in', () => {
  const lines = [
    '- A loop repeats a block of statements for each item of a sequence.',
    '- The loop variable takes each value in turn, from first to last.',
    '- Use `break` to leave early when the wanted item is found.',
    '- An `else` clause runs only when the loop was never broken.'
  ];
  const code = [
      '```python',
      'for i, name in enumerate(names):',
      '    if i % 2 == 0:',
      '        print(i, name)',
      '    else:',
      '        break',
      '',
      'print("done")',
      '```'
    ],
    jsx = ['```jsx', '<ul>', '  {names.map(n => (', '    <li>{n}</li>', '  ))}', '</ul>', '```'],
    table = ['| Call | Result |', '| --- | --- |', '| `range(2)` | 0, 1 |'],
    math = ['$$', '\\sum_{i=1}^{n} i', '$$'];
  /** The section after a fix that leaves out all but its first bullet. */
  const after = (added, body = lines.join('\n')) => {
    const old = { id: 's1', seconds: 0, heading: 'Loops', body, evidenceIds: ['a'] },
      fix = { ...old, action: 'fix', body: [lines[0], ...added].join('\n'), evidenceIds: ['b'] };
    assert.equal(fixAccepted(old, fix), false);
    const result = mergeGenerated(
      { sections: [old], screenshots: [], questions: [], uncertainties: [] },
      { summary: '', sections: [fix], screenshots: [], questions: [], uncertainties: [] },
      { cueText: () => 'enumerate gives the index and the name' }
    );
    const text = result.sections[0].body;
    assert.ok(text.startsWith(body), 'the section stays as it was');
    // No later section ends up inside a block of this one.
    assert.equal(closeFence(text), text);
    return text.slice(body.length).replace(/^\n+/, '');
  };
  const lead = '- `enumerate` gives the index together with each value:';
  assert.equal(after([lead, '', ...code]), [lead, '', ...code].join('\n'));
  assert.equal(after([lead, ...code]), [lead, '', ...code].join('\n'));
  // Inside a list item it stays under that item's text.
  const inner = code.map(line => (line ? '  ' + line : line));
  assert.equal(after([lead, '', ...inner]), [lead, '', ...inner].join('\n'));
  // Under an item the section already has, it stands on its own.
  assert.equal(after([...inner]), code.join('\n'));
  // Several blocks, with prose between them; a block left open is closed.
  assert.equal(
    after([
      ...jsx,
      '',
      'Each name gets an item in the list on the page.',
      '',
      ...code.slice(0, -1)
    ]),
    [...jsx, '', 'Each name gets an item in the list on the page.', '', ...code].join('\n')
  );
  assert.equal(after(table), table.join('\n'));
  assert.equal(after(math), math.join('\n'));
  // A table may leave its outer bars out.
  const bare = ['Call | Result', '--- | ---', '`range(2)` | 0, 1'];
  assert.equal(after(bare), bare.join('\n'));
  // Math on one line ends there, whatever follows it: a point after it that the section has in
  // other words is not appended.
  const reworded = '- An `else` clause only runs when the loop was never broken out of.';
  for (const tail of ['', '.', ', where n is the number of items.']) {
    const formula = `$$S = \\sum_{i=1}^{n} i$$${tail}`;
    assert.equal(after([lead, '', formula, '', reworded]), [lead, '', formula].join('\n'));
  }
  // What the section holds already is not appended again, however it is indented.
  const held = [...lines, '', ...code, '', ...table, '', ...math].join('\n');
  assert.equal(after([...inner, '', ...table, '', ...math], held), '');
  // A block that differs is another block, though most of its lines are there.
  const changed = code.map(line => line.replace('% 2', '% 3'));
  assert.equal(after(changed, held), changed.join('\n'));
});

/* ---------------------------------- Repeated lines ---------------------------------- */

test('an added line is dropped only when one line already holds all of it; one new token keeps it', () => {
  const body = [
    "- Don't retry straight away: if the mail server is down, an immediate retry fails again, so wait before each retry.",
    '- A fixed delay such as 30 seconds is easy to reason about.',
    '- Use `counts.get(word, 0)` to count words.',
    '- Version 1.5 adds jitter.',
    '- Retry while attempts < 5.'
  ].join('\n');
  const dropped = line => withoutRepeats(body, line).dropped === 1;
  // The same point in another order and other filler words: a repeat.
  assert.ok(
    dropped('- Wait before each retry, not straight away: an immediate retry fails again.')
  );
  assert.ok(dropped('- A fixed delay of 30 seconds is easy to reason about.'));
  assert.ok(dropped('- Version 1.5 adds **jitter**.'));
  // The conclusion before its reason, each side in its own order: a repeat.
  for (const [held, line] of [
    [
      'The cached page is stale, so clear the old cache, restart the web server.',
      'Clear the old cache, restart the web server: the cached page is stale.'
    ],
    [
      'The nightly job fails, the queue fills up; so add another worker process.',
      'Add another worker process: the nightly job fails, the queue fills up.'
    ]
  ])
    assert.equal(withoutRepeats(`- ${held}`, `- ${line}`).dropped, 1, line);
  // One new word, number, code token or operator: kept.
  assert.ok(!dropped('- Wait before each retry: an immediate retry usually fails again.'));
  assert.ok(!dropped('- A fixed delay such as 60 seconds is easy to reason about.'));
  assert.ok(!dropped('- Version 5.1 adds jitter.'));
  assert.ok(!dropped('- Use `counts.get(word, 1)` to count words.'));
  assert.ok(!dropped('- Use `counts.get(word)` to count words.'));
  assert.ok(!dropped('- Retry while attempts > 5.'));
  // Words that change the point count, and the existing line's negation must be there too.
  assert.ok(!dropped('- Only use a fixed delay such as 30 seconds.'));
  assert.ok(!dropped('- Retry straight away if the mail server is down.'));
  // Words spread over two lines, or two sentences of one line, are not a repeat.
  assert.ok(!dropped('- Wait 30 seconds before each retry.'));
  const paragraph =
    'Keys must be hashable. Lists are mutable, so they are not hashable. Tuples can be keys.';
  assert.equal(withoutRepeats(paragraph, 'Lists can be keys.').dropped, 0);
  assert.equal(withoutRepeats(paragraph, 'Tuples can be keys. Keys must be hashable.').dropped, 1);
  // The same words that say something else: who does what to whom, a sign, an operator, a case.
  for (const [held, line] of [
    ['The client sends data to the server.', 'The server sends data to the client.'],
    ['Convert a string to a number before adding.', 'Convert a number to a string before adding.'],
    ['TCP runs on top of IP.', 'IP runs on top of TCP.'],
    ['Use `a` to call `b`.', 'Use `b` to call `a`.'],
    ['The call returns -1 when the key is missing.', 'The call returns 1 when the key is missing.'],
    ['The call returns 1 when the key is missing.', 'The call returns −1 when the key is missing.'],
    ['The loop runs while x != 5.', 'The loop runs while x = 5.'],
    ['The area is a * b.', 'The area is a / b.'],
    ['The difference is a + b.', 'The difference is a - b.'],
    ['Unlike lists, tuples can be keys.', 'Lists can be keys.'],
    ['On Linux, use apt; on a Mac, use brew.', 'On Linux, use brew.'],
    ['Linux: use apt; Mac: use brew.', 'Linux: use brew.'],
    [
      'If the new version of the lock is held, the second thread waits for it.',
      'If the second thread waits for it, the new version of the lock is held.'
    ],
    // The same words, but not as a statement of its own there.
    [
      'The client behind a proxy sends the request to the server.',
      'The proxy sends the request to the server.'
    ],
    ['The size of an index grows with every write.', 'An index grows with every write.'],
    // Small words that say who does what to whom.
    [
      'Copy the data from the server to the client.',
      'Copy the data to the server from the client.'
    ],
    ['The parser is called by the lexer.', 'The parser calls the lexer.'],
    ['The server is called first.', 'The server calls first.'],
    ['The parent has a child.', 'The parent was a child.'],
    // What holds only under a condition.
    ['If the key is missing, the lookup returns null.', 'The lookup returns null.'],
    ['The lookup returns null, when the key is missing.', 'The lookup returns null.'],
    // The word left out turns it round.
    ['The transaction fails to commit the changes.', 'The transaction commits the changes.'],
    ['The proxy refuses to forward large requests.', 'The proxy forwards large requests.'],
    ['The browser rarely sends the cookie.', 'The browser sends the cookie.'],
    // Steps and reasons in another order.
    [
      'Update the database row, then delete the cached key.',
      'Delete the cached key, then update the database row.'
    ],
    [
      'Update the database row, then delete the cached key.',
      'Delete the cached key, update the database row.'
    ],
    [
      'The lookup is always fast, so the list is sorted twice.',
      'The list is sorted twice, so the lookup is always fast.'
    ],
    // Steps in another order with no word such as "then" between them.
    ['Open the settings page; save the new file.', 'Save the new file; open the settings page.'],
    [
      'Stop the old server, copy the data files, start the new server.',
      'Copy the data files, stop the old server, start the new server.'
    ],
    [
      'The client opens the connection, the server sends its certificate.',
      'The server sends its certificate, the client opens the connection.'
    ],
    // A conclusion of two steps: before its reason, but in its own order.
    [
      'The cached page is stale, so clear the old cache, restart the web server.',
      'Restart the web server, clear the old cache: the cached page is stale.'
    ],
    [
      'The cached page is stale, so clear the old cache, restart the web server.',
      'Restart the web server: the cached page is stale, clear the old cache.'
    ],
    [
      'The nightly job fails, the queue fills up, so add another worker process.',
      'Add another worker process: the queue fills up, the nightly job fails.'
    ],
    // "So that" gives a purpose, not a conclusion.
    [
      'Lock the shared row, so that the writer waits outside.',
      'The writer waits outside: lock the shared row.'
    ],
    // Signs and operators that change places.
    [
      'Return -1 when x comes first and 1 when y comes first.',
      'Return 1 when x comes first and -1 when y comes first.'
    ],
    [
      'Use `x < y` to sort up and `x > y` to sort down.',
      'Use `x > y` to sort up and `x < y` to sort down.'
    ],
    // Negations are known in English only, and code says nothing about a text's language.
    [
      'Man darf `from math import *` nicht in der Schleife nutzen.',
      'Man darf `from math import *` in der Schleife nutzen.'
    ],
    [
      'لا يمكن استخدام `SELECT id FROM users` داخل دالة.',
      'يمكن استخدام `SELECT id FROM users` داخل دالة.'
    ],
    ['Il ne faut pas modifier la liste.', 'Il faut modifier la liste.'],
    ['لا يجوز لك تغيير القائمة أثناء الحلقة.', 'يجوز لك تغيير القائمة أثناء الحلقة.'],
    ['Ändern Sie die Liste nicht.', 'Ändern Sie die Liste.'],
    // Vowel marks tell words apart: he wrote, books.
    ['كَتَبَ الطالب.', 'كُتُب الطالب.']
  ])
    for (const [a, b] of [
      [held, line],
      [`- ${held}`, `- ${line}`]
    ])
      assert.deepEqual(withoutRepeats(a, b), { body: b, dropped: 0 }, line);
  // Said again word for word, in any language, it goes; a numbered step never does.
  for (const line of ['Il faut modifier la liste.', 'يجوز لك تغيير القائمة أثناء الحلقة.'])
    assert.equal(withoutRepeats(`- ${line}`, `- **${line}**`).dropped, 1);
  const steps = '1. Run the tests.\n2. Change the line that fails.\n3. Run the tests.';
  assert.deepEqual(withoutRepeats('- Run the tests.', steps), { body: steps, dropped: 0 });
  // Nothing dropped: the text is appended exactly as written.
  const added = '\n- Version 5.1 adds jitter.\n\n';
  assert.deepEqual(withoutRepeats(body, added), { body: added, dropped: 0 });
});

test('repeats are dropped from appended adds and refused fixes, never from code, headings or new sections', () => {
  const s = lesson([
    said('a', 0, 20, 'Keys must be hashable and lookups take constant time.'),
    said('b', 20, 40, 'Lookups take constant time on average, and values can be anything.'),
    said('c', 40, 60, 'Here is an empty dict.')
  ]);
  s.cues = s.cues.slice(0, 1);
  const first =
    '- Keys must be hashable.\n- Lookups take constant time.\n- Missing keys raise `KeyError`.';
  applyChunk(s, draft(s), answer([section('new', 'n1', ['c1'], first, 'Dicts')], { summary: 'S' }));
  s.cues.push(
    said('b', 20, 40, 'Lookups take constant time on average, and values can be anything.')
  );
  // A line the section holds, a line this add restates itself, and code, an intro line and a
  // heading with no text under it (it becomes a bold label), which are structure and always stay.
  const add = [
    '- Lookups take constant time, on average.',
    '- Keys must be hashable.',
    '- Values can be anything.',
    '- Values can be anything.',
    '',
    'Keys must be hashable:',
    '',
    '```python',
    'd = {}',
    'd = {}',
    '```',
    '### Keys must be hashable'
  ].join('\n');
  applyChunk(s, draft(s), answer([section('add', 's1', ['c2'], add)]));
  assert.equal(
    s.result.sections[0].body,
    first +
      '\n- Lookups take constant time, on average.\n- Values can be anything.\n\nKeys must be hashable:\n\n```python\nd = {}\nd = {}\n```\n**Keys must be hashable**'
  );
  assert.equal(s.repeatsDropped, 2);
  assert.deepEqual(s.result.sections[0].evidenceIds, ['a', 'b']);
  // A new section is never checked against another one (rewrites and the cleanup do that).
  s.cues.push(said('c', 40, 60, 'Here is an empty dict.'));
  applyChunk(
    s,
    draft(s),
    answer([section('new', 'n1', ['c3'], '- Keys must be hashable.', 'Again')])
  );
  assert.equal(s.result.sections[1].body, '- Keys must be hashable.');
  assert.equal(s.repeatsDropped, 2);
});

test('a refused fix appends only its new lines that the section does not already hold', () => {
  const s = lesson([
    said('a', 0, 20, 'Do not retry straight away. Classify errors. Retry only transient ones.'),
    said('b', 20, 40, 'A timeout is worth retrying.')
  ]);
  s.cues = s.cues.slice(0, 1);
  const body =
    "- Don't retry straight away: if the mail server is down, an immediate retry fails again, so wait before each retry.\n- Classify errors as transient or permanent.\n- Retry only the transient ones.";
  applyChunk(
    s,
    draft(s),
    answer([section('new', 'n1', ['c1'], body, 'Retries')], { summary: 'S' })
  );
  s.cues.push(said('b', 20, 40, 'A timeout is worth retrying.'));
  // The fix drops two bullets (refused), restates the first in other words and brings one point.
  applyChunk(
    s,
    draft(s),
    answer([
      section(
        'fix',
        's1',
        ['c2'],
        "- Don't retry straight away: if the mail server is down, an immediate retry fails again, so wait before each retry.\n- Wait before each retry, not straight away: an immediate retry fails again.\n- A timeout is worth retrying."
      )
    ])
  );
  assert.equal(s.result.sections[0].body, body + '\n- A timeout is worth retrying.');
  assert.deepEqual(s.result.sections[0].evidenceIds, ['a', 'b']);
  assert.deepEqual([s.carriedCueIds, s.repeatsDropped], [[], 1]);
});

/* ---------------------------- Headings inside a body ---------------------------- */

test('each cue goes to the one line holding most of its words, rarer words counting more', () => {
  const lines = [
    '- A thousand jobs failing together hit the server at the same moment.',
    '## Exponential backoff',
    '- The delay doubles with each attempt.',
    '- Retry.',
    '- A timeout.'
  ];
  const cues = [
    said('a', 0, 10, 'If a thousand jobs fail together they hit the server at the same moment.'),
    said('b', 10, 20, 'The fix is exponential backoff: the delay doubles each attempt.'),
    said('c', 20, 30, 'Retry the timeout.'),
    said('d', 30, 40, 'Retry the validation error.'),
    said('e', 40, 50, 'Hello and welcome.')
  ];
  const held = matchCues(lines, cues).map(list => list.map(cue => cue.id));
  // "retry" is in two cues and "timeout" in one, so the timeout line holds c; a cue that shares
  // no word with any line goes to none.
  assert.deepEqual(held, [['a'], [], ['b'], ['d'], ['c']]);
  // On a tie, the earlier line.
  assert.deepEqual(
    matchCues(
      ['- Keys are hashable.', '- Keys are hashable too.'],
      [said('k', 0, 5, 'Keys hashable')]
    ).map(list => list.length),
    [1, 0]
  );
});

// A lesson with one section, and two more cues and a frame heard since.
function beforeBackoff() {
  const s = lesson([said('a', 0, 30, 'A fixed delay breaks down when many jobs fail at once.')]);
  applyChunk(
    s,
    draft(s),
    answer(
      [
        section(
          'new',
          'n1',
          ['c1'],
          '- A fixed delay breaks down when many jobs fail at once.',
          'Fixed delays'
        )
      ],
      { summary: 'S' }
    )
  );
  s.cues.push(
    said('b', 30, 45, 'If a thousand jobs fail together they hit the server at the same moment.'),
    said('c', 45, 60, 'The fix is exponential backoff: the delay doubles each attempt.')
  );
  s.frames.push({ id: 'shot', seconds: 50 });
  assignHandles(s);
  return s;
}

test('a heading inside an add starts a timed section that cites the cues it holds', () => {
  const s = beforeBackoff(),
    input = inferenceInput(s, {}, [{ id: 'shot', seconds: 50, dataUrl: FRAME }]);
  applyChunk(
    s,
    input,
    answer(
      [
        section(
          'add',
          's1',
          ['c2', 'c3', 'f1'],
          '- A thousand jobs failing together hit the server at the same moment.\n\n## Exponential backoff\n\n- The delay doubles with each attempt.'
        )
      ],
      { screenshots: [{ id: 'f1', caption: 'Backoff formula', sectionId: 's1' }] }
    )
  );
  const [first, second] = s.result.sections;
  assert.equal(
    first.body,
    '- A fixed delay breaks down when many jobs fail at once.\n- A thousand jobs failing together hit the server at the same moment.'
  );
  assert.deepEqual(first.evidenceIds, ['a', 'b']);
  // It starts at the earliest cue it holds; the frame under it goes with it, and so does its image.
  assert.deepEqual(
    [second.heading, second.seconds, second.body, second.evidenceIds],
    ['Exponential backoff', 45, '- The delay doubles with each attempt.', ['c', 'shot']]
  );
  assert.equal(s.result.screenshots[0].sectionId, second.id);
  assert.doesNotThrow(() => validateResult(s.result, s));
  assert.deepEqual([s.carriedCueIds, s.uncoveredCueIds], [[], []]);
  assert.match(renderLesson(s), /^### Exponential backoff \[\\\[0:45\\\]\]\([^)]+\)$/m);
});

test('a heading whose part holds no cue stays where it is as a bold line, with no time', () => {
  const s = beforeBackoff();
  applyChunk(
    s,
    draft(s),
    answer([
      section(
        'add',
        's1',
        ['c2'],
        '- A thousand jobs failing together hit the server at the same moment.\n\n### Why it matters\n\n- It is called a thundering herd.'
      )
    ])
  );
  assert.equal(s.result.sections.length, 1);
  assert.equal(
    s.result.sections[0].body,
    '- A fixed delay breaks down when many jobs fail at once.\n- A thousand jobs failing together hit the server at the same moment.\n\n**Why it matters**\n\n- It is called a thundering herd.'
  );
  assert.deepEqual(s.result.sections[0].evidenceIds, ['a', 'b']);
});

test('code comments never split a body; a leading heading and a fix’s headings become bold lines', () => {
  const s = lesson([
    said('a', 0, 30, 'Count words with an empty dict.'),
    said('b', 30, 60, 'Then print it.')
  ]);
  s.cues = s.cues.slice(0, 1);
  // "# count words" is a Python comment inside code; the body opens with a heading, which would
  // leave the section with no text of its own.
  const body =
    '## Counting words\n\n```python\n# count words\ncounts = {}\n```\n- Count words with an empty dict.';
  applyChunk(
    s,
    draft(s),
    answer([section('new', 'n1', ['c1'], body, 'Counting')], { summary: 'S' })
  );
  assert.equal(s.result.sections.length, 1);
  assert.equal(s.result.sections[0].body, body.replace('## Counting words', '**Counting words**'));
  s.cues.push(said('b', 30, 60, 'Then print it.'));
  const fixed = s.result.sections[0].body + '\n\n## Printing\n\n- Then print the dict.';
  applyChunk(s, draft(s), answer([section('fix', 's1', ['c2'], fixed)]));
  assert.equal(s.result.sections.length, 1);
  assert.equal(s.result.sections[0].body, fixed.replace('## Printing', '**Printing**'));
});

for (const name of LECTURES)
  test(`the ${name} note has no heading inside a section, and it validates after every draft`, () => {
    const lecture = loadLecture(name);
    let session;
    for (const step of lectureDrafts(lecture)) {
      applyChunk(step.session, step.input, lecture.answers[step.index]);
      session = step.session;
      assert.doesNotThrow(() => validateResult(session.result, session));
    }
    for (const s of session.result.sections) {
      let code = false;
      for (const line of s.body.split('\n'))
        if (/^\s*(?:```|~~~)/.test(line)) code = !code;
        else assert.ok(code || !/^ {0,3}#{1,6}\s/.test(line), `${name}: ${line}`);
    }
  });

/* ---------------------------------- Full sections ---------------------------------- */

// A lesson whose one section is full (eight bullets), with two more cues heard since.
function fullSection() {
  const s = lesson([said('a', 0, 20, 'Eight points about keys.')]);
  const eight = ['alpha', 'beta', 'gamma', 'delta', 'epsilon', 'zeta', 'theta', 'kappa']
    .map(g => `- Point ${g} about keys.`)
    .join('\n');
  applyChunk(s, draft(s), answer([section('new', 'n1', ['c1'], eight, 'Keys')], { summary: 'S' }));
  s.cues.push(
    said('b', 20, 40, 'Values can be any object.'),
    said('c', 40, 60, 'Even lists can be values.')
  );
  assignHandles(s);
  return s;
}

test('the latest section is offered to extend only while it holds under 8 bullets and 2 minutes', () => {
  assert.deepEqual([LIMITS.sectionBullets, LIMITS.sectionSeconds], [8, 120]);
  assert.equal(draft(fullSection()).previous.latestSectionId, '');
  // Time counts with the chunk about to be sent: a section from 0 s may take one up to 2:00.
  const s = lesson([said('a', 0, 30, 'Keys must be hashable.')]);
  applyChunk(
    s,
    draft(s),
    answer([section('new', 'n1', ['c1'], '- Keys must be hashable.', 'Keys')], { summary: 'S' })
  );
  s.cues.push(said('b', 30, 100, 'Values can be anything.'));
  assert.equal(draft(s).previous.latestSectionId, 's1');
  s.cues.push(said('c', 100, 130, 'Lookups are fast.'));
  assert.equal(draft(s).previous.latestSectionId, '');
  // An imported document counts pages, not seconds: only bullets fill its sections.
  assert.equal(previousNotes({ ...s, sourceKind: 'pdf' }, { cues: s.cues }).latestSectionId, 's1');
});

test('an add to a full section becomes a new section from its earliest cue, its image with it', () => {
  const add = (body, heading = 'Keys', evidence = ['c2'], extra = {}, s = fullSection()) => {
    const { images = [], ...rest } = extra;
    applyChunk(
      s,
      inferenceInput(s, {}, images),
      answer([section('add', 's1', evidence, body, heading)], rest)
    );
    return s;
  };
  const eight = fullSection().result.sections[0].body;
  // Under the heading the add gave; the full section is unchanged.
  let s = fullSection();
  s.frames.push({ id: 'shot', seconds: 30 });
  assignHandles(s);
  add(
    '- Values can be any object.',
    'Values',
    ['c2', 'f1'],
    {
      images: [{ id: 'shot', seconds: 30, dataUrl: FRAME }],
      screenshots: [{ id: 'f1', caption: 'A dict of lists', sectionId: 's1' }]
    },
    s
  );
  assert.deepEqual(
    s.result.sections.map(x => [x.heading, x.seconds, x.body, x.evidenceIds]),
    [
      ['Keys', 0, eight, ['a']],
      ['Values', 20, '- Values can be any object.', ['b', 'shot']]
    ]
  );
  assert.equal(s.result.screenshots[0].sectionId, s.result.sections[1].id);
  assert.doesNotThrow(() => validateResult(s.result, s));
  // An add that keeps the full section's heading gave none: its first bold term, else the full
  // section's heading, continued.
  assert.equal(add('- **Values** can be any object.').result.sections[1].heading, 'Values');
  assert.equal(add('- Values can be any object.').result.sections[1].heading, 'Keys (continued)');
  for (const [full, next] of [
    ['Keys (continued)', 'Keys (continued 2)'],
    ['Keys (continued 2)', 'Keys (continued 3)']
  ]) {
    s = fullSection();
    s.result.sections[0].heading = full;
    assert.equal(
      add('- Values can be any object.', full, ['c2'], {}, s).result.sections[1].heading,
      next
    );
  }
  // With a heading inside it, the text before the heading leads into that part and joins it.
  s = add(
    '- Values can be any object.\n\n## Lists as values\n\n- Even lists can be values.',
    'Keys',
    ['c2', 'c3']
  );
  assert.deepEqual(
    s.result.sections.map(x => [x.heading, x.seconds, x.body, x.evidenceIds]),
    [
      ['Keys', 0, eight, ['a']],
      [
        'Lists as values',
        20,
        '- Values can be any object.\n- Even lists can be values.',
        ['b', 'c']
      ]
    ]
  );
  assert.deepEqual([s.carriedCueIds, s.uncoveredCueIds], [[], []]);
});

test('what a full section already holds is dropped from an add moved out of it; a rewrite stays a fix', () => {
  // One line it holds and one it doesn't: only the new line moves out.
  let s = fullSection();
  applyChunk(
    s,
    draft(s),
    answer([section('add', 's1', ['c2'], '- Point alpha about keys.\n- Values can be any object.')])
  );
  assert.deepEqual(s.result.sections.map(x => x.body).slice(1), ['- Values can be any object.']);
  assert.equal(s.repeatsDropped, 1);
  // Nothing new: no section; the full section cites the cue, which is not carried (c, which the
  // answer left out, is).
  s = fullSection();
  applyChunk(s, draft(s), answer([section('add', 's1', ['c2'], '- Point alpha about keys.')]));
  assert.equal(s.result.sections.length, 1);
  assert.deepEqual(s.result.sections[0].evidenceIds, ['a', 'b']);
  assert.deepEqual([s.carriedCueIds, s.repeatsDropped], [['c'], 1]);
  // The whole section again with one new point is a guarded fix of it, not a new section.
  s = fullSection();
  const whole = s.result.sections[0].body + '\n- Values can be any object.';
  applyChunk(s, draft(s), answer([section('add', 's1', ['c2'], whole)]));
  assert.deepEqual(
    s.result.sections.map(x => x.body),
    [whole]
  );
});

test('the faults lecture’s 22-bullet section becomes sections of at most 8 bullets and 2 minutes', () => {
  const lecture = loadLecture('faults'),
    { session } = playRecorded(lecture);
  const ends = new Map([
    ...lecture.cues.map(c => [c.id, c.end]),
    ...lecture.frames.map(f => [f.id, f.seconds])
  ]);
  assert.deepEqual(
    session.result.sections.map(s => s.heading),
    [
      'Retries and fixed delays',
      'Exponential backoff',
      'Jitter',
      'Retry only transient errors',
      'Dead-letter queue',
      'Idempotent jobs'
    ]
  );
  for (const s of session.result.sections) {
    const bullets = s.body.split('\n').filter(line => /^- /.test(line)).length;
    assert.ok(bullets <= LIMITS.sectionBullets, s.heading);
    const end = Math.max(...s.evidenceIds.map(id => ends.get(id)));
    assert.ok(end - s.seconds <= LIMITS.sectionSeconds, s.heading);
  }
  // Every lecture stays within today's bound of one section per 30 seconds.
  for (const name of LECTURES) {
    const other = loadLecture(name),
      { sections } = playRecorded(other).session.result;
    assert.ok(sections.length <= Math.ceil(other.session.duration / 30), name);
  }
});
