/**
 * @file Writes to the learner's Obsidian vault through the folder handle they chose: lesson notes
 * with their images and transcripts, each course's `_Course.md`, its Gemini Notebook sources and
 * flashcard decks, and the printable and Markdown course exports. The offscreen document saves; the
 * pages export.
 *
 * Two rules: an edit made in Obsidian is never overwritten (My notes are taken back into the
 * lesson, any other edit gets a conflict copy beside it), and only a file Lectrail wrote and nobody
 * edited is ever removed.
 */

import { lineHtml, markdownHtml } from '../notes/markdown.js';
import { sourceLink, effectiveSettings, courseKey } from './knowledge.js';
import { NO_VAULT, PERMISSION_ERROR } from './vault-connect.js';
import { courseFacts, courseIndex, courseSections, indexOwner } from './course-index.js';
import { buildSectionSources, ownSource, sourceFileName } from '../notebook/notebook-source.js';
import {
  safeName,
  notePlace,
  lectureKey,
  COURSE_FILES,
  renderLesson,
  timestamp,
  consolidateLessons,
  lessonIdentity,
  plainIdentity,
  coverageOf,
  hasNotes,
  noteScreenshots,
  markdownUrl,
  DEFAULTS
} from '../notes/core.js';
import { noteParts } from '../shared/settings.js';
import { NOTE_LANGUAGES, mainLanguage, noteTexts } from '../notes/note-language.js';
import { t, tn } from '../shared/i18n.js';
import { relatedNotes, relativeLink, wikilink } from '../notes/related.js';
import { deckFileName, keepSchedules, ownDeck, sectionCards, srDeck } from '../notes/flashcards.js';

/**
 * Opens a folder of the vault, creating what is missing.
 *
 * @param {FileSystemDirectoryHandle} root The folder to start from.
 * @param {string[]} parts Folder names, one per level.
 * @returns {Promise<FileSystemDirectoryHandle>} The folder.
 * @throws {Error} For a name that is empty, `.`, `..` or holds a slash.
 */
async function directory(root, parts) {
  let handle = root;
  for (const name of parts) {
    if (!name || name === '.' || name === '..' || /[/\\]/.test(name))
      throw Error(t('Invalid output folder.'));
    handle = await handle.getDirectoryHandle(name, { create: true });
  }
  return handle;
}

/**
 * Writes a file, creating its folders. A failed write leaves the file as it was.
 *
 * @param {FileSystemDirectoryHandle} root The vault.
 * @param {string} path The file, from the vault's top.
 * @param {string|Blob} content What it holds.
 * @returns {Promise<void>} Resolves once the file is closed.
 */
async function write(root, path, content) {
  const parts = path.split('/'),
    name = parts.pop(),
    dir = await directory(root, parts);
  const file = await dir.getFileHandle(name, { create: true }),
    stream = await file.createWritable();
  try {
    await stream.write(content);
    await stream.close();
  } catch (error) {
    await stream.abort().catch(() => {});
    throw error;
  }
}

/**
 * Where the vault folder's write permission stands.
 *
 * @param {FileSystemDirectoryHandle} [handle] The vault.
 * @returns {Promise<string>} `granted`, `prompt` or `denied`; `none` when no folder is connected.
 */
export async function permissionState(handle) {
  if (!handle) return 'none';
  try {
    return await handle.queryPermission({ mode: 'readwrite' });
  } catch {
    return 'prompt';
  }
}

/**
 * Whether the chosen folder is an Obsidian vault: Obsidian keeps a vault's settings in a hidden
 * `.obsidian` folder at its top.
 *
 * @param {FileSystemDirectoryHandle} handle The folder.
 * @returns {Promise<boolean|null>} Null when that can't be told: Chrome doesn't let Lectrail look,
 *   or the folder itself is gone.
 */
export async function isObsidianVault(handle) {
  try {
    await handle.getDirectoryHandle('.obsidian');
    return true;
  } catch (error) {
    if (error?.name === 'TypeMismatchError') return false;
    if (error?.name !== 'NotFoundError') return null;
  }
  // A folder that was moved or deleted answers "not found" too, so the folder is read itself.
  try {
    await handle.keys().next();
    return false;
  } catch {
    return null;
  }
}

/**
 * Throws unless Lectrail may write to the vault folder.
 *
 * @param {FileSystemDirectoryHandle} [handle] The vault.
 * @param {boolean} [request=false] Ask Chrome, which needs a click or key press behind it (a user
 *   gesture). The offscreen document that saves notes while recording cannot ask, so it passes
 *   false and the study window shows the "Reconnect vault" banner instead.
 * @returns {Promise<void>} Resolves when writing is allowed.
 * @throws {Error} With `code` `vault-permission`, or `no-vault` when none is chosen.
 */
export async function ensurePermission(handle, request = false) {
  if (!handle) throw Object.assign(Error(NO_VAULT), { code: 'no-vault' });
  const options = { mode: 'readwrite' };
  let permission = await handle.queryPermission(options);
  if (permission !== 'granted' && request) permission = await handle.requestPermission(options);
  if (permission !== 'granted')
    throw Object.assign(Error(PERMISSION_ERROR), { code: 'vault-permission' });
}

/** The note's My notes area, between the markers `renderLesson` writes. */
const PERSONAL = /<!-- lectrail:personal:start -->\n([\s\S]*?)\n<!-- lectrail:personal:end -->/;

/**
 * A note with its My notes area blanked, to compare the rest.
 *
 * @param {string} [value] The note.
 * @returns {string|undefined} The note without that text.
 */
const withoutPersonal = value => value?.replace(PERSONAL, '<!-- personal area -->');

/**
 * The text of a note's My notes area.
 *
 * @param {string} [value] The note.
 * @returns {string} Empty when there is none.
 */
const personalOf = value => value?.match(PERSONAL)?.[1] || '';

/**
 * Edits made in Obsidian to a note's My notes only are taken back into the lesson, unless its own
 * My notes changed meanwhile too.
 *
 * @param {string} content The file in the vault.
 * @param {import('../shared/types.js').Lesson} session The lesson; its `personalNotes` may change.
 * @returns {boolean} Whether they were taken.
 */
function takePersonal(content, session) {
  const saved = session.savedMarkdown;
  if (content === saved || !saved || withoutPersonal(content) !== withoutPersonal(saved))
    return false;
  const external = personalOf(content);
  if ((session.personalNotes || '') !== personalOf(saved) && session.personalNotes !== external)
    return false;
  session.personalNotes = external;
  return true;
}

/**
 * Whether writing `markdown` over `content` would lose an edit made in Obsidian: one outside My
 * notes, or one to My notes while the lesson's own changed too. Then a conflict copy is written. A
 * file that is exactly the note with its headings and notices in another Note language holds
 * nothing to lose either. A lesson restored from a backup has no `savedMarkdown` to compare with,
 * and its note may be in another Note language than the setting now.
 *
 * @param {string} content The file in the vault.
 * @param {string} markdown The note about to be written.
 * @param {import('../shared/types.js').Lesson} session The lesson.
 * @param {(code: string) => string} inLanguage The note in another Note language.
 * @returns {boolean} True when an edit would be lost.
 */
function conflicted(content, markdown, session, inLanguage) {
  const saved = session.savedMarkdown;
  if (content === markdown || content === saved) return false;
  if (NOTE_LANGUAGES.some(code => content === inLanguage(code))) return false;
  return (
    withoutPersonal(content) !== withoutPersonal(saved) ||
    (session.personalNotes || '') !== personalOf(content)
  );
}

/**
 * The file at `path`, or null when it, or a folder of it, isn't there. Never creates a folder.
 *
 * @param {FileSystemDirectoryHandle} root The vault.
 * @param {string} [path] The file, from the vault's top.
 * @returns {Promise<File|null>} The file.
 */
export async function vaultFile(root, path) {
  const parts = String(path || '').split('/'),
    name = parts.pop();
  if (!name || parts.some(part => !part || part === '.' || part === '..')) return null;
  try {
    let dir = root;
    for (const part of parts) dir = await dir.getDirectoryHandle(part);
    return await (await dir.getFileHandle(name)).getFile();
  } catch (error) {
    if (error.name === 'NotFoundError' || error.name === 'TypeMismatchError') return null;
    throw error;
  }
}

/**
 * A file's text, or null when there is none. Never creates a folder.
 *
 * @param {FileSystemDirectoryHandle} root The vault.
 * @param {string} path The file, from the vault's top.
 * @returns {Promise<string|null>} The text.
 */
const read = async (root, path) => (await (await vaultFile(root, path))?.text()) ?? null;

/**
 * Whether a file is in the vault. Never creates a folder.
 *
 * @param {FileSystemDirectoryHandle} handle The vault.
 * @param {string} path The file, from the vault's top.
 * @returns {Promise<boolean>} True when it is there.
 */
export const vaultFileExists = async (handle, path) => (await read(handle, path)) !== null;

/**
 * Deletes a file if it is there. Never creates a folder.
 *
 * @param {FileSystemDirectoryHandle} root The vault.
 * @param {string} path The file, from the vault's top.
 * @returns {Promise<void>} Resolves once it is gone.
 */
async function remove(root, path) {
  const parts = path.split('/'),
    name = parts.pop();
  try {
    let dir = root;
    for (const part of parts) dir = await dir.getDirectoryHandle(part);
    await dir.removeEntry(name);
  } catch (error) {
    if (error.name !== 'NotFoundError') throw error;
  }
}

/**
 * The lesson's id in a note's frontmatter.
 *
 * @param {string} text A note.
 * @returns {string|null} Null for a file Lectrail didn't write.
 */
function sessionIdOf(text) {
  const line = /^session_id: (".*")$/m.exec(String(text).split('\n---\n')[0])?.[1];
  try {
    return line ? JSON.parse(line) : null;
  } catch {
    return null;
  }
}

/**
 * The file a lesson's last save wrote (its note, or a conflict copy beside it), from the vault's
 * top. A lesson with no `savedPath` has its note in the other layout, `<course>/Lessons/<note>.md`.
 *
 * @param {import('../shared/types.js').Lesson} [s] The lesson.
 * @returns {string} The path, or empty when it was never saved.
 */
export function savedFile(s) {
  if (!s?.savedNoteName) return '';
  if (s.savedPath)
    return `${s.savedPath.slice(0, s.savedPath.lastIndexOf('/'))}/${s.savedNoteName}`;
  return `${s.savedRoot}/Lessons/${s.savedNoteName}`;
}

/**
 * The lesson's own note where it was last saved, never its conflict copy.
 *
 * @param {import('../shared/types.js').Lesson} s The lesson.
 * @returns {string} The path, or empty.
 */
const savedNote = s =>
  s.savedPath || (s.savedNoteName ? savedFile(s).replace(/--conflict-\d+\.md$/, '.md') : '');

/**
 * The note's path in the vault: the patterns' result (core.js `notePlace`), with " (2)", " (3)" and
 * so on when another lecture has that name. A lecture keeps the name it was saved under for as long
 * as the patterns give the same result, so saving it again never makes a copy. Another lecture has
 * a name when it was saved under it in this vault (`courseSessions`), or when a file there is
 * another lecture's note (its `session_id`) or isn't Lectrail's. The course index's name is taken.
 *
 * @param {FileSystemDirectoryHandle} handle The vault.
 * @param {{ course: string, folder: string, name: string }} place Where the patterns put the note.
 * @param {import('../shared/types.js').Lesson} session The lesson.
 * @param {import('../shared/types.js').Lesson[]} courseSessions The course's lessons.
 * @param {string} vaultId The connected vault.
 * @returns {Promise<string>} The path.
 * @throws {Error} After 999 names that are taken.
 */
async function notePath(handle, place, session, courseSessions, vaultId) {
  const wanted = `${place.folder}/${place.name}`;
  if (session.savedPath && session.savedVaultId === vaultId && session.savedPlace === wanted)
    return session.savedPath;
  const key = lectureKey(session),
    mine = new Set([
      session.id,
      ...courseSessions.filter(s => lectureKey(s) === key).map(s => s.id)
    ]),
    taken = new Set(
      courseSessions
        .filter(s => !mine.has(s.id) && s.savedVaultId === vaultId && s.savedPath)
        .map(s => s.savedPath.toLowerCase())
    );
  taken.add(`${place.course}/${COURSE_FILES.index}`.toLowerCase());
  for (let n = 1; n < 1000; n++) {
    const path = `${wanted}${n > 1 ? ` (${n})` : ''}.md`;
    if (taken.has(path.toLowerCase())) continue;
    const text = await read(handle, path);
    if (text === null || mine.has(sessionIdOf(text))) return path;
  }
  throw Error(
    t('Too many notes in this course have the same name. Change the note pattern in Preferences.')
  );
}

/**
 * The course's folder in the vault: the course folder pattern's result (core.js `notePlace`), with
 * " (2)", " (3)" and so on when another course holds it, so two courses with the same title and
 * category never share a folder or one `_Course.md`. A folder belongs to the course its
 * `_Course.md` names by `course_id`; one whose `_Course.md` names none belongs to the course whose
 * lectures were saved there. A course keeps the folder its lectures were saved in for as long as
 * the pattern gives the same result.
 *
 * @param {FileSystemDirectoryHandle} handle The vault.
 * @param {string} wanted The pattern's result.
 * @param {import('../shared/types.js').Lesson} session The lesson being saved.
 * @param {import('../shared/types.js').Lesson[]} courseSessions The course's lessons.
 * @param {string} vaultId The connected vault.
 * @returns {Promise<string>} The folder.
 * @throws {Error} After 999 folders that are taken.
 */
async function courseFolder(handle, wanted, session, courseSessions, vaultId) {
  const id = courseKey(session),
    mine = new Set(
      [session, ...courseSessions]
        .filter(s => s.savedVaultId === vaultId && s.savedRoot && courseKey(s) === id)
        .map(s => s.savedRoot)
    ),
    numbered = root =>
      root === wanted ||
      (root.startsWith(`${wanted} (`) && /^ \(\d+\)$/.test(root.slice(wanted.length)));
  const candidates = [
    ...[...mine].filter(numbered),
    ...Array.from({ length: 999 }, (_x, i) => (i ? `${wanted} (${i + 1})` : wanted))
  ];
  for (const root of candidates) {
    const owner = indexOwner(await read(handle, `${root}/${COURSE_FILES.index}`));
    if (owner === undefined || owner === id || (owner === null && mine.has(root))) return root;
  }
  throw Error(
    t(
      'Too many courses in this category have the same name. Change the course folder pattern in Preferences.'
    )
  );
}

/**
 * A path for a Markdown link: spaces and brackets are encoded, parentheses too, so a name never
 * ends the link early. Obsidian reads it back with `decodeURI`, which leaves an encoded comma, `&`,
 * `+` or `=` as it is, so those stay as they are written.
 *
 * @param {string} path The path.
 * @returns {string} The encoded path, or empty when it holds a `#`: Obsidian ends the path there.
 */
const linkPath = path =>
  path.includes('#') ? '' : encodeURI(path).replace(/[()]/g, c => (c === '(' ? '%28' : '%29'));

/**
 * Rewrites a section's Gemini Notebook sources in the course's `_notebook` folder (no AI, no
 * tokens), and removes a later part the section no longer needs, only when it is a part Lectrail
 * wrote for this section (notebook-source.js `ownSource`).
 *
 * @param {FileSystemDirectoryHandle} handle The vault.
 * @param {string} root The course's folder.
 * @param {object} section One section from `courseSections`.
 * @param {object} facts From `courseFacts`.
 * @param {(lecture: object) => object} settingsFor A lecture's settings.
 * @returns {Promise<object[]>} The sources written.
 */
async function writeSources(handle, root, section, facts, settingsFor) {
  const folder = `${root}/${COURSE_FILES.notebook}`,
    sectionFacts = { ...facts, section },
    sources = buildSectionSources(
      section.entries.filter(e => e.lecture).map(e => e.lecture),
      sectionFacts,
      { settingsFor }
    );
  for (const source of sources)
    await write(handle, `${folder}/${source.fileName}`, source.markdown);
  for (let part = sources.length + 1; part <= 100; part++) {
    const path = `${folder}/${sourceFileName(section, part)}`,
      text = await read(handle, path);
    if (text === null) break;
    if (ownSource(text, facts, section)) await remove(handle, path);
  }
  return sources;
}

/**
 * Rewrites a section's Obsidian Spaced Repetition deck, `_flashcards/<NN Section>.md`, from the Key
 * terms and Review questions of the section's lectures (no AI, no tokens). The plugin keeps each
 * card's schedule in a comment after it, so the old deck's comments are carried over to the cards
 * that are still there. A file Lectrail didn't write (it lacks the deck mark) is never overwritten,
 * and a section with no cards writes nothing.
 *
 * @param {FileSystemDirectoryHandle} handle The vault.
 * @param {string} root The course's folder.
 * @param {object} section One section from `courseSections`.
 * @param {object} facts From `courseFacts`.
 * @param {(lecture: object) => object} settingsFor A lecture's settings.
 * @returns {Promise<string>} The deck's path, or empty when nothing was written.
 */
async function writeDeck(handle, root, section, facts, settingsFor) {
  const groups = sectionCards(section, settingsFor);
  if (!groups.length) return '';
  const path = `${root}/${COURSE_FILES.flashcards}/${deckFileName(section)}`,
    before = await read(handle, path);
  if (before !== null && !ownDeck(before)) return '';
  const links = new Map(
    groups.map(({ lecture }) => {
      const note = savedFile(lecture).replace(/\.md$/i, '');
      return [
        lecture.id,
        wikilink({
          path: note,
          title: oneLine(lecture.lesson),
          // The plugin shows a card away from its deck, where the whole path is the surer link.
          ...(note.includes('#') && { link: relativeLink(path, note) })
        })
      ];
    })
  );
  await write(
    handle,
    path,
    srDeck({
      facts,
      section,
      groups,
      link: lecture => links.get(lecture.id),
      schedules: before === null ? undefined : keepSchedules(before),
      language: mainLanguage(groups.map(({ lecture }) => settingsFor(lecture)?.language))
    })
  );
  return path;
}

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
 * A transcript is named after its note, the section folder included, since lectures in different
 * sections often share a name ("01 Introduction"): "04 Middleware - 01 Introduction".
 *
 * @param {string} notePath The note's path.
 * @param {string} course The course's folder.
 * @returns {string} The file name, without `.vtt`.
 */
const transcriptName = (notePath, course) =>
  safeName(
    notePath
      .slice(course.length + 1, -'.md'.length)
      .split('/')
      .join(' - '),
    'Transcript',
    200
  );

/**
 * A note's image as the vault has it.
 *
 * @param {FileSystemDirectoryHandle} handle The vault.
 * @param {string} file Where the image belongs now.
 * @param {string} id The frame's id.
 * @param {import('../shared/types.js').Lesson} session The lesson.
 * @param {string} vaultId The connected vault.
 * @returns {Promise<string|File|null>} `file` when it is already in place, its contents when it is
 *   still in the folder the note was saved to before, or null.
 */
async function savedImage(handle, file, id, session, vaultId) {
  if (await vaultFile(handle, file)) return file;
  return session.savedVaultId === vaultId && session.savedRoot
    ? vaultFile(handle, `${session.savedRoot}/${COURSE_FILES.attachments}/${id}.jpg`)
    : null;
}

/**
 * What a save says about the images it could not find, said after the line that it saved.
 *
 * @param {number} count Images not found.
 * @returns {string} The sentence, or empty.
 */
export const lostImagesLine = count =>
  count
    ? tn(
        count,
        {
          one: '{n} image is not in this browser or this vault, so the note has only its time and description.',
          other:
            '{n} images are not in this browser or this vault, so the note has only their times and descriptions.'
        },
        { n: count }
      )
    : '';

/**
 * The same for the printable document, which holds the images this browser has.
 *
 * @param {import('../shared/types.js').Lesson[]} sessions The lessons in the document.
 * @returns {string} The sentence, or empty.
 */
export const unprintedImagesLine = sessions => {
  const count = sessions
    .flatMap(s => noteScreenshots(s).map(x => s.frames.find(f => f.id === x.id)))
    .filter(f => !f?.blob).length;
  return count
    ? tn(
        count,
        {
          one: '{n} image is not in this browser, so the document has only its time and description.',
          other:
            '{n} images are not in this browser, so the document has only their times and descriptions.'
        },
        { n: count }
      )
    : '';
};

/**
 * Writes a lesson's note in the vault's layout, with its images and transcript in the course's
 * `_attachments` folder, the course's `_Course.md` and its section's Gemini Notebook source in
 * `_notebook`. A note saved before in another place (another layout, or before its title, numbers
 * or a pattern changed) is left where it is unless it is exactly what Lectrail last wrote there; My
 * notes edited there in Obsidian are taken back.
 *
 * @param {FileSystemDirectoryHandle} handle The vault.
 * @param {import('../shared/types.js').Settings} settings The lesson's settings.
 * @param {import('../shared/types.js').Lesson} session The lesson. Where it was saved, what was
 *   written and which images are lost are recorded on it.
 * @param {import('../shared/types.js').Lesson[]} courseSessions The course's lessons.
 * @param {string} vaultId The connected vault.
 * @param {object} [course] What is known of the course: `structure` and `outline` (db.js
 *   `courseOutline`) for `_Course.md`'s outline; `settingsFor(lecture)` for the settings each other
 *   lecture's note is rendered with (by default this lecture's); `notebook`, each section's Gemini
 *   Notebook state for `_Course.md` (course-index.js `notebookState`), which the upload ledger
 *   fills; and `library`, the session index (db.js `sessions`), for related notes in other courses.
 * @returns {Promise<string>} The path written.
 * @throws {Error} When writing isn't allowed or fails.
 */
export async function saveToVault(handle, settings, session, courseSessions, vaultId, course = {}) {
  await ensurePermission(handle);
  const wanted = notePlace(session, settings),
    root = await courseFolder(handle, wanted.course, session, courseSessions, vaultId),
    place = { ...wanted, course: root, folder: root + wanted.folder.slice(wanted.course.length) },
    path = await notePath(handle, place, session, courseSessions, vaultId),
    folder = path.slice(0, path.lastIndexOf('/')),
    base = path.slice(folder.length + 1, -'.md'.length),
    attachments = `${place.course}/${COURSE_FILES.attachments}`;
  // Every image the note shows: the AI's choices and the learner's screenshots and snips, by their
  // unique file names, which the note embeds. One that is neither in this browser nor in this vault
  // never stops the save: the note keeps its time and caption (core.js renderLesson), and shows it
  // again once a later save finds it.
  const lost = [];
  for (const selected of noteScreenshots(session)) {
    const frame = session.frames.find(f => f.id === selected.id),
      file = `${attachments}/${selected.id}.jpg`;
    // An image removed from this browser once it was in the vault (storage-care.js): the vault's
    // copy stays, or comes along when the course's folder changed.
    const kept = frame?.blob ? null : await savedImage(handle, file, selected.id, session, vaultId);
    if (!frame?.blob && !kept) lost.push(selected.id);
    else if (frame?.blob || kept !== file) await write(handle, file, frame?.blob || kept);
  }
  session.lostImages = lost;
  // Related notes of the course and the library saved in this vault (related.js), each linked only
  // when its file is still there.
  const related = [];
  for (const note of relatedNotes(session, {
    course: courseSessions,
    library: course.library || [],
    saved: s => (s.savedVaultId === vaultId ? savedNote(s).replace(/\.md$/i, '') : '')
  }))
    if ((await read(handle, `${note.path}.md`)) !== null)
      related.push({ ...note, link: relativeLink(path, note.path) });
  session.relatedNotes = related;
  let markdown = renderLesson(session, settings);
  const content = await read(handle, path),
    before = savedNote(session),
    moved = content === null && session.savedVaultId === vaultId && before && before !== path;
  // Edits confined to My notes come back into the lesson; other external edits are kept by
  // writing a conflict copy instead of overwriting them.
  const external = moved ? await read(handle, before) : content;
  if (external !== null && takePersonal(external, session))
    markdown = renderLesson(session, settings);
  let noteName = `${base}.md`;
  if (
    content !== null &&
    conflicted(content, markdown, session, language =>
      renderLesson(session, { ...settings, language })
    )
  ) {
    // One conflict copy, however many saves follow: the last save's copy is written again while it
    // is exactly what Lectrail wrote there. An edited copy stays as it is, and a new one begins.
    const copy = session.savedVaultId === vaultId ? savedFile(session) : '',
      again =
        /--conflict-\d+\.md$/.test(copy) &&
        copy.slice(0, copy.lastIndexOf('/')) === folder &&
        (await read(handle, copy)) === session.savedMarkdown;
    noteName = again ? session.savedNoteName : `${base}--conflict-${Date.now()}.md`;
  }
  await write(handle, `${folder}/${noteName}`, markdown);
  // A note that moved in the layout (its subject, title or numbers changed) leaves no copy behind
  // when the learner didn't edit it: the old file is removed only when it is exactly what Lectrail
  // last wrote there, with the lecture's old transcript and, when the course folder changed too,
  // its old screenshot copies. An edited copy stays, and so does everything beside it. A note in
  // the layout without `savedPath` is never touched.
  if (moved && session.savedPath && external !== null && external === session.savedMarkdown) {
    const oldRoot = session.savedRoot,
      oldAttachments = `${oldRoot}/${COURSE_FILES.attachments}`;
    await remove(handle, before);
    await remove(handle, `${oldAttachments}/${transcriptName(before, oldRoot)}.vtt`);
    if (oldRoot !== place.course)
      for (const selected of noteScreenshots(session))
        await remove(handle, `${oldAttachments}/${selected.id}.jpg`);
  }
  session.savedMarkdown = markdown;
  session.savedNoteName = noteName;
  session.savedRoot = place.course;
  session.savedPath = path;
  session.savedPlace = `${place.folder}/${place.name}`;
  session.savedVaultId = vaultId;
  if (settings.saveTranscripts !== false)
    await write(handle, `${attachments}/${transcriptName(path, place.course)}.vtt`, vtt(session));
  const settingsFor = course.settingsFor || (() => settings),
    { sections, facts } = await writeIndex(
      handle,
      root,
      session,
      courseSessions,
      vaultId,
      course,
      settingsFor
    );
  const key = lectureKey(session),
    home = sections.find(x => x.entries.some(e => e.lecture && lectureKey(e.lecture) === key));
  if (home) await writeSources(handle, root, home, facts, settingsFor);
  if (home && settings.flashcardDecks === true)
    await writeDeck(handle, root, home, facts, settingsFor);
  return `${folder}/${noteName}`;
}

/**
 * The course's lectures saved in this folder of this vault, `session` among them: `_Course.md`
 * links them, and the sections' sources are built from them.
 *
 * @param {string} root The course's folder.
 * @param {import('../shared/types.js').Lesson} session The lesson being saved.
 * @param {import('../shared/types.js').Lesson[]} courseSessions The course's lessons.
 * @param {string} vaultId The connected vault.
 * @returns {import('../shared/types.js').Lesson[]} The lectures.
 */
const savedIn = (root, session, courseSessions, vaultId) => [
  ...courseSessions.filter(
    s =>
      s.id !== session.id &&
      hasNotes(s) &&
      s.savedPath &&
      s.savedRoot === root &&
      s.savedVaultId === vaultId &&
      s.platform === session.platform &&
      s.courseId === session.courseId
  ),
  session
];

/**
 * Writes a course's `_Course.md`.
 *
 * @param {FileSystemDirectoryHandle} handle The vault.
 * @param {string} root The course's folder.
 * @param {import('../shared/types.js').Lesson} session The lecture the header is named from.
 * @param {import('../shared/types.js').Lesson[]} courseSessions The course's lessons.
 * @param {string} vaultId The connected vault.
 * @param {object} course As `saveToVault` takes it.
 * @param {(lecture: object) => object} settingsFor A lecture's settings.
 * @returns {Promise<{ sections: object[], facts: object }>} What the index was built from.
 */
async function writeIndex(handle, root, session, courseSessions, vaultId, course, settingsFor) {
  const sections = courseSections(savedIn(root, session, courseSessions, vaultId), course),
    facts = courseFacts(session);
  await write(
    handle,
    `${root}/${COURSE_FILES.index}`,
    courseIndex(sections, facts, {
      link: s => linkPath(savedFile(s).slice(root.length + 1)),
      settingsFor,
      notebook: course.notebook
    })
  );
  return { sections, facts };
}

/**
 * Rewrites a course's `_Course.md` alone, in the folder its latest saved lecture is in, when its
 * Gemini Notebook upload states change (upload-runner.js, through engine.js).
 *
 * @param {FileSystemDirectoryHandle} [handle] The vault.
 * @param {import('../shared/types.js').Lesson[]} courseSessions The course's lessons.
 * @param {string} vaultId The connected vault.
 * @param {object} [course] As `saveToVault` takes it, with `notebook` the ledger's states.
 * @returns {Promise<string>} The index's path, or empty when no lecture of the course was saved in
 *   this vault.
 */
export async function writeCourseIndex(handle, courseSessions, vaultId, course = {}) {
  const latest = courseSessions
    .filter(s => hasNotes(s) && s.savedPath && s.savedRoot && s.savedVaultId === vaultId)
    .reduce((a, b) => (!a || String(b.updated) > String(a.updated) ? b : a), null);
  if (!handle || !latest) return '';
  await ensurePermission(handle);
  await writeIndex(
    handle,
    latest.savedRoot,
    latest,
    courseSessions,
    vaultId,
    course,
    course.settingsFor || (() => DEFAULTS)
  );
  return `${latest.savedRoot}/${COURSE_FILES.index}`;
}

/**
 * A lesson's captions as a WebVTT file.
 *
 * @param {import('../shared/types.js').Lesson} s The lesson.
 * @returns {string} The file's content.
 */
function vtt(s) {
  const time = seconds => {
    const n = Math.max(0, Math.round(seconds * 1000));
    return `${String(Math.floor(n / 3600000)).padStart(2, '0')}:${String(Math.floor(n / 60000) % 60).padStart(2, '0')}:${String(Math.floor(n / 1000) % 60).padStart(2, '0')}.${String(n % 1000).padStart(3, '0')}`;
  };
  return (
    'WEBVTT\n\n' + s.cues.map(c => `${time(c.start)} --> ${time(c.end)}\n${c.text}\n`).join('\n')
  );
}

/**
 * What an export of a course covers, compared with an outline when there is one.
 *
 * @param {import('../shared/types.js').Lesson[]} sessions The course's lessons.
 * @param {object[]} [outline] The outline's items.
 * @returns {{ lessons: number, missing: object[], coverage: object[], completeness: string }} The
 *   report; `completeness` is in the interface's language.
 */
export function courseReport(sessions, outline = []) {
  const items = consolidateLessons(sessions),
    captured = new Set(items.map(s => plainIdentity(s.identity) || lessonIdentity(s.url)));
  const missing = outline.filter(item => {
    try {
      return !captured.has(lessonIdentity(item.url));
    } catch {
      return true;
    }
  });
  return {
    lessons: items.length,
    missing: missing.map(x => ({ title: x.title, url: x.url, order: x.order })),
    coverage: items.map(s => ({ lesson: s.lesson, ...coverageOf(s) })),
    completeness: outline.length
      ? t('Compared with supplied outline; evidence coverage is still partial.')
      : t('No verified course outline. Full-course completeness cannot be assessed.')
  };
}

/**
 * The exports' own words are in the Note language (note-language.js): each lesson's in its own, the
 * document's in the one most of its lessons have.
 *
 * @param {import('../shared/types.js').Lesson[]} sessions The lessons.
 * @param {import('../shared/types.js').Settings} settings The preferences.
 * @param {object} profiles The `profiles` record.
 * @returns {string} The document's language code.
 */
const exportLanguage = (sessions, settings, profiles) =>
  mainLanguage(sessions.map(s => effectiveSettings(settings, s, profiles).language));

/**
 * The export's completeness line, which says what the report's does (that one is in the interface's
 * language).
 *
 * @param {object} say The words of the document's language.
 * @param {object[]} outline The outline's items.
 * @returns {string} The line.
 */
const completenessIn = (say, outline) =>
  outline.length ? say.export.compared : say.export.unverified;

/**
 * A course as one Markdown file, for upload elsewhere: images are left out and described in words.
 *
 * @param {import('../shared/types.js').Lesson[]} sessions The course's lessons.
 * @param {string} course The course's title.
 * @param {object[]} [outline] The outline's items.
 * @param {import('../shared/types.js').Settings} [settings] The preferences.
 * @param {object} [profiles] The `profiles` record: each lesson's own subject or course profile
 *   decides which note parts it shows.
 * @returns {string} Markdown.
 */
export function courseMarkdown(sessions, course, outline = [], settings = DEFAULTS, profiles = {}) {
  sessions = consolidateLessons(sessions);
  const report = courseReport(sessions, outline),
    main = noteTexts(exportLanguage(sessions, settings, profiles));
  let md = `# ${course}\n\n${main.export.intro}\n\n`;
  md += `${completenessIn(main, outline)}\n\n`;
  if (report.missing.length)
    md += `## ${main.export.missing}\n\n${report.missing.map(x => `- ${x.order || ''} ${x.title} — ${markdownUrl(x.url)}`).join('\n')}\n\n`;
  for (const s of sessions) {
    const own = effectiveSettings(settings, s, profiles),
      say = noteTexts(own.language),
      words = say.export;
    md += `# ${words.lesson(s.order)}${say.colon} ${s.lesson}\n\n${words.source}${say.colon} ${markdownUrl(s.url)}\n\n${words.session}${say.colon} ${s.id}\n\n`;
    // Local attachment links will not resolve when uploaded alone; retain text descriptions.
    const withoutFrames = { ...s, result: s.result ? { ...s.result, screenshots: [] } : null };
    md +=
      renderLesson(withoutFrames, own, {
        images: false,
        // Every block is in Key ideas already: Gemini Notebook needs no second copy.
        code: false
      }).replace(/^---[\s\S]*?---\n\n/, '') + '\n';
    for (const selected of s.result?.screenshots || []) {
      const f = s.frames.find(f => f.id === selected.id);
      md += `${words.visual} [${timestamp(f.seconds)}](${markdownUrl(sourceLink(s, f.seconds))})${say.colon} ${selected.caption}\n\n`;
    }
    md += `## ${words.captions}\n\n${s.cues.map(c => `[${timestamp(c.start)}] (${c.id || 'legacy'}) ${c.text}`).join('\n\n')}\n\n`;
    if (s.events?.length) md += `## ${words.gaps}\n\n${s.events.map(x => '- ' + x).join('\n')}\n\n`;
  }
  return md;
}

/**
 * Makes a value safe inside HTML text and attributes.
 *
 * @param {*} x Any value.
 * @returns {string} The escaped text.
 */
const htmlEscape = x =>
  String(x).replace(
    /[&<>"']/g,
    c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]
  );

/**
 * An image as a data URL, so the document holds it.
 *
 * @param {Blob} blob The image.
 * @returns {Promise<string>} The URL.
 */
async function dataUrl(blob) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result);
    r.onerror = () => reject(r.error);
    r.readAsDataURL(blob);
  });
}

/**
 * The light Keyframe tokens for the standalone export, read from extension/styles/tokens.css so the
 * export never repeats a color. The first :root block is the light theme; a printed document stays
 * light. Outside the extension (Node tests) the file cannot be fetched and the export falls back to
 * the browser's default colors.
 *
 * @returns {Promise<string>} The CSS rule, or empty.
 */
async function lightTokens() {
  try {
    const response = await fetch(new URL('../styles/tokens.css', import.meta.url));
    if (response.ok) return (await response.text()).match(/:root\s*\{[^}]*\}/)?.[0] ?? '';
  } catch {
    // No tokens file here.
  }
  return '';
}

/**
 * What the printable export adds when it holds a right-to-left language: section marks on the
 * reading side, each line in its own direction, and code always left to right (docs/BRAND.md).
 */
// English only: a style sheet.
const RTL_STYLE =
  'h1{line-height:1.6}section h2{border-left:0;padding-left:0;border-inline-start:3px solid var(--ink);padding-inline-start:14px}h1,h2,h4,p,li,th,td,pre,figcaption{unicode-bidi:plaintext;text-align:start}code,.code-block{direction:ltr;unicode-bidi:isolate}.code-block{text-align:left}';

/**
 * A course as one standalone, printable HTML document, with its images inside.
 *
 * @param {import('../shared/types.js').Lesson[]} sessions The course's lessons.
 * @param {string} course The course's title.
 * @param {object[]} [outline] The outline's items.
 * @param {import('../shared/types.js').Settings} [settings] The preferences.
 * @param {object} [profiles] The `profiles` record.
 * @returns {Promise<string>} HTML.
 */
export async function courseHtml(
  sessions,
  course,
  outline = [],
  settings = DEFAULTS,
  profiles = {}
) {
  sessions = consolidateLessons(sessions);
  const tokens = await lightTokens(),
    main = noteTexts(exportLanguage(sessions, settings, profiles)),
    rtl = sessions.some(
      s => noteTexts(effectiveSettings(settings, s, profiles).language).dir === 'rtl'
    );
  const report = courseReport(sessions, outline);
  // English only: markup and its style sheet; the words come from note-language.js.
  let html = `<!doctype html><html lang="${main.code}"${main.dir === 'rtl' ? ' dir="rtl"' : ''}><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${htmlEscape(course)} — Lectrail</title><style>${tokens}:root{color-scheme:light}body{font:16px/1.7 var(--sans);max-width:900px;margin:40px auto;padding:24px;color:var(--ink);background:var(--surface)}header{display:flex;align-items:center;gap:18px;border-bottom:2px solid var(--ink);padding-bottom:16px;margin-bottom:32px}header strong{font:600 27px var(--sans);letter-spacing:-.5px}header span{font-size:12px;color:var(--muted)}h1{font:600 32px/1.25 var(--sans)}h2{font-size:21px}img{max-width:100%}pre{white-space:pre-wrap;overflow-wrap:anywhere;font:inherit}section{break-before:page}section h2{border-left:3px solid var(--ink);padding-left:14px}figure{break-inside:avoid;border:1px solid var(--line);padding:14px;margin:24px 0;border-radius:6px}figcaption,small{font-size:12px;color:var(--muted)}table{border-collapse:collapse;width:100%}th,td{padding:8px;border:1px solid var(--line);text-align:start}.code-block{font:13px/1.6 var(--mono);background:var(--surface2);padding:16px}math[display=block]{margin:20px 0}a{color:var(--link);text-underline-offset:3px}h2>a:first-child,figcaption a{font:600 .8em var(--mono);color:var(--tsText);background:var(--tsBg);border-radius:3px;padding:1px 5px;text-decoration:none;-webkit-print-color-adjust:exact;print-color-adjust:exact}@media print{body{margin:0;max-width:none}}${rtl ? RTL_STYLE : ''}</style><header><strong>Lectrail</strong><span>${main.export.tagline}</span></header><h1>${htmlEscape(course)}</h1><p>${main.export.partial}</p>`;
  html += `<p>${htmlEscape(completenessIn(main, outline))}</p><h2>${main.export.missing}</h2><pre>${htmlEscape(report.missing.map(x => `${x.order || ''} ${x.title}${main.colon} ${x.url}`).join('\n') || main.export.noneMissing)}</pre>`;
  for (const s of sessions) {
    const own = effectiveSettings(settings, s, profiles),
      say = noteTexts(own.language),
      { headings } = say,
      // A lesson in another language than the document's names it, with its direction.
      language = say === main ? '' : ` lang="${say.code}" dir="${say.dir}"`;
    const result = s.result || {
      summary: say.noNotes,
      sections: [],
      screenshots: [],
      questions: [],
      uncertainties: []
    };
    const parts = noteParts(own);
    html += `<section${language}><h1>${say.export.lesson(s.order)}${say.colon} ${htmlEscape(s.lesson)}</h1><p><a href="${htmlEscape(s.url)}">${say.export.open}</a></p>${markdownHtml(result.summary, { mathOutput: 'mathml' })}`;
    const imageHtml = async selected => {
      const f = s.frames.find(f => f.id === selected.id);
      // An image this browser no longer has leaves its caption, which says what it showed.
      const picture = f.blob
        ? `<img src="${await dataUrl(f.blob)}" alt="${htmlEscape(selected.caption)}">`
        : '';
      return `<figure>${picture}<figcaption>${lineHtml(selected.caption, 'mathml')} — <a href="${htmlEscape(sourceLink(s, f.seconds))}">${timestamp(f.seconds)}</a></figcaption></figure>`;
    };
    // The AI's images and the learner's screenshots and snips (core.js noteScreenshots).
    const shown = noteScreenshots(s, result, say.code);
    for (const section of result.sections) {
      html += `<h2><a href="${htmlEscape(sourceLink(s, section.seconds))}">${timestamp(section.seconds)}</a> ${lineHtml(section.heading, 'mathml')}</h2>${markdownHtml(section.body, { mathOutput: 'mathml' })}`;
      if (s.userEditedSectionIds?.includes(section.id))
        html += `<p><small>${say.edited}</small></p>`;
      for (const selected of shown.filter(f => f.sectionId && f.sectionId === section.id))
        html += await imageHtml(selected);
    }
    for (const selected of shown.filter(f => !f.sectionId)) html += await imageHtml(selected);
    // The note's order (core.js renderLesson): key terms, questions, doubts, then My notes.
    if (parts.terms && result.terms?.length)
      html += `<h2>${headings.terms}</h2><ul>${result.terms.map(x => `<li><strong>${lineHtml(x.term, 'mathml')}${say.colon}</strong> ${lineHtml(x.definition, 'mathml')}</li>`).join('')}</ul>`;
    if (parts.questions)
      html += `<h2>${headings.questions}</h2><pre>${result.questions.map(x => lineHtml(x, 'mathml')).join('\n')}</pre>`;
    if (parts.doubts)
      html += `<h2>${headings.doubts}</h2><pre>${result.uncertainties.map(x => lineHtml(x, 'mathml')).join('\n')}</pre>`;
    if (s.personalNotes)
      html += `<h2>${headings.own}</h2>${markdownHtml(s.personalNotes, { mathOutput: 'mathml' })}`;
    if (s.events?.length)
      html += `<h2>${say.export.gaps}</h2><pre>${htmlEscape(s.events.join('\n'))}</pre>`;
    html += `<h2>${say.export.captions}</h2><pre>${htmlEscape(s.cues.map(c => `[${timestamp(c.start)}] ${c.text}`).join('\n\n'))}</pre></section>`;
  }
  return html + '</html>';
}
