/**
 * @file Course profiles, search, review scheduling and source links (knowledge.js).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  effectiveSettings,
  evidenceChunks,
  searchChunks,
  inScope,
  cosine,
  cleanLabels,
  relatedLessons,
  scheduleReview,
  sourceLink,
  revisionManifest
} from '../../extension/library/knowledge.js';
import { settingsFrom, validateResult, visualOnly } from '../../extension/notes/core.js';
import { markdownHtml } from '../../extension/notes/markdown.js';
import { validateTutor, tutorPrompt } from '../../extension/ai/tutor.js';
import { assignHandles, inferenceInput, validateGenerated } from '../../extension/ai/inference.js';

const lesson = overrides => ({
  id: 'a',
  lesson: 'Descent',
  course: 'ML',
  courseId: 'ml',
  platform: 'youtube',
  subject: 'AI',
  learningPath: 'Foundations',
  tags: ['optimization'],
  url: 'https://youtube.com/watch?v=a',
  cues: [
    {
      id: 'cue',
      start: 5,
      end: 8,
      text: 'The derivative describes the local rate of change.',
      source: 'caption'
    }
  ],
  frames: [],
  personalNotes: 'Try a smaller learning rate.',
  ...overrides
});
test('profiles inherit only note preferences, with course overrides taking precedence', () => {
  const result = effectiveSettings(settingsFrom(), lesson(), {
    subjects: {
      AI: {
        template: 'mathematics',
        language: 'Arabic',
        detail: 'concise',
        root: 'Elsewhere'
      }
    },
    courses: { 'youtube:ml': { detail: 'comprehensive', language: '' } }
  });
  assert.equal(result.language, 'Arabic');
  assert.equal(result.detail, 'comprehensive');
  assert.match(result.extraInstructions, /assumptions/);
  assert.equal(result.root, 'Courses');
});
test('portable settings discard unknown credentials and retired scheduling controls', () => {
  const settings = settingsFrom({ apiKey: 'secret', token: 'secret', maxFrames: 3, interval: 60 });
  assert.equal(settings.apiKey, undefined);
  assert.equal(settings.token, undefined);
  assert.equal(settings.maxFrames, undefined);
  assert.equal(settings.interval, undefined);
});
test('search finds evidence and personal annotations beyond titles, with Unicode normalization', () => {
  const chunks = evidenceChunks(lesson());
  assert.equal(searchChunks(chunks, 'derivative')[0].seconds, 5);
  assert.equal(searchChunks(chunks, 'learning rate')[0].kind, 'personal');
  assert.equal(
    searchChunks(evidenceChunks(lesson({ personalNotes: 'معدل التعلم' })), 'التعلم')[0].kind,
    'personal'
  );
  assert.equal(searchChunks(evidenceChunks(lesson({ personalNotes: 'Café' })), 'cafe').length, 1);
});
test('large library retrieval ranks a specific source among thousands of lessons', () => {
  const chunks = Array.from({ length: 3000 }, (_, i) =>
    evidenceChunks(
      lesson({
        id: String(i),
        cues: [
          {
            id: 'cue' + i,
            start: i,
            end: i + 1,
            text:
              i === 2301
                ? 'The eigenvector describes this matrix transformation.'
                : 'An unrelated basic lesson.'
          }
        ],
        personalNotes: ''
      })
    )
  ).flat();
  assert.equal(searchChunks(chunks, 'eigenvector')[0].sessionId, '2301');
});
test('subject, path and course filters exclude trashed sources', () => {
  assert.equal(
    inScope(lesson(), { subject: 'AI', path: 'Foundations', courseKey: 'youtube:ml' }),
    true
  );
  assert.equal(inScope(lesson({ deletedAt: 'today' }), {}), false);
  assert.equal(inScope(lesson(), { subject: 'Biology' }), false);
});
test('concept links cross platform boundaries and exclude trashed lessons', () => {
  const related = relatedLessons(lesson(), [
    lesson({ id: 'b', platform: 'coursera' }),
    lesson({ id: 'c', deletedAt: 'today' })
  ]);
  assert.deepEqual(
    related.map(x => x.session.id),
    ['b']
  );
  assert.deepEqual(cleanLabels('math, math, code'), ['math', 'code']);
});
test('review ratings schedule retrieval practice without asserting mastery', () => {
  assert.equal(scheduleReview({}, 'again', 0).due, 600000);
  assert.equal(scheduleReview({}, 'good', 0).due, 86400000);
  assert.equal(scheduleReview({ interval: 4, repetitions: 2 }, 'easy', 0).interval, 12);
  assert.throws(() => scheduleReview({}, 'perfect'));
});
test('semantic similarity handles empty and incompatible vectors', () => {
  assert.equal(cosine([1, 0], [1, 0]), 1);
  assert.equal(cosine([0, 1], [1, 0]), 0);
  assert.equal(cosine([1], [1, 2]), 0);
});
test('visual-only notes require a real frame citation and are labelled without a disclaimer', () => {
  const s = lesson({ cues: [], frames: [{ id: 'f1', seconds: 20 }] }),
    result = {
      sessionId: s.id,
      summary: 'A layered architecture diagram.',
      sections: [
        {
          id: 'sec',
          seconds: 20,
          heading: 'Three-layer architecture',
          body: 'The diagram links the client, API and database layers with arrows.',
          evidenceIds: ['f1']
        }
      ],
      screenshots: [{ id: 'f1', caption: 'Diagram: client, API and database', sectionId: 'sec' }],
      questions: [],
      uncertainties: []
    };
  assignHandles(s);
  const input = inferenceInput(s, settingsFrom(), [
    { id: 'f1', seconds: 20, dataUrl: 'data:image/jpeg;base64,AA==' }
  ]);
  // The model's answer for that frame, in the short id it was shown, maps back to the frame.
  const delta = validateGenerated(
    {
      sections: [{ ...result.sections[0], action: 'new', id: 'n1', evidenceIds: ['f1'] }],
      screenshots: [{ ...result.screenshots[0], sectionId: 'n1' }],
      skipped: [],
      summary: result.summary,
      questions: [],
      uncertainties: []
    },
    input,
    s
  );
  assert.deepEqual(delta.sections[0].evidenceIds, ['f1']);
  assert.equal(delta.sections[0].seconds, 20, 'a visual-only section opens at its frame');
  // No boilerplate uncertainty is demanded: the note says where the section came from instead.
  assert.equal(validateResult(result, s), result);
  assert.equal(visualOnly(result.sections[0], s), true);
  assert.throws(() =>
    validateResult(
      { ...result, sections: [{ ...result.sections[0], evidenceIds: ['invented'] }] },
      s
    )
  );
});
test('document links use pages instead of fabricated media timestamps', () => {
  assert.match(
    sourceLink(
      { url: 'chrome-extension://' + 'a'.repeat(32) + '/resource.html?id=p', sourceKind: 'pdf' },
      5,
      5
    ),
    /#page=5$/
  );
  assert.match(
    sourceLink({ url: 'https://example.com/article', sourceKind: 'article' }, 3),
    /#passage=3$/
  );
});
test('revision manifests distinguish added, changed, removed and unchanged sources', () => {
  const previous = revisionManifest([lesson({ noteRevision: 1 }), lesson({ id: 'b' })]);
  const next = revisionManifest([lesson({ noteRevision: 2 }), lesson({ id: 'c' })], previous);
  assert.deepEqual(next.added, ['c']);
  assert.deepEqual(next.changed, ['a']);
  assert.deepEqual(next.removed, ['b']);
});
test('math and tables render while hostile HTML and KaTeX links remain inert', () => {
  const html = markdownHtml(
    '$$x^2 + y^2$$\n\n| A | B |\n| --- | --- |\n| 1 | 2 |\n\n<img src=x onerror=alert(1)> [bad](javascript:alert) $\\href{javascript:alert(1)}{bad}$'
  );
  assert.match(html, /katex/);
  assert.match(html, /<table>/);
  assert.match(html, /<th scope="col">A/);
  assert.doesNotMatch(html, /<img|href="javascript:|<script/);
  assert.match(markdownHtml('$x^2$', { mathOutput: 'mathml' }), /<math/);
});
test('tutor refuses invented citations and preserves bounded grounded prompts', () => {
  const sources = [{ id: 'S1', text: 'Source evidence.' }],
    result = {
      answer: 'Explanation [S1]',
      citationIds: ['S1'],
      insufficient: false,
      practice: 'Explain it.',
      practiceAnswer: 'Source evidence.'
    };
  assert.equal(validateTutor(result, sources), result);
  assert.throws(() => validateTutor({ ...result, citationIds: ['S2'] }, sources));
  assert.throws(() => validateTutor({ ...result, answer: 'No citation' }, sources));
  assert.match(tutorPrompt({ question: 'Why?', sources }).system, /untrusted/);
});

test('long lessons bound provider context without dropping pending evidence', () => {
  const s = lesson({
    cues: Array.from({ length: 200 }, (_, i) => ({
      id: 'c' + i,
      start: i,
      end: i + 1,
      text: 'x'.repeat(1000)
    })),
    result: {
      summary: 'Summary',
      sections: Array.from({ length: 100 }, (_, i) => ({ id: 's' + i, body: 'b'.repeat(3000) }))
    }
  });
  const input = inferenceInput(s, settingsFrom(), []);
  assert.equal(input.cues.length, 24);
  assert.equal(input.cues.at(-1).id, 'c23');
  assert.ok(input.previous.sections.length <= 12);
  assert.ok(input.previous.sections.reduce((n, s) => n + s.body.length, 0) <= 24000);
  assert.ok(input.previous.sections.length < s.result.sections.length, 'only the latest');
  assert.equal(s.cues.length, 200);
  assert.equal(s.result.sections.length, 100);
});
test('a profile sets its own note mode and interval; empty inherits, and the course wins', () => {
  const global = settingsFrom({ noteMode: 'realtime', noteInterval: 5 });
  const profiles = {
    subjects: { AI: { noteMode: 'hybrid', noteInterval: 8 } },
    courses: { 'youtube:ml': { noteMode: '', noteInterval: '' } }
  };
  // Empty course fields inherit the subject's, which inherit the global ones.
  let result = effectiveSettings(global, lesson(), profiles);
  assert.deepEqual([result.noteMode, result.noteInterval], ['hybrid', 8]);
  profiles.courses['youtube:ml'] = { noteMode: 'interval', noteInterval: 12 };
  result = effectiveSettings(global, lesson(), profiles);
  assert.deepEqual([result.noteMode, result.noteInterval], ['interval', 12]);
  // Another course, with no profile of its own, keeps the global mode.
  result = effectiveSettings(global, lesson({ courseId: 'other', subject: '' }), {
    courses: profiles.courses
  });
  assert.deepEqual([result.noteMode, result.noteInterval], ['realtime', 5]);
  // An override can turn AI off for one course while the global mode is on.
  assert.equal(
    effectiveSettings(global, lesson(), { courses: { 'youtube:ml': { noteMode: 'off' } } })
      .noteMode,
    'off'
  );
  // Invalid values inherit; the interval stays within 1-15.
  result = effectiveSettings(global, lesson(), {
    courses: { 'youtube:ml': { noteMode: 'continuous', noteInterval: 99 } }
  });
  assert.deepEqual([result.noteMode, result.noteInterval], ['realtime', 15]);
  // Old profiles (no new fields) and a JSON round trip (backups) keep working.
  const old = { courses: { 'youtube:ml': { detail: 'concise' } } };
  assert.equal(effectiveSettings(global, lesson(), old).noteMode, 'realtime');
  const saved = JSON.parse(JSON.stringify(profiles));
  assert.deepEqual(saved, profiles);
  assert.equal(effectiveSettings(global, lesson(), saved).noteMode, 'interval');
});
