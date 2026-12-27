/**
 * @file A section's Gemini Notebook source, `_notebook/<NN Section>.md`. It is built from the
 * section's lecture notes in order and makes sense on its own: a header names the course, platform,
 * category, the section and its lectures, and there is no frontmatter. It is plain Markdown: each
 * image a sentence (`[Image at 7:40: …]`), each time plain text (`[7:40]`), wikilinks plain text
 * and callouts bold labels. Each lecture is under its own numbered heading, "(draft)" while its
 * notes are a draft, with its parts as the note has them (core.js `renderLesson` in its text mode)
 * and My notes last, marked as the learner's own words. A section past Gemini Notebook's limits for
 * one source (1,000,000 bytes or 500,000 words) is split at lecture boundaries into `<NN Section>
 * (part 2).md` and on. What is uploaded is also split past 500 screenshots, since a PDF holds them
 * too (uploads.js); the files in the vault are not.
 *
 * The words Lectrail writes itself (the header, "Image at", "My notes") are in the Note language
 * (note-language.js): the header and each lecture's heading and My notes label in the section's own
 * (`mainLanguage`), a lecture's notes in the lecture's. The file names never change.
 *
 * Everything here is pure and runs anywhere (the offscreen document, the service worker, Node): the
 * vault writer (vault.js) writes the files, and the upload builds the same Markdown with
 * `sectionSources`, whose SHA-256 hash tells whether a section changed. The hash is of the source
 * as it reads with Lectrail's words in English, whatever language they are in: Google can't replace
 * a source, so another Note language alone never counts as a change. No AI call, no tokens.
 */

import {
  DEFAULTS,
  lecturePlace,
  noteStatus,
  platformName,
  renderLesson,
  safeName
} from '../notes/core.js';
import { fenceReader } from '../notes/fences.js';
import { courseFacts, courseSections } from '../library/course-index.js';
import {
  ALL_NOTE_TEXTS,
  boldLabel,
  inWords,
  mainLanguage,
  noteLanguage,
  noteTexts
} from '../notes/note-language.js';

/**
 * The most one source may hold: UTF-8 bytes, words and screenshots. The first two are Gemini
 * Notebook's. It also takes at most 200 MB per file, and a screenshot is about 230 KB: their number
 * decides, not the file's size, so the parts are the same each time.
 */
export const SOURCE_LIMITS = Object.freeze({ bytes: 1000000, words: 500000, pictures: 500 });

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

/** Turns text into UTF-8, to size and hash it. */
const encoder = new TextEncoder();

/**
 * The size of a text as Google's limits count it.
 *
 * @param {string} text The text.
 * @returns {{ words: number, bytes: number }} Words and UTF-8 bytes.
 */
const measure = text => ({
  words: (text.match(/\S+/g) || []).length,
  bytes: encoder.encode(text).length
});

/** The file names that are images. */
const IMAGE_FILE = /\.(?:png|jpe?g|gif|webp|svg|bmp|avif|tiff?)$/i;

/** A link's target, one level of parentheses allowed (Wikipedia-style addresses). */
const TARGET = String.raw`\((?:[^()\s]|\([^()\s]*\))*(?:\s+"[^"]*")?\)`;

/** A link whose text is a time, such as `[7:40](…)`. */
const TIME_LINK = new RegExp(
  String.raw`\[(?:\\\[)?((?:\d{1,2}:)?\d{1,2}:\d{2})(?:\\\])?\]` + TARGET,
  'g'
);

/** A Markdown image. */
const IMAGE = new RegExp(String.raw`!\[([^\]]*)\]` + TARGET, 'g');

/**
 * An Obsidian link target as Obsidian shows it: `Note > Heading`, without a block reference.
 *
 * @param {string} target What stands inside the brackets.
 * @returns {string} The words.
 */
const shown = target => {
  const [file, ...headings] = String(target).split('#');
  return [file.trim().replace(/\.md$/i, ''), ...headings.filter(h => h && !h.startsWith('^'))]
    .map(oneLine)
    .filter(Boolean)
    .join(' > ');
};

/**
 * Obsidian's alt text can be a size (`300`, `300x200`) rather than words.
 *
 * @param {string} [alt] The alt text.
 * @returns {string} The words, or empty.
 */
const words = alt => (alt && !/^\s*\d+(?:x\d+)?\s*$/.test(alt) ? oneLine(alt) : '');

/**
 * One line of prose in plain Markdown.
 *
 * @param {string} line The line, its inline code already set aside.
 * @param {number} demote Heading levels to go down.
 * @param {object} say The words of the Note language.
 * @returns {string} The plain line.
 */
function plainLine(line, demote, say) {
  if (demote)
    line = line.replace(
      /^( {0,3})(#{1,6})(?=[ \t]|$)/,
      (_m, indent, marks) => indent + '#'.repeat(Math.min(6, marks.length + demote))
    );
  return (
    line
      // A callout's type becomes a bold label: "> [!warning] Title" is "> **Warning:** Title".
      .replace(/^((?:[ \t]*>)+)[ \t]*\[!([^\]]+)\][+-]?[ \t]*(.*)$/, (_m, quote, type, title) => {
        const label = oneLine(type.replace(/[-_]+/g, ' '));
        return `${quote} **${label.charAt(0).toUpperCase() + label.slice(1)}:**${title.trim() ? ` ${title.trim()}` : ''}`;
      })
      .replace(/!\[\[([^\]|]*)(?:\|([^\]]*))?\]\]/g, (_m, target, alt) => {
        const file = target.split('#')[0].trim();
        if (IMAGE_FILE.test(file))
          return inWords(
            say,
            say.image,
            words(alt) || file.split('/').pop().replace(IMAGE_FILE, '')
          );
        return inWords(say, say.embedded, words(alt) || shown(target));
      })
      .replace(IMAGE, (_m, alt) => inWords(say, say.image, words(alt)))
      .replace(
        /\[\[([^\]|]*)(?:\|([^\]]*))?\]\]/g,
        (_m, target, alt) => words(alt) || shown(target)
      )
      .replace(TIME_LINK, '[$1]')
      // A block id ("^a1b2c3") at the end of a line.
      .replace(/[ \t]\^[A-Za-z0-9-]+$/, '')
  );
}

/**
 * Obsidian's Markdown as plain Markdown, code left as it is: embeds become `[Image: …]` (or
 * `[Embedded: …]` for a note), wikilinks their text, callouts bold labels, timestamp links plain
 * `[7:40]`, and each heading `demote` levels lower (at most `######`).
 *
 * @param {string} text Obsidian Markdown.
 * @param {object} [options] How to convert.
 * @param {number} [options.demote=0] Heading levels to go down.
 * @param {boolean} [options.comments=false] Leave Obsidian's hidden comments (`%%…%%`) out.
 * @param {string} [options.language] The Note language "Image" and "Embedded" are in.
 * @returns {string} Plain Markdown.
 */
export function plainMarkdown(text, { demote = 0, comments = false, language } = {}) {
  const out = [],
    say = noteTexts(language);
  const fence = fenceReader();
  let hidden = false;
  for (const line of String(text ?? '').split('\n')) {
    // Code stays as written, its fences too.
    if (!hidden && fence(line)) {
      out.push(line);
      continue;
    }
    // Inline code stays as written: set aside while the line is converted.
    const code = [];
    let kept = line.replace(
      /(`+)[\s\S]*?[^`]\1(?!`)/g,
      span => `\uE000${code.push(span) - 1}\uE000`
    );
    if (comments) {
      const before = hidden,
        pieces = kept.split('%%');
      kept = '';
      pieces.forEach((piece, i) => {
        if (i) hidden = !hidden;
        if (!hidden) kept += piece;
      });
      if ((before || pieces.length > 1) && !kept.trim()) continue;
    }
    out.push(plainLine(kept, demote, say).replace(/\uE000(\d+)\uE000/g, (_m, i) => code[i]));
  }
  return out.join('\n');
}

/**
 * The source's file name in `_notebook`: `04 Middleware.md`, then `04 Middleware (part 2).md`.
 *
 * @param {{ number: string, name: string }} section The section.
 * @param {number} [part=1] The part, from 1.
 * @returns {string} The file name.
 */
export const sourceFileName = (section, part = 1) =>
  `${safeName(`${section.number} ${safeName(section.name, 'Lectures', 65)}`, 'Section', 180)}${part > 1 ? ` (part ${part})` : ''}.md`;

/**
 * The first line of a source, before any part mark.
 *
 * @param {{ course: string }} facts The course.
 * @param {{ number: string, name: string }} section The section.
 * @returns {string} The heading.
 */
const titleLine = (facts, section) => `# ${facts.course} — ${section.number} ${section.name}`;

/**
 * The header of one part: the course's details, the lectures in it and what the marks mean.
 *
 * @param {object} facts The course, from `courseFacts`.
 * @param {{ number: string, name: string }} section The section.
 * @param {object[]} blocks The part's lectures, from `lectureBlock`.
 * @param {number} part The part's number, or 0 when the section has one part.
 * @param {string} language The section's Note language.
 * @returns {string} Markdown ending in a blank line.
 */
function header(facts, section, blocks, part, language) {
  const say = noteTexts(language),
    words = say.source,
    row = (label, text) => `- ${boldLabel(say, label)} ${text}`;
  return [
    `${titleLine(facts, section)}${part ? ` ${words.inTitle(part)}` : ''}`,
    '',
    words.intro,
    '',
    row(words.course, facts.course),
    row(words.platform, platformName(facts.platform, say)),
    row(words.category, facts.category),
    ...(facts.learningPath ? [row(words.learningPath, facts.learningPath)] : []),
    row(words.section, `${section.number} ${section.name}`),
    ...(part ? [row(words.part, words.split(part))] : []),
    `- ${boldLabel(say, words.lectures)}`,
    ...blocks.map(b => `  - ${b.name}${b.draft ? ` ${words.draft}` : ''}`),
    '',
    [
      words.legend,
      ...(blocks.some(b => b.own) ? [words.legendOwn] : []),
      ...(blocks.some(b => b.draft) ? [words.legendDraft] : [])
    ].join(' '),
    '',
    ''
  ].join('\n');
}

/**
 * One lecture's part of a source.
 *
 * @param {import('../shared/types.js').Lesson} s The lecture.
 * @param {object} settings Its settings.
 * @param {string} language The section's Note language: its header explains the marks "(draft)" and
 *   "My notes".
 * @returns {object} `id`, `name`, `draft`, `own` (it has My notes), `md`, `words` and `bytes`.
 */
function lectureBlock(s, settings, language) {
  const say = noteTexts(language),
    plain = { language: settings?.language },
    name = oneLine(lecturePlace(s).lectureName),
    draft = noteStatus(s, settings) === 'draft',
    own = plainMarkdown(String(s.personalNotes || '').trim(), {
      ...plain,
      demote: 3,
      comments: true
    }).trim();
  const md = `${[
    `## ${name}${draft ? ` ${say.source.draft}` : ''}`,
    plainMarkdown(renderLesson(s, settings, { text: true }), { ...plain, demote: 1 }).trim(),
    own ? `### ${say.headings.own}\n\n_${say.source.ownWords}_\n\n${own}` : ''
  ]
    .filter(Boolean)
    .join('\n\n')}\n\n`;
  return { id: s.id, name, draft, own: !!own, md, ...measure(md) };
}

/**
 * A section's sources from its lectures and the course's facts. A lecture that alone passes a limit
 * is still whole, in a part of its own.
 *
 * @param {import('../shared/types.js').Lesson[]} lectures The lessons with notes, in section order.
 * @param {object} facts From course-index.js `courseFacts`, with `section`:
 *   `{ number: '04', name: 'Middleware' }`.
 * @param {object} [options] How to build.
 * @param {(lecture: object) => object} [options.settingsFor] The settings a lecture's note is
 *   rendered with (its profile's note parts, note mode and Note language).
 * @param {{ bytes: number, words: number, pictures?: number }} [options.limits] The size of one
 *   source.
 * @param {(id: string) => number} [options.pictures] How many screenshots a lecture brings into an
 *   uploaded source; none for the vault's files.
 * @returns {object[]} `fileName`, `markdown`, `lectures` (their ids), `words`, `bytes` and `english`
 *   (the same part with Lectrail's words in English, for its hash); empty without a lecture.
 */
export function buildSectionSources(
  lectures,
  facts,
  { settingsFor = () => DEFAULTS, limits = SOURCE_LIMITS, pictures = () => 0 } = {}
) {
  const section = {
      number: oneLine(facts.section.number),
      name: oneLine(facts.section.name) || 'Lectures'
    },
    course = { ...facts, course: oneLine(facts.course), category: oneLine(facts.category) },
    language = mainLanguage(lectures.map(s => settingsFor(s)?.language)),
    blocks = lectures.map(s => lectureBlock(s, settingsFor(s), language)),
    english = lectures.some(s => noteLanguage(settingsFor(s)?.language) !== 'en')
      ? lectures.map(s => lectureBlock(s, { ...settingsFor(s), language: 'en' }, 'en'))
      : blocks;
  if (!blocks.length) return [];
  // Sizes add up: the header and each lecture end with a blank line.
  const fits = (group, part) => {
    const head = measure(header(course, section, group, part, language));
    return (
      group.reduce((n, b) => n + b.bytes, head.bytes) <= limits.bytes &&
      group.reduce((n, b) => n + b.words, head.words) <= limits.words &&
      group.reduce((n, b) => n + pictures(b.id), 0) <= (limits.pictures ?? Infinity)
    );
  };
  const groups = [[]];
  for (const block of blocks) {
    const group = groups.at(-1);
    if (group.length && !fits([...group, block], groups.length)) groups.push([block]);
    else group.push(block);
  }
  const write = (group, part, language) =>
    `${header(course, section, group, groups.length > 1 ? part : 0, language)}${group
      .map(b => b.md)
      .join('')}`.trimEnd() + '\n';
  return groups.map((group, i) => {
    const markdown = write(group, i + 1, language);
    return {
      fileName: sourceFileName(section, i + 1),
      markdown,
      lectures: group.map(b => b.id),
      ...measure(markdown),
      english: write(
        group.map(b => english[blocks.indexOf(b)]),
        i + 1,
        'en'
      )
    };
  });
}

/**
 * Whether a file in `_notebook` is a part of this section's source that Lectrail wrote: its title
 * names the course and section with a part, and the next paragraph is Lectrail's, both in any one
 * language it writes, since the part may be in another Note language than the one now set.
 *
 * @param {string} text The file's content.
 * @param {object} facts The course.
 * @param {{ number: string, name: string }} section The section.
 * @returns {boolean} True when Lectrail wrote it.
 */
export function ownSource(text, facts, section) {
  const [first, , intro] = String(text ?? '').split('\n'),
    title = titleLine(
      { course: oneLine(facts.course) },
      { number: oneLine(section.number), name: oneLine(section.name) || 'Lectures' }
    ),
    part = /\d+(?=\)$)/.exec(first.trimEnd())?.[0];
  return ALL_NOTE_TEXTS.some(
    ({ source }) => intro === source.intro && first.trimEnd() === `${title} ${source.inTitle(part)}`
  );
}

/**
 * The SHA-256 of a source's Markdown, as hex: the same text gives the same hash.
 *
 * @param {string} markdown The source.
 * @returns {Promise<string>} The hash.
 */
export async function sourceHash(markdown) {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(markdown));
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
}

/**
 * A course's section sources with their hashes. The hash is the same in every Note language
 * (`english` in `buildSectionSources`). The vault writer passes the lectures saved in the course's
 * folder of this vault, so the same arguments give the same bytes as the file.
 *
 * @param {import('../shared/types.js').Lesson[]} lectures The course's lessons.
 * @param {number|string} section A section's number (4 or `04`) or title (`04 Middleware`).
 * @param {object} [options] As `courseOutline` and `buildSectionSources` take them.
 * @param {object} [options.structure] The course's detected structure.
 * @param {object} [options.outline] Its imported outline.
 * @param {(lecture: object) => object} [options.settingsFor] A lecture's settings.
 * @param {object} [options.limits] The size of one source.
 * @param {(id: string) => number} [options.pictures] A lecture's screenshots in an uploaded source.
 * @param {object} [options.course] The lecture whose course details the header names (by default
 *   the latest).
 * @returns {Promise<object[]>} `fileName`, `markdown`, `lectures`, `words`, `bytes`, `hash` and
 *   `englishWords`; empty when the section has no noted lecture.
 */
export async function sectionSources(
  lectures,
  section,
  { structure, outline, settingsFor, limits, course, pictures } = {}
) {
  const sections = courseSections(lectures, { structure, outline }),
    byNumber = typeof section === 'number' || /^\d+$/.test(String(section)),
    found = sections.find(x =>
      byNumber ? Number(x.number) === Number(section) : x.title === String(section)
    );
  const latest = (lectures || []).reduce(
    (a, b) => (!a || String(b.updated) > String(a.updated) ? b : a),
    null
  );
  if (!found || !latest) return [];
  const sources = buildSectionSources(
    found.entries.filter(e => e.lecture).map(e => e.lecture),
    { ...courseFacts(course || latest), section: found },
    { settingsFor, limits, pictures }
  );
  return Promise.all(
    sources.map(async ({ english, ...x }) => ({
      ...x,
      hash: await sourceHash(english),
      // Like the hash, a count that is the same in every Note language (uploads.js sentAsWritten).
      englishWords: measure(english).words
    }))
  );
}
