/**
 * @file Reading tools on Notes: a Copy button on each section and a Code only view for coding
 * lectures. Pure functions with unit tests; workbench.js draws them.
 *
 * A copied section is plain Markdown, as a section reads in the lecture's text form (core.js
 * renderLesson with `text`, the form Gemini Notebook sources use): its heading with the time in
 * brackets, its text, and each image as a sentence, [Image at 7:40: its caption], beside the
 * bullets it illustrates. No embeds or links, so it pastes the same anywhere. "Image at" is in the
 * lecture's Note language, as in the saved note.
 */
import { noteMoment } from './core.js';
import { FENCE_LINE } from './fences.js';
import { placeImages } from '../ai/inference.js';
import { inWords, noteTexts } from './note-language.js';

// Whether a body has a fenced block.
const fenced = body =>
  String(body || '')
    .split('\n')
    .some(line => FENCE_LINE.test(line));
/**
 * Whether the notes have code, in any section's fenced block. The Code only view is offered then.
 *
 * @param {import('../shared/types.js').NoteResult|null|undefined} result The lecture's notes.
 * @returns {boolean} True when a section has code.
 */
export const hasCode = result => (result?.sections || []).some(s => fenced(s.body));
/**
 * Whether one section has code. Code only shows these, with their heading and time.
 *
 * @param {import('../shared/types.js').NoteSection|null|undefined} section The section.
 * @returns {boolean} True when its body has a fenced block.
 */
export const sectionHasCode = section => fenced(section?.body);

/**
 * A value as one line: every run of whitespace becomes a space.
 *
 * @param {unknown} value The text; null and undefined give ''.
 * @returns {string} The line.
 */
const oneLine = value =>
  String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim();

/**
 * A section as plain Markdown.
 *
 * @param {import('../shared/types.js').NoteSection} section The section.
 * @param {object} [options] What surrounds it.
 * @param {import('../shared/types.js').Lesson} [options.session] The lecture; image times come from
 *   its frames, and an image without one is left out.
 * @param {{ id: string, caption: string }[]} [options.images] The note's images of this section
 *   (core.js noteScreenshots, filtered to the section).
 * @param {string} [options.language] The lecture's Note language.
 * @returns {string} The Markdown, ending in a newline.
 */
export function sectionMarkdown(section, { session, images = [], language } = {}) {
  const say = noteTexts(language),
    momentAt = seconds => noteMoment(session, seconds, say),
    frames = session?.frames || [],
    line = image => {
      const f = frames.find(x => x.id === image.id),
        caption = oneLine(image.caption);
      return f ? inWords(say, say.imageAt(momentAt(f.seconds)), caption) : '';
    };
  const placed = placeImages(section, images, session || {}),
    parts = [`### ${oneLine(section.heading)} [${momentAt(section.seconds)}]`];
  for (const image of placed.start) parts.push(line(image));
  for (const part of placed.parts) {
    parts.push(String(part.text || '').trim());
    for (const image of part.images) parts.push(line(image));
  }
  return parts.filter(Boolean).join('\n\n') + '\n';
}
