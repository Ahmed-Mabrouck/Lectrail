/**
 * @file A course's detected structure: its sections and their lectures.
 *
 * Each adapter reads the sections the page shows (adapters.js `sections`) and content.js puts them
 * in the sample. A page shows only part of a course (a Udemy sidebar with one section open, a
 * Coursera module, a collapsed LinkedIn chapter), so the engine merges every sample into one record
 * per course, `structure:<platform>:<courseId>`, over visits. The record is
 * `{ source: 'detected', sections: [{ number, title, count, lectures: [{ title, number,
 * lectureNumber, url }] }], updatedAt }`.
 * It is separate from `outline:<platform>:<courseId>`, so an imported outline is never touched; the
 * flat `items` list of the outline stays what the course export and its "missing lesson" checks
 * read (`structureItems` gives the lectures that have an address).
 *
 * Reading it: `_Course.md` lists `sections` in order, each with its lectures, marking the ones
 * recorded in the vault; a section is complete when every lecture up to max(count, lectures.length)
 * has final notes. A section's `number` may be 0 (LinkedIn's unnumbered intro chapter);
 * `lectures[].number` is the place in the section (1-based) and the file number; `lectureNumber` is
 * the platform's own course-wide number, or null; `count` is the platform's stated lecture count,
 * or null (so lectures can be fewer than count when a section was only partly seen). Use
 * `structureSummary` for totals.
 */

/** The most sections one course record keeps. */
export const MAX_SECTIONS = 100;

/** The most lectures one course record keeps, over all its sections. */
export const MAX_LECTURES = 1000;

/**
 * The key of a course's record in `records`.
 *
 * @param {string} platform The course's platform.
 * @param {string} courseId The platform's id of the course.
 * @returns {string} `structure:<platform>:<courseId>`.
 */
export const structureKey = (platform, courseId) => `structure:${platform}:${courseId}`;

/**
 * Reads a whole number.
 *
 * @param {*} value A number or numeric text.
 * @param {number} min The smallest allowed.
 * @returns {number|null} Null when it isn't a whole number of at least `min`.
 */
const whole = (value, min) => {
  const n = Number(value);
  return value !== null && value !== '' && Number.isInteger(n) && n >= min ? n : null;
};

/**
 * Puts text on one line and cuts it to length.
 *
 * @param {*} value Any value; nothing becomes an empty string.
 * @param {number} [max=200] The most characters.
 * @returns {string} The text.
 */
const clip = (value, max = 200) =>
  String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);

/**
 * One lecture in the stored shape.
 *
 * @param {*} raw What an adapter or a stored record holds.
 * @returns {object|null} Null when it has no title and no address.
 */
function cleanLecture(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const title = clip(raw.title),
    url = clip(raw.url, 2000);
  if (!title && !url) return null;
  return {
    title,
    number: whole(raw.number, 1),
    lectureNumber: whole(raw.lectureNumber, 1),
    url
  };
}

/**
 * A list from an adapter or a stored record in its canonical shape: sections with a number (0 is
 * allowed), in number order, each lecture in number order; at most `MAX_SECTIONS` sections and
 * `MAX_LECTURES` lectures in all (the earliest ones stay). Anything else is dropped.
 *
 * @param {*} list The sections as found.
 * @returns {import('../shared/types.js').CourseSection[]} Empty when it isn't a list.
 */
export function cleanSections(list) {
  if (!Array.isArray(list)) return [];
  const sections = [];
  for (const raw of list) {
    const number = whole(raw?.number, 0);
    if (number === null) continue;
    const lectures = (Array.isArray(raw.lectures) ? raw.lectures : [])
      .map(cleanLecture)
      .filter(Boolean);
    sections.push({
      number,
      title: clip(raw.title),
      count: whole(raw.count, 1),
      lectures
    });
  }
  return capSections(sections);
}

/**
 * Orders sections and lectures by number and applies the two limits.
 *
 * @param {import('../shared/types.js').CourseSection[]} sections Cleaned sections.
 * @returns {import('../shared/types.js').CourseSection[]} A new list.
 */
function capSections(sections) {
  sections = sections
    .slice()
    .sort((a, b) => a.number - b.number)
    .slice(0, MAX_SECTIONS);
  let room = MAX_LECTURES;
  return sections.map(section => {
    const lectures = section.lectures
      .map((l, i) => ({ l, i }))
      .sort((a, b) => (a.l.number ?? Infinity) - (b.l.number ?? Infinity) || a.i - b.i)
      .map(x => x.l)
      .slice(0, room);
    room -= lectures.length;
    return { ...section, lectures };
  });
}

/**
 * Whether two views name the same lecture: the same place in the section, else the same address,
 * else the same title (a lecture the page numbers differently keeps one entry).
 *
 * @param {object} a One lecture.
 * @param {object} b The other.
 * @returns {boolean} True for the same lecture.
 */
const sameLecture = (a, b) =>
  (a.number !== null && a.number === b.number) ||
  (!!a.url && a.url === b.url) ||
  (a.number === null && b.number === null && !!a.title && a.title === b.title);

/**
 * Merges what a page shows into what was known (both in any order). What the page shows now wins
 * where it names something; what it leaves out (a collapsed section's lectures, a count the page
 * doesn't state, a title it doesn't show) stays as it was. Sections match by number, lectures by
 * place in the section, else address, else title.
 *
 * @param {*} known The stored sections.
 * @param {*} shown The page's sections.
 * @returns {import('../shared/types.js').CourseSection[]} The merged sections.
 */
export function mergeSections(known, shown) {
  const merged = new Map(cleanSections(known).map(s => [s.number, s]));
  for (const incoming of cleanSections(shown)) {
    const before = merged.get(incoming.number);
    if (!before) {
      merged.set(incoming.number, incoming);
      continue;
    }
    const lectures = before.lectures.map(l => ({ ...l }));
    for (const lecture of incoming.lectures) {
      const at = lectures.findIndex(l => sameLecture(l, lecture));
      if (at < 0) {
        lectures.push(lecture);
        continue;
      }
      const old = lectures[at];
      lectures[at] = {
        title: lecture.title || old.title,
        number: lecture.number ?? old.number,
        lectureNumber: lecture.lectureNumber ?? old.lectureNumber,
        url: lecture.url || old.url
      };
    }
    merged.set(incoming.number, {
      number: incoming.number,
      title: incoming.title || before.title,
      count: incoming.count ?? before.count,
      lectures
    });
  }
  return capSections([...merged.values()]);
}

/**
 * The stored record after one more page. A record that isn't detected is never replaced here.
 *
 * @param {object} [record] The stored record.
 * @param {*} shown The page's sections.
 * @param {number} [now] Epoch milliseconds.
 * @returns {object|null} The new record, or null when nothing changed (so nothing is written).
 */
export function updateStructure(record, shown, now = Date.now()) {
  if (record && record.source && record.source !== 'detected') return null;
  const known = cleanSections(record?.sections),
    sections = mergeSections(known, shown);
  if (!sections.length || JSON.stringify(sections) === JSON.stringify(known)) return null;
  return { source: 'detected', sections, updatedAt: now };
}

/**
 * The lectures that have an address, as the outline's `items`, in course order: what the course
 * export's "missing lesson" check can compare. Udemy's items have no address, so they give none.
 *
 * @param {*} sections A record's sections.
 * @returns {{ title: string, url: string, order: number }[]} The items.
 */
export function structureItems(sections) {
  const items = [];
  for (const section of cleanSections(sections))
    for (const lecture of section.lectures)
      if (lecture.url && lecture.title)
        items.push({ title: lecture.title, url: lecture.url, order: items.length + 1 });
  return items;
}

/**
 * Totals for the capture report.
 *
 * @param {object} [record] A course's structure record.
 * @returns {object} `sections` found, `lectures` listed, `expectedLectures` (the platform's counts
 *   where it states them, else the listed ones), `countsFromPlatform` and `withSectionZero`.
 */
export function structureSummary(record) {
  const sections = cleanSections(record?.sections);
  return {
    sections: sections.length,
    lectures: sections.reduce((n, s) => n + s.lectures.length, 0),
    expectedLectures: sections.reduce((n, s) => n + Math.max(s.count ?? 0, s.lectures.length), 0),
    countsFromPlatform: sections.some(s => s.count !== null),
    withSectionZero: sections.some(s => s.number === 0)
  };
}
