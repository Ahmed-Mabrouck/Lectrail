/**
 * @file The note's `## Code` part (code-part.js), built from the note's own code blocks
 * with no AI call, and the related notes (related.js) the vault note links to.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { CODE_PART, codePart, finalCode } from '../../extension/notes/code-part.js';
import { DEFAULTS, renderLesson } from '../../extension/notes/core.js';
import { previousNotes, repeatedCode } from '../../extension/ai/inference.js';
import { courseMarkdown, saveToVault } from '../../extension/library/vault.js';
import {
  RELATED,
  indexTopics,
  relatedNotes,
  relativeLink,
  wikilink
} from '../../extension/notes/related.js';
import { buildSectionSources } from '../../extension/notebook/notebook-source.js';
import { loadLecture, playMode } from '../support/lecture-scenarios.mjs';
import { Vault } from '../support/fake-vault.mjs';

const fence = (code, lang = 'python') => '```' + lang + '\n' + code + '\n```';
const section = (id, seconds, heading, body) => ({
  id,
  seconds,
  heading,
  body,
  evidenceIds: []
});

/* ------------------------------------- Code part ------------------------------------- */

test('each snippet shows once, as it ended, in the order of its final version', () => {
  const { session } = playMode(loadLecture('dictionaries'), 'realtime');
  const part = codePart(session.result.sections);
  assert.deepEqual(
    part.map(p => [p.label, p.versions]),
    [
      ['Splitting text into words', 1],
      ['Shorter counting with `dict.get`', 2],
      ['Why real text needs cleaning first', 1],
      ['Normalising: lowercase, then extract the words', 2],
      ['Custom sort orders with `sorted`', 1],
      ['Custom sort orders with `sorted`', 1]
    ]
  );
  // The loop rewritten with dict.get is the version kept; the if/else one is in Key ideas only.
  assert.match(part[1].text, /counts\.get\(word, 0\) \+ 1/);
  assert.doesNotMatch(part[1].text, /else:/);
  // Program output (text blocks) is not code to keep.
  assert.ok(!part.some(p => p.lang === 'text' || /KeyError/.test(p.text)));
  // Times run forward.
  const times = part.map(p => p.seconds);
  assert.deepEqual(
    times,
    [...times].sort((a, b) => a - b)
  );
});

test('a file is named by its lead-in, a first-line comment or its section heading', () => {
  const sections = [
    section(
      's1',
      10,
      'Starting the app',
      `- In \`app.py\`:\n\n${fence('from flask import Flask\napp = Flask(__name__)\nprint(app)')}`
    ),
    section('s2', 60, 'Configuration', fence('# settings.py\nDEBUG = True\nPORT = 8000')),
    section('s3', 120, 'The route in `views.py`', fence('def home():\n    return "hi"')),
    // `dict.get` and `Node.js` look like files but aren't.
    section('s4', 180, 'Lookups', `- Use \`dict.get\` or \`Node.js\`:\n\n${fence('a = 1\nb = 2')}`),
    // app.py again, grown: its newer version, though it shares too little to match by code.
    section(
      's5',
      240,
      'Running it',
      `- The final \`app.py\`:\n\n${fence('from flask import Flask\napp = Flask(__name__)\napp.run(port=8000)\n# done')}`
    )
  ];
  const part = finalCode(sections);
  assert.deepEqual(
    part.map(p => [p.name, p.versions]),
    [
      ['settings.py', 1],
      ['views.py', 1],
      ['', 1],
      ['app.py', 2]
    ]
  );
  assert.match(part.at(-1).text, /app\.run/);
  assert.equal(part[2].label, 'Lookups');
});

test('blocks join by shared lines in one language, never across two file names', () => {
  const v1 = 'def total(xs):\n    s = 0\n    for x in xs:\n        s += x\n    return s',
    v2 =
      'def total(xs):\n    """Add the values up."""\n    s = 0\n    for x in xs:\n        s += x\n    return s',
    js = 'def total(xs):\n    s = 0\n    for x in xs:\n        s += x\n    return s';
  // At least two lines in common, and half of the shorter one: the newer version.
  assert.equal(
    finalCode([section('s1', 0, 'Loop', fence(v1)), section('s2', 30, 'Builtin', fence(v2))])
      .length,
    1
  );
  // Another language is another snippet, whatever it shares.
  assert.equal(
    finalCode([section('s1', 0, 'Py', fence(v1)), section('s2', 30, 'JS', fence(js, 'js'))]).length,
    2
  );
  // Two named files stay apart, however alike.
  assert.equal(
    finalCode([
      section('s1', 0, 'A', `- \`a.py\`:\n\n${fence(v1)}`),
      section('s2', 30, 'B', `- \`b.py\`:\n\n${fence(v1 + '\n# b')}`)
    ]).length,
    2
  );
  // A block inside a list item comes out flush.
  const nested = section(
    's1',
    0,
    'Nested',
    `- Step:\n\n  ${fence('x = 1\ny = 2').replace(/\n/g, '\n  ')}`
  );
  assert.equal(finalCode([nested])[0].text, fence('x = 1\ny = 2'));
});

test('the part is drawn after Key ideas when the note has two blocks of code, and a profile turns it off', () => {
  assert.equal(CODE_PART.blocks, 2);
  const { session } = playMode(loadLecture('dictionaries'), 'realtime');
  const md = renderLesson(session),
    at = name => md.indexOf(`\n## ${name}\n`);
  assert.ok(at('Key ideas') < at('Code') && at('Code') < at('Review questions'));
  assert.match(
    md,
    /\n## Code\n\n\*\*Splitting text into words\*\* \[\\\[0:14\\\]\]\(https:[^)]+lt=14\)\n\n```python\n/
  );
  assert.match(md, /\*\*Shorter counting with `dict\.get`\*\* \[[^\n]+ · final of 2 versions\n/);
  // A lesson address can't end the Markdown link early (core.js markdownUrl).
  const odd = renderLesson({ ...session, url: 'https://example.com/a_(b)<c>?x=)[z](https://evil' });
  const code = odd.slice(odd.indexOf('\n## Code\n'), odd.indexOf('\n## Review questions'));
  assert.match(code, /\(https:\/\/example\.com\/a_%28b%29/);
  assert.doesNotMatch(code.replace(/```[\s\S]*?```/g, ''), /\(https:\/\/evil/);
  // Off in a profile, or one block only: not drawn.
  assert.doesNotMatch(
    renderLesson(session, { ...DEFAULTS, noteParts: { code: false } }),
    /\n## Code\n/
  );
  const one = structuredClone(session);
  one.result.sections = one.result.sections.map(s => ({
    ...s,
    body: s.body.replace(/```[\s\S]*?```/g, '')
  }));
  one.result.sections[1].body += '\n\n' + fence('words = text.split()');
  assert.doesNotMatch(renderLesson(one), /\n## Code\n/);
  // The intro has no code at all.
  assert.doesNotMatch(renderLesson(playMode(loadLecture('intro'), 'realtime').session), /## Code/);
});

test('the duplicate rules never see it: notes, requests, measures and sources are unchanged', () => {
  const { session } = playMode(loadLecture('dictionaries'), 'realtime'),
    before = structuredClone(session.result);
  const md = renderLesson(session);
  assert.match(md, /\n## Code\n/);
  // Nothing is stored: the notes, the next request's context and the duplicate measure are the
  // same.
  assert.deepEqual(session.result, before);
  assert.doesNotMatch(JSON.stringify(previousNotes(session)), /## Code/);
  assert.equal(repeatedCode(session.result.sections.map(s => s.body)), 0);
  // A Gemini Notebook source and the course export carry Key ideas' blocks once.
  const text = renderLesson(session, DEFAULTS, { text: true });
  assert.doesNotMatch(text, /## Code/);
  assert.doesNotMatch(courseMarkdown([session], 'Course'), /\n## Code\n/);
  const [source] = buildSectionSources([session], {
    course: session.course,
    courseId: session.courseId,
    platform: session.platform,
    section: { number: 1, name: 'Dictionaries', entries: [] }
  });
  assert.doesNotMatch(source.markdown, /## Code/);
});

/* ----------------------------------- Related notes ----------------------------------- */

let n = 0;
function lesson(fields = {}) {
  const id = fields.id || `lesson-${++n}`;
  return {
    id,
    platform: 'udemy',
    courseId: 'web',
    course: 'Web APIs',
    lesson: `Lecture ${id}`,
    order: n,
    tags: [],
    concepts: [],
    savedVaultId: 'v1',
    savedPath: `Courses/Programming/Web APIs/01 Basics/${id}.md`,
    ...fields,
    result: {
      summary: '',
      sections: (fields.headings || []).map((heading, i) =>
        section(`s${i + 1}`, i * 60, heading, '- x')
      ),
      screenshots: [],
      questions: [],
      uncertainties: [],
      ...(fields.result || {})
    }
  };
}
const saved = s => (s.savedVaultId === 'v1' && s.savedPath ? s.savedPath.replace(/\.md$/, '') : '');

test('a note of the course is related by distinctive heading words and labels', () => {
  const current = lesson({
    headings: ['Writing a custom middleware class', 'The InvokeAsync method']
  });
  const course = [
    lesson({ headings: ['Injecting services into middleware', 'Scoped services in InvokeAsync'] }),
    lesson({ headings: ['Routing basics', 'Route parameters'] }),
    lesson({ headings: ['Logging requests', 'Log levels'] }),
    // Not saved in this vault: never linked, however close.
    lesson({ headings: ['Writing a custom class'], savedVaultId: 'v2' })
  ];
  const found = relatedNotes(current, { course, saved });
  assert.deepEqual(
    found.map(x => x.id),
    [course[0].id]
  );
  assert.equal(found[0].path, saved(course[0]));
  assert.equal(found[0].course, '');
  // One shared label is enough: two points.
  const tagged = { ...current, tags: ['Dependency injection'] },
    other = lesson({ headings: ['Something else'], tags: ['dependency injection'] });
  assert.ok(relatedNotes(tagged, { course: [other], saved }).some(x => x.id === other.id));
});

test('a word most of the course has tells nothing, once the course has four noted lectures', () => {
  const current = lesson({ headings: ['Middleware pipeline order'] });
  const course = [
    lesson({ headings: ['Middleware pipeline short circuit'] }),
    lesson({ headings: ['Middleware pipeline branches'] }),
    lesson({ headings: ['Middleware pipeline and routing'] })
  ];
  // "middleware" and "pipeline" are in every lecture: nothing is related by them.
  assert.deepEqual(relatedNotes(current, { course, saved }), []);
});

test('notes of other courses are related by labels from the session index', () => {
  const current = lesson({
    headings: ['Counting words'],
    result: { tags: ['dictionaries'], terms: [{ term: 'Counter', definition: 'x' }] }
  });
  const index = [
    {
      ...lesson({ courseId: 'py', course: 'Python Basics' }),
      topics: indexTopics({ result: { tags: ['dictionaries'] } })
    },
    { ...lesson({ courseId: 'js', course: 'JavaScript' }), topics: ['arrays'] }
  ];
  const found = relatedNotes(current, { library: index, saved });
  assert.deepEqual(
    found.map(x => [x.id, x.course]),
    [[index[0].id, 'Python Basics']]
  );
  // The index keeps a lesson's labels: key terms, topic tags, the learner's tags and concepts, once
  // each, never the course's own tag.
  assert.deepEqual(
    indexTopics({
      course: 'Web APIs',
      tags: ['course/web apis', 'HTTP'],
      concepts: ['http', 'REST'],
      result: { terms: [{ term: 'Status code', definition: 'x' }], tags: ['rest'] }
    }),
    ['status code', 'rest', 'http']
  );
  assert.ok(RELATED.max >= 1);
  assert.equal(
    wikilink({ path: 'Courses/A/B/01 S/02 L', title: 'L | two [x]' }),
    '[[Courses/A/B/01 S/02 L|L - two [x-]]'
  );
});

test('a link from one note to another is relative, and none is written that Obsidian could not follow', () => {
  const from = 'Courses/Programming/C# Basics/02 Types/01 Values.md';
  assert.deepEqual(
    [
      'Courses/Programming/C# Basics/02 Types/03 Strings, chars & more',
      'Courses/Programming/C# Basics/01 Intro/02 Setup',
      'Courses/Programming/Java/01 Intro/02 Setup',
      'Courses/Programming/F# Basics/01 Intro/02 Setup',
      'Courses/Programming/C# Basics/02 Types/04 C# strings'
    ].map(to => relativeLink(from, to)),
    [
      './03 Strings, chars & more',
      '../01 Intro/02 Setup',
      '../../Java/01 Intro/02 Setup',
      // Obsidian ends a path at `#`, so these can't be linked.
      '',
      ''
    ]
  );
  const note = { path: 'Courses/P/C# Basics/02 Types/04 C# strings', title: 'C# strings' };
  assert.equal(wikilink({ ...note, link: '' }), 'C# strings');
  assert.equal(wikilink({ ...note, link: './04 Strings' }), '[[./04 Strings|C# strings]]');
});

test('the vault note links related notes whose files exist, and keeps the list on the lesson', async () => {
  const vault = new Vault(),
    base = {
      platform: 'udemy',
      courseId: 'web',
      course: 'Web APIs',
      subject: 'Programming',
      module: 'Middleware',
      sectionNumber: 1,
      duration: 300,
      updated: '2026-12-21T10:00:00.000Z',
      frames: []
    };
  const make = (id, lectureInSection, headings) => ({
    ...base,
    id,
    lesson: `Lecture ${lectureInSection}`,
    lessonId: id,
    lectureInSection,
    order: lectureInSection,
    url: `https://www.udemy.com/course/web/learn/lecture/${id}#overview`,
    cues: [{ id: `${id}-c1`, start: 0, end: 60, text: 'A point.' }],
    result: {
      sessionId: id,
      summary: 'Summary',
      sections: headings.map((heading, i) => ({
        ...section(`s${i + 1}`, i * 30, heading, '- A point.'),
        evidenceIds: [`${id}-c1`]
      })),
      screenshots: [],
      questions: [],
      uncertainties: []
    }
  });
  const first = make('a', 1, ['Writing a custom middleware class', 'The InvokeAsync method']),
    gone = make('b', 2, ['Custom middleware class tests', 'InvokeAsync errors']),
    second = make('c', 3, ['Injecting services into middleware', 'Scoped services in InvokeAsync']);
  await saveToVault(vault, DEFAULTS, first, [first], 'v1');
  await saveToVault(vault, DEFAULTS, gone, [first, gone], 'v1');
  // The file of `gone` was deleted in Obsidian: it is not linked.
  vault.files.delete(gone.savedPath);
  const path = await saveToVault(vault, DEFAULTS, second, [first, gone, second], 'v1');
  const note = vault.files.get(path);
  assert.deepEqual(
    second.relatedNotes.map(x => x.id),
    ['a']
  );
  assert.match(note, /\n## Related\n\n- \[\[\.\/01 Lecture 1\|Lecture 1\]\]\n\n## My notes\n/);
  // The note as saved is the note as rendered from the lesson.
  assert.equal(second.savedMarkdown, renderLesson(second, DEFAULTS));
  // A Gemini Notebook source has no vault links.
  assert.doesNotMatch(renderLesson(second, DEFAULTS, { text: true }), /\[\[/);
});

test('every link in the vault leads to its note, read the way Obsidian reads it', async () => {
  const vault = new Vault(),
    // Two pairs about the same thing: across sections, and one with a `#` in its name.
    about = {
      a: 'Interpolated string handlers',
      b: 'Interpolated string handlers',
      c: 'Custom enumerator blocks',
      d: 'Custom enumerator blocks'
    },
    lessons = [
      ['a', 1, 'Intro', 'Strings, chars & more'],
      ['b', 2, 'Routing [MVC + Web API]', 'Reading a = b (part 1)'],
      ['c', 2, 'Routing [MVC + Web API]', 'C# strings; the rest'],
      ['d', 2, 'Routing [MVC + Web API]', '100% of strings @ work']
    ].map(([id, sectionNumber, module, lesson], i) => ({
      id,
      lessonId: id,
      lesson,
      module,
      sectionNumber,
      lectureInSection: i + 1,
      order: i + 1,
      platform: 'udemy',
      courseId: 'cs',
      course: 'C# Basics',
      subject: 'Programming',
      duration: 300,
      updated: '2026-12-21T10:00:00.000Z',
      url: `https://www.udemy.com/course/cs/learn/lecture/${i + 1}`,
      frames: [],
      cues: [{ id: `${id}-c1`, start: 0, end: 60, text: 'A point.' }],
      result: {
        sessionId: id,
        summary: 'Summary',
        sections: [
          {
            ...section('s1', 0, about[id], '- A point.'),
            evidenceIds: [`${id}-c1`]
          }
        ],
        screenshots: [],
        questions: [`What are ${about[id].toLowerCase()} for?`],
        uncertainties: []
      }
    })),
    settings = { ...DEFAULTS, flashcardDecks: true };
  // Twice, so the first notes link the later ones too.
  for (const lesson of [...lessons, ...lessons])
    await saveToVault(vault, settings, lesson, lessons, 'v1');
  // Obsidian decodes a Markdown link with decodeURI, ends every path at `#`, and looks for a path
  // from the file it is in ("./", "../") or for one that ends the same way.
  const files = [...vault.files.keys()],
    follow = (from, target) => {
      const path = target.split('#')[0].replace(/\.md$/, '') + '.md',
        here = from.split('/').slice(0, -1);
      if (!/^\.\.?\//.test(path)) return files.find(f => f === path || f.endsWith('/' + path));
      for (const part of path.split('/'))
        if (part === '..') here.pop();
        else if (part !== '.') here.push(part);
      return files.find(f => f === here.join('/'));
    };
  const found = { index: 0, related: 0, deck: 0 },
    lost = [];
  for (const [file, text] of vault.files) {
    if (!file.endsWith('.md') || typeof text !== 'string') continue;
    const kind = file.endsWith('_Course.md')
      ? 'index'
      : file.includes('/_flashcards/')
        ? 'deck'
        : 'related';
    for (const target of [
      ...[...text.matchAll(/\]\(((?!https?:)[^\s)]+)\)/g)].map(m => decodeURI(m[1])),
      ...[...text.matchAll(/(?<!!)\[\[(.+?)(?:\|.*?)?\]\]/g)].map(m => m[1])
    ]) {
      found[kind]++;
      if (!follow(file, target)) lost.push([file, target]);
    }
  }
  assert.deepEqual(lost, []);
  // The three lectures without a `#` are linked everywhere; the one with it is named, not linked.
  assert.equal(found.index, 3);
  assert.equal(found.deck, 3);
  assert.equal(found.related, 3);
  assert.match(vault.files.get(lessons[3].savedPath), /\n## Related\n\n- C# strings; the rest\n/);
  const index = vault.files.get('Courses/Programming/C# Basics/_Course.md');
  assert.match(index, /\n- 03 C\\?# strings; the rest · /);
  assert.match(index, /\]\(01%20Intro\/01%20Strings,%20chars%20&%20more\.md\)/);
});
