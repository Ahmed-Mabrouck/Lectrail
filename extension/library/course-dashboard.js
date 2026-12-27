/**
 * @file The Courses view's figures: for every course, the lectures noted out of the lectures known,
 * the sections uploaded to Gemini Notebook with their state, and the AI spend from the usage
 * ledger. Pure: hub.js (courses-panel.js) reads the stores and draws the result. It changes no
 * data.
 */

import { COURSE_FILES, PLATFORM_NAMES, lectureKey } from '../notes/core.js';
import { courseKey } from './knowledge.js';
import { structureSummary } from './structure.js';
import { notebookStates, uploadJobId } from '../notebook/uploads.js';
import { t, tn } from '../shared/i18n.js';

/**
 * A value as trimmed text.
 *
 * @param {*} value Any value; nothing becomes an empty string.
 * @returns {string} The text.
 */
const text = value => String(value ?? '').trim();

/** The platforms whose names are plain words and are translated; the others keep their names. */
const PLATFORM_WORDS = { local: t('Local source'), web: t('Web') };

/**
 * A platform's name as shown.
 *
 * @param {string} platform The platform's key.
 * @returns {string|undefined} Undefined for a platform without a name.
 */
export const platformName = platform => PLATFORM_WORDS[platform] || PLATFORM_NAMES[platform];

/**
 * Whether a lecture has notes, from the library index (its `result` and `personal` flags).
 *
 * @param {object} entry An index entry.
 * @returns {boolean} True when it has.
 */
const noted = entry => !!entry.result || !!entry.personal;

/**
 * The lectures known for a course: the imported outline's, else the platform's counts and lists
 * (structure.js `structureSummary`), never fewer than the lectures with notes.
 *
 * @param {object} [structure] The course's structure record.
 * @param {object} [outline] Its outline record.
 * @param {number} notedCount Lectures with notes.
 * @returns {number} The total.
 */
function knownLectures(structure, outline, notedCount) {
  const listed =
    outline?.source === 'imported' && Array.isArray(outline.items)
      ? outline.items.filter(x => x && (x.title || x.url)).length
      : structureSummary(structure).expectedLectures;
  return Math.max(listed, notedCount);
}

/**
 * A course's AI spend, in total and per provider (highest first). A usage row belongs to the course
 * by its course id, or by its course name when it has none.
 *
 * @param {import('../shared/types.js').LedgerRow[]} [rows] The usage ledger.
 * @param {{ courseId: string, title: string }} course The course.
 * @returns {object} `total` (US dollars), `calls`, `unpriced` and `providers`.
 */
export function courseSpend(rows, course) {
  const providers = new Map();
  let total = 0,
    calls = 0,
    unpriced = 0;
  for (const row of rows || []) {
    const mine = row.courseId
      ? row.courseId === course.courseId
      : !!row.course && row.course === course.title;
    if (!mine) continue;
    const cost = Number(row.cost) || 0,
      entry = providers.get(row.provider) || { provider: row.provider, cost: 0, calls: 0 };
    entry.cost += cost;
    entry.calls++;
    providers.set(row.provider, entry);
    total += cost;
    calls++;
    if (row.priced === false) unpriced++;
  }
  return {
    total,
    calls,
    unpriced,
    providers: [...providers.values()].sort((a, b) => b.cost - a.cost)
  };
}

/** The states of a section whose upload is on its way: a task in the queue works on it. */
const ON_ITS_WAY = new Set(['queued', 'uploading', 'processing']);

/**
 * The dashboard: one entry per course in the library, latest activity first.
 *
 * @param {object} [data] What hub.js read from the stores.
 * @param {object[]} [data.index] The library index (db.js `sessions`).
 * @param {object} [data.structures] Structure records by course key (`platform:courseId`).
 * @param {object} [data.outlines] Outline records by course key.
 * @param {object} [data.uploads] The upload ledger's records by course key.
 * @param {import('../shared/types.js').LedgerRow[]} [data.ledger] The usage ledger's rows.
 * @param {{ id: string }[]} [data.jobs] The tasks in the queue; an upload without one has stopped.
 * @param {boolean} [data.uploadOn] The `notebookUpload` setting; without it a course has no
 *   `upload` part.
 * @param {object} [data.saved] By course key, where the course's latest note was saved:
 *   `{ root, vaultId }`.
 * @returns {object[]} The courses.
 */
export function courseDashboard({
  index = [],
  structures = {},
  outlines = {},
  uploads = {},
  ledger = [],
  jobs = [],
  uploadOn = false,
  saved = {}
} = {}) {
  const groups = new Map(),
    queued = new Set(jobs.map(job => job.id));
  for (const entry of index) {
    if (entry.deletedAt || !entry.platform || entry.courseId === undefined) continue;
    const key = courseKey(entry);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(entry);
  }
  const latest = (a, b) => String(b.updated).localeCompare(String(a.updated));
  return [...groups.entries()]
    .map(([key, entries]) => {
      entries.sort(latest);
      // English only: `title` is the name usage rows are matched by; it is shown translated below.
      const head = entries[0],
        notedEntries = entries.filter(noted),
        notedCount = new Set(notedEntries.map(lectureKey)).size,
        title = text(head.course) || 'Untitled course',
        record = uploads[key],
        structure = structures[key],
        base = { courseId: head.courseId, title },
        states = notebookStates(record),
        listed = Object.values(record?.sections || {}),
        sectionsKnown = Math.max(structureSummary(structure).sections, listed.length),
        home = saved[key];
      return {
        key,
        platform: head.platform,
        courseId: head.courseId,
        platformName: platformName(head.platform) || text(head.platform),
        title: text(head.course) || t('Untitled course'),
        category: text(head.subject) || t('Unsorted'),
        updated: head.updated,
        // The lecture Course & export opens with: the latest with notes, else the latest.
        openId: (notedEntries[0] || head).id,
        lectures: {
          noted: notedCount,
          known: knownLectures(structure, outlines[key], notedCount)
        },
        upload: uploadOn
          ? {
              uploaded: listed.filter(x => x?.state === 'active').length,
              known: Math.max(sectionsKnown, listed.length),
              // Every section the ledger has, in order, as _Course.md words it.
              sections: Object.keys(states)
                .sort((a, b) => Number(a) - Number(b))
                .map(number => {
                  const { title, state, error } = record.sections[number],
                    stopped = ON_ITS_WAY.has(state) && !queued.has(uploadJobId(key, number));
                  return {
                    number,
                    title: text(title) || number,
                    state: stopped ? 'stopped' : state,
                    word: states[number],
                    // Why it is not there, until it is sent.
                    error: state === 'failed' ? text(error) : ''
                  };
                }),
              notebookUrl: record?.notebook?.url || ''
            }
          : null,
        spend: courseSpend(ledger, base),
        indexPath: home?.root ? `${home.root}/${COURSE_FILES.index}` : '',
        vaultId: home?.vaultId || ''
      };
    })
    .sort(latest);
}

/**
 * Obsidian's address for a note in a vault: the vault by its folder's name, the file without `.md`.
 *
 * @param {string} vaultName The vault folder's name.
 * @param {string} path The note's path in the vault.
 * @returns {string} Empty when the vault or the note's place isn't known.
 */
export function obsidianLink(vaultName, path) {
  const name = text(vaultName),
    file = text(path).replace(/\.md$/i, '');
  return name && file
    ? `obsidian://open?vault=${encodeURIComponent(name)}&file=${encodeURIComponent(file)}`
    : '';
}

/**
 * An amount in US dollars as shown. A small amount above zero reads `< $0.01`.
 *
 * @param {number} value US dollars.
 * @returns {string} Such as `$1.20`.
 */
export const usd = value => {
  const n = Number(value) || 0;
  return n > 0 && n < 0.01 ? '< $0.01' : `$${n.toFixed(2)}`;
};

/** The AI services as the learner knows them. */
const PROVIDER_NAMES = { claude: 'Claude', openai: 'OpenAI' };

/**
 * The tooltip of a course's AI spend: how many calls, and how many had no price.
 *
 * @param {{ calls: number, unpriced: number }} spend From `courseSpend`.
 * @returns {string} One or two sentences.
 */
function spendHelp({ calls, unpriced }) {
  const made = tn(
    calls,
    {
      one: '{n} AI call for this course, priced from your price table.',
      other: '{n} AI calls for this course, priced from your price table.'
    },
    { n: calls }
  );
  if (!unpriced) return made;
  const free = tn(
    unpriced,
    {
      one: '{n} call had no price and count as $0.',
      other: '{n} calls had no price and count as $0.'
    },
    { n: unpriced }
  );
  return `${made} ${free}`;
}

/**
 * The text on a course's card, in the order it is shown. Terse labels carry a full sentence as
 * their tooltip (docs/BRAND.md, Voice).
 *
 * @param {object} course One entry of `courseDashboard`.
 * @returns {{ label: string, value: string, help: string }[]} The lines.
 */
export function cardLines(course) {
  const lines = [
    {
      label: t('Lectures noted'),
      value: t('{done} of {total}', {
        done: course.lectures.noted,
        total: course.lectures.known
      }),
      help: t(
        'Lectures with notes, out of the lectures Lectrail knows in this course from its pages or your imported outline.'
      )
    }
  ];
  if (course.upload)
    lines.push({
      label: t('Sections uploaded'),
      value: t('{done} of {total}', {
        done: course.upload.uploaded,
        total: course.upload.known || 0
      }),
      help: t('Sections in the course’s notebook in Gemini Notebook, ready to use.')
    });
  const spend = course.spend;
  lines.push({
    label: t('AI spend'),
    value: spend.calls
      ? [
          usd(spend.total),
          ...spend.providers.map(p => `${PROVIDER_NAMES[p.provider] || p.provider} ${usd(p.cost)}`)
        ].join(' · ')
      : t('None yet'),
    help: spend.calls ? spendHelp(spend) : t('No AI calls have been made for this course.')
  });
  return lines;
}
