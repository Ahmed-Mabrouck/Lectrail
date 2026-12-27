/**
 * @file The usage guide that ships inside Lectrail. `npm run guide` builds `extension/guide.html`
 * from `docs/USAGE-GUIDE.md`, and `extension/guide.<language>.html` from each translation. After the
 * first guide in a language, `npm run locales` makes the interface open it.
 *
 * Pictures stay in the documents: the page leaves them out, since the window itself is beside it.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { markdownHtml } from '../extension/notes/markdown.js';

const root = new URL('../', import.meta.url);
/**
 * What each language's page says around the guide (docs/BRAND.md, "Voice" and "Arabic"). `name` is
 * how the other guides link to it.
 */
export const GUIDES = Object.freeze({
  en: {
    dir: 'ltr',
    name: 'English',
    title: 'Lectrail usage guide',
    tagline: 'Mark the moment. Keep the note.',
    contents: 'Guide contents'
  },
  ar: {
    dir: 'rtl',
    name: 'العربية',
    title: 'دليل استخدام Lectrail',
    tagline: 'حدِّد اللحظة. احتفظ بالملاحظة.',
    contents: 'محتويات الدليل'
  }
});
// A picture on a line of its own.
const PICTURE = /^!\[[^\]]*\]\([^)]*\)\n\n?/gm;
const suffix = language => (language === 'en' ? '' : `.${language}`);
/**
 * Where a language's guide is written.
 *
 * @param {string} language A key of `GUIDES`.
 * @returns {URL} Its Markdown file, which may not exist yet.
 */
export const guideSource = language => new URL(`docs/USAGE-GUIDE${suffix(language)}.md`, root);
/**
 * The page built from it, inside `extension/`.
 *
 * @param {string} language A key of `GUIDES`.
 * @returns {string} Such as `guide.ar.html`.
 */
export const guideFile = language => `guide${suffix(language)}.html`;
// The guide's headings, in order: { level, text }. A # line inside a code block is not one.
const headings = source =>
  [...source.replace(/^\s*```[\s\S]*?^\s*```/gm, '').matchAll(/^(#{1,6})\s+(.+)$/gm)].map(m => ({
    level: m[1].length,
    text: m[2]
  }));
const outline = source => headings(source).map(x => x.level);

/**
 * The page for one language. A section's anchor is its number (`section-3`, and `section-3-1` for a
 * part of it), so a link opens the same place in every language.
 *
 * @param {string} language A key of `GUIDES`.
 * @param {Record<string, string>} sources Every guide's Markdown, by language.
 * @returns {string} The whole HTML page.
 * @throws {Error} When its headings don't match the English guide's in level and order.
 */
export function guidePage(language, sources) {
  const { dir, title, tagline, contents } = GUIDES[language],
    source = sources[language].replace(PICTURE, ''),
    levels = outline(source);
  if (String(levels) !== String(outline(sources.en)))
    throw Error(
      `docs/USAGE-GUIDE${suffix(language)}.md needs the same headings, at the same levels and in the same order, as the English guide.`
    );
  let at = 0,
    section = 0,
    part = 0;
  const body = markdownHtml(source, { mathOutput: 'mathml' }).replace(
    /<h4>(.*?)<\/h4>/g,
    (_, text) => {
      const level = levels[at++];
      if (level === 1) return `<h1>${text}</h1>`;
      if (level === 2) part = 0;
      const id = level === 2 ? `${++section}` : `${section}-${++part}`;
      return `<h2 id="section-${id}">${text}</h2>`;
    }
  );
  if (at !== levels.length) throw Error(`The ${language} guide's headings were not all found.`);
  const titles = headings(source)
    .filter(x => x.level === 2)
    .map(x => x.text);
  const links = titles.map((text, i) => `<a href="#section-${i + 1}">${text}</a>`).join(''),
    others = Object.keys(sources)
      .filter(other => other !== language)
      .map(
        other =>
          `<a class="language" lang="${other}" dir="${GUIDES[other].dir}" hreflang="${other}" href="${guideFile(other)}">${GUIDES[other].name}</a>`
      )
      .join('');
  return `<!doctype html><html lang="${language}"${dir === 'rtl' ? ' dir="rtl"' : ''}><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><link rel="icon" href="assets/mark.svg"><link rel="stylesheet" href="styles/tokens.css"><link rel="stylesheet" href="styles/guide.css"></head><body><header><a href="workbench.html"><img src="assets/mark.svg" width="36" height="36" alt="">Lectrail</a><span>${tagline}</span>${others}</header><nav aria-label="${contents}">${links}</nav><main>${body}</main></body></html>`;
}

if (process.argv[1] === new URL(import.meta.url).pathname) {
  const sources = Object.fromEntries(
    Object.keys(GUIDES)
      .filter(language => existsSync(guideSource(language)))
      .map(language => [language, readFileSync(guideSource(language), 'utf8')])
  );
  for (const language of Object.keys(sources))
    writeFileSync(new URL(`extension/${guideFile(language)}`, root), guidePage(language, sources));
  console.log(`Built the offline usage guide: ${Object.keys(sources).join(', ')}.`);
}
