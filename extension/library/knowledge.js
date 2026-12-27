/**
 * @file Pure library and study logic, shared by the pages, the capture engine and the tests: course
 * and subject profiles, search, related lessons, review cards, links back to a source and the
 * manifest of a source pack. It reads no storage and no page.
 *
 * A course's settings win over its subject's, which win over the preferences.
 */

import { effectiveNoteMode, noteParts } from '../shared/settings.js';
import { t } from '../shared/i18n.js';

/**
 * The six learning styles, each with its instructions for the AI. Course types map onto them:
 * coding courses to `programming`, theory courses to `general` (or `mathematics` for equations and
 * proofs), language courses to `languages`. Which optional note parts a lecture has (Key terms,
 * Review questions, Needs verification) is a separate profile choice, `noteParts` (settings.js).
 */
// English only: instructions for the AI
export const PROFILE_TEMPLATES = Object.freeze({
  general: 'Explain each idea clearly with the examples the lecture uses.',
  programming:
    'Preserve exact code, language and library versions when stated. Explain inputs, outputs, errors, edge cases and debugging steps. Never silently repair source code.',
  mathematics:
    'Preserve notation, definitions, assumptions, units, equations and every evidenced step of worked examples. Use LaTeX delimiters for mathematics. Do not invent omitted derivations.',
  languages:
    'Keep original expressions alongside translations. Explain evidenced vocabulary, pronunciation, grammar and usage. Distinguish literal and idiomatic meanings.',
  business:
    'Capture frameworks, assumptions, concrete examples, tradeoffs and action items. Preserve the date and context of claims.',
  visual:
    'Describe only visible steps, tools and changes. Do not infer hidden actions, speech or intent from screenshots.'
});

/**
 * A course's key in the profiles and in queued work.
 *
 * @param {{ platform: string, courseId: string }} s A lesson or a page sample.
 * @returns {string} `<platform>:<courseId>`.
 */
export const courseKey = s => `${s.platform}:${s.courseId}`;

/**
 * Text made comparable for search: accents removed, lower case.
 *
 * @param {*} value Any value; nothing becomes an empty string.
 * @returns {string} The comparable text.
 */
export const normalize = value =>
  String(value || '')
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLocaleLowerCase();

/**
 * The words of a text, comparable as `normalize` leaves them. `_`, `+` and `#` count as letters, so
 * names such as C++ and C# stay whole.
 *
 * @param {*} value Any value.
 * @returns {string[]} The words; empty when there are none.
 */
export const tokens = value => normalize(value).match(/[\p{L}\p{N}_+#]+/gu) || [];

/**
 * Tidies tags or concepts: trimmed, at most 80 characters each, without repeats, at most 30.
 *
 * @param {string[]|string} value A list, or text separated by commas.
 * @returns {string[]} The labels.
 */
export function cleanLabels(value) {
  return [
    ...new Set(
      (Array.isArray(value) ? value : String(value || '').split(','))
        .map(x => String(x).trim().slice(0, 80))
        .filter(Boolean)
    )
  ].slice(0, 30);
}

/** The fields of a profile that override a preference. */
// English only: field names
const PROFILE_OVERRIDES = new Set(
  'template language detail screenshotPolicy extraInstructions noteMode noteInterval noteParts'.split(
    ' '
  )
);

/**
 * A profile without its preference overrides, for "Use inherited preferences". What is known of the
 * course stays (its subject and path, and that the AI was asked for them, so it is never asked, and
 * paid for, twice).
 *
 * @param {import('../shared/types.js').Profile} [profile] A course's or subject's profile.
 * @returns {object} The profile without overrides.
 */
export const inheritedProfile = (profile = {}) =>
  Object.fromEntries(Object.entries(profile).filter(([key]) => !PROFILE_OVERRIDES.has(key)));

/**
 * The settings one lesson runs with: the preferences, then its subject's profile, then its
 * course's. The learning style's instructions come before any extra instructions.
 *
 * @param {import('../shared/types.js').Settings} global The preferences.
 * @param {object} [session] The lesson, or anything with `platform`, `courseId` and `subject`.
 * @param {{ subjects?: object, courses?: object }} [profiles] The `profiles` record.
 * @returns {import('../shared/types.js').Settings} A new object, with `noteParts`.
 */
export function effectiveSettings(global, session, profiles = {}) {
  const subject = profiles.subjects?.[session?.subject] || {},
    course = profiles.courses?.[courseKey(session || {})] || {};
  const allowed = profile =>
    Object.fromEntries(
      ['language', 'detail', 'screenshotPolicy', 'extraInstructions']
        .filter(k => typeof profile[k] === 'string' && profile[k].trim())
        .map(k => [k, profile[k]])
    );
  const merged = {
    ...global,
    ...allowed(subject),
    ...allowed(course),
    ...effectiveNoteMode(global, subject, course),
    // Which optional parts of the note this lecture has (settings.js noteParts).
    noteParts: noteParts(subject, course)
  };
  const template = course.template || subject.template || 'general';
  merged.extraInstructions = [
    PROFILE_TEMPLATES[template] || PROFILE_TEMPLATES.general,
    merged.extraInstructions
  ]
    .filter(Boolean)
    .join('\n');
  return merged;
}

/**
 * The settings a lecture about to start will have: its course's and subject's profiles count from
 * the first second. A new lesson takes its course's subject.
 *
 * @param {import('../shared/types.js').Settings} global The preferences.
 * @param {{ platform: string, courseId: string }} sample The page's player sample.
 * @param {import('../shared/types.js').Lesson} [prior] The lecture's saved lesson, if there is one.
 * @param {{ subjects?: object, courses?: object }} [profiles] The `profiles` record.
 * @returns {import('../shared/types.js').Settings} As `effectiveSettings` returns them.
 */
export const startSettings = (global, sample, prior, profiles = {}) =>
  effectiveSettings(
    global,
    {
      platform: sample.platform,
      courseId: sample.courseId,
      subject: prior?.subject || profiles.courses?.[courseKey(sample)]?.subject || ''
    },
    profiles
  );

/**
 * Cuts a lesson into the excerpts that search reads: note sections, the summary, the learner's
 * notes, captions or document passages, and image descriptions. Each holds at most 2,400
 * characters.
 *
 * @param {import('../shared/types.js').Lesson} s The lesson.
 * @returns {object[]} Excerpts with `id`, `text`, `kind`, `seconds`, `evidenceIds` and the lesson's
 *   names and labels.
 */
export function evidenceChunks(s) {
  const base = {
    sessionId: s.id,
    lesson: s.lesson,
    course: s.course,
    subject: s.subject || '',
    path: s.learningPath || '',
    tags: s.tags || [],
    url: s.url,
    sourceKind: s.sourceKind || 'video'
  };
  const chunks = [];
  const add = (id, text, seconds = 0, evidenceIds = [], kind = 'note', page) => {
    if (!text?.trim()) return;
    // Bounded chunks keep retrieval responsive and provider context explicit.
    for (let start = 0; start < text.length; start += 2400)
      chunks.push({
        ...base,
        id: `${s.id}:${id}:${start}`,
        text: text.slice(start, start + 2400),
        seconds,
        page,
        evidenceIds,
        kind
      });
  };
  for (const section of s.result?.sections || [])
    add(
      section.id || section.seconds,
      section.heading + '\n' + section.body,
      section.seconds,
      section.evidenceIds
    );
  add('summary', s.result?.summary);
  add('personal', s.personalNotes, s.lastSeconds || 0, [], 'personal');
  for (const cue of s.cues || [])
    add(
      cue.id,
      cue.text,
      cue.start,
      [cue.id],
      cue.source?.startsWith('document') ? 'document' : 'transcript',
      cue.page
    );
  for (const f of s.result?.screenshots || []) {
    const frame = s.frames?.find(x => x.id === f.id);
    if (frame) add(f.id, f.caption, frame.seconds, [f.id], 'visual');
  }
  return chunks;
}

/**
 * Whether a lesson or excerpt falls within a search filter. Trashed lessons never do.
 *
 * @param {object} s A lesson or an excerpt.
 * @param {object} [filter] Any of `subject`, `path`, `tag`, `sessionId` and `courseKey`; an empty
 *   one doesn't narrow.
 * @returns {boolean} True when it matches all of them.
 */
export function inScope(s, filter = {}) {
  return (
    !s.deletedAt &&
    (!filter.subject || s.subject === filter.subject) &&
    (!filter.path || s.learningPath === filter.path) &&
    (!filter.tag || s.tags?.includes(filter.tag)) &&
    (!filter.sessionId || s.id === filter.sessionId) &&
    (!filter.courseKey || courseKey(s) === filter.courseKey)
  );
}

/**
 * Keyword search over excerpts, ranked BM25-style, with a small boost for words in the names and
 * tags and a larger one for the whole phrase.
 *
 * @param {object[]} chunks Excerpts from `evidenceChunks`.
 * @param {string} query What the learner typed.
 * @param {number} [limit=50] The most results.
 * @returns {object[]} Matching excerpts with a `score`, best first; empty for a query without
 *   words.
 */
export function searchChunks(chunks, query, limit = 50) {
  const words = [...new Set(tokens(query))];
  if (!words.length) return [];
  const docs = chunks.map(c => ({
    ...c,
    words: tokens(c.text),
    meta: normalize([c.lesson, c.course, c.subject, c.path, ...(c.tags || [])].join(' '))
  }));
  const average = docs.reduce((n, d) => n + d.words.length, 0) / (docs.length || 1);
  const frequencies = new Map(words.map(w => [w, docs.filter(d => d.words.includes(w)).length]));
  return docs
    .map(d => {
      let score = 0;
      for (const w of words) {
        const tf = d.words.filter(t => t === w).length,
          df = frequencies.get(w);
        if (tf)
          score +=
            (Math.log(1 + (docs.length - df + 0.5) / (df + 0.5)) * tf * 2.2) /
            (tf + 1.2 * (0.25 + (0.75 * d.words.length) / (average || 1)));
        if (d.meta.includes(w)) score += 0.5;
      }
      if (normalize(d.text).includes(normalize(query))) score += 2;
      // eslint-disable-next-line no-unused-vars -- rest destructuring drops words and meta from the result
      const { words: _words, meta: _meta, ...chunk } = d;
      return { ...chunk, score };
    })
    .filter(c => c.score > 0)
    .sort((a, b) => b.score - a.score || a.seconds - b.seconds)
    .slice(0, limit);
}

/**
 * The cosine similarity of two embedding vectors.
 *
 * @param {number[]} [a] One vector.
 * @param {number[]} [b] The other.
 * @returns {number} From -1 to 1; 0 when they can't be compared.
 */
export function cosine(a, b) {
  if (!a?.length || a.length !== b?.length) return 0;
  let dot = 0,
    x = 0,
    y = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    x += a[i] ** 2;
    y += b[i] ** 2;
  }
  return x && y ? dot / Math.sqrt(x * y) : 0;
}

/**
 * Lessons that share a tag or concept with this one.
 *
 * @param {object} current The lesson.
 * @param {object[]} items Lessons or index entries to look through.
 * @returns {{ session: object, shared: string[] }[]} At most 12, most shared first.
 */
export function relatedLessons(current, items) {
  const concepts = new Set(
    cleanLabels([...(current.tags || []), ...(current.concepts || [])]).map(normalize)
  );
  return items
    .filter(s => s.id !== current.id && !s.deletedAt)
    .map(s => ({
      session: s,
      shared: cleanLabels([...(s.tags || []), ...(s.concepts || [])]).filter(t =>
        concepts.has(normalize(t))
      )
    }))
    .filter(x => x.shared.length)
    .sort((a, b) => b.shared.length - a.shared.length)
    .slice(0, 12);
}

/**
 * One review card per note section.
 *
 * @param {import('../shared/types.js').Lesson} s The lesson.
 * @returns {object[]} Cards with `id`, `question`, `answer`, `seconds`, `evidenceIds` and `title`.
 */
export function reviewCards(s) {
  return (s.result?.sections || []).map(section => ({
    id: `${s.id}:${section.id || section.seconds}`,
    sessionId: s.id,
    question: t('Explain {heading} in your own words. Give an example and one limitation.', {
      heading: section.heading
    }),
    answer: section.body,
    seconds: section.seconds,
    evidenceIds: section.evidenceIds || [],
    title: section.heading
  }));
}

/**
 * Plans a card's next review from how it went. Again comes back in 10 minutes; the other grades
 * space it out in days.
 *
 * @param {object} card The card, with its `interval` in days once it has been reviewed.
 * @param {'again'|'hard'|'good'|'easy'} grade The learner's rating.
 * @param {number} [now] Epoch milliseconds.
 * @returns {object} The card with `interval` (days), `due` and `reviewed` (epoch milliseconds),
 *   `repetitions` and `grade`.
 * @throws {Error} When the grade is unknown.
 */
export function scheduleReview(card, grade, now = Date.now()) {
  if (!['again', 'hard', 'good', 'easy'].includes(grade)) throw Error(t('Choose a review rating.'));
  const days =
    grade === 'again'
      ? 0
      : grade === 'hard'
        ? 1
        : grade === 'good'
          ? Math.max(1, Math.round((card.interval || 0) * 2.2))
          : Math.max(4, Math.round((card.interval || 1) * 3));
  return {
    ...card,
    interval: days,
    due: now + (days ? days * 86400000 : 10 * 60000),
    reviewed: now,
    repetitions: (card.repetitions || 0) + 1,
    grade
  };
}

/**
 * The address that opens a lesson's source at a moment: a page or passage for a document, `t=` on
 * YouTube, and `lt=<seconds>` in the fragment elsewhere.
 *
 * @param {import('../shared/types.js').Lesson} s The lesson.
 * @param {number} [seconds=0] Video seconds, or the passage number.
 * @param {number} [page] A PDF page.
 * @returns {string} The address.
 */
export function sourceLink(s, seconds = 0, page) {
  const u = new URL(s.url);
  if (s.sourceKind === 'pdf' || s.sourceKind === 'article' || s.sourceKind === 'text') {
    u.hash =
      page || s.sourceKind === 'pdf'
        ? `page=${page || Math.floor(seconds) || 1}`
        : `passage=${Math.floor(seconds)}`;
    return u.href;
  }
  if (/(^|\.)youtube\.com$/.test(u.hostname)) {
    u.searchParams.set('t', Math.floor(seconds) + 's');
    u.hash = '';
  } else {
    // The time rides in the fragment as `lt=<seconds>` (for example `#overview?lt=90`), so the
    // page loads normally and Lectrail seeks. Any marker already there, `lt` or the `hn-t` that
    // some notes carry, is replaced.
    const hash = u.hash.slice(1),
      mark = hash.indexOf('?'),
      paramsOnly = mark < 0 && /^[\w-]+=/.test(hash),
      path = mark >= 0 ? hash.slice(0, mark) : paramsOnly ? '' : hash,
      params = (mark >= 0 ? hash.slice(mark + 1) : paramsOnly ? hash : '')
        .split('&')
        .filter(p => p && !/^(?:lt|hn-t)=/.test(p));
    params.push('lt=' + Math.floor(seconds));
    u.hash = (path ? path + '?' : '') + params.join('&');
  }
  return u.href;
}

/**
 * The manifest of an exported source pack: which lessons it holds and what differs from the
 * previous pack.
 *
 * @param {object[]} items The lessons in the pack; trashed ones are left out.
 * @param {object|null} [previous] The previous pack's manifest.
 * @returns {object} With `revisions`, `added`, `changed`, `removed` (lesson ids) and `coverage`.
 */
export function revisionManifest(items, previous = null) {
  const revisions = items
    .filter(s => !s.deletedAt)
    .map(s => ({
      id: s.id,
      lesson: s.lesson,
      course: s.course,
      revision: s.noteRevision || 0,
      updated: s.noteUpdated || s.updated,
      url: s.url
    }));
  const old = new Map((previous?.revisions || []).map(x => [x.id, x]));
  return {
    format: 'lectrail-source-pack',
    version: 1,
    created: new Date().toISOString(),
    revisions,
    added: revisions.filter(x => !old.has(x.id)).map(x => x.id),
    changed: revisions
      .filter(
        x =>
          old.has(x.id) &&
          (old.get(x.id).revision !== x.revision || old.get(x.id).updated !== x.updated)
      )
      .map(x => x.id),
    removed: [...old.keys()].filter(id => !revisions.some(x => x.id === id)),
    // English only: written into the exported source pack’s manifest
    coverage:
      'Only saved evidence is included. Replace superseded Gemini Notebook sources manually.'
  };
}
