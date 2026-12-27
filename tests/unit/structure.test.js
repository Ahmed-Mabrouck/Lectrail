/**
 * @file The detected course structure (structure.js): merging what each page shows, limits and the
 * capture report.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_LECTURES,
  MAX_SECTIONS,
  cleanSections,
  mergeSections,
  structureItems,
  structureKey,
  structureSummary,
  updateStructure
} from '../../extension/library/structure.js';
import { lecturePosition, patternPath } from '../../extension/notes/core.js';
import { captureReport } from '../../extension/capture/capture-report.js';

const lecture = (title, number, extra = {}) => ({
  title,
  number,
  lectureNumber: null,
  url: '',
  ...extra
});
const section = (number, title, lectures = [], count = null) => ({
  number,
  title,
  count,
  lectures
});

test('a collapsed section keeps its heading and count; the open one adds its lectures', () => {
  const first = [
    section(1, 'Intro', [lecture('Hello', 1, { lectureNumber: 1 })], 3),
    section(2, 'Basics', [], 4)
  ];
  const later = [
    section(2, 'Basics', [lecture('Arrays', 1, { lectureNumber: 4 }), lecture('Maps', 2)], null)
  ];
  const merged = mergeSections(first, later);
  assert.deepEqual(
    merged.map(s => [s.number, s.count, s.lectures.map(l => l.title)]),
    [
      [1, 3, ['Hello']],
      [2, 4, ['Arrays', 'Maps']]
    ]
  );
  // What a later page leaves out stays; what it shows replaces.
  const again = mergeSections(merged, [
    section(1, '', [lecture('Hello again', 1)], 5),
    section(3, 'More', [], 2)
  ]);
  assert.equal(again[0].title, 'Intro');
  assert.equal(again[0].count, 5);
  assert.deepEqual(
    again[0].lectures.map(l => [l.title, l.lectureNumber]),
    [['Hello again', 1]]
  );
  assert.deepEqual(
    again.map(s => s.number),
    [1, 2, 3]
  );
});

test('lectures match by place, then address, then title; none is listed twice', () => {
  const merged = mergeSections(
    [section(1, 'A', [lecture('One', null, { url: 'https://x/1' }), lecture('Two', null)])],
    [
      section(1, 'A', [
        lecture('One (renamed)', null, { url: 'https://x/1' }),
        lecture('Two', null)
      ])
    ]
  );
  assert.deepEqual(
    merged[0].lectures.map(l => l.title),
    ['One (renamed)', 'Two']
  );
});

test('section 0 (LinkedIn’s intro chapter) is kept and sorts first', () => {
  const merged = mergeSections(
    [],
    [section(1, 'One'), section(0, 'Introduction', [lecture('Welcome', 1)])]
  );
  assert.deepEqual(
    merged.map(s => s.number),
    [0, 1]
  );
  assert.equal(structureSummary({ sections: merged }).withSectionZero, true);
  assert.deepEqual(lecturePosition({ sectionNumber: 0, lectureNumber: 0, lectureInSection: 1 }), {
    sectionNumber: 0,
    lectureInSection: 1
  });
  assert.match(
    patternPath('{sectionNumber} {section}/{lectureInSection} {lesson}', {
      sectionNumber: 0,
      module: 'Introduction',
      lectureInSection: 1,
      lesson: 'Welcome'
    }),
    /^00 Introduction\/01 Welcome$/
  );
});

test('caps: 100 sections and 1,000 lectures, earliest kept; bad entries dropped', () => {
  const many = Array.from({ length: 150 }, (_, i) => section(i + 1, 'S' + i));
  assert.equal(cleanSections(many).length, MAX_SECTIONS);
  const big = [
    section(
      1,
      'Big',
      Array.from({ length: 900 }, (_, i) => lecture('L' + i, i + 1))
    ),
    section(
      2,
      'Bigger',
      Array.from({ length: 300 }, (_, i) => lecture('M' + i, i + 1))
    )
  ];
  const kept = cleanSections(big);
  assert.equal(kept[0].lectures.length + kept[1].lectures.length, MAX_LECTURES);
  assert.equal(kept[1].lectures.at(-1).title, 'M99');
  assert.deepEqual(
    cleanSections([null, 'x', { number: -1 }, { number: 'a' }, section(1, ' A  b ', [null, {}])]),
    [section(1, 'A b', [])]
  );
});

test('updateStructure writes only a change and never replaces an imported record', () => {
  const shown = [section(1, 'Intro', [lecture('Hello', 1)])];
  const record = updateStructure(null, shown, 5);
  assert.deepEqual(record, { source: 'detected', sections: shown, updatedAt: 5 });
  assert.equal(updateStructure(record, shown, 6), null);
  assert.equal(updateStructure(record, [], 6), null);
  assert.equal(updateStructure({ source: 'imported', sections: [] }, shown), null);
  assert.equal(structureKey('udemy', 'c1'), 'structure:udemy:c1');
});

test('structureItems lists only lectures with an address; the summary counts what the platform said', () => {
  const sections = [
    section(1, 'A', [lecture('One', 1, { url: 'https://x/1' }), lecture('Two', 2)], 5),
    section(2, 'B', [lecture('Three', 1, { url: 'https://x/3' })])
  ];
  assert.deepEqual(structureItems(sections), [
    { title: 'One', url: 'https://x/1', order: 1 },
    { title: 'Three', url: 'https://x/3', order: 2 }
  ]);
  assert.deepEqual(structureSummary({ sections }), {
    sections: 2,
    lectures: 3,
    expectedLectures: 6,
    countsFromPlatform: true,
    withSectionZero: false
  });
  assert.equal(structureSummary(null).sections, 0);
  assert.equal(
    structureSummary({ sections: [section(1, 'A', [lecture('x', 1)])] }).countsFromPlatform,
    false
  );
});

test('the capture report carries the structure summary and a section 0 number', () => {
  const r = captureReport({
    session: { id: 's', sectionNumber: 0, lectureInSection: 1, cues: [], frames: [] },
    structure: { sections: [section(0, 'Introduction', [lecture('Welcome', 1)], 1)] }
  });
  assert.equal(r.numbers.sectionNumber, 0);
  assert.deepEqual(r.structure, {
    sections: 1,
    lectures: 1,
    expectedLectures: 1,
    countsFromPlatform: true,
    withSectionZero: true
  });
});
