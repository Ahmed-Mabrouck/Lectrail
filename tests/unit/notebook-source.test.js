/**
 * @file A section's Gemini Notebook source, _notebook/<NN Section>.md, by its
 * rules: a header that makes the source make sense on its own, no
 * frontmatter, plain Markdown (images in words, timestamps as text, wikilinks plain, callouts bold
 * labels), My notes marked as the learner's own words, draft lectures marked, parts at lecture
 * boundaries past Gemini Notebook's limits, a stable hash, and the vault writer keeping the files
 * up to date without touching anything else. The golden source is built from the fixture lectures;
 * run with UPDATE_GOLDEN=1 after a deliberate change to it.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { DEFAULTS, renderLesson } from '../../extension/notes/core.js';
import { saveToVault } from '../../extension/library/vault.js';
import { courseFacts } from '../../extension/library/course-index.js';
import {
  SOURCE_LIMITS,
  buildSectionSources,
  ownSource,
  plainMarkdown,
  sectionSources,
  sourceFileName,
  sourceHash
} from '../../extension/notebook/notebook-source.js';
import { loadLecture, playRecorded } from '../support/lecture-scenarios.mjs';
import { Vault } from '../support/fake-vault.mjs';

let counter = 0;
// A lecture of the Middleware section with AI notes that use every part of the note: a code block
// (with text that looks like Obsidian's inside it), a screenshot beside its point, a timestamp
// link and a wikilink in the text, key terms, review questions and a doubt.
function lecture(fields = {}) {
  const id = fields.id || `lecture-${++counter}`,
    frame = `frame-${id}`;
  const s = {
    id,
    course: 'Node.js: The Complete Guide',
    courseId: 'node-guide',
    lesson: 'Custom Middleware Class',
    lessonId: `lesson-${id}`,
    platform: 'udemy',
    url: `https://www.udemy.com/course/node-guide/learn/lecture/${id}#overview`,
    subject: 'Programming',
    learningPath: 'Backend',
    module: 'Middleware',
    sectionNumber: 4,
    lectureInSection: 6,
    lectureNumber: 32,
    order: 32,
    updated: '2026-12-12T10:00:00.000Z',
    cues: [
      { id: 'c1', start: 460, end: 470, text: 'Program.cs has three inline middleware lambdas.' },
      { id: 'c2', start: 500, end: 510, text: 'Now move them into a class.' }
    ],
    frames: [{ id: frame, seconds: 462, blob: new Blob(['jpeg']) }],
    ...fields
  };
  if (!('result' in fields))
    s.result = {
      sessionId: s.id,
      summary: 'Middleware wraps [[request handling]] in a pipeline.',
      sections: [
        {
          id: 's1',
          seconds: 460,
          heading: 'Inline middleware',
          body: '- Program.cs registers three inline lambdas.\n\n```csharp\n// [[not a link]] ![[not.png]]\n# not a heading\napp.Use(async (ctx, next) => await next());\n```',
          evidenceIds: ['c1']
        },
        {
          id: 's2',
          seconds: 500,
          heading: 'A middleware class',
          body: '- Compare with [\\[7:40\\]](https://www.udemy.com/course/node-guide/learn/lecture/1#overview?lt=460) and `[[inline code]]`.',
          evidenceIds: ['c2']
        }
      ],
      screenshots: [
        { id: frame, caption: 'Program.cs with three inline middleware lambdas', sectionId: 's1' }
      ],
      terms: [{ term: 'Middleware', definition: 'code that runs around each request.' }],
      questions: ['Why move middleware into a class?'],
      uncertainties: ['Whether the order of Use calls is guaranteed.']
    };
  return s;
}
const facts = (s, section = { number: '04', name: 'Middleware' }) => ({
  ...courseFacts(s),
  section
});
const COURSE = 'Courses/Programming/Node.js- The Complete Guide';

test('the source opens with a header that names the course, section and lectures; no frontmatter', () => {
  const a = lecture({ lesson: 'Error Middleware', lectureInSection: 5 }),
    b = lecture();
  const [source] = buildSectionSources([a, b], facts(a));
  assert.equal(source.fileName, '04 Middleware.md');
  assert.equal(
    source.markdown.slice(0, source.markdown.indexOf('## 05')),
    [
      '# Node.js: The Complete Guide — 04 Middleware',
      '',
      'Study notes on one section of an online course, written by Lectrail for Gemini Notebook.',
      '',
      '- **Course:** Node.js: The Complete Guide',
      '- **Platform:** Udemy',
      '- **Category:** Programming',
      '- **Learning path:** Backend',
      '- **Section:** 04 Middleware',
      '- **Lectures:**',
      '  - 05 Error Middleware',
      '  - 06 Custom Middleware Class',
      '',
      "Times in square brackets, like [7:40], are moments in that lecture's video. Images are described in words in square brackets.",
      '',
      ''
    ].join('\n')
  );
  assert.doesNotMatch(source.markdown, /^---$/m);
  assert.doesNotMatch(source.markdown, /session_id|lectrail:personal/);
  // Each lecture under its own numbered heading, in section order.
  assert.deepEqual(
    [...source.markdown.matchAll(/^## (.+)$/gm)].map(m => m[1]),
    ['05 Error Middleware', '06 Custom Middleware Class']
  );
  assert.equal(source.bytes, new TextEncoder().encode(source.markdown).length);
  assert.equal(source.words, source.markdown.split(/\s+/).filter(Boolean).length);
  // Without a learning path the header leaves it out.
  const [bare] = buildSectionSources([b], facts({ ...b, learningPath: '' }));
  assert.doesNotMatch(bare.markdown, /Learning path/);
});

test('plain Markdown: images in words, times as text, wikilinks plain, code untouched', () => {
  const s = lecture(),
    [source] = buildSectionSources([s], facts(s)),
    md = source.markdown;
  // The note's parts, as the note has them, each heading one level down.
  assert.match(md, /^### Summary\n\nMiddleware wraps request handling in a pipeline\.$/m);
  assert.match(md, /^### Key ideas$/m);
  assert.match(md, /^#### Inline middleware \[7:40\]$/m);
  assert.match(md, /^#### A middleware class \[8:20\]$/m);
  assert.match(md, /^\[Image at 7:42: Program\.cs with three inline middleware lambdas\]$/m);
  assert.match(md, /Compare with \[7:40\] and `\[\[inline code\]\]`\./);
  assert.match(
    md,
    /^### Key terms\n\n- \*\*Middleware:\*\* code that runs around each request\.$/m
  );
  assert.match(md, /^### Review questions\n\n1\. Why move middleware into a class\?$/m);
  assert.match(md, /^### Needs verification\n\n- Whether the order of Use calls is guaranteed\.$/m);
  // A code block is kept as written.
  assert.ok(
    md.includes(
      '```csharp\n// [[not a link]] ![[not.png]]\n# not a heading\napp.Use(async (ctx, next) => await next());\n```'
    )
  );
  // Outside code: no embed, no wikilink, no link to a moment.
  const prose = md.replace(/```[\s\S]*?```/g, '').replace(/`[^`]*`/g, '');
  assert.doesNotMatch(prose, /!\[|\[\[|\]\(https?:/);
  // The vault note itself still embeds its image and links its moments.
  const note = renderLesson(s);
  assert.match(note, /!\[\[frame-.+\.jpg\|Program\.cs with three inline middleware lambdas\]\]/);
  assert.match(note, /### Inline middleware \[\\\[7:40\\\]\]\(https:/);
  assert.match(note, /<!-- lectrail:personal:start -->/);
});

test('every conversion rule, with code and inline code left as written', () => {
  const text = [
    '# Title',
    '###### Deepest',
    'See [[Other note#Heading|the other note]], [[Folder/Plain note]] and [[Note#^block]].',
    '![[diagram.png|The request pipeline]] ![[photo.jpeg|300]] ![[Some note]]',
    '![alt text](https://example.com/a.png) and ![](https://example.com/b.png)',
    '> [!warning]- Watch out',
    '> Order matters.',
    '> > [!note] Nested',
    '> [!tip]',
    'Back to [\\[07:40\\]](https://www.udemy.com/x#overview?lt=460) or [1:02:03](https://youtu.be/x?t=3723) later. ^block1',
    'A [normal link](https://example.com) stays.',
    '~~~',
    '[[kept]] > [!note] kept',
    '~~~',
    'Inline `![[kept.png]]` too.',
    '- A step with code:',
    '    ```python',
    '    # a comment, not a heading',
    '    grid = [[1, 2]]',
    '    ```'
  ].join('\n');
  assert.equal(
    plainMarkdown(text, { demote: 1 }),
    [
      '## Title',
      '###### Deepest',
      'See the other note, Folder/Plain note and Note.',
      '[Image: The request pipeline] [Image: photo] [Embedded: Some note]',
      '[Image: alt text] and [Image]',
      '> **Warning:** Watch out',
      '> Order matters.',
      '> > **Note:** Nested',
      '> **Tip:**',
      'Back to [07:40] or [1:02:03] later.',
      'A [normal link](https://example.com) stays.',
      '~~~',
      '[[kept]] > [!note] kept',
      '~~~',
      'Inline `![[kept.png]]` too.',
      '- A step with code:',
      '    ```python',
      '    # a comment, not a heading',
      '    grid = [[1, 2]]',
      '    ```'
    ].join('\n')
  );
  // Obsidian's hidden comments stay out of My notes, over several lines too; code keeps its %%.
  assert.equal(
    plainMarkdown('Keep %%hide%% this\n%%\nhidden\nlines\n%%\nRun `%%timeit` here', {
      comments: true
    }),
    'Keep  this\nRun `%%timeit` here'
  );
  // Without `comments` (the AI's text), %% is text.
  assert.equal(plainMarkdown('a %% b'), 'a %% b');
});

test("My notes are included and marked as the learner's own words, after the lecture's notes", () => {
  const s = lecture({
      personalNotes: '# Big idea\nCompare with [[Express routers]].\n%% just for me %%'
    }),
    md = buildSectionSources([s], facts(s))[0].markdown;
  assert.match(
    md,
    /### Needs verification\n\n.+\n\n### My notes\n\n_The learner's own words, not from the lecture\._\n\n#### Big idea\nCompare with Express routers\.\n$/
  );
  assert.doesNotMatch(md, /just for me/);
  assert.match(md, /Text under "My notes" is the learner's own, not the lecture's\.\n/);
  // No My notes, no heading for them; a lecture with only the learner's notes is included.
  assert.doesNotMatch(buildSectionSources([lecture()], facts(s))[0].markdown, /My notes/);
  const own = lecture({ result: null, personalNotes: 'Only mine.', lectureInSection: 2 }),
    mine = buildSectionSources([own], facts(own))[0].markdown;
  assert.match(mine, /^## 02 Custom Middleware Class$/m);
  assert.match(
    mine,
    /### My notes\n\n_The learner's own words, not from the lecture\._\n\nOnly mine\.\n$/
  );
});

test('a lecture still a draft is included, and its heading says so', () => {
  const done = lecture({ lectureInSection: 5, lesson: 'Error Middleware' }),
    // Recorded and not left yet: its notes are a draft (core.js noteStatus).
    draft = lecture({ lastSeconds: 200 }),
    md = buildSectionSources([done, draft], facts(done))[0].markdown;
  assert.match(md, /^## 06 Custom Middleware Class \(draft\)$/m);
  assert.match(md, /^## 05 Error Middleware$/m);
  assert.match(md, /^ {2}- 06 Custom Middleware Class \(draft\)$/m);
  assert.match(md, /A lecture marked \(draft\) may still get more notes\.$/m);
  assert.doesNotMatch(
    buildSectionSources([done], facts(done))[0].markdown,
    /draft/,
    'nothing about drafts without one'
  );
});

test('past a limit, the section is split at lecture boundaries into parts', () => {
  const lectures = [1, 2, 3].map(n =>
      lecture({ lesson: `Lecture ${n}`, lectureInSection: n, id: `part-${n}` })
    ),
    f = facts(lectures[0]),
    whole = buildSectionSources(lectures, f)[0],
    two = buildSectionSources(lectures.slice(0, 2), f)[0];
  assert.equal(buildSectionSources(lectures, f).length, 1);
  // Room for two lectures and a part label, not three: parts of two and one.
  const parts = buildSectionSources(lectures, f, {
    limits: { bytes: two.bytes + 120, words: SOURCE_LIMITS.words }
  });
  assert.deepEqual(
    parts.map(p => p.fileName),
    ['04 Middleware.md', '04 Middleware (part 2).md']
  );
  assert.ok(parts.every(p => p.bytes <= two.bytes + 120));
  assert.match(parts[0].markdown, /^# Node\.js: The Complete Guide — 04 Middleware \(part 1\)\n/);
  assert.match(parts[1].markdown, /^# Node\.js: The Complete Guide — 04 Middleware \(part 2\)\n/);
  assert.match(parts[1].markdown, /^- \*\*Part:\*\* 2; the section is too long for one source/m);
  // Each part's header lists its own lectures, and every lecture is in exactly one part, whole.
  assert.deepEqual(
    parts.map(p => [...p.markdown.matchAll(/^ {2}- (.+)$/gm)].map(m => m[1])),
    [['01 Lecture 1', '02 Lecture 2'], ['03 Lecture 3']]
  );
  const body = md => md.slice(md.indexOf('\n## '));
  assert.equal(body(parts[0].markdown) + body(parts[1].markdown), body(whole.markdown));
  // The word limit splits the same way.
  const byWords = buildSectionSources(lectures, f, {
    limits: { bytes: SOURCE_LIMITS.bytes, words: two.words + 20 }
  });
  assert.equal(byWords.length, 2);
  // A lecture that alone passes the limit is still whole, in a part of its own.
  const tiny = buildSectionSources(lectures, f, { limits: { bytes: 10, words: 10 } });
  assert.deepEqual(
    tiny.map(p => p.fileName),
    ['04 Middleware.md', '04 Middleware (part 2).md', '04 Middleware (part 3).md']
  );
  assert.equal(
    sourceFileName({ number: '00', name: 'Introduction' }, 3),
    '00 Introduction (part 3).md'
  );
});

test('the hash is the SHA-256 of the Markdown: the same notes give the same hash', async () => {
  const course = [lecture({ lectureInSection: 5, lesson: 'Error Middleware' }), lecture()];
  const [first] = await sectionSources(course, '04'),
    [again] = await sectionSources([...course].reverse(), 4);
  assert.equal(first.hash, createHash('sha256').update(first.markdown).digest('hex'));
  assert.equal(again.hash, first.hash, 'the order lectures are given in does not matter');
  assert.equal(again.markdown, first.markdown);
  assert.equal((await sectionSources(course, '04 Middleware'))[0].hash, first.hash);
  assert.equal(await sourceHash(first.markdown), first.hash);
  // Any change to a lecture's notes changes it.
  course[1].result.summary = 'A new summary.';
  assert.notEqual((await sectionSources(course, '04'))[0].hash, first.hash);
  // A section with no noted lecture has no source.
  assert.deepEqual(await sectionSources(course, '05'), []);
  assert.deepEqual(await sectionSources([], '04'), []);
});

test('the golden section source, built from the fixture lectures', async () => {
  // Three fixture lectures of one course as the section "01 Getting Started": two left (final),
  // one still recorded (draft), and My notes on one.
  const lectures = ['intro', 'clip', 'dictionaries'].map((name, i) => {
    const { session } = playRecorded(loadLecture(name));
    return Object.assign(session, {
      module: 'Getting Started',
      sectionNumber: 1,
      lectureInSection: i + 1,
      learningPath: 'Data analysis',
      left: i < 2
    });
  });
  lectures[1].personalNotes =
    'Use the [[Sandbox setup|free sandbox]], not a work account.\n> [!tip] Before section 2\n> Sign in once.';
  const sources = await sectionSources(lectures, 1);
  assert.equal(sources.length, 1);
  assert.equal(sources[0].fileName, '01 Getting Started.md');
  const golden = new URL('../fixtures/golden/section-source.md', import.meta.url);
  if (process.env.UPDATE_GOLDEN) await writeFile(golden, sources[0].markdown);
  assert.equal(sources[0].markdown, await readFile(golden, 'utf8'));
});

test("saving a lecture rewrites its section's source in _notebook, and nothing else", async () => {
  const vault = new Vault(),
    a = lecture({ lesson: 'Error Middleware', lectureInSection: 5 }),
    b = lecture(),
    other = lecture({ lesson: 'Routes', module: 'Routing', sectionNumber: 3, lectureInSection: 1 }),
    course = [a, b, other];
  vault.put(`${COURSE}/_notebook/My own notes.md`, 'mine');
  await saveToVault(vault, DEFAULTS, b, course, 'v1');
  const path = `${COURSE}/_notebook/04 Middleware.md`;
  assert.match(vault.files.get(path), /^## 06 Custom Middleware Class$/m);
  assert.doesNotMatch(vault.files.get(path), /Error Middleware/, 'a lecture not saved yet');
  await saveToVault(vault, DEFAULTS, a, course, 'v1');
  const md = vault.files.get(path);
  assert.deepEqual(
    [...md.matchAll(/^## (.+)$/gm)].map(m => m[1]),
    ['05 Error Middleware', '06 Custom Middleware Class']
  );
  // The file is what sectionSources gives for the lectures saved there, so the upload can hash it.
  assert.equal((await sectionSources([a, b], '04', { course: a }))[0].markdown, md);
  // Another section's lecture writes its own source and leaves this one alone.
  await saveToVault(vault, DEFAULTS, other, course, 'v1');
  assert.equal(vault.files.get(path), md);
  assert.match(vault.files.get(`${COURSE}/_notebook/03 Routing.md`), /^## 01 Routes$/m);
  assert.equal(vault.files.get(`${COURSE}/_notebook/My own notes.md`), 'mine');
});

test('a part the section no longer needs is removed only when Lectrail wrote it for it', async () => {
  const vault = new Vault(),
    a = lecture({ lesson: 'Error Middleware', lectureInSection: 5 }),
    b = lecture(),
    f = facts(b),
    // An earlier save split the section in three.
    earlier = buildSectionSources([a, b], f, { limits: { bytes: 10, words: 10 } });
  assert.equal(earlier.length, 2);
  for (const part of earlier) vault.put(`${COURSE}/_notebook/${part.fileName}`, part.markdown);
  // A third part the learner wrote, and another section's part.
  vault.put(`${COURSE}/_notebook/04 Middleware (part 3).md`, '# My own part\n');
  const routing = buildSectionSources(
    [lecture({ module: 'Routing', sectionNumber: 3, lectureInSection: 1 })],
    facts(b, { number: '03', name: 'Routing' }),
    { limits: { bytes: 10, words: 10 } }
  );
  vault.put(`${COURSE}/_notebook/03 Routing (part 2).md`, routing[0].markdown);
  assert.ok(ownSource(earlier[1].markdown, f, f.section));
  assert.ok(!ownSource('# My own part\n', f, f.section));
  assert.ok(!ownSource(earlier[1].markdown, f, { number: '03', name: 'Routing' }));
  await saveToVault(vault, DEFAULTS, a, [a, b], 'v1');
  await saveToVault(vault, DEFAULTS, b, [a, b], 'v1');
  const notebook = vault.paths().filter(p => p.includes('/_notebook/'));
  assert.deepEqual(notebook, [
    `${COURSE}/_notebook/03 Routing (part 2).md`,
    `${COURSE}/_notebook/04 Middleware (part 3).md`,
    `${COURSE}/_notebook/04 Middleware.md`
  ]);
  assert.equal(vault.files.get(`${COURSE}/_notebook/04 Middleware (part 3).md`), '# My own part\n');
});
