/**
 * @file The course index, _Course.md: a header with the course, platform,
 * category, learning path and progress; the outline by section with every lecture known, linked
 * when noted (with its status) and named when not; the platform's counts; lectures the outline
 * doesn't list; an imported outline winning; the place for each section's Gemini Notebook state;
 * and one folder per course when two courses share a title and category.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULTS, settingsFrom } from '../../extension/notes/core.js';
import { saveToVault } from '../../extension/library/vault.js';
import {
  courseFacts,
  courseIndex,
  courseSections,
  importedOutline,
  indexOwner,
  notebookState
} from '../../extension/library/course-index.js';
import { Vault } from '../support/fake-vault.mjs';

let counter = 0;
// A Udemy lecture of the Middleware section with AI notes; `fields` override any of it.
function lecture(fields = {}) {
  const id = fields.id || `lecture-${++counter}`;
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
    cues: [{ id: 'c1', start: 10, end: 25, text: 'A middleware class wraps the handler.' }],
    frames: [],
    ...fields
  };
  if (!('result' in fields))
    s.result = {
      sessionId: s.id,
      summary: 'Summary',
      sections: [{ id: 's1', seconds: 10, heading: 'Middleware', body: '- Wraps the handler.' }],
      screenshots: [],
      questions: [],
      uncertainties: []
    };
  return s;
}
const COURSE = 'Courses/Programming/Node.js- The Complete Guide';
// Udemy's sidebar as Lectrail stores it: no addresses, the "x / y" counts, a collapsed section.
const STRUCTURE = {
  source: 'detected',
  sections: [
    {
      number: 4,
      title: 'Middleware',
      count: 8,
      lectures: [
        { title: 'What is middleware', number: 1, lectureNumber: 27, url: '' },
        { title: 'Error Middleware (2)', number: 5, lectureNumber: 31, url: '' },
        { title: 'Custom Middleware Class', number: 6, lectureNumber: 32, url: '' }
      ]
    },
    {
      number: 3,
      title: 'Routing',
      count: null,
      lectures: [
        { title: 'Routes', number: 1, lectureNumber: 20, url: '' },
        { title: 'Route parameters', number: 2, lectureNumber: 21, url: '' }
      ]
    },
    { number: 5, title: 'Testing', count: 4, lectures: [] }
  ]
};

async function saveAll(vault, course, info = {}, settings = DEFAULTS) {
  for (const s of course) await saveToVault(vault, settings, s, course, 'v1', info);
  return vault.files.get(`${COURSE}/_Course.md`);
}

test('_Course.md: the header, then the outline by section with every lecture known', async () => {
  const vault = new Vault(),
    course = [
      lecture({ lesson: 'Custom Middleware Class' }),
      // A name with parentheses, still a draft (recorded, not left yet).
      lecture({
        lesson: 'Error Middleware (2)',
        lectureInSection: 5,
        lectureNumber: 31,
        lastSeconds: 120
      }),
      // Noted, but the outline doesn't list it: it still appears, in its place.
      lecture({ lesson: 'Koa middleware', lectureInSection: 9, lectureNumber: 35 }),
      // A section the outline doesn't have at all.
      lecture({ lesson: 'Docker', module: 'Deployment', sectionNumber: 7, lectureInSection: 2 })
    ];
  const index = await saveAll(vault, course, { structure: STRUCTURE }, settingsFrom({}));
  assert.equal(
    index,
    [
      '---',
      'course: "Node.js: The Complete Guide"',
      'course_id: "udemy:node-guide"',
      'platform: "udemy"',
      'category: "Programming"',
      'learning_path: "Backend"',
      'lectures_noted: 4',
      'lectures_known: 15',
      '---',
      '',
      '# Node.js: The Complete Guide',
      '',
      '- **Platform:** Udemy',
      '- **Category:** Programming',
      '- **Learning path:** Backend',
      '- **Progress:** 4 of 15 lectures noted, 1 still draft',
      '',
      '## 03 Routing',
      '',
      '0 of 2 lectures noted',
      '',
      '- 01 Routes',
      '- 02 Route parameters',
      '',
      '## 04 Middleware',
      '',
      '3 of 8 lectures noted',
      '',
      '- 01 What is middleware',
      '- [05 Error Middleware (2)](04%20Middleware/05%20Error%20Middleware%20%282%29.md) · draft',
      '- [06 Custom Middleware Class](04%20Middleware/06%20Custom%20Middleware%20Class.md) · final',
      '- [09 Koa middleware](04%20Middleware/09%20Koa%20middleware.md) · final',
      '- _4 more not listed yet_',
      '',
      '## 05 Testing',
      '',
      '0 of 4 lectures noted',
      '',
      '- _4 lectures not listed yet_',
      '',
      '## 07 Deployment',
      '',
      '1 of 1 lecture noted',
      '',
      '- [02 Docker](07%20Deployment/02%20Docker.md) · final',
      '',
      'Lectrail rewrites this page each time it saves a lecture of this course: edit the lecture notes, not this page.',
      ''
    ].join('\n')
  );
  // Every link opens its note: the path from the course folder, decoded.
  for (const [, target] of index.matchAll(/\]\(([^)]+)\)/g))
    assert.ok(vault.files.has(`${COURSE}/${decodeURIComponent(target)}`), target);
});

test('a link survives spaces, parentheses and the " (2)" of a second lecture of that name', async () => {
  const vault = new Vault(),
    course = [
      lecture({ lesson: 'Intro (part 1)', lectureInSection: 1 }),
      lecture({ lesson: 'Intro (part 1)', lectureInSection: 1 })
    ];
  const index = await saveAll(vault, course);
  const links = [...index.matchAll(/\]\(([^)]+)\)/g)].map(m => m[1]);
  assert.deepEqual(links, [
    '04%20Middleware/01%20Intro%20%28part%201%29.md',
    '04%20Middleware/01%20Intro%20%28part%201%29%20%282%29.md'
  ]);
  for (const target of links) assert.ok(vault.files.has(`${COURSE}/${decodeURIComponent(target)}`));
  // Both are noted, though the outline would list the place once.
  assert.match(index, /^2 of 2 lectures noted$/m);
});

test('progress counts the lectures known: the listed ones, or the platform count when higher', () => {
  const noted = [lecture({ lectureInSection: 6 })],
    facts = courseFacts(noted[0]),
    link = () => 'x.md';
  // Without platform counts, known is what is listed (and noted).
  const listed = courseSections(noted, {
    structure: {
      sections: [{ ...STRUCTURE.sections[0], count: null }]
    }
  });
  assert.deepEqual(
    listed.map(x => [x.title, x.noted, x.known, x.count]),
    [['04 Middleware', 1, 3, null]]
  );
  assert.match(courseIndex(listed, facts, { link }), /\*\*Progress:\*\* 1 of 3 lectures noted\n/);
  assert.doesNotMatch(courseIndex(listed, facts, { link }), /not listed yet/);
  // With Udemy's "x / 8", known is 8, and the five not listed are counted.
  const counted = courseSections(noted, { structure: STRUCTURE });
  assert.equal(counted.find(x => x.number === '04').known, 8);
  assert.equal(
    counted.reduce((n, x) => n + x.known, 0),
    2 + 8 + 4,
    'the same totals as structure.js structureSummary'
  );
  // A count lower than the lectures listed never hides one.
  const low = courseSections(noted, {
    structure: { sections: [{ ...STRUCTURE.sections[0], count: 1 }] }
  });
  assert.equal(low[0].known, 3);
  // Without any outline, the course is its noted lectures.
  const bare = courseSections(noted);
  assert.deepEqual(
    bare.map(x => [x.title, x.noted, x.known]),
    [['04 Middleware', 1, 1]]
  );
});

test('a noted lecture matches the outline by address, then place, then title', () => {
  const structure = {
    sections: [
      {
        number: 1,
        title: 'Week 1',
        count: null,
        lectures: [
          {
            title: 'Welcome',
            number: 1,
            url: 'https://www.coursera.org/learn/ml/lecture/aaa/welcome'
          },
          {
            title: 'Gradient descent',
            number: 2,
            url: 'https://www.coursera.org/learn/ml/lecture/bbb/gd'
          },
          { title: 'Cost function', number: 3, url: '' }
        ]
      }
    ]
  };
  const base = { platform: 'coursera', courseId: 'ml', module: 'Week 1', sectionNumber: 1 },
    byAddress = lecture({
      ...base,
      lesson: 'Gradient Descent!',
      lectureInSection: 7,
      url: 'https://www.coursera.org/learn/ml/lecture/bbb/gd'
    }),
    // Its place is 1, but its address is another lecture's: not Welcome.
    otherAddress = lecture({
      ...base,
      lesson: 'Bonus',
      lectureInSection: 1,
      url: 'https://www.coursera.org/learn/ml/lecture/zzz/bonus'
    }),
    byTitle = lecture({ ...base, lesson: 'cost  function', lectureInSection: undefined, order: 9 });
  const [week] = courseSections([byAddress, otherAddress, byTitle], { structure });
  assert.deepEqual(
    week.entries.map(e => [e.title, e.lecture?.lesson ?? null]),
    [
      ['Welcome', null],
      ['Bonus', 'Bonus'],
      ['Gradient descent', 'Gradient Descent!'],
      ['Cost function', 'cost  function']
    ]
  );
  assert.equal(week.noted, 3);
  assert.equal(week.known, 4);
});

test('an imported outline wins: its lectures, placed in the sections of the lectures they name', () => {
  const noted = [
      lecture({
        lesson: 'Custom Middleware Class',
        url: 'https://www.udemy.com/course/node-guide/learn/lecture/32#overview'
      })
    ],
    outline = {
      source: 'imported',
      items: [
        // Before any match: goes with the first section matched.
        { title: 'Course intro', url: 'https://www.udemy.com/course/node-guide/learn/lecture/1' },
        // Named in the detected structure (by title): section 03.
        { title: 'Routes', url: 'https://www.udemy.com/course/node-guide/learn/lecture/20' },
        {
          title: 'Extra routing tips',
          url: 'https://www.udemy.com/course/node-guide/learn/lecture/22'
        },
        // The noted lecture's address: section 04.
        {
          title: 'Custom middleware',
          url: 'https://www.udemy.com/course/node-guide/learn/lecture/32'
        },
        { title: 'Wrap-up', url: 'https://www.udemy.com/course/node-guide/learn/lecture/40' }
      ]
    };
  const sections = courseSections(noted, { structure: STRUCTURE, outline });
  assert.deepEqual(
    sections.map(x => [x.title, x.count, x.known, x.entries.map(e => e.title)]),
    [
      ['03 Routing', null, 3, ['Course intro', 'Routes', 'Extra routing tips']],
      ['04 Middleware', null, 2, ['Custom middleware', 'Wrap-up']]
    ]
  );
  assert.equal(sections[1].entries[0].lecture, noted[0]);
  // A detected outline never replaces the structure; nothing matching puts it all in 01 Lectures.
  assert.deepEqual(
    courseSections(noted, {
      structure: STRUCTURE,
      outline: { ...outline, source: 'detected' }
    }).map(x => x.title),
    ['03 Routing', '04 Middleware', '05 Testing']
  );
  const unmatched = courseSections([], {
    outline: { source: 'imported', items: [{ title: 'A', url: 'https://www.udemy.com/x' }] }
  });
  assert.deepEqual(
    unmatched.map(x => [x.title, x.known]),
    [['01 Lectures', 1]]
  );
});

test("each section's Gemini Notebook state shows only when a map gives it", () => {
  const noted = [lecture()],
    sections = courseSections(noted, { structure: STRUCTURE }),
    facts = courseFacts(noted[0]),
    link = () => 'x.md';
  const plain = courseIndex(sections, facts, { link });
  assert.doesNotMatch(plain, /Gemini Notebook/);
  const states = courseIndex(sections, facts, {
    link,
    notebook: { '04': 'uploaded', '03 Routing': 'merged', 5: 'changed since upload' }
  });
  assert.match(
    states,
    /^- \*\*Gemini Notebook:\*\* 1 section merged, 1 section uploaded, 1 section changed since upload$/m
  );
  assert.match(states, /^## 04 Middleware\n\n1 of 8 lectures noted · Gemini Notebook: uploaded$/m);
  assert.match(states, /^## 03 Routing\n\n0 of 2 lectures noted · Gemini Notebook: merged$/m);
  assert.equal(notebookState(undefined, sections[0]), '');
  assert.equal(notebookState({ '03': 7 }, sections[0]), '', 'only text is shown');
});

test('two courses with the same title and category get a folder each, kept on every save', async () => {
  const vault = new Vault(),
    a = lecture({ courseId: 'node-guide' }),
    b = lecture({ courseId: 'node-guide-2026', id: 'other-course-lecture' });
  const pa = await saveToVault(vault, DEFAULTS, a, [a], 'v1'),
    pb = await saveToVault(vault, DEFAULTS, b, [b], 'v1');
  assert.equal(pa, `${COURSE}/04 Middleware/06 Custom Middleware Class.md`);
  assert.equal(pb, `${COURSE} (2)/04 Middleware/06 Custom Middleware Class.md`);
  assert.equal(indexOwner(vault.files.get(`${COURSE}/_Course.md`)), 'udemy:node-guide');
  assert.equal(indexOwner(vault.files.get(`${COURSE} (2)/_Course.md`)), 'udemy:node-guide-2026');
  assert.ok(vault.files.has(`${COURSE} (2)/_notebook/04 Middleware.md`));
  // Saving each again, in either order, keeps the folders and both indexes.
  assert.equal(await saveToVault(vault, DEFAULTS, b, [b], 'v1'), pb);
  assert.equal(await saveToVault(vault, DEFAULTS, a, [a], 'v1'), pa);
  // A new lecture of the second course finds its folder without a saved lecture to go by.
  const b2 = lecture({ courseId: 'node-guide-2026', lesson: 'Routers', lectureInSection: 7 });
  assert.equal(
    await saveToVault(vault, DEFAULTS, b2, [b2], 'v1'),
    `${COURSE} (2)/04 Middleware/07 Routers.md`
  );
  assert.equal(indexOwner(vault.files.get(`${COURSE}/_Course.md`)), 'udemy:node-guide');
  assert.match(vault.files.get(`${COURSE}/_Course.md`), /06 Custom Middleware Class/);
  assert.doesNotMatch(vault.files.get(`${COURSE}/_Course.md`), /Routers/);
});

test('an index without a course id belongs to the course saved there; any other is skipped', async () => {
  // An index with no course id, with this course's lecture saved in the folder.
  const vault = new Vault(),
    mine = lecture({ savedRoot: COURSE, savedVaultId: 'v1' });
  vault.put(`${COURSE}/_Course.md`, '# Node.js: The Complete Guide\n');
  assert.ok((await saveToVault(vault, DEFAULTS, mine, [mine], 'v1')).startsWith(`${COURSE}/`));
  assert.equal(indexOwner(vault.files.get(`${COURSE}/_Course.md`)), 'udemy:node-guide');
  // A _Course.md that isn't this course's, and none of its lectures there: the next folder.
  const other = new Vault(),
    s = lecture();
  other.put(`${COURSE}/_Course.md`, '# My own course page\n');
  assert.ok((await saveToVault(other, DEFAULTS, s, [s], 'v1')).startsWith(`${COURSE} (2)/`));
  assert.equal(other.files.get(`${COURSE}/_Course.md`), '# My own course page\n');
  assert.equal(indexOwner('# no frontmatter'), null);
  assert.equal(indexOwner(null), undefined);
});

test('the course export keeps its own manifest', async () => {
  const { courseMarkdown } = await import('../../extension/library/vault.js');
  const md = courseMarkdown([lecture()], 'Course');
  assert.doesNotMatch(md, /course_id|lectures_known|not listed yet/);
  assert.match(md, /^# Course\n/);
});

test('an imported outline file: a list of the platform’s lessons, or one plain message', () => {
  const url = 'https://www.udemy.com/course/c/learn/lecture/1',
    items = [{ title: 'One', url, order: 1 }];
  assert.deepEqual(importedOutline(JSON.stringify(items), 'udemy'), items);
  assert.deepEqual(importedOutline('[]', 'udemy'), []);
  for (const text of [
    '[null]',
    '[5]',
    '{}',
    'null',
    'not JSON',
    JSON.stringify([{ title: 'One' }]),
    JSON.stringify([{ title: 1, url }]),
    JSON.stringify([{ title: 'One', url: 'lecture 1' }]),
    JSON.stringify([{ title: 'One', url: 'https://example.org/1' }]),
    JSON.stringify([{ title: 'One', url: 'https://www.youtube.com/watch?v=1' }]),
    JSON.stringify(Array(1001).fill(items[0]))
  ])
    assert.throws(
      () => importedOutline(text, 'udemy'),
      { message: 'Use a JSON list of lesson entries from this platform.' },
      text.slice(0, 80)
    );
});
