/**
 * @file The screenshots a section's notes show, for the PDF Gemini Notebook gets with the setting
 * `notebookPictures` on: which ones, in the notes' order, each with the line that stands for it in
 * the section's text (`[Image at 7:40: …]`), and where to read each from.
 */
import { escapeMarkdown, hasNotes, noteMoment, noteScreenshots } from '../notes/core.js';
import { inWords, noteTexts } from '../notes/note-language.js';
import { VAULT_IMAGES, vaultImagePath } from '../library/storage-care.js';
import { permissionState, vaultFile } from '../library/vault.js';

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
 * The pictures of a section, as its notes show them.
 *
 * @param {object} section A section from course-index.js `courseSections`.
 * @param {object} [options] What the notes are drawn with.
 * @param {(lecture: object) => object} [options.settingsFor] A lecture's settings.
 * @returns {{ session: string, id: string, assetKey: string, line: string }[]} The pictures; `line`
 *   is the line of the section's text that describes it.
 */
export const sectionPictures = (section, { settingsFor = () => ({}) } = {}) =>
  section.entries
    .map(entry => entry.lecture)
    // As in the text: the learner's own notes and screenshots too, without any by the AI.
    .filter(s => s && hasNotes(s))
    .flatMap(s => {
      const language = settingsFor(s)?.language,
        say = noteTexts(language),
        frames = new Map((s.frames || []).map(f => [f.id, f]));
      return noteScreenshots(s, s.result, language)
        .filter(image => frames.get(image.id)?.assetKey)
        .map(image => {
          const frame = frames.get(image.id);
          return {
            session: s.id,
            id: image.id,
            assetKey: frame.assetKey,
            line: inWords(
              say,
              say.imageAt(noteMoment(s, frame.seconds, say)),
              oneLine(escapeMarkdown(image.caption))
            )
          };
        });
    });

/**
 * A picture's image: from the browser, or from the vault once Lectrail freed its own copy.
 *
 * @param {object} store The library (db.js).
 * @param {{ session: string, id: string, assetKey: string }} picture From `sectionPictures`.
 * @returns {Promise<Blob|null>} Null when it is nowhere any more.
 * @throws {Error} With the code `vault` when it is in the vault, which can't be read now.
 */
export async function readPicture(store, { session, id, assetKey }) {
  const own = await store.getAsset(assetKey);
  if (own) return own;
  const known = await store.get(VAULT_IMAGES);
  if (!known?.[assetKey]) return null;
  // English only: never shown: the upload runner says it in its own words
  const unreadable = () => Object.assign(Error('The vault can’t be read.'), { code: 'vault' });
  const [handle, vaultId, lesson] = await Promise.all([
      store.get('vault'),
      store.get('vault-id'),
      store.get(`session:${session}`, false)
    ]),
    path = vaultImagePath(known, { id, assetKey }, lesson, vaultId);
  if (!path || (await permissionState(handle)) !== 'granted') throw unreadable();
  return vaultFile(handle, path).catch(() => {
    throw unreadable();
  });
}
