/**
 * @file The note's `## Code` part: after Key ideas, the final version of each file or snippet the
 * lecture shows, gathered in one place to copy. Pure module: core.js draws it in the vault note and
 * workbench.js in the study window.
 *
 * Built locally from the note's own fenced code blocks, with no AI call and no tokens:
 * - A block's file name comes from a backticked name in the line that leads into it ("In
 *   `Program.cs`:"), a comment on its first line ("# app.py"), or, for a section's only block, a
 *   backticked name in the section's heading. Only names with a known source-file extension count,
 *   so `dict.get` or `collections.Counter` never do.
 * - A later block is a newer version of an earlier one when both name the same file, or when they
 *   share at least two lines (whitespace aside) and at least half the lines of the shorter one, in
 *   the same language (or one names none); never across two different file names. The version shown
 *   is the latest: a snippet rewritten later in the lecture ("the shorter way") shows once, as it
 *   ended. A later fragment that changes part of a file counts as its newer version too: merging
 *   fragments into one file would need the model to write code. In Python and YAML a line at another
 *   depth makes a newer version as well, unless the later copy only lost its indentation.
 * - Program output (a block tagged text, output, log…) is not code to keep, so it is left out.
 * - The part is drawn when the note holds at least `CODE_PART.blocks` code blocks; with one, Key
 *   ideas already shows it.
 *
 * The duplicate rules never fight it: it is drawn when the note is rendered and never stored in the
 * notes, so the merge's identical-block rule (inference.js withoutCopiedCode) never sees it, the
 * next draft's `previous` never carries a second copy for the model to restate, the capture
 * report's duplicate-code measure counts the sections only, and a Gemini Notebook source leaves it
 * out (core.js renderLesson's text mode), since the source carries every block of Key ideas. The
 * one copy is the vault note's. A profile turns it off like Key terms (settings.js noteParts
 * `code`); it is on by default.
 */
import { codeBlocks, lostIndentation, sameCode } from '../ai/inference.js';
import { FENCE_LINE } from './fences.js';

/** `blocks`: how many code blocks a note needs before the part is drawn. */
export const CODE_PART = Object.freeze({ blocks: 2 });

const OUTPUT = new Set(['text', 'txt', 'output', 'plaintext', 'plain', 'log', 'stdout', 'stderr']);
// English only: file name extensions.
const EXTENSIONS = new Set(
  (
    'py pyw ipynb js mjs cjs ts tsx jsx cs csproj sln fs vb java kt kts scala groovy gradle go rs rb ' +
    'php pl lua r jl dart swift m mm c h cc cpp cxx hpp hh ex exs erl hs clj elm vue svelte astro ' +
    'html htm css scss sass less json jsonc yaml yml toml xml xaml ini cfg conf env properties sql ' +
    'graphql proto sh bash zsh fish ps1 bat cmd tf hcl md csv'
  ).split(' ')
);
// Product names written like files.
const NOT_FILES =
  /^(?:node|vue|next|nuxt|express|three|d3|chart|ember|backbone|react|angular|nest|deno|bun|socket)\.js$/i;
const BARE_FILES = new Set([
  'dockerfile',
  'makefile',
  'procfile',
  'gemfile',
  'rakefile',
  'jenkinsfile'
]);
/**
 * Whether a name is a source file's.
 *
 * @param {string} name A name, with or without folders.
 * @returns {boolean} True for a known extension or a known bare name such as Dockerfile.
 */
const isFile = name => {
  const base = name.split('/').at(-1),
    ext = /\.([A-Za-z0-9]+)$/.exec(base)?.[1]?.toLowerCase();
  return (
    BARE_FILES.has(base.toLowerCase()) ||
    (!!ext && EXTENSIONS.has(ext) && /^[\w.-]+$/.test(base) && !NOT_FILES.test(base))
  );
};
/**
 * The one file a text names in backticks.
 *
 * @param {string} text A line or heading.
 * @returns {string} The name, or '' when it names none or several.
 */
function fileIn(text) {
  const names = [
    ...new Set([...String(text || '').matchAll(/`([^`\s]+)`/g)].map(m => m[1]).filter(isFile))
  ];
  return names.length === 1 ? names[0] : '';
}
/**
 * The file a comment on a block's first line names: "# app.py", "// File: Program.cs".
 *
 * @param {string|undefined} line The first line of code.
 * @returns {string} The name, or ''.
 */
function fileInComment(line) {
  const m =
    /^\s*(?:\/\/+|#+|--|;+|\/\*+|<!--|%|')\s*(?:file(?:name)?\s*:\s*)?([\w./-]+)\s*(?:\*\/|-->)?\s*$/i.exec(
      line || ''
    );
  return m && isFile(m[1]) ? m[1] : '';
}
/**
 * A block's lines as they are compared.
 *
 * @param {string} code The code.
 * @returns {string[]} Non-empty lines with whitespace squeezed.
 */
const linesIn = code =>
  code
    .split('\n')
    .map(line => line.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
/**
 * Whether `later` is a newer version of `earlier` by the code they share.
 *
 * @param {{ lang: string, lines: string[] }} earlier The earlier block.
 * @param {{ lang: string, lines: string[] }} later The later one.
 * @returns {number} The lines they share when it is one, else 0.
 */
function overlaps(earlier, later) {
  if (earlier.lang && later.lang && earlier.lang !== later.lang) return 0;
  const a = new Set(earlier.lines),
    shared = new Set(later.lines.filter(line => a.has(line))).size;
  return shared >= 2 && shared >= 0.5 * Math.min(a.size, new Set(later.lines).size) ? shared : 0;
}

/**
 * The note's code, one entry per file or snippet, in the order of its final version.
 *
 * @param {import('../shared/types.js').NoteSection[]} sections The note's (result.sections).
 * @returns {{ name: string, label: string, lang: string, text: string, sectionId: string, seconds:
 *   number, versions: number }[]} `name` is the file or ''; `label` the file, or the heading of the
 *   section its final version is in; `text` the final version's fenced block as the note has it;
 *   `seconds` that section's start.
 */
export function finalCode(sections) {
  const lineages = [];
  let order = 0;
  for (const section of sections || []) {
    const body = String(section.body || ''),
      rows = body.split('\n'),
      blocks = codeBlocks(body);
    for (const block of blocks) {
      if (OUTPUT.has(block.lang) || !block.key) continue;
      const inner = rows.slice(block.from + 1, block.to),
        own = rows.slice(block.from, block.to + 1),
        // The indentation its lines share, so a block inside a list item comes out flush.
        indent = Math.min(
          ...own.filter(line => line.trim()).map(line => /^[ \t]*/.exec(line)[0].length)
        ),
        lead = rows
          .slice(0, block.from)
          .reverse()
          .find(line => line.trim());
      const version = {
        key: block.key,
        lang: block.lang,
        layout: block.layout,
        lines: linesIn(inner.join('\n')),
        text: own
          .map(line => line.slice(Math.min(indent, /^[ \t]*/.exec(line)[0].length)))
          .join('\n'),
        name:
          (lead && !FENCE_LINE.test(lead) ? fileIn(lead) : '') ||
          fileInComment(inner.find(line => line.trim())) ||
          (blocks.length === 1 ? fileIn(section.heading) : ''),
        sectionId: section.id,
        heading: section.heading,
        seconds: section.seconds,
        order: order++
      };
      let home = version.name
        ? lineages.find(l => l.name.toLowerCase() === version.name.toLowerCase())
        : null;
      if (!home) {
        let best = 0;
        for (const lineage of lineages) {
          if (lineage.name && version.name && lineage.name !== version.name) continue;
          const shared = overlaps(lineage.latest, version);
          if (shared > best) {
            best = shared;
            home = lineage;
          }
        }
      }
      if (home && sameCode(home.latest, version)) continue;
      // The same code that can't run as written, beside one that can.
      if (
        home?.latest.key === version.key &&
        lostIndentation(version) &&
        !lostIndentation(home.latest)
      )
        continue;
      if (home) {
        home.latest = version;
        home.versions++;
        home.name ||= version.name;
      } else lineages.push({ name: version.name, latest: version, versions: 1 });
    }
  }
  // In the order the final versions have in the note, so the times shown run forward.
  return lineages
    .sort((a, b) => a.latest.order - b.latest.order)
    .map(({ name, latest, versions }) => ({
      name,
      label: name || latest.heading,
      lang: latest.lang,
      text: latest.text,
      sectionId: latest.sectionId,
      seconds: latest.seconds,
      versions
    }));
}
/**
 * The part as the note draws it.
 *
 * @param {import('../shared/types.js').NoteSection[]} sections The note's sections.
 * @returns {ReturnType<typeof finalCode>} [] when it isn't drawn: fewer than CODE_PART.blocks
 *   blocks of code (outputs aside) in the note.
 */
export function codePart(sections) {
  const count = (sections || [])
    .flatMap(s => codeBlocks(s.body))
    .filter(b => b.key && !OUTPUT.has(b.lang)).length;
  return count >= CODE_PART.blocks ? finalCode(sections) : [];
}
