/**
 * @file The Courses view in the study window: every course with its lectures noted, its sections in
 * Gemini Notebook and its AI spend. It reads the stores and changes nothing, but for Retry on a
 * failed upload; the figures come from course-dashboard.js. A course opens its Course & export, and
 * links to its _Course.md in Obsidian.
 */
import { get, sessions, allRecords, allUploads, jobs, ledgerRows } from '../library/db.js';
import { cardLines, courseDashboard, obsidianLink, usd } from '../library/course-dashboard.js';
import { PANEL_TEXT, UPLOAD_STATES } from './notebook-panel.js';
import { t, tn } from '../shared/i18n.js';
import { titleText } from '../notes/markdown.js';

const $ = id => document.getElementById(id);
/**
 * A new element with optional text and class.
 *
 * @param {string} tag The tag name.
 * @param {string} [text] Its text.
 * @param {string} [className] Its class attribute.
 * @returns {HTMLElement} The element.
 */
const element = (tag, text, className) => {
  const e = document.createElement(tag);
  if (text !== undefined) e.textContent = text;
  if (className) e.className = className;
  return e;
};
/**
 * Turns `[key, value]` records of one prefix into an object by the rest of the key.
 *
 * @param {[string, *][]} records Rows of the `records` store.
 * @param {string} prefix What every key starts with.
 * @returns {Record<string, *>} The values by course key.
 */
const byKey = (records, prefix) =>
  Object.fromEntries(records.map(([key, value]) => [key.slice(prefix.length), value]));

/**
 * Wires the Courses view.
 *
 * @param {object} api What the study window provides.
 * @param {() => import('../shared/types.js').Settings} api.settings The saved preferences.
 * @param {() => string} api.vaultId The connected vault's id.
 * @param {() => string} api.vaultName Its name, or empty.
 * @param {(course: object) => void} api.open Opens a course's Course & export.
 * @param {(course: object, section: object) => Promise<void>} api.retry Sends a section that failed
 *   to Gemini Notebook again.
 * @returns {{ refresh: () => Promise<void>, close: () => void }} Redraws the list, or hides it.
 */
export function setupCourses(api) {
  /**
   * Reads the stores and builds the dashboard.
   *
   * @returns {Promise<object[]>} courseDashboard's entries, with each course's saved vault place.
   */
  async function load() {
    const [index, structures, outlines, uploads, ledger, queue] = await Promise.all([
      sessions(),
      allRecords('records', 'structure:'),
      allRecords('records', 'outline:'),
      allUploads(),
      ledgerRows(),
      jobs()
    ]);
    const input = {
      index,
      structures: byKey(structures, 'structure:'),
      outlines: byKey(outlines, 'outline:'),
      uploads: Object.fromEntries(uploads.map(record => [record.id, record])),
      ledger,
      jobs: queue,
      uploadOn: !!api.settings().notebookUpload,
      saved: {}
    };
    const first = courseDashboard(input);
    // Where each course's latest note was saved in the connected vault, for its _Course.md link.
    const vaultId = api.vaultId();
    for (const course of first) {
      const s = await get('session:' + course.openId, false);
      if (s?.savedRoot && s.savedVaultId === vaultId)
        input.saved[course.key] = { root: s.savedRoot, vaultId };
    }
    return courseDashboard(input);
  }
  /**
   * Why a section did not reach Gemini Notebook, with Retry.
   *
   * @param {object} course A courseDashboard entry.
   * @param {object} section One of its upload sections.
   * @returns {HTMLElement} The notice.
   */
  function failure(course, section) {
    const box = element('div', undefined, 'notice upload-error'),
      retry = element('button', t('Retry'));
    retry.type = 'button';
    retry.title = PANEL_TEXT.retry;
    // Several sections may show one: which section each button is for.
    retry.setAttribute('aria-label', `${t('Retry')}: ${titleText(section.title)}`);
    retry.onclick = async () => {
      retry.disabled = true;
      try {
        await api.retry(course, section);
      } finally {
        await refresh();
      }
    };
    box.append(element('p', section.error || UPLOAD_STATES[section.state].help), retry);
    return box;
  }
  /**
   * One course's card: its facts, progress bar, section states and buttons.
   *
   * @param {object} course A courseDashboard entry.
   * @returns {HTMLLIElement} The list item.
   */
  function card(course) {
    const item = element('li', undefined, 'course-card'),
      name = api.vaultName();
    item.append(
      element('h3', titleText(course.title)),
      element('p', `${course.platformName} · ${course.category}`, 'help')
    );
    const facts = element('dl', undefined, 'course-facts');
    for (const line of cardLines(course)) {
      const row = element('div');
      row.title = line.help;
      row.append(element('dt', line.label), element('dd', line.value));
      facts.append(row);
    }
    item.append(facts);
    const { noted, known } = course.lectures;
    if (known) {
      const bar = element('div', undefined, 'course-bar');
      bar.setAttribute('role', 'img');
      bar.setAttribute('aria-label', t('{noted} of {known} lectures noted', { noted, known }));
      const done = element('span');
      done.style.width = `${Math.min(100, Math.round((noted / known) * 100))}%`;
      bar.append(done);
      item.append(bar);
    }
    if (course.upload?.sections.length) {
      const list = element('ul', undefined, 'course-sections');
      for (const section of course.upload.sections) {
        const entry = element(
          'li',
          `${section.title} · ${UPLOAD_STATES[section.state]?.label || section.word}`
        );
        entry.title = UPLOAD_STATES[section.state]?.help || '';
        if (['failed', 'stopped'].includes(section.state)) entry.append(failure(course, section));
        list.append(entry);
      }
      item.append(list);
    }
    const actions = element('div', undefined, 'actions'),
      open = element('button', t('Course & export'));
    open.type = 'button';
    open.title = t(
      'Opens this course’s Course & export view, at its latest lecture unless you have one of its lectures open.'
    );
    open.onclick = () => api.open(course);
    actions.append(open);
    const href = course.vaultId ? obsidianLink(name, course.indexPath) : '';
    if (href) {
      const link = element('a', t('Open _Course.md in Obsidian'), 'button-link');
      link.href = href;
      link.title = t('Opens the course page in Obsidian, in the vault Lectrail is connected to.');
      actions.append(link);
    }
    item.append(actions);
    return item;
  }
  /** Loads and draws the courses, or says why they did not load. */
  async function refresh() {
    let courses;
    try {
      courses = await load();
    } catch (error) {
      $('coursesSummary').textContent = t('Courses did not load. {message}', {
        message: error.message
      });
      return;
    }
    const noted = courses.reduce((n, c) => n + c.lectures.noted, 0),
      spent = courses.reduce((n, c) => n + c.spend.total, 0);
    $('coursesSummary').textContent = courses.length
      ? [
          tn(courses.length, { one: '{n} course', other: '{n} courses' }, { n: courses.length }),
          tn(noted, { one: '{n} lecture noted', other: '{n} lectures noted' }, { n: noted }),
          t('AI spend {amount}', { amount: usd(spent) })
        ].join(' · ')
      : t('No courses yet. Open a course, then click Lectrail in Chrome.');
    $('courseList').replaceChildren(...courses.map(card));
  }
  $('openCourses').addEventListener('click', async () => {
    $('journeyPanel').hidden = true;
    $('coursesPanel').hidden = false;
    await refresh();
    $('coursesPanel').scrollIntoView();
    $('coursesPanel').focus();
  });
  $('closeCourses').addEventListener('click', () => {
    $('coursesPanel').hidden = true;
    $('openCourses').focus();
  });
  $('refreshCourses').addEventListener('click', refresh);
  return {
    refresh,
    close: () => {
      $('coursesPanel').hidden = true;
    }
  };
}
