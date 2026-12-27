/**
 * @file What the learner changes by hand in the study window: the library's course list, imported
 * captions, editing one note section while recording carries on, and the labels of queued tasks. It
 * is pure logic for the pages, the service worker's tasks and the engine, which saves what it
 * returns.
 *
 * An existing caption's id survives an import, because notes cite it.
 */

import { addCue } from '../notes/core.js';
import { t } from '../shared/i18n.js';
import { isVaultMissing } from './vault-connect.js';

/**
 * Groups lessons by course for the Library, narrowed by a query. Every word has to appear in the
 * lesson's names or labels.
 *
 * @param {object[]} entries The lesson index.
 * @param {string} [query=''] What the learner typed.
 * @returns {object[]} Groups `{ key, course, platform, lessons }` in course name order, each with
 *   its lessons in lecture order.
 */
export function libraryGroups(entries, query = '') {
  const normalize = value =>
    String(value || '')
      .normalize('NFKD')
      .replace(/\p{M}/gu, '')
      .toLocaleLowerCase();
  const words = normalize(query).trim().split(/\s+/).filter(Boolean),
    groups = new Map();
  for (const entry of entries) {
    const haystack = normalize(
      [
        entry.course,
        entry.lesson,
        entry.module,
        entry.platform,
        entry.subject,
        entry.learningPath,
        ...(entry.tags || [])
      ].join(' ')
    );
    if (!words.every(word => haystack.includes(word))) continue;
    const key = `${entry.platform || ''}:${entry.courseId || entry.course}`;
    if (!groups.has(key))
      groups.set(key, { key, course: entry.course, platform: entry.platform, lessons: [] });
    groups.get(key).lessons.push(entry);
  }
  for (const group of groups.values())
    group.lessons.sort(
      (a, b) => (a.order || 0) - (b.order || 0) || a.lesson.localeCompare(b.lesson)
    );
  return [...groups.values()].sort((a, b) => a.course.localeCompare(b.course));
}

/**
 * Adds imported captions to a lesson's evidence. Existing ids must survive because notes cite them.
 *
 * @param {import('../shared/types.js').Cue[]} existing The lesson's cues.
 * @param {import('../shared/types.js').Cue[]} imported The cues of a caption file.
 * @returns {import('../shared/types.js').Cue[]} A new list in video order; `existing` is unchanged.
 */
export function mergeCaptions(existing, imported) {
  const cues = structuredClone(existing);
  for (const cue of imported) addCue(cues, cue);
  return cues.sort((a, b) => a.start - b.start);
}

/* ------------------------------- Editing one section ------------------------------- */

/**
 * The timing of the edit lock.
 *
 * The learner edits one section, or the summary, at a time while recording and notes carry on
 * (editing never pauses recording). The part open for editing is locked on the lesson
 * (`session.editLock`: `{ sectionId }` or `{ summary: true }`, with the editor's token and the time
 * it was last renewed), and drafts, merges and rewrites treat it as edited (`aiView`), so new
 * material goes to a new section. A save or a cancel releases the lock.
 */
export const LOCK_RULES = Object.freeze({
  renewMs: 30000, // The open editor renews its lock this often, in milliseconds.
  // Milliseconds. A lock not renewed for this long (a panel or window closed mid-edit, a crash)
  // holds nothing, so it can never block a section for long. It is longer than the one minute
  // Chrome may stretch a hidden page's timers to.
  staleMs: 120000
});

/**
 * A section's key for editing: its id, or for a section without one a name from its place, which a
 * save then stores.
 *
 * @param {import('../shared/types.js').NoteSection} section The section.
 * @param {number} index Its place in the notes, from 0.
 * @returns {string} The key.
 */
export const sectionKey = (section, index) => section.id || `manual-section-${index}`;

/**
 * The lock that holds now.
 *
 * @param {import('../shared/types.js').Lesson} [session] The lesson.
 * @param {number} [now] Epoch milliseconds.
 * @returns {object|null} The lock, or null when there is none or it has gone stale.
 */
export function liveLock(session, now = Date.now()) {
  const lock = session?.editLock;
  return lock && Number.isFinite(lock.at) && now - lock.at < LOCK_RULES.staleMs ? lock : null;
}

/**
 * The lesson as drafts, merges and rewrites see it: a locked section counts as one the learner
 * edited (the existing `userEditedSectionIds`), a locked summary as an edited summary. The lesson
 * itself is not changed, so the lock never shows as "Edited by you".
 *
 * @param {import('../shared/types.js').Lesson} session The lesson.
 * @param {number} [now] Epoch milliseconds.
 * @returns {import('../shared/types.js').Lesson} The lesson itself, or a copy with the marks.
 */
export function aiView(session, now = Date.now()) {
  const lock = liveLock(session, now);
  if (!lock) return session;
  if (lock.summary) return { ...session, userEditedSummary: true };
  return {
    ...session,
    userEditedSectionIds: [...new Set([...(session.userEditedSectionIds || []), lock.sectionId])]
  };
}

/**
 * The part an edit names, as it is now.
 *
 * @param {import('../shared/types.js').Lesson} [session] The lesson.
 * @param {{ sectionId?: string, summary?: boolean }} edit Which part.
 * @returns {{ heading: string, body: string, index?: number }|null} The part (the summary has no
 *   heading), or null when the notes no longer have it.
 */
export function editablePart(session, edit) {
  const result = session?.result;
  if (!result) return null;
  if (edit.summary) return { heading: '', body: result.summary };
  const index = result.sections.findIndex((s, i) => sectionKey(s, i) === edit.sectionId);
  if (index < 0) return null;
  const { heading, body } = result.sections[index];
  return { heading, body, index };
}

/**
 * Whether a part is still as the editor opened it.
 *
 * @param {{ heading: string, body: string }} part The part now.
 * @param {{ heading?: string, body: string }} [before] The part when it was opened.
 * @returns {boolean} True when they match.
 */
const same = (part, before) =>
  !!before && part.heading === (before.heading ?? '') && part.body === before.body;

/**
 * What the learner calls a locked part, for a message.
 *
 * @param {import('../shared/types.js').Lesson} session The lesson.
 * @param {object} lock The lock.
 * @returns {string} The summary, the section's heading, or "A section".
 */
const partName = (session, lock) => {
  if (lock.summary) return t('The summary');
  const heading = editablePart(session, lock)?.heading;
  return heading ? `“${heading}”` : t('A section');
};

/**
 * One editing step on a lesson, run inside the lesson's queue on its live copy (engine.js
 * `editLesson`).
 *
 * `lock` opens the part for editing, or renews the editor's lock; with `before` (a renewal), the
 * part must still be as the editor opened it. `save` stores the editor's text. Only that part is
 * checked: it must be as the editor opened it (`before`), and no other editor may hold it, so notes
 * that arrived meanwhile never matter. An unchanged part just releases the lock and is not marked
 * edited. `cancel` releases the editor's own lock.
 *
 * @param {import('../shared/types.js').Lesson} session The lesson.
 * @param {object} edit `{ op, token, sectionId | summary, before, heading, body }`.
 * @param {number} [now] Epoch milliseconds.
 * @returns {object} The lesson fields to update.
 * @throws {Error} With a message for the learner.
 */
export function editSection(session, edit, now = Date.now()) {
  if (!['lock', 'save', 'cancel'].includes(edit?.op) || !edit.token)
    throw Error(t('Unsupported edit.'));
  const own = session.editLock?.token === edit.token;
  if (edit.op === 'cancel') return own ? { editLock: null } : {};
  const part = editablePart(session, edit);
  if (!part)
    throw Error(
      edit.summary
        ? t('This lesson has no summary to edit yet.')
        : t(
            'This section is no longer in the notes (an earlier version may have been restored). Your text is still in the editor: copy what you need, then choose Cancel.'
          )
    );
  const lock = liveLock(session, now);
  if (lock && lock.token !== edit.token)
    throw Error(
      t(
        '{part} is open for editing in another Lectrail window. Save or cancel it there first. A window closed mid-edit lets go after {minutes} minutes.',
        { part: partName(session, lock), minutes: LOCK_RULES.staleMs / 60000 }
      )
    );
  if (edit.before && !same(part, edit.before))
    throw Error(
      edit.op === 'save'
        ? t(
            'This part of the notes changed after you opened it, so your text was not saved. Your text is still in the editor: copy what you need, then choose Cancel and edit again.'
          )
        : t(
            'This part of the notes changed after you opened it. Your text is still in the editor: copy what you need, then choose Cancel and edit again.'
          )
    );
  const target = edit.summary ? { summary: true } : { sectionId: edit.sectionId };
  if (edit.op === 'lock') return { editLock: { ...target, token: edit.token, at: now } };
  if (!edit.before) throw Error(t('Unsupported edit.'));
  const heading = String(edit.heading ?? ''),
    body = String(edit.body ?? '');
  if (!edit.summary && (!heading.trim() || !body.trim()))
    throw Error(t('A section needs a heading and an explanation.'));
  if (same(part, { heading: edit.summary ? '' : heading, body })) return { editLock: null };
  const result = structuredClone(session.result);
  if (edit.summary) {
    result.summary = body;
    return { result, userEditedSummary: true, editLock: null };
  }
  result.sections[part.index] = {
    ...result.sections[part.index],
    id: edit.sectionId,
    heading,
    body
  };
  return {
    result,
    userEditedSectionIds: [...new Set([...(session.userEditedSectionIds || []), edit.sectionId])],
    editLock: null
  };
}

/**
 * A queued task in words: what it does, for which lecture or section, and its state.
 *
 * @param {import('../shared/types.js').Job} job The task.
 * @returns {string} The label.
 */
export function jobLabel(job) {
  if (job.payload?.redraft) {
    const states = {
      queued: t('Waiting'),
      running: t('In progress'),
      blocked: t('Needs attention')
    };
    return t('Redrafting notes, call {call} — {state}', {
      call: job.payload.redraft.call,
      state: states[job.state] || job.state
    });
  }
  const kinds = {
    generate: t('Writing notes'),
    rewrite: t('Rewriting notes'),
    cleanup: t('Cleaning up notes'),
    organize: t('Suggesting the course subject and path'),
    transcribe: t('Transcribing audio'),
    save: t('Saving to vault'),
    upload: t('Uploading to Gemini Notebook')
  };
  const states = {
    queued: t('Waiting'),
    running: t('In progress'),
    blocked: t('Needs attention'),
    review: t('Review response')
  };
  // An upload names its section (uploads.js); a lecture's note task names its lecture, so a task
  // that Course & export points to is found here.
  const what =
    job.kind === 'upload' ? job.payload?.section?.title : job.payload?.input?.lesson || '';
  // A save without a vault has not failed: it waits until one is chosen.
  const state = job.state === 'blocked' && isVaultMissing(job.error) ? 'queued' : job.state;
  return `${kinds[job.kind] || job.kind}${what ? `: ${what}` : ''} — ${states[state] || state}`;
}
