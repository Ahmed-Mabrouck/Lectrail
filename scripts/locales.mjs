/**
 * @file The interface's translations (`extension/shared/i18n.js`, and docs/BRAND.md, "Arabic").
 *
 *     npm run locales                          writes extension/_locales/ from locales/*.json
 *     npm run locales -- todo                  prints the texts still to translate, as JSON
 *     npm run locales -- unmarked [file.js]    lists interface texts without t, tn or msg
 *
 * `locales/<language>.json` maps each English text to its translation: a string, or for a counted
 * text (`tn`) an object with the language's plural forms, under its English `other` form.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { parse } from 'acorn';
import { LANGUAGES, hasWords, messageKey, pageTexts } from '../extension/shared/i18n.js';
import { extensionFiles } from './extension-files.mjs';
import { guideFile, guideSource } from './guide.mjs';

const root = new URL('../', import.meta.url),
  extension = new URL('extension/', root);
const PAGES = ['workbench.html', 'resource.html', 'offscreen.html', 'sample.html', 'privacy.html'];
const VOID = new Set(['area', 'br', 'hr', 'img', 'input', 'link', 'meta', 'source', 'wbr']);
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', nbsp: ' ', '#39': "'" };
const decode = text => text.replace(/&(#?\w+);/g, (whole, name) => ENTITIES[name] ?? whole);

/**
 * A page as a tree of plain objects with the few node fields `pageTexts` reads, so the check needs no
 * browser. The extension's pages are plain, well-formed HTML, which is all it understands.
 *
 * @param {string} html A whole page.
 * @returns {object} The document's node.
 * @throws {Error} At a closing tag that nothing opened.
 */
export function parsePage(html) {
  const element = (localName, attributes = {}) => ({
      nodeType: 1,
      localName,
      childNodes: [],
      getAttribute: name => attributes[name] ?? null
    }),
    top = element('#document'),
    stack = [top];
  const tags =
    /<!--[\s\S]*?-->|<!doctype[^>]*>|<(\/?)([a-z][\w-]*)((?:\s+[\w:-]+(?:="[^"]*")?)*)\s*(\/?)>/gi;
  let from = 0;
  const text = data => {
    if (data) stack.at(-1).childNodes.push({ nodeType: 3, data: decode(data), childNodes: [] });
  };
  for (const m of html.matchAll(tags)) {
    text(html.slice(from, m.index));
    from = m.index + m[0].length;
    const name = m[2]?.toLowerCase();
    if (!name) continue;
    if (m[1]) {
      const at = stack.findLastIndex(x => x.localName === name);
      if (at < 1) throw Error(`Unmatched </${name}> in a page.`);
      stack.length = at;
      continue;
    }
    const node = element(
      name,
      Object.fromEntries(
        [...m[3].matchAll(/([\w:-]+)(?:="([^"]*)")?/g)].map(a => [a[1], decode(a[2] ?? '')])
      )
    );
    stack.at(-1).childNodes.push(node);
    if (!VOID.has(name) && !m[4]) stack.push(node);
  }
  text(html.slice(from));
  return top;
}

const literal = node =>
  node?.type === 'Literal' && typeof node.value === 'string'
    ? node.value
    : node?.type === 'TemplateLiteral' && !node.expressions.length
      ? node.quasis[0].value.cooked
      : node?.type === 'BinaryExpression' && node.operator === '+'
        ? [literal(node.left), literal(node.right)].reduce((a, b) =>
            a === null || b === null ? null : a + b
          )
        : null;

/**
 * Visits a syntax tree, parents first.
 *
 * @param {object} node An acorn node.
 * @param {(node: object, parents: object[]) => void} visit Called for each node with the nodes
 *   around it, the outermost first.
 * @param {object[]} [parents] For the calls it makes to itself.
 */
export function walk(node, visit, parents = []) {
  if (!node || typeof node.type !== 'string') return;
  visit(node, parents);
  for (const [name, value] of Object.entries(node))
    if (name !== 'loc')
      for (const x of Array.isArray(value) ? value : [value])
        if (x && typeof x.type === 'string') walk(x, visit, [...parents, node]);
}
const parseModule = source =>
  parse(source, { ecmaVersion: 'latest', sourceType: 'module', locations: true });
/**
 * The modules that hold interface texts.
 *
 * @returns {string[]} Paths inside `extension/`; `i18n.js`, which defines `t`, is left out.
 */
export const modules = () => extensionFiles('.js').filter(f => f !== 'shared/i18n.js');

/**
 * Every text of the interface, in the code (`t`, `tn`, `msg`) and in the pages.
 *
 * @returns {{ found: Map<string, { plural: string|null, where: string[] }>, errors: string[] }} The
 *   texts by their English, with the `one` form of a counted text and where each is used; and the
 *   calls the check can't read, such as `msg()` with a computed text.
 */
export function texts() {
  const found = new Map(),
    errors = [];
  const add = (text, where, plural = null) => {
    const known = found.get(text);
    if (known) known.where.push(where);
    else found.set(text, { plural, where: [where] });
    if (known && !!known.plural !== !!plural)
      errors.push(`${where}: “${text}” is used both with t and with tn`);
  };
  for (const file of modules()) {
    walk(parseModule(readFileSync(new URL(file, extension), 'utf8')), node => {
      if (node.type !== 'CallExpression' || node.callee.type !== 'Identifier') return;
      const where = `extension/${file}:${node.loc.start.line}`,
        [first, second] = node.arguments;
      if (node.callee.name === 'msg' || node.callee.name === 't') {
        const text = literal(first);
        if (text !== null) add(text, where);
        // t(variable) translates a text marked with msg() elsewhere.
        else if (node.callee.name === 'msg' || first?.type === 'TemplateLiteral')
          errors.push(`${where}: ${node.callee.name}() needs a literal text`);
      } else if (node.callee.name === 'tn') {
        const forms = Object.fromEntries(
          (second?.properties || []).map(p => [p.key?.name ?? p.key?.value, literal(p.value)])
        );
        if (!forms.one || !forms.other) errors.push(`${where}: tn() needs { one, other } literals`);
        else add(forms.other, where, forms.one);
      }
    });
  }
  for (const file of PAGES) {
    const page = parsePage(readFileSync(new URL(file, extension), 'utf8'));
    const title = node =>
      node.localName === 'title'
        ? node.childNodes[0]?.data
        : node.childNodes.map(title).find(Boolean);
    if (hasWords(title(page))) add(title(page), `extension/${file}`);
    const body = node =>
      node.localName === 'body' ? node : node.childNodes.map(body).find(Boolean);
    if (body(page)) pageTexts(body(page), ({ text }) => add(text, `extension/${file}`));
  }
  return { found, errors };
}

const SHOWN = new Set(['textContent', 'title', 'placeholder', 'alt', 'ariaLabel', 'label', 'help']);
const prose = text =>
  /[A-Za-z]{2,}\s+\S/.test(text) &&
  /^[^a-z]*[A-Z“][a-z’]+\b|[a-z]{2,} [a-z]{2,} [a-z]{2,}/.test(text);
/**
 * Interface texts written without `t`, `tn` or `msg`: literals that read as prose, and any words
 * given to an element, an error, a label or a status line. Texts for the AI, for saved notes and for
 * storage stay English: a comment starting “English only” right above a statement exempts it.
 *
 * @param {string|null} [only] One file inside `extension/`; every module by default.
 * @returns {string[]} `file:line "text"` for each.
 */
export function unmarked(only = null) {
  const out = [];
  for (const file of only ? [only] : modules()) {
    const source = readFileSync(new URL(file, extension), 'utf8'),
      comments = [],
      exempt = [];
    const tree = parse(source, {
      ecmaVersion: 'latest',
      sourceType: 'module',
      locations: true,
      onComment: comments
    });
    const notes = comments
      .map((c, i) => ({ ...c, i }))
      .filter(c => /^\s*English only/.test(c.value))
      .map(({ i }) => {
        // The end of the comment block the note stands in.
        let end = comments[i];
        for (const next of comments.slice(i + 1))
          if (next.loc.start.line === end.loc.end.line + 1) end = next;
          else break;
        return end.loc.end.line + 1;
      });
    walk(tree, node => {
      if (
        /Statement$|Declaration$|^Property$/.test(node.type) &&
        notes.includes(node.loc.start.line)
      )
        exempt.push([node.start, node.end]);
    });
    walk(tree, (node, parents) => {
      const text =
        node.type === 'Literal' && typeof node.value === 'string'
          ? node.value
          : node.type === 'TemplateLiteral'
            ? node.quasis.map(q => q.value.cooked).join(' … ')
            : null;
      if (text === null || !hasWords(text)) return;
      if (exempt.some(([a, b]) => node.start >= a && node.end <= b)) return;
      const parent = parents.at(-1);
      if (/^(Import|Export)/.test(parent.type)) return;
      const call = x => x.type === 'CallExpression' && (x.callee.name ?? x.callee.property?.name);
      if (parents.some(x => ['t', 'tn', 'msg'].includes(call(x)))) return;
      if (parents.some(x => x.type === 'CallExpression' && x.callee.object?.name === 'console'))
        return;
      const given =
        (parent.type === 'AssignmentExpression' &&
          parent.right === node &&
          SHOWN.has(parent.left.property?.name)) ||
        (parent.type === 'Property' && parent.value === node && SHOWN.has(parent.key.name)) ||
        ['Error', 'TypeError', 'status', 'confirm'].includes(call(parent) || parent.callee?.name);
      if (given || prose(text))
        out.push(`extension/${file}:${node.loc.start.line} ${JSON.stringify(text.slice(0, 100))}`);
    });
  }
  return out;
}

const PLURAL_FORMS = language =>
  new Intl.PluralRules(language).resolvedOptions().pluralCategories.toSorted();
const marks = text => (text.match(/\{\w+\}|<\/?\d+\/?>/g) || []).toSorted().join(' ');
/**
 * A language's translations, as its file holds them.
 *
 * @param {string} language Such as `ar`.
 * @returns {Record<string, string|object>} Empty when there is no file yet.
 */
const translations = language => {
  const path = new URL(`locales/${language}.json`, root);
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {};
};

/**
 * What is wrong with a language's translations: an empty one, one whose `{values}` or `<marks>`
 * differ from the English, a plural form left out, one the interface doesn't use.
 *
 * @param {string} language Such as `ar`.
 * @param {ReturnType<typeof texts>} [all] The interface's texts.
 * @param {Record<string, string|object>} [given] The translations; the language's file by default.
 * @returns {{ errors: string[], missing: string[] }} The problems, and apart from them the texts
 *   with no translation.
 */
export function problems(language, { found } = texts(), given = translations(language)) {
  const errors = [],
    missing = [];
  const same = (text, translated, plural) => {
    if (typeof translated !== 'string' || !translated.trim())
      errors.push(`locales/${language}.json: “${text}” is empty`);
    // A plural form may leave out the number it says in words.
    else if (
      plural
        ? marks(translated)
            .replace(/\{n\} ?/, '')
            .trim() !==
          marks(text)
            .replace(/\{n\} ?/, '')
            .trim()
        : marks(translated) !== marks(text)
    )
      errors.push(`locales/${language}.json: “${text}” and its translation differ in {…} or <…>`);
  };
  for (const [text, { plural }] of found) {
    const value = given[text];
    if (value === undefined) missing.push(text);
    else if (plural) {
      const forms = PLURAL_FORMS(language);
      if (typeof value !== 'object' || forms.some(f => !value[f]))
        errors.push(`locales/${language}.json: “${text}” needs the forms ${forms.join(', ')}`);
      else for (const form of forms) same(text, value[form], true);
    } else same(text, value, false);
  }
  for (const text of Object.keys(given))
    if (!found.has(text)) errors.push(`locales/${language}.json: “${text}” isn't used`);
  const keys = new Map();
  for (const text of found.keys()) {
    const key = messageKey(text);
    if (keys.has(key)) errors.push(`“${text}” and “${keys.get(key)}” have the same key`);
    keys.set(key, text);
  }
  return { errors, missing };
}

// The texts chrome.i18n reads for the manifest (__MSG_name__), by language.
const MANIFEST = JSON.parse(readFileSync(new URL('locales/manifest.json', root), 'utf8'));
/**
 * A language's `messages.json`, the file Chrome reads.
 *
 * @param {string} language Such as `ar`. English holds only the manifest's texts and the guide's
 *   page, since the code has the English itself.
 * @param {ReturnType<typeof texts>} [all] The interface's texts.
 * @param {Record<string, string|object>} [given] The translations; the language's file by default.
 * @returns {string} JSON.
 */
export function messagesFile(language, { found } = texts(), given = translations(language)) {
  const out = {},
    message = text => ({ message: text.replaceAll('$', '$$$$') });
  for (const [name, by] of Object.entries(MANIFEST)) out[name] = message(by[language] ?? by.en);
  if (existsSync(guideSource(language))) out.guidePage = message(guideFile(language));
  if (language !== 'en')
    for (const text of [...found.keys()].toSorted()) {
      const value = given[text];
      if (typeof value === 'string') out[messageKey(text)] = message(value);
      else if (value)
        for (const [form, formText] of Object.entries(value))
          out[`${messageKey(text)}_${form}`] = message(formText);
    }
  return JSON.stringify(out, null, 2) + '\n';
}

if (process.argv[1] === new URL(import.meta.url).pathname) {
  const all = texts();
  if (process.argv[2] === 'todo') {
    const language = process.argv[3] || LANGUAGES[0],
      { missing } = problems(language, all);
    console.log(
      JSON.stringify(
        Object.fromEntries(
          missing.map(text => [
            text,
            all.found.get(text).plural
              ? { ...Object.fromEntries(PLURAL_FORMS(language).map(f => [f, ''])) }
              : ''
          ])
        ),
        null,
        2
      )
    );
  } else if (process.argv[2] === 'unmarked') {
    console.log(unmarked(process.argv[3]).join('\n'));
  } else
    for (const language of ['en', ...LANGUAGES]) {
      const folder = new URL(`extension/_locales/${language}/`, root);
      mkdirSync(folder, { recursive: true });
      writeFileSync(new URL('messages.json', folder), messagesFile(language, all));
      const { errors, missing } =
        language === 'en' ? { errors: all.errors, missing: [] } : problems(language, all);
      for (const error of errors) console.error(error);
      console.log(
        `${language}: ${language === 'en' ? 'written' : `${all.found.size - missing.length} of ${all.found.size} texts translated`}`
      );
    }
}
