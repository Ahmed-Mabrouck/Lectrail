/**
 * @file Flashcards from each lecture's final notes, built locally: no AI call, no tokens. A card is
 * a Key term (term -> definition) or a Review question (question -> the part of the notes that
 * answers it). The data comes from the lecture's result (`terms`, `questions`, `sections`), never
 * from re-reading the rendered Markdown, and the parts a profile turned off (noteParts) give no
 * cards.
 *
 * Review questions are plain strings: the notes store no answer with them. The answer is the Key
 * ideas section that shares the most words with the question (its heading and body, as written),
 * and a question no section matches is skipped (a card with no answer teaches nothing).
 *
 * Two formats come from the same cards:
 * - an Obsidian Spaced Repetition deck per section (srDeck; vault.js writes it to _flashcards/<NN
 *   Section>.md): multi-line `?` cards, which keep lists and code intact, under a
 *   `#flashcards/<course>/<section>` tag. A rewrite keeps each card's scheduling comment
 *   (keepSchedules), and a file Lectrail didn't write is recognised by its first line (ownDeck).
 * - an Anki import file (ankiFile): tab-separated text with Anki's own header lines.
 *
 * The deck's title, introduction and "Lecture:" are in the section's Note language
 * (note-language.js). An Anki file has no words of Lectrail's: its deck names and ids stay the
 * same, so importing it again updates the cards.
 */
import { closeFence, fenceReader } from './fences.js';
import { MARKS } from './markdown.js';
import { courseSlug, lecturePlace, safeName, timestamp } from './core.js';
import { noteParts } from '../shared/settings.js';
import { sourceLink } from '../library/knowledge.js';
import { noteTexts } from './note-language.js';

/** The first line of a deck Lectrail wrote. */
export const DECK_MARK = '<!-- lectrail:flashcards -->';
/**
 * A value as one line.
 *
 * @param {unknown} value The text.
 * @returns {string} Whitespace squeezed; '' for null or undefined.
 */
const oneLine = value =>
  String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim();

/**
 * The words a card and a section are matched by: letters and digits of any script, three or more.
 *
 * @param {unknown} text The text.
 * @returns {Set<string>} Lower-case words.
 */
const wordsOf = text =>
  new Set(
    String(text ?? '')
      .toLowerCase()
      .match(/[\p{L}\p{N}]{3,}/gu) || []
  );

/**
 * The section of the notes that answers a question or holds a term: the most words shared (the
 * heading counts twice), the earliest on a tie.
 *
 * @param {import('../shared/types.js').NoteSection[]} sections The notes' sections.
 * @param {string} text The question or term.
 * @param {number} least The least score accepted.
 * @returns {import('../shared/types.js').NoteSection|null} Null below `least`.
 */
function bestSection(sections, text, least) {
  const wanted = wordsOf(text);
  let best = null,
    top = 0;
  for (const section of sections || []) {
    const heading = wordsOf(section.heading),
      body = wordsOf(section.body);
    let score = 0;
    for (const w of wanted) score += (heading.has(w) ? 2 : 0) + (body.has(w) ? 1 : 0);
    if (score > top) {
      top = score;
      best = section;
    }
  }
  return top >= Math.min(least, wanted.size * 2) && top > 0 ? best : null;
}

/**
 * A section's text as a card's answer: its heading in bold, then its body.
 *
 * @param {import('../shared/types.js').NoteSection} section The section.
 * @returns {string} Markdown.
 */
const answerOf = section => `**${oneLine(section.heading)}**\n\n${String(section.body).trim()}`;

/**
 * A lecture's cards in the notes' order: terms, then questions.
 *
 * @param {import('../shared/types.js').Lesson} s The lecture.
 * @param {object} settings Its settings, for the note parts turned off.
 * @returns {{ kind: 'term'|'question', front: string, back: string, at: number|null, lecture: { id:
 *   string, name: string }, session: object }[]} `at` is the video seconds of the section the card
 *   comes from, null for a source that isn't a video (a PDF, an article) or no section.
 */
export function lectureCards(s, settings) {
  const r = s?.result;
  if (!r) return [];
  const parts = noteParts(settings),
    video = !s.sourceKind || s.sourceKind === 'video',
    cards = [],
    place = lecturePlace(s),
    lecture = { id: s.id, name: place.lectureName };
  const time = section =>
    video && section && Number.isFinite(section.seconds) ? section.seconds : null;
  if (parts.terms)
    for (const t of r.terms || []) {
      const front = oneLine(t?.term),
        back = String(t?.definition ?? '').trim();
      if (!front || !back) continue;
      const home = (r.sections || []).find(x =>
        `${x.heading} ${x.body}`.toLowerCase().includes(front.toLowerCase())
      );
      cards.push({ kind: 'term', front, back, at: time(home), lecture, session: s });
    }
  if (parts.questions)
    for (const q of r.questions || []) {
      const front = String(q ?? '').trim(),
        home = front && bestSection(r.sections, front, 2);
      if (!home) continue;
      cards.push({
        kind: 'question',
        front,
        back: answerOf(home),
        at: time(home),
        lecture,
        session: s
      });
    }
  return cards;
}

/**
 * A section's cards, lecture by lecture in order.
 *
 * @param {{ entries?: object[] }} section As course-index.js courseSections gives it.
 * @param {(lecture: object) => object} [settingsFor] A lecture's settings.
 * @returns {{ lecture: import('../shared/types.js').Lesson, cards: ReturnType<typeof lectureCards>
 *   }[]} Only lectures that have cards.
 */
export function sectionCards(section, settingsFor = () => ({})) {
  return (section.entries || [])
    .filter(e => e.lecture)
    .map(e => ({ lecture: e.lecture, cards: lectureCards(e.lecture, settingsFor(e.lecture)) }))
    .filter(x => x.cards.length);
}

/**
 * The deck's file name, such as `04 Middleware.md`.
 *
 * @param {{ number: string, name: string }} section The section.
 * @returns {string} A safe file name.
 */
export const deckFileName = section =>
  `${safeName(`${section.number} ${safeName(section.name, 'Lectures', 65)}`, 'Section', 180)}.md`;
/**
 * The deck's tag, `#flashcards/<course>/<NN-section>`: tags hold no spaces, and the plugin's deck
 * is the path.
 *
 * @param {{ course: string }} facts The course.
 * @param {{ number: string, name: string }} section The section.
 * @returns {string} The tag.
 */
export const deckTag = (facts, section) =>
  `#flashcards/${courseSlug(facts.course)}/${courseSlug(`${section.number} ${section.name}`)}`;

/**
 * A card as the plugin reads it: the question, a `?` line, the answer, the link back, and no blank
 * line until the card ends. Blank lines in the answer (outside code) are dropped so they don't end
 * the card early; blank lines inside a fence stay, as the plugin keeps a code block whole.
 *
 * @param {ReturnType<typeof lectureCards>[number]} card The card.
 * @param {(lecture: object) => string} link The wikilink to a lecture's note.
 * @param {string} [schedule] The card's scheduling comment from the deck as it was.
 * @param {object} say The note's words (noteTexts).
 * @returns {string} Markdown.
 */
function cardBlock(card, link, schedule, say) {
  const fence = fenceReader(),
    // A block left open would take every card after it along.
    answer = closeFence(card.back)
      .split('\n')
      .filter(line => fence(line) || line.trim());
  const back = [
    String(card.front).trim(),
    '?',
    ...answer,
    `${say.deck.lecture}${say.colon} ${link(card.lecture)}${card.at != null ? ` · ${timestamp(card.at)}` : ''}`
  ];
  if (schedule) back.push(schedule);
  return back.join('\n');
}

/**
 * The deck's Markdown.
 *
 * @param {object} options What goes in it.
 * @param {{ course: string }} options.facts The course.
 * @param {{ number: string, name: string }} options.section The section.
 * @param {ReturnType<typeof sectionCards>} options.groups The cards by lecture.
 * @param {(lecture: object) => string} options.link The wikilink to a lecture's note.
 * @param {Map<string, string[]>} [options.schedules] keepSchedules' result for the deck as it was;
 *   its entries are used up.
 * @param {string} [options.language] The Note language the deck is in.
 * @returns {string} The deck.
 */
export function srDeck({ facts, section, groups, link, schedules = new Map(), language }) {
  const say = noteTexts(language);
  const out = [
    DECK_MARK,
    `# ${oneLine(facts.course)} — ${section.number} ${oneLine(section.name)} ${say.deck.title}`,
    '',
    say.deck.intro,
    '',
    deckTag(facts, section),
    ''
  ];
  for (const { lecture, cards } of groups) {
    out.push(`## ${oneLine(lecture.lesson)}`, '');
    for (const card of cards) {
      const queue = schedules.get(oneLine(card.front)),
        schedule = queue?.length ? queue.shift() : '';
      out.push(cardBlock(card, link, schedule, say), '');
    }
  }
  return out.join('\n');
}

/**
 * Whether a file in _flashcards is a deck Lectrail wrote: its first line is the mark.
 *
 * @param {string} text The file's content.
 * @returns {boolean} True when it is.
 */
export const ownDeck = text =>
  String(text ?? '')
    .split('\n', 1)[0]
    .trim() === DECK_MARK;

/**
 * The scheduling comments of a deck as the plugin left it (`<!--SR:!2026-12-25,3,250-->` after each
 * card), keyed by the card's question with whitespace squeezed. A question asked twice keeps its
 * comments in order. Blocks are separated by blank lines outside code fences.
 *
 * @param {string} text The deck.
 * @returns {Map<string, string[]>} Comments by question.
 */
export function keepSchedules(text) {
  const kept = new Map();
  const blocks = [[]],
    fence = fenceReader();
  for (const line of String(text ?? '').split('\n'))
    if (fence(line) || line.trim()) blocks.at(-1).push(line);
    else blocks.push([]);
  for (const block of blocks) {
    const mark = block.indexOf('?');
    if (mark < 1) continue;
    const found = /<!--SR:[^>]*-->\s*$/.exec(block.at(-1));
    if (!found) continue;
    const key = oneLine(block.slice(0, mark).join(' '));
    if (!kept.has(key)) kept.set(key, []);
    kept.get(key).push(found[0].trim());
  }
  return kept;
}

// ---- Anki ----

/**
 * A value with HTML's special characters escaped.
 *
 * @param {unknown} value The value.
 * @returns {string} The escaped text.
 */
const escapeHtml = value =>
  String(value).replace(
    /[&<>"]/g,
    c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]
  );

const ANKI_MARKS = new RegExp(`${MARKS}|\\$[^$\\s][^$]*\\$`, 'gu');
/**
 * One line's marks as Anki HTML.
 *
 * @param {string} line The Markdown.
 * @returns {string} Escaped HTML.
 */
function lineToHtml(line) {
  let html = '',
    from = 0;
  for (const { 0: mark, index } of line.matchAll(ANKI_MARKS)) {
    html += escapeHtml(line.slice(from, index));
    if (mark.startsWith('`')) html += `<code>${escapeHtml(mark.slice(1, -1))}</code>`;
    else if (mark.startsWith('**')) html += `<b>${lineToHtml(mark.slice(2, -2))}</b>`;
    else if (mark.startsWith('*')) html += `<i>${lineToHtml(mark.slice(1, -1))}</i>`;
    else html += `\\(${escapeHtml(mark.slice(1, -1))}\\)`;
    from = index + mark.length;
  }
  return html + escapeHtml(line.slice(from));
}

/**
 * A note's Markdown as Anki HTML: fenced code in <pre><code> (its line breaks <br>, as a field
 * holds no raw newline), `inline code`, **bold**, *italics*, $math$ as Anki's \(...\), and line
 * breaks as <br>. Everything is escaped.
 *
 * @param {string} markdown The text.
 * @returns {string} HTML.
 */
export function markdownToHtml(markdown) {
  const out = [],
    fence = fenceReader();
  let code = [];
  for (const line of closeFence(markdown ?? '').split('\n')) {
    const at = fence(line);
    if (at === 'open') code = [];
    else if (at === 'code') code.push(line);
    else if (at === 'close')
      out.push(`<pre><code>${escapeHtml(code.join('\n')).replace(/\n/g, '<br>')}</code></pre>`);
    if (at || !line.trim()) continue;
    out.push(lineToHtml(line));
  }
  // A <pre> block is a block already; the lines around it are joined by <br>.
  return out
    .map(
      (part, i) =>
        (i && !part.startsWith('<pre>') && !out[i - 1].startsWith('<pre>') ? '<br>' : '') + part
    )
    .join('');
}

/**
 * A short stable id (two FNV-1a hashes), so importing the file again updates a card instead of
 * copying it.
 *
 * @param {string} text What identifies the card.
 * @returns {string} The id.
 */
function guid(text) {
  let a = 0x811c9dc5,
    b = 0x01000193;
  for (const ch of text) {
    a = Math.imul(a ^ ch.codePointAt(0), 0x01000193) >>> 0;
    b = Math.imul(b ^ ch.codePointAt(0), 0x85ebca6b) >>> 0;
  }
  return 'lectrail-' + a.toString(16).padStart(8, '0') + b.toString(16).padStart(8, '0');
}
/**
 * A value as one field of the tab-separated file.
 *
 * @param {string} html The HTML.
 * @returns {string} Tabs and line breaks turned into spaces.
 */
const field = html => html.replace(/[\t\r\n]+/g, ' ');

/**
 * The course's Anki import file. Columns: deck, front, back, tags, guid. One deck per section,
 * `Lectrail::<Course>::<NN Section>` (Anki's `::` nests decks).
 *
 * @param {{ course: string, courseId: string }} facts The course.
 * @param {{ section: object, groups: ReturnType<typeof sectionCards> }[]} sections The cards by
 *   section.
 * @returns {string} The file's text, or '' when no section has a card.
 */
export function ankiFile(facts, sections) {
  const course = oneLine(facts.course).replace(/::/g, ':'),
    lines = [];
  for (const { section, groups } of sections)
    for (const { cards } of groups)
      for (const card of cards) {
        const deck = `Lectrail::${course}::${section.number} ${oneLine(section.name).replace(/::/g, ':')}`,
          source = (() => {
            try {
              const link = sourceLink(card.session, card.at ?? 0);
              return /^https?:/.test(link) ? link : '';
            } catch {
              return '';
            }
          })(),
          from = `${escapeHtml(oneLine(card.lecture.name))}${card.at != null ? ` · ${timestamp(card.at)}` : ''}`,
          back =
            markdownToHtml(card.back) +
            `<br><small>${source ? `<a href="${escapeHtml(source)}">${from}</a>` : from}</small>`,
          tags = ['lectrail', courseSlug(course), courseSlug(`${section.number} ${section.name}`)]
            .map(t => t.replace(/\s+/g, '-'))
            .join(' ');
        lines.push(
          [
            deck,
            field(markdownToHtml(card.front) || escapeHtml(card.front)),
            field(back),
            tags,
            guid(`${facts.courseId}|${deck}|${oneLine(card.front)}`)
          ].join('\t')
        );
      }
  if (!lines.length) return '';
  return (
    [
      '#separator:tab',
      '#html:true',
      '#notetype:Basic',
      '#deck column:1',
      '#tags column:4',
      '#guid column:5'
    ]
      .concat(lines)
      .join('\n') + '\n'
  );
}
