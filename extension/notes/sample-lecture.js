/**
 * @file The sample lecture: a short recorded lecture that ships with Lectrail, so a finished note
 * shows before anything is spent, and anyone can see capture and notes with Note mode Off and no
 * key. The lecture, its captions, its drawings and its note were written for Lectrail; no course's
 * material is in it.
 *
 * It has the shape of a real lesson, so the note is drawn by the same code (sample.js), but it is
 * never stored: it is in no library, course, vault save, upload, backup or usage row. The one
 * record it may leave is SAMPLE_RECORD: whether the learner opened it, and whether they removed its
 * card. Pure: no browser APIs.
 */

/** The extension page that plays the sample. */
export const SAMPLE_PAGE = 'sample.html';
/** The sample's key in `records`, left out of backups: { openedAt, removed }. */
export const SAMPLE_RECORD = 'sample-lecture';

// English only: the lecture itself. It is a recording of an English lecture, so it stays as it
// was spoken in every interface language.
const SPOKEN = [
  [0, 8, 'Say you have a thousand names in alphabetical order, and you need to find one of them.'],
  [
    8,
    15,
    'You could start at the top and read every name. On average that takes five hundred looks.'
  ],
  [15, 23, 'But the list is sorted, and sorted order tells you something each time you look.'],
  [23, 31, 'Open it in the middle. If your name comes later, the whole first half is out.'],
  [31, 38, 'One look, and five hundred names are gone. That is the idea behind binary search.'],
  [
    38,
    47,
    'Here is a small example on screen: eight numbers, already sorted, and we want thirty-one.'
  ],
  [47, 56, 'Keep two markers, low and high, around the part that can still hold the answer.'],
  [
    56,
    65,
    'At first low is position zero and high is position seven, so the middle is position three.'
  ],
  [65, 73, 'Position three holds seventeen. Thirty-one is bigger, so it can only be to the right.'],
  [73, 82, 'Move low to position four. Leave position three out: you have already checked it.'],
  [82, 91, 'The new middle is position five, and it holds thirty-one. Found, after two looks.'],
  [91, 99, 'In code it is a loop that runs while low is not past high.'],
  [
    99,
    108,
    'Look at the middle. Equal means done, smaller means move low up, bigger means move high down.'
  ],
  [108, 117, 'If low passes high, the value is not in the list, and you say so.'],
  [
    117,
    126,
    'The classic mistake is to set low to the middle without the plus one. It can loop forever.'
  ],
  [
    126,
    134,
    'How fast is it? Every look halves what is left, so doubling the list costs one more look.'
  ],
  [
    134,
    143,
    'Eight items take at most four looks, a thousand at most ten, a million at most twenty.'
  ],
  [143, 151, 'Reading every item of the same list would take up to a million looks.'],
  [
    151,
    160,
    'There is one condition: the list must be sorted. Otherwise half of it can hide the answer.'
  ],
  [
    160,
    169,
    'If you search once, just read the list. If you search often, sorting first pays off.'
  ],
  [
    169,
    178,
    'So keep the list sorted, check the middle, and move the marker past what you checked.'
  ]
];

// English only: the lecture's drawings, as the screenshots Lectrail kept of them. `from` is when
// each appears on the lecture's screen.
const SHOWN = [
  { from: 38, seconds: 84, file: 'assets/sample-search.svg', reason: 'New slide' },
  { from: 91, seconds: 110, file: 'assets/sample-code.svg', reason: 'New slide' },
  { from: 126, seconds: 136, file: 'assets/sample-growth.svg', reason: 'New slide' }
];

/**
 * The id of the sample's caption at an index.
 *
 * @param {number} i From 0.
 * @returns {string} Such as `sample-c1`.
 */
const cueId = i => `sample-c${i + 1}`,
  /**
   * The id of the sample's screenshot at an index.
   *
   * @param {number} i From 0.
   * @returns {string} Such as `sample-f1`.
   */
  frameId = i => `sample-f${i + 1}`,
  /**
   * The evidence a section of the sample cites.
   *
   * @param {number} from First caption, from 1.
   * @param {number} to Last caption, from 1.
   * @param {number[]} [frames=[]] Screenshots, from 1.
   * @returns {string[]} Their ids.
   */
  cited = (from, to, frames = []) => [
    ...Array.from({ length: to - from + 1 }, (_, i) => cueId(from - 1 + i)),
    ...frames.map(n => frameId(n - 1))
  ];

// English only: the finished note, as Lectrail writes one.
const NOTE = {
  summary:
    'Binary search finds a value in a sorted list by looking at the middle and discarding the half that cannot hold it. Each look halves what is left, so even a million items need at most 20 looks. The list has to be sorted first.',
  sections: [
    {
      seconds: 0,
      heading: 'Why halving beats reading in order',
      evidenceIds: cited(1, 5),
      body: '- Reading a list of 1,000 names from the top takes about 500 looks on average.\n- Sorted order carries information: one look at the middle tells you which half can still hold the name.\n- That single look discards 500 names. Repeating it is **binary search**.'
    },
    {
      seconds: 38,
      heading: 'One search, step by step',
      evidenceIds: cited(6, 11, [1]),
      body: '- Two markers, **low** and **high**, fence off the part that can still hold the answer.\n- Looking for 31 in `3, 8, 12, 17, 24, 31, 40, 56`. First look: low 0, high 7, middle 3, which holds 17. 31 is bigger, so go right.\n- Second look: low 4, high 7, middle 5, which holds 31. Found in two looks.\n- low moves to 4, not 3: position 3 was already checked.'
    },
    {
      seconds: 91,
      heading: 'The loop, and the mistake to avoid',
      evidenceIds: cited(12, 15, [2]),
      body: '- Loop while low is not past high. When low passes high, the value is not in the list.\n\n```python\ndef find(items, target):\n    low, high = 0, len(items) - 1\n    while low <= high:\n        middle = (low + high) // 2\n        if items[middle] == target:\n            return middle\n        if items[middle] < target:\n            low = middle + 1\n        else:\n            high = middle - 1\n    return -1\n```\n\n- Writing `low = middle` without the `+ 1` can loop forever, because the range stops shrinking.'
    },
    {
      seconds: 126,
      heading: 'How many looks it takes',
      evidenceIds: cited(16, 18, [3]),
      body: '- Doubling the list costs only one more look.\n- At most 4 looks for 8 items, 10 for 1,000 and 20 for 1,000,000. Reading a million items in order can take a million looks.'
    },
    {
      seconds: 151,
      heading: 'When to use it',
      evidenceIds: cited(19, 21),
      body: '- The list must be sorted. In an unsorted list, the half you discard may hold the answer.\n- For a single search, reading the list is cheaper than sorting it first. For many searches, sorting pays off.'
    }
  ],
  screenshots: [
    {
      frame: 1,
      section: 2,
      caption: 'Eight sorted numbers with low, middle and high marked for both looks'
    },
    { frame: 3, section: 4, caption: 'The most looks needed for 8, 1,000 and 1,000,000 items' }
  ],
  terms: [
    {
      term: 'Binary search',
      definition: 'Finding a value in a sorted list by checking the middle and keeping one half.'
    },
    { term: 'low, high', definition: 'The markers around the part that can still hold the value.' }
  ],
  questions: [
    'Why does binary search give wrong answers on an unsorted list?',
    'A sorted list grows from 1,000 to 2,000 items. How many more looks can a search take?'
  ],
  uncertainties: []
};

const ID = 'lectrail-sample';
/**
 * The id of the sample's note section at an index.
 *
 * @param {number} i From 0.
 * @returns {string} Such as `sample-s1`.
 */
const sectionId = i => `sample-s${i + 1}`;

/** The lesson as a recording would have left it, with every caption and screenshot. */
// English only: the lesson as a recording would have left it, with every caption and screenshot.
export const SAMPLE = {
  id: ID,
  lessonId: ID,
  courseId: 'lectrail-sample',
  course: 'Sample course',
  lesson: 'Binary search: throw half away',
  module: 'Searching',
  sectionNumber: 1,
  lectureInSection: 1,
  order: 1,
  platform: 'web',
  subject: 'Sample',
  url: 'https://sample.example/binary-search',
  duration: 180,
  created: '2026-12-21T09:00:00.000Z',
  updated: '2026-12-21T09:03:00.000Z',
  personalNotes: '',
  cues: SPOKEN.map(([start, end, text], i) => ({
    id: cueId(i),
    start,
    end,
    text,
    source: 'captions'
  })),
  frames: SHOWN.map((f, i) => ({
    id: frameId(i),
    seconds: f.seconds,
    reason: f.reason,
    file: f.file
  })),
  events: [],
  result: {
    sessionId: ID,
    summary: NOTE.summary,
    sections: NOTE.sections.map((s, i) => ({ id: sectionId(i), ...s })),
    screenshots: NOTE.screenshots.map(({ frame, section, caption }) => ({
      id: frameId(frame - 1),
      sectionId: sectionId(section - 1),
      caption
    })),
    terms: NOTE.terms,
    questions: NOTE.questions,
    uncertainties: NOTE.uncertainties
  }
};

/**
 * The recording `seconds` into the lecture: what is on its screen, the caption being spoken, what
 * Lectrail has collected by then, and the sections written so far (each once its last caption has
 * been spoken, as Real-time notes are).
 *
 * @param {number} seconds Video seconds; kept within the lecture.
 * @param {typeof SAMPLE} [lesson=SAMPLE] The lesson.
 * @returns {{ seconds: number, slide: string, caption: string, cues: object[], frames: object[],
 *   sections: object[], finished: boolean }} `slide` is the drawing's file, or ''.
 */
export function sampleAt(seconds, lesson = SAMPLE) {
  const at = Math.min(lesson.duration, Math.max(0, Number(seconds) || 0)),
    last = section =>
      Math.max(
        ...lesson.cues.filter(c => section.evidenceIds.includes(c.id)).map(c => c.end),
        section.seconds
      );
  return {
    seconds: at,
    slide: SHOWN.findLast(f => f.from <= at)?.file || '',
    caption: lesson.cues.find(c => c.start <= at && at < c.end)?.text || '',
    cues: lesson.cues.filter(c => c.start < at || at >= lesson.duration),
    frames: lesson.frames.filter(f => f.seconds <= at),
    sections: lesson.result.sections.filter(s => last(s) <= at),
    finished: at >= lesson.duration
  };
}
