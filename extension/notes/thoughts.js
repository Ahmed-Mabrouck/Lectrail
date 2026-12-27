/**
 * @file Your thoughts, the note's My notes: what the study window's box shows, and what goes from
 * it into the lesson. The same text can change in Obsidian (vault.js takes such an edit back into
 * the lesson), in another Lectrail window, or through the tutor and History, so:
 *
 * - only typing writes a draft, and a draft (`draft:<lesson>`) says what it was typed over
 *   (`base`); it is removed once the lesson has it;
 * - typed text goes into the lesson while the lesson still holds that base. When it doesn't, both
 *   are kept: the lesson's text stays, the typed text stays a draft, and nothing else is stopped.
 *   Save to lesson then uses the typed text, and the lesson's goes to History;
 * - opening the lesson again shows its own text, and the draft goes to History as a retained draft.
 *
 * Neither text is ever merged into the other or changed.
 */
import { get, patchSession, put, remove } from '../library/db.js';

/**
 * What the box shows for a lesson, given its draft. A draft with no `base` may be a leftover the
 * lesson has long moved on from, so it is retained unless the lesson has no text.
 *
 * @param {string|undefined} stored The lesson's own text.
 * @param {{ text: string, base?: string }|null|undefined} draft Its draft.
 * @returns {{ text: string, state: 'saved'|'draft'|'moved', retain?: string }} `draft`: typed and
 *   not in the lesson yet. `moved`: the lesson changed after the typing, and `retain` is the typed
 *   text.
 */
export function openThoughts(stored, draft) {
  const own = stored || '';
  if (!draft || draft.text === own) return { text: own, state: 'saved' };
  if ((draft.base ?? '') === own) return { text: draft.text, state: 'draft' };
  return draft.text.trim()
    ? { text: own, state: 'moved', retain: draft.text }
    : { text: own, state: 'saved' };
}
/**
 * What to do with typed text.
 *
 * @param {object} texts The three texts.
 * @param {string} texts.text What was typed.
 * @param {string} texts.base What it was typed over.
 * @param {string} texts.stored What the lesson holds.
 * @param {boolean} [texts.replace=false] The learner asked to use the typed text anyway.
 * @returns {'nothing'|'write'|'conflict'} The step.
 */
export function thoughtsStep({ text, base, stored, replace = false }) {
  if (text === base || text === stored) return 'nothing';
  return stored === base || replace ? 'write' : 'conflict';
}

/**
 * Stores the typed text as the lesson's draft, or removes the draft when nothing differs from its
 * base.
 *
 * @param {string} id The lesson's id.
 * @param {string} text What was typed.
 * @param {string} base What it was typed over.
 * @returns {Promise<unknown>} Resolves once stored.
 */
export const keepDraft = (id, text, base) =>
  text === base
    ? remove('draft:' + id)
    : put('draft:' + id, { text, base, updated: new Date().toISOString() });
/**
 * Removes the draft, unless more was typed meanwhile.
 *
 * @param {string} id The lesson's id.
 * @param {string} text The text the lesson now has.
 * @returns {Promise<void>}
 */
export async function dropDraft(id, text) {
  if ((await get('draft:' + id))?.text === text) await remove('draft:' + id);
}
/**
 * Files a text the lesson doesn't hold in its History.
 *
 * @param {string} id The lesson's id.
 * @param {string} text The text.
 * @returns {Promise<void>}
 */
export async function retainThoughts(id, text) {
  const current = await get('session:' + id, false);
  await put(`revision:${id}:draft-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`, {
    personalNotes: text,
    revision: current?.noteRevision || 0,
    updated: new Date().toISOString(),
    draftConflict: true,
    thoughtsOnly: true
  });
}
/**
 * Puts typed text into its lesson.
 *
 * @param {string} id The lesson's id.
 * @param {string} text What was typed.
 * @param {string} base What it was typed over.
 * @param {boolean} [replace=false] Write even though the lesson's text changed.
 * @returns {Promise<{ saved: import('../shared/types.js').Lesson|null, wrote: boolean, conflict:
 *   boolean }>} The lesson as it is now (null when it is gone), whether it was written, and whether
 *   it had changed since (nothing was written).
 */
export async function saveThoughts(id, text, base, replace = false) {
  for (;;) {
    const current = await get('session:' + id, false);
    if (!current) return { saved: null, wrote: false, conflict: false };
    const stored = current.personalNotes || '',
      step = thoughtsStep({ text, base, stored, replace });
    if (step !== 'write') return { saved: current, wrote: false, conflict: step === 'conflict' };
    try {
      const saved = await patchSession(id, { personalNotes: text }, { personalNotes: stored });
      return { saved, wrote: true, conflict: false };
    } catch (error) {
      if (error.code !== 'thoughts-changed') throw error;
    }
  }
}
/**
 * After a vault save, an edit made in Obsidian goes into the lesson; when the lesson's own text
 * changed during the save, that stays and the edit goes to History.
 *
 * @param {string} id The lesson's id.
 * @param {string} before My notes as they were when the save started.
 * @param {string} found My notes as the save left them.
 * @returns {Promise<void>}
 */
export async function takeVaultThoughts(id, before, found) {
  if ((found || '') === (before || '')) return;
  const { conflict } = await saveThoughts(id, found || '', before || '');
  if (conflict) await retainThoughts(id, found);
}
