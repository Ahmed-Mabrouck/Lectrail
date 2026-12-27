/**
 * @file How Preferences are saved. Pure module: no browser APIs, so every rule here is unit-tested
 * in Node. API keys never pass through it: they live only in `chrome.storage.local` (keys.js).
 *
 * Two Lectrail windows can be open at once (the study window and the docked side panel), and each
 * has its own copy of the settings in memory and in its form. A save therefore never writes that
 * copy back. It sends only the fields the person changed in the form, relative to what the form
 * held when it was last filled, and `commitSettings()` applies them to the settings read from
 * storage at that moment, inside a lock. A save in one window cannot undo a change saved in the
 * other.
 */

import { DEFAULTS, checkPatterns, settingsFrom } from './settings.js';
import { applyAiValues, valuesFromSettings } from '../ai/provider-model.js';
import { t } from './i18n.js';

/**
 * Whether a value is a plain object, not an array and not null.
 *
 * @param {unknown} value Anything.
 * @returns {boolean}
 */
const isObject = value => !!value && typeof value === 'object' && !Array.isArray(value);
/**
 * Whether a field is empty. A blank field and a missing one mean the same thing (no credit, no
 * price).
 *
 * @param {unknown} value A form value.
 * @returns {boolean}
 */
const blank = value => value === undefined || value === null || value === '';
/**
 * Whether two values are the same setting.
 *
 * @param {unknown} a The first value.
 * @param {unknown} b The second value.
 * @returns {boolean} True when both are blank, or their JSON is equal.
 */
const same = (a, b) => (blank(a) && blank(b)) || JSON.stringify(a) === JSON.stringify(b);

/**
 * The leaves of `now` that differ from `baseline`, as a sparse tree of the same shape. Arrays (the
 * platform list) are leaves.
 *
 * @param {unknown} baseline What the form held when it was filled.
 * @param {unknown} now What it holds now.
 * @returns {unknown} The changed part of `now`, or undefined when nothing differs.
 */
export function sparseChanges(baseline, now) {
  if (isObject(now)) {
    const out = {};
    for (const [key, value] of Object.entries(now)) {
      const change = sparseChanges(isObject(baseline) ? baseline[key] : undefined, value);
      if (change !== undefined) out[key] = change;
    }
    return Object.keys(out).length ? out : undefined;
  }
  return same(baseline, now) ? undefined : now;
}

/**
 * A copy of `base` with a sparse tree of changes laid over it.
 *
 * @param {unknown} base The values as they are.
 * @param {unknown} changes A tree as `sparseChanges` returns it; a leaf replaces what is there.
 * @returns {unknown} The merged value.
 */
function merge(base, changes) {
  if (!isObject(changes)) return changes;
  const out = isObject(base) ? { ...base } : {};
  for (const [key, value] of Object.entries(changes)) out[key] = merge(out[key], value);
  return out;
}

/**
 * What one Save changed: `form` for the fields of the main form, `ai` for the AI notes section
 * (provider, models, budgets, prices). Both are sparse.
 *
 * @param {{ form: object, ai: object }|undefined} baseline The forms' values when they were filled.
 * @param {{ form: object, ai: object }} now The forms' values at Save.
 * @returns {{ form: object, ai: object }} Empty objects where nothing changed.
 */
export function changesBetween(baseline, now) {
  return {
    form: sparseChanges(baseline?.form, now.form) || {},
    ai: sparseChanges(baseline?.ai, now.ai) || {}
  };
}
/**
 * Whether a save has anything to write.
 *
 * @param {{ form: object, ai: object }} changes As `changesBetween` returns them.
 * @returns {boolean}
 */
export const hasChanges = changes =>
  Object.keys(changes.form).length > 0 || Object.keys(changes.ai).length > 0;

/**
 * `current` settings with the changes applied and checked.
 *
 * @param {import('./types.js').Settings} current The settings as stored now.
 * @param {{ form: object, ai: object }} changes As `changesBetween` returns them.
 * @returns {import('./types.js').Settings} The new settings.
 * @throws {Error} When what the person typed is not valid. An error from the AI section carries
 *   `section: 'ai'`, so the dialog can show it beside those fields.
 */
export function applyChanges(current, changes) {
  checkPatterns(changes.form);
  let next = settingsFrom({ ...current, ...changes.form });
  if (Object.keys(changes.ai).length) {
    try {
      next = applyAiValues(next, merge(valuesFromSettings(next), changes.ai));
    } catch (error) {
      error.section = 'ai';
      throw error;
    }
  }
  return next;
}

/**
 * Reads the stored settings, applies the changes, checks them, writes and returns the result.
 * Nothing is written when nothing changed.
 *
 * @param {object} options Storage access and the changes.
 * @param {() => Promise<object>} options.read Returns the stored settings.
 * @param {(next: object) => Promise<unknown>} options.write Stores the new settings.
 * @param {{ form: object, ai: object }} options.changes As `changesBetween` returns them.
 * @param {(current: object, next: object) => void} [options.check] May throw to refuse the save
 *   before anything is written.
 * @param {(action: () => Promise<unknown>) => Promise<unknown>} [options.lock] Serializes this
 *   across windows.
 * @returns {Promise<{ settings: object, written: boolean }>} The settings now in force.
 * @throws {Error} When the changes are not valid or `check` refuses them.
 */
export async function commitSettings({ read, write, changes, check, lock = action => action() }) {
  return lock(async () => {
    const current = await read();
    if (!hasChanges(changes)) return { settings: current, written: false };
    const next = applyChanges(current, changes);
    check?.(current, next);
    await write(next);
    return { settings: next, written: true };
  });
}

// Every setting's name. A file that holds several of them together is a preferences export; see
// importedSettings.
const FILE_NAMES = Object.keys(DEFAULTS).filter(key => key !== 'schemaVersion');
const ENOUGH_NAMES = 3;
/**
 * The settings a chosen file holds. Throws, before anything is changed, unless the file is a
 * Lectrail preferences export. A file is one when at least ENOUGH_NAMES setting names stand in it:
 * any other JSON file (a course manifest, an outline, a capture report) would read as preferences
 * with everything missing, and reset them all to their defaults.
 *
 * @param {string} text The file's content.
 * @returns {import('./types.js').Settings} The file's settings, migrated and checked.
 * @throws {Error} When the file is not a preferences export, or a value in it is not valid.
 */
export function importedSettings(text) {
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    // Not JSON at all: refused below.
  }
  if (
    !isObject(value) ||
    FILE_NAMES.filter(name => Object.hasOwn(value, name)).length < ENOUGH_NAMES
  )
    throw Error(
      t(
        'This file does not hold Lectrail preferences, so nothing was changed. Choose a file saved with Export settings.'
      )
    );
  checkPatterns(value);
  return settingsFrom(value);
}
