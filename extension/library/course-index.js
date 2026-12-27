/**
 * @file A course's sections as the vault shows them, and its index, `_Course.md`.
 *
 * `courseSections` groups a course's noted lectures by section, beside what is known of its outline
 * (db.js `courseOutline`): the sections and lectures detected on the platform's pages
 * (structure.js), or an outline the learner imported, which wins. `_Course.md` (`courseIndex`) and
 * the Gemini Notebook sources (notebook-source.js) both use it, so they always agree on which
 * lecture is in which section. Everything here is pure: the vault writer (vault.js) reads and
 * writes the files.
 */

import {
  DEFAULTS,
  consolidateLessons,
  escapeMarkdown,
  lecturePlace,
  lessonIdentity,
  plainIdentity,
  noteStatus,
  platformName,
  platformOf
} from '../notes/core.js';
import { courseKey } from './knowledge.js';
import { cleanSections } from './structure.js';
import { boldLabel, mainLanguage, noteTexts } from '../notes/note-language.js';
import { t } from '../shared/i18n.js';

/**
 * A section or lecture number as two digits.
 *
 * @param {number|string} n The number.
 * @returns {string} Such as `04`.
 */
const two = n => String(n).padStart(2, '0');

/**
 * Puts text on one line.
 *
 * @param {*} value Any value; nothing becomes an empty string.
 * @returns {string} The text.
 */
const oneLine = value =>
  String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim();

/**
 * A title made comparable.
 *
 * @param {*} value A title.
 * @returns {string} One line, NFKC, lower case.
 */
const titleKey = value => oneLine(value).normalize('NFKC').toLowerCase();

/**
 * Whether two titles match. Two empty titles don't.
 *
 * @param {*} a One title.
 * @param {*} b The other.
 * @returns {boolean} True for the same title.
 */
const sameTitle = (a, b) => !!titleKey(a) && titleKey(a) === titleKey(b);

/**
 * A lesson's identity from its address.
 *
 * @param {string} [url] The address.
 * @returns {string} Empty when there is none or it isn't an address.
 */
const identity = url => {
  try {
    return url ? lessonIdentity(url) : '';
  } catch {
    return '';
  }
};

/**
 * The identity of a noted lecture.
 *
 * @param {import('../shared/types.js').Lesson} s The lecture.
 * @returns {string} Its stored identity, else one from its address.
 */
const lectureIdentity = s => plainIdentity(s.identity) || identity(s.url);

/**
 * The lecture's place in its section as the platform gave it.
 *
 * @param {import('../shared/types.js').Lesson} s The lecture.
 * @returns {number|null} From 1, or null.
 */
const placeOf = s =>
  Number.isInteger(s.lectureInSection) && s.lectureInSection > 0 ? s.lectureInSection : null;

/**
 * Where a lecture sorts in its section: its place, else the number its file name carries.
 *
 * @param {import('../shared/types.js').Lesson} s The lecture.
 * @returns {number} The rank.
 */
const rankOf = s => placeOf(s) ?? Number(lecturePlace(s).lectureInSection);

/**
 * Reads an outline file the learner imports: a JSON list of `{ title, url, order }`, each a lesson
 * of the course's platform.
 *
 * @param {string} text The file's content.
 * @param {string} platform The course's platform.
 * @returns {object[]} The items, at most 1,000.
 * @throws {Error} With one plain message for anything else.
 */
export function importedOutline(text, platform) {
  const fits = item => {
    try {
      return typeof item.title === 'string' && platformOf(item.url) === platform;
    } catch {
      return false;
    }
  };
  let items;
  try {
    items = JSON.parse(text);
  } catch {
    // Not JSON at all: refused below.
  }
  if (!Array.isArray(items) || items.length > 1000 || !items.every(fits))
    throw Error(t('Use a JSON list of lesson entries from this platform.'));
  return items;
}

/**
 * The course as `_Course.md`'s header and the sources' headers name it, from one of its lectures
 * (the one being saved, or the latest).
 *
 * @param {import('../shared/types.js').Lesson} s The lecture.
 * @returns {object} `course`, `courseId` (`<platform>:<id>`), `platform`, `category` and
 *   `learningPath`.
 */
export function courseFacts(s) {
  return {
    course: oneLine(s.course),
    courseId: courseKey(s),
    platform: s.platform,
    category: oneLine(lecturePlace(s).category),
    learningPath: oneLine(s.learningPath)
  };
}

/**
 * The course's sections in order, each with its number (`04`), name (`Middleware`), title (`04
 * Middleware`), `count`, `entries`, `noted` and `known`. `entries` lists every lecture known for
 * the section in order, `{ title, number, lecture }`: `lecture` is the noted lecture when there is
 * one. `count` is the platform's stated lecture count, or null; `known` is the lectures known for
 * the section (the count when the page didn't list them all) and `noted` those with notes.
 *
 * `lectures` are the course's lectures; only those with notes count, one per lecture (core.js
 * `consolidateLessons`). A lecture goes to the detected section with its number, else to the
 * section its name gives (core.js `lecturePlace`), which is its folder in the vault; a lecture the
 * outline doesn't list still appears in its section. Inside a section a lecture is matched to the
 * outline's by its address, else its place in the section, else its title.
 *
 * An imported outline (`outline.source === 'imported'`) wins over the detected one. It lists
 * lectures in course order without sections: each goes to the section of the detected or noted
 * lecture with its address or title, an unmatched one to the section of the one before it, and with
 * no match at all to 01 Lectures. Platform counts don't apply then.
 *
 * @param {import('../shared/types.js').Lesson[]} [lectures] The course's lessons.
 * @param {{ structure?: object, outline?: object }} [known] As `courseOutline` returns them.
 * @returns {object[]} The sections.
 */
export function courseSections(lectures, { structure, outline } = {}) {
  const noted = consolidateLessons(lectures || []),
    detected = cleanSections(structure?.sections),
    sections = [];
  const section = (number, name) => {
    const title = `${number} ${name}`;
    let found = sections.find(x => x.title === title);
    if (!found)
      sections.push((found = { number, name, title, count: null, outline: [], lectures: [] }));
    return found;
  };
  // A detected section without a title takes the section name of a lecture in it.
  const named = d =>
    section(
      two(d.number),
      d.title ||
        lecturePlace(noted.find(s => s.sectionNumber === d.number && s.module) || {}).section
    );
  const home = s => {
    const d = Number.isInteger(s.sectionNumber) && detected.find(x => x.number === s.sectionNumber);
    if (d) return named(d);
    const place = lecturePlace(s);
    return section(place.sectionNumber, place.section);
  };
  const items =
    outline?.source === 'imported' && Array.isArray(outline.items)
      ? outline.items.filter(x => x && (x.title || x.url))
      : [];
  if (items.length) {
    const sectionOf = item => {
      const id = identity(item.url),
        names = l => (id && identity(l.url) === id) || sameTitle(l.title, item.title),
        d = detected.find(x => x.lectures.some(names)),
        s =
          !d &&
          noted.find(s => (id && lectureIdentity(s) === id) || sameTitle(s.lesson, item.title));
      return d ? named(d) : s ? home(s) : null;
    };
    let current = null;
    const waiting = [];
    for (const item of items) {
      const entry = { title: oneLine(item.title), number: null, url: String(item.url || '') },
        target = sectionOf(item);
      if (target) {
        target.outline.push(...waiting.splice(0));
        current = target;
      }
      (current?.outline || waiting).push(entry);
    }
    if (waiting.length) section('01', 'Lectures').outline.push(...waiting);
  } else
    for (const d of detected) {
      const x = named(d);
      x.count = d.count;
      x.outline = d.lectures.map(l => ({ title: l.title, number: l.number, url: l.url }));
    }
  for (const s of [...noted].sort((a, b) => rankOf(a) - rankOf(b) || a.order - b.order))
    home(s).lectures.push(s);
  return sections
    .map(x => {
      const listed = x.outline.map((l, i) => ({ ...l, rank: l.number ?? i + 1 })),
        extra = [];
      for (const s of x.lectures) {
        const id = lectureIdentity(s),
          place = placeOf(s),
          // Two addresses that differ are two lectures, whatever their numbers or titles say.
          free = l => !l.lecture && !(id && identity(l.url) && identity(l.url) !== id),
          match =
            (id && listed.find(l => !l.lecture && identity(l.url) === id)) ||
            (place && listed.find(l => free(l) && l.number === place)) ||
            listed.find(l => free(l) && sameTitle(l.title, s.lesson));
        if (match) match.lecture = s;
        else
          extra.push({ title: s.lesson, number: place, rank: rankOf(s), lecture: s, extra: true });
      }
      const entries = [...listed, ...extra]
        .sort((a, b) => a.rank - b.rank || !!a.extra - !!b.extra)
        .map(({ title, number, lecture }) => ({ title, number, lecture: lecture || null }));
      return {
        number: x.number,
        name: x.name,
        title: x.title,
        count: x.count,
        entries,
        noted: entries.filter(e => e.lecture).length,
        known: Math.max(x.count ?? 0, entries.length)
      };
    })
    .sort((a, b) => Number(a.number) - Number(b.number));
}

/**
 * The state of a section's Gemini Notebook source (merged, uploaded and so on).
 *
 * @param {object} [notebook] A map the upload ledger fills, keyed by the section's title (`04
 *   Middleware`) or number (`04`).
 * @param {{ title: string, number: string }} section The section.
 * @returns {string} The state, or empty when the map says nothing.
 */
export function notebookState(notebook, section) {
  if (!notebook || typeof notebook !== 'object') return '';
  const state =
    notebook[section.title] ?? notebook[section.number] ?? notebook[String(Number(section.number))];
  return typeof state === 'string' ? oneLine(state) : '';
}

/**
 * A value as a YAML string in frontmatter.
 *
 * @param {*} value Any value.
 * @returns {string} A quoted string.
 */
const yaml = value => JSON.stringify(String(value ?? ''));
// English only: a product name, the same in every language (docs/BRAND.md).
const GEMINI = 'Gemini Notebook';

/**
 * The text of `_Course.md`: a header with the course, its platform, category, learning path and
 * progress, then the outline by section in order. Each section has a line of progress (and, when
 * `notebook` names one, its Gemini Notebook state), then every lecture known for it: a noted one
 * links its note with its status, draft or final; one not noted yet is named without a link. The
 * frontmatter carries the course's id, which keeps a course folder to one course (vault.js
 * `courseFolder`). Everything under it is in the course's Note language (note-language.js
 * `mainLanguage`).
 *
 * @param {object[]} sections From `courseSections`.
 * @param {object} facts From `courseFacts`.
 * @param {object} [options] The rest of what the file needs.
 * @param {(lecture: object) => string} options.link A lecture's note, relative to the course
 *   folder; empty when no link can reach it, and then its name stands alone.
 * @param {(lecture: object) => object} [options.settingsFor] A lecture's settings.
 * @param {object} [options.notebook] Section states, as `notebookState` reads them.
 * @returns {string} Markdown.
 */
export function courseIndex(
  sections,
  facts,
  { link, settingsFor = () => DEFAULTS, notebook } = {}
) {
  const noted = sections.reduce((n, x) => n + x.noted, 0),
    known = sections.reduce((n, x) => n + x.known, 0),
    say = noteTexts(
      mainLanguage(
        sections
          .flatMap(x => x.entries)
          .filter(e => e.lecture)
          .map(e => settingsFor(e.lecture)?.language)
      )
    ),
    words = say.index,
    row = (label, text) => `- ${boldLabel(say, label)} ${text}`,
    // The ledger's state in the course's language; a state it has no word for shows as given.
    stateWord = state => words.states[state] || state,
    status = s => noteStatus(s, settingsFor(s)),
    drafts = sections
      .flatMap(x => x.entries)
      .filter(e => e.lecture && status(e.lecture) === 'draft').length,
    states = new Map();
  for (const x of sections) {
    const state = notebookState(notebook, x);
    if (state) states.set(state, (states.get(state) || 0) + 1);
  }
  const front = [
    `course: ${yaml(facts.course)}`,
    `course_id: ${yaml(facts.courseId)}`,
    `platform: ${yaml(facts.platform)}`,
    `category: ${yaml(facts.category)}`,
    `learning_path: ${yaml(facts.learningPath)}`,
    `lectures_noted: ${noted}`,
    `lectures_known: ${known}`
  ];
  const header = [
    row(say.source.platform, platformName(facts.platform, say)),
    row(say.source.category, facts.category),
    ...(facts.learningPath ? [row(say.source.learningPath, facts.learningPath)] : []),
    row(words.progress, `${words.noted(noted, known)}${drafts ? words.drafts(drafts) : ''}`),
    ...(states.size
      ? [
          row(
            GEMINI,
            [...states].map(([state, n]) => words.inState(n, stateWord(state))).join(say.comma)
          )
        ]
      : [])
  ];
  const name = value => escapeMarkdown(value).replace(/\s+/g, ' ').trim();
  const body = sections.map(x => {
    const state = notebookState(notebook, x),
      progress = x.known ? words.noted(x.noted, x.known) : words.none,
      unlisted = x.known - x.entries.length;
    const lines = x.entries.map(e => {
      if (e.lecture) {
        const title = name(lecturePlace(e.lecture).lectureName),
          to = link(e.lecture);
        return `- ${to ? `[${title}](${to})` : title} · ${words.status[status(e.lecture)]}`;
      }
      return `- ${name(`${e.number ? `${two(e.number)} ` : ''}${e.title}`)}`;
    });
    if (unlisted > 0)
      lines.push(`- _${x.entries.length ? words.more(unlisted) : words.unlisted(unlisted)}_`);
    return `## ${name(x.title)}\n\n${progress}${state ? ` · ${GEMINI}${say.colon} ${stateWord(state)}` : ''}\n\n${lines.length ? `${lines.join('\n')}\n\n` : ''}`;
  });
  return `---\n${front.join('\n')}\n---\n\n# ${facts.course}\n\n${header.join('\n')}\n\n${body.join('')}${words.footer}\n`;
}

/**
 * The course id a `_Course.md` names in its frontmatter.
 *
 * @param {string|null} [text] The file's content, if there is a file.
 * @returns {string|null|undefined} Undefined when there is no file; null when it names no id (a
 *   file Lectrail didn't write, or one without a `course_id`).
 */
export function indexOwner(text) {
  if (text === null || text === undefined) return undefined;
  const front = String(text).startsWith('---\n') ? String(text).split('\n---\n')[0] : '',
    line = /^course_id: (".*")$/m.exec(front)?.[1];
  try {
    return line ? String(JSON.parse(line)) : null;
  } catch {
    return null;
  }
}
