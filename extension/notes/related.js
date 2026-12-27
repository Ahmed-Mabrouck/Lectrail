/**
 * @file Links to related notes. Pure module: vault.js picks them when a note is saved, core.js
 * draws them as the note's `## Related` part, db.js keeps what the library needs in the session
 * index.
 *
 * Computed locally, with no AI call and no tokens. A lecture is about:
 * - labels: its key terms and topic tags (written by the cleanup pass, cleanup.js), and the
 *   learner's own tags and concepts (Give your learning a home), each compared whole, case and
 *   accents aside;
 * - words: the content words of its section headings and key terms, roughly stemmed (inference.js
 *   contentWords), less a few that name no topic ("introduction", "example").
 *
 * Another note of the course scores RELATED.label for each label both share and 1 for each word
 * both share that isn't common to most of the course (in more than half of its noted lectures, once
 * it has four); a note of another course scores only by labels, as the session index holds them
 * (indexTopics), less labels most of the library has. A note scoring at least RELATED.score is
 * related; the RELATED.max best are linked, the course's first on a tie, then the nearest lecture.
 * With the cleanup pass on, its key terms and tags make the links sharper, at no extra call.
 *
 * Only notes saved in the same vault are linked, as Obsidian wikilinks to the note's file, relative
 * to the note they are in ([[../05 Routing/02 Lecture|Lecture]]), and vault.js checks each file is
 * still there before linking it. The list is kept on the lesson (session.relatedNotes) with the note it was written into, so
 * the note's own copy and the study window's always agree. A note links notes saved before it; a
 * later note links back to it, and Obsidian's backlinks show both directions.
 */
import { contentWords } from '../ai/inference.js';
import { courseKey, normalize } from '../library/knowledge.js';

/**
 * `max`: links per note; `label`: the score of a shared label; `score`: the least score that links;
 * `labels`: the most labels kept per lesson.
 */
export const RELATED = Object.freeze({ max: 5, label: 2, score: 2, labels: 24 });
/**
 * Heading words that name no topic, stemmed when first needed: this module and inference.js import
 * each other through core.js, so nothing of inference.js runs while the modules load.
 */
let plain = null;
// English only: compared with the words of the notes' headings, never shown.
const PLAIN_WORDS =
  'introduction intro overview summary recap review basics basic example examples part step steps demo setup conclusion wrap';
/**
 * A label as it is compared.
 *
 * @param {unknown} value The label.
 * @returns {string} Normalized, one space between words.
 */
const label = value => normalize(value).replace(/\s+/g, ' ').trim();
/**
 * The `course/…` tag of a lesson, which says nothing about its topic.
 *
 * @param {import('../shared/types.js').Lesson} s The lesson.
 * @returns {string} The tag as a label.
 */
const courseTag = s => label(`course/${s.course || ''}`);

/**
 * The labels a lesson is about, at most RELATED.labels: key terms, topic tags, the learner's tags
 * and concepts. What the session index keeps for related notes across the library.
 *
 * @param {import('../shared/types.js').Lesson} s The lesson.
 * @returns {string[]} The labels, each once.
 */
export function indexTopics(s) {
  const out = [];
  for (const value of [
    ...(s?.result?.terms || []).map(t => t.term),
    ...(s?.result?.tags || []),
    ...(s?.tags || []),
    ...(s?.concepts || [])
  ]) {
    const key = label(value);
    if (key && key !== courseTag(s) && !out.includes(key) && out.length < RELATED.labels)
      out.push(key);
  }
  return out;
}
/**
 * Every label of a lesson or session index entry.
 *
 * @param {import('../shared/types.js').Lesson & { topics?: string[] }} s The lesson or entry.
 * @returns {Set<string>} The labels.
 */
const labelsOf = s => new Set([...(s.topics || []), ...indexTopics(s)].map(label).filter(Boolean));
/**
 * The content words of a lesson's headings and key terms, without PLAIN_WORDS.
 *
 * @param {import('../shared/types.js').Lesson} s The lesson.
 * @returns {Set<string>} The words.
 */
const wordsOf = s => {
  const words = contentWords(
    [...(s.result?.sections || []).map(x => x.heading), ...(s.result?.terms || []).map(t => t.term)]
      .filter(Boolean)
      .join('\n')
  );
  plain ??= contentWords(PLAIN_WORDS);
  for (const word of plain) words.delete(word);
  return words;
};
/**
 * Values held by more than half of `pool` (once it has four), which tell its notes apart from
 * nothing.
 *
 * @param {object[]} pool Lessons.
 * @param {(item: object) => Set<string>} of The values of one.
 * @returns {Set<string>} The common values.
 */
function common(pool, of) {
  const counts = new Map();
  for (const item of pool)
    for (const value of of(item)) counts.set(value, (counts.get(value) || 0) + 1);
  return pool.length < 4
    ? new Set()
    : new Set([...counts].filter(([, n]) => n > pool.length / 2).map(([value]) => value));
}

/**
 * The related notes of a lesson, best first.
 *
 * @param {import('../shared/types.js').Lesson} current The lesson being saved.
 * @param {object} options Where to look.
 * @param {import('../shared/types.js').Lesson[]} [options.course=[]] The course's lessons as
 *   stored.
 * @param {object[]} [options.library=[]] The session index's entries (db.js sessions).
 * @param {(s: object) => string} options.saved A lesson's note path when it is saved in this vault,
 *   else ''.
 * @returns {{ id: string, path: string, title: string, course: string }[]} `path` is the note's
 *   file in the vault without `.md`; `course` is another course's title, or ''.
 */
export function relatedNotes(current, { course = [], library = [], saved }) {
  const key = courseKey(current),
    own = { labels: labelsOf(current), words: wordsOf(current) };
  const mine = course.filter(
    s => s && s.id !== current.id && !s.deletedAt && courseKey(s) === key && s.result
  );
  const pool = [current, ...mine],
    commonWords = common(pool, wordsOf),
    commonLabels = common(pool, s => labelsOf(s));
  const found = [];
  for (const s of mine) {
    const path = saved(s);
    if (!path) continue;
    let score = 0;
    for (const value of labelsOf(s))
      if (own.labels.has(value) && !commonLabels.has(value)) score += RELATED.label;
    for (const word of wordsOf(s)) if (own.words.has(word) && !commonWords.has(word)) score++;
    if (score >= RELATED.score)
      found.push({ s, path, score, near: Math.abs((s.order || 0) - (current.order || 0)) });
  }
  const others = library.filter(
      s => s && !s.deletedAt && courseKey(s) !== key && s.id !== current.id
    ),
    widespread = common(others, s => labelsOf(s));
  for (const s of others) {
    const path = saved(s);
    if (!path) continue;
    let score = 0;
    for (const value of labelsOf(s))
      if (own.labels.has(value) && !widespread.has(value)) score += RELATED.label;
    if (score >= RELATED.score) found.push({ s, path, score, near: Infinity, other: true });
  }
  return found
    .sort(
      (a, b) =>
        b.score - a.score || a.near - b.near || String(a.s.lesson).localeCompare(String(b.s.lesson))
    )
    .slice(0, RELATED.max)
    .map(({ s, path, other }) => ({
      id: s.id,
      path,
      title: String(s.lesson || '')
        .replace(/\s+/g, ' ')
        .trim(),
      course: other
        ? String(s.course || '')
            .replace(/\s+/g, ' ')
            .trim()
        : ''
    }));
}

/**
 * The way from one note to another, as an Obsidian link holds it. It is relative, so it doesn't
 * depend on which folder is open as the vault. Obsidian ends a link's path at the first `#`,
 * however it is written: a `#` in a folder both notes share ("C# Basics") isn't part of a relative
 * path, and one further on leaves no link that works.
 *
 * @param {string} from The path of the file the link is in, from the vault.
 * @param {string} to The other note's path from the vault, without `.md`.
 * @returns {string} The path, or empty when Obsidian couldn't follow it.
 */
export function relativeLink(from, to) {
  const here = from.split('/').slice(0, -1),
    there = to.split('/');
  let shared = 0;
  while (shared < here.length && shared < there.length - 1 && here[shared] === there[shared])
    shared++;
  const up = here.length - shared,
    path = [...(up ? Array(up).fill('..') : ['.']), ...there.slice(shared)].join('/');
  return path.includes('#') ? '' : path;
}

/**
 * A related note as an Obsidian wikilink: its file, and its title (a bar or bracket would end the
 * link, so each becomes a dash). Without a link that works it is the title alone: choosing a dead
 * link in Obsidian creates an empty note.
 *
 * @param {{ path: string, link?: string, title?: string }} note The related note; `link` is its
 *   path as the link holds it (relativeLink), the vault path when absent.
 * @returns {string} The link, or the title.
 */
export function wikilink(note) {
  const title = (note.title || note.path.split('/').at(-1)).replace(/[|\]]/g, '-'),
    target = note.link ?? note.path;
  return target ? `[[${target}|${title}]]` : title;
}
