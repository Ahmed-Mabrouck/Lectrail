/**
 * @file The interface's languages (docs/BRAND.md "Arabic"). English is written in the code and in
 * the pages, and is what shows when a text has no translation. A translation is found by a short
 * key made from its English text (`messageKey`) in `_locales/<language>/messages.json`, which
 * scripts/locales.mjs (`npm run locales`) generates from `locales/<language>.json`. Every part of
 * the extension that shows text imports this module.
 *
 * - `t('Saved {name}.', { name })` translates a text and fills it in.
 * - `tn(count, { one: '{n} note', other: '{n} notes' })` picks the plural form; `{n}` is the count.
 * - `msg('Saved.')` marks a text that a later `t(variable)` translates.
 * - `fill(element, t('Open <0>the guide</0>.'), [link])` puts elements inside a sentence.
 * - `localizePage(document)` translates a page's own text, sets its direction and opens the usage
 *   guide in the interface's language.
 *
 * `npm run check` finds every text by reading these calls, so their first argument is always a
 * literal. Never pass a text for the AI, for a saved note (note-language.js) or for storage that
 * code compares later.
 *
 * chrome.i18n follows the browser's language. The offscreen page has no chrome.i18n, so there the
 * same file is read once, in the language `navigator.language` names, which is the browser's too.
 */

/** The languages the interface has besides English. */
export const LANGUAGES = Object.freeze(['ar']);
/** The languages written right to left. */
const RTL = new Set(['ar']);

/**
 * The language part of a language tag.
 *
 * @param {string} [tag] Such as `ar-EG`.
 * @returns {string} Such as `ar`.
 */
const languageOf = tag => String(tag || '').split('-')[0];
/**
 * The language the interface shows.
 *
 * @returns {string} One of LANGUAGES, or `en`.
 */
export function uiLanguage() {
  const tag = globalThis.chrome?.i18n?.getUILanguage?.() || globalThis.navigator?.language || 'en';
  return LANGUAGES.includes(languageOf(tag)) ? languageOf(tag) : 'en';
}
/**
 * Whether the interface reads right to left.
 *
 * @returns {boolean}
 */
const isRtl = () => RTL.has(uiLanguage());
/**
 * The locale for `Intl`: the interface's language with Western digits (docs/BRAND.md).
 *
 * @returns {string|undefined} Undefined in English, which keeps the browser's own habits.
 */
export const locale = () => (uiLanguage() === 'en' ? undefined : `${uiLanguage()}-u-nu-latn`);
/**
 * A number as the interface writes it.
 *
 * @param {number} value The number.
 * @param {Intl.NumberFormatOptions} [options] As `Intl.NumberFormat` takes them.
 * @returns {string}
 */
export const formatNumber = (value, options) =>
  new Intl.NumberFormat(locale(), options).format(value);

/**
 * A message's key: a 53-bit hash of its English text (cyrb53), since a key may only hold letters,
 * digits, `_` and `@`. The locales script refuses two texts with one key.
 *
 * @param {string} text The English text, placeholders included.
 * @returns {string} `m` followed by the hash in base 36.
 */
export function messageKey(text) {
  let a = 0xdeadbeef,
    b = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    a = Math.imul(a ^ c, 2654435761);
    b = Math.imul(b ^ c, 1597334677);
  }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
  return 'm' + (4294967296 * (2097151 & b) + (a >>> 0)).toString(36);
}

/** The messages read by `fromFile`, by key, once read. */
let file = null;
/**
 * A translation where chrome.i18n is missing. The file is read once and at once, since texts are
 * also made while modules load. It is a small file of the extension's own.
 *
 * @param {string} key A message key.
 * @returns {string} The translation, or '' when there is none or the file can't be read.
 */
function fromFile(key) {
  if (!file) {
    file = {};
    try {
      const request = new XMLHttpRequest();
      request.open(
        'GET',
        new URL(`../_locales/${uiLanguage()}/messages.json`, import.meta.url),
        false
      );
      request.send();
      file = JSON.parse(request.responseText);
    } catch {
      // English shows.
    }
  }
  return (file[key]?.message || '').replaceAll('$$', '$');
}
/**
 * The translation stored under a key.
 *
 * @param {string} key A message key, a plural form's `<key>_<category>`, or `guidePage`.
 * @returns {string} '' in English and for a key with no translation.
 */
function lookup(key) {
  if (uiLanguage() === 'en') return '';
  return globalThis.chrome?.i18n?.getMessage ? chrome.i18n.getMessage(key) : fromFile(key);
}

/**
 * A value placed in a sentence. In a right-to-left sentence a name or a number keeps its own
 * direction (Unicode isolates).
 *
 * @param {unknown} value What fills a placeholder.
 * @returns {string}
 */
const isolate = value => (isRtl() ? `\u2068${value}\u2069` : String(value));
/**
 * Fills the `{name}` placeholders of a text.
 *
 * @param {string} text A text with placeholders.
 * @param {Record<string, unknown>} [vars] Values by name; a placeholder without one stays.
 * @returns {string}
 */
const put = (text, vars) =>
  vars
    ? text.replace(/\{(\w+)\}/g, (whole, name) => (name in vars ? isolate(vars[name]) : whole))
    : text;

/**
 * Marks a text for translation by a later `t(variable)`.
 *
 * @param {string} text An English literal.
 * @returns {string} The same text.
 */
export const msg = text => text;
/**
 * Translates a text and fills it in.
 *
 * @param {string} text The English text; a literal, or one marked with `msg`.
 * @param {Record<string, unknown>} [vars] Values for its `{name}` placeholders.
 * @returns {string} The translation, or the English text when there is none.
 */
export const t = (text, vars) => put(lookup(messageKey(text)) || text, vars);

/** The interface language's plural rules, made on first use. */
let plurals = null;
/**
 * Translates a text whose form depends on a count.
 *
 * @param {number} count What picks the plural form; it fills `{n}`.
 * @param {{ one: string, other: string }} forms The English forms; `other` gives the message key.
 * @param {Record<string, unknown>} [vars] Values for further placeholders.
 * @returns {string} The translation in the form the language uses for `count`, or the English one.
 */
export function tn(count, forms, vars) {
  const english = Number(count) === 1 ? forms.one : forms.other;
  let text = '';
  if (uiLanguage() !== 'en') {
    plurals ??= new Intl.PluralRules(uiLanguage());
    const key = messageKey(forms.other);
    text = lookup(`${key}_${plurals.select(Number(count))}`) || lookup(`${key}_other`);
  }
  return put(text || english, { n: formatNumber(count), ...vars });
}

/* ------------------------------ Pages ------------------------------ */
/** Elements that belong to the sentence they stand in. */
const INLINE = new Set(['strong', 'em', 'b', 'i', 'code', 'a', 'kbd']);
/** Elements whose content is not text to translate. */
const SKIP = new Set(['script', 'style', 'svg', 'template']);
/** Attributes that hold text people read. */
const ATTRIBUTES = ['title', 'placeholder', 'aria-label', 'alt'];
/**
 * Whether a string holds something to translate: two letters in a row.
 *
 * @param {string} [text] Any string.
 * @returns {boolean}
 */
export const hasWords = text => /\p{L}{2}/u.test(text || '');
/**
 * Turns each run of white space into one space.
 *
 * @param {string} text A page text.
 * @returns {string}
 */
const squeeze = text => text.replace(/\s+/g, ' ');
/**
 * The text inside a node and its children.
 *
 * @param {Node} node A text node or an element.
 * @returns {string}
 */
const wordsOf = node =>
  node.nodeType === 3 ? node.data : [...node.childNodes].map(wordsOf).join('');

/**
 * Visits the translatable attributes of an element, unless it is marked `translate="no"`.
 *
 * @param {Element} node The element.
 * @param {(item: { text: string, set: (translated: string) => void }) => void} visit Called once
 *   per attribute that holds words.
 * @returns {void}
 */
function attributeTexts(node, visit) {
  if (node.getAttribute('translate') === 'no') return;
  for (const name of ATTRIBUTES) {
    const value = node.getAttribute(name);
    if (hasWords(value)) visit({ text: value, set: text => node.setAttribute(name, text) });
  }
}

/**
 * Calls `visit` for each text of a page. A run of text is one text; an element that mixes text with
 * inline elements is one text, its children written as `<0>…</0>`, or `<1/>` for a child that isn't
 * part of the sentence. The locales script walks the page files with the same function, on its own
 * small node objects.
 *
 * @param {Node} node Where to start.
 * @param {(item: { text: string, set: (translated: string) => void }) => void} visit Called per
 *   text with the English text and a function that puts a translation in its place.
 * @returns {void}
 */
export function pageTexts(node, visit) {
  if (node.nodeType !== 1) return;
  if (SKIP.has(node.localName) || node.getAttribute('translate') === 'no') return;
  attributeTexts(node, visit);
  const children = [...node.childNodes],
    elements = children.filter(x => x.nodeType === 1),
    inline = x => x.nodeType === 1 && INLINE.has(x.localName) && hasWords(wordsOf(x));
  if (children.some(x => x.nodeType === 3 && hasWords(x.data)) && children.some(inline)) {
    const text = squeeze(
      children
        .map(x => {
          if (x.nodeType === 3) return x.data;
          if (x.nodeType !== 1) return '';
          const i = elements.indexOf(x);
          return inline(x) ? `<${i}>${wordsOf(x)}</${i}>` : `<${i}/>`;
        })
        .join('')
    ).trim();
    visit({ text, set: translated => fill(node, translated, elements) });
    // An inline element's words are in the sentence; its tooltip is a text of its own.
    for (const x of elements) (inline(x) ? attributeTexts : pageTexts)(x, visit);
    return;
  }
  for (const x of children)
    if (x.nodeType === 3 && hasWords(x.data)) {
      const [, before, text, after] = x.data.match(/^(\s*)([\s\S]*?)(\s*)$/);
      visit({ text: squeeze(text), set: translated => (x.data = before + translated + after) });
    } else pageTexts(x, visit);
}

/**
 * Puts `text` into `element`, with `<0>…</0>` as `elements[0]` around that part of the text and
 * `<1/>` as `elements[1]` as it is. The element's children are replaced.
 *
 * @param {Element} element Receives the sentence.
 * @param {string} text The sentence with its markers.
 * @param {Element[]} [elements=[]] The elements the markers stand for, by number.
 * @returns {Element} `element`.
 */
export function fill(element, text, elements = []) {
  const parts = text.split(/(<\d+>[\s\S]*?<\/\d+>|<\d+\/>)/).filter(Boolean);
  element.replaceChildren(
    ...parts.map(part => {
      const [, whole, words, alone] = part.match(/^<(\d+)>([\s\S]*)<\/\1>$|^<(\d+)\/>$/) || [],
        child = elements[whole ?? alone];
      if (!child) return part;
      if (whole !== undefined) child.textContent = words;
      return child;
    })
  );
  return element;
}

/**
 * Translates a page and sets its language and direction. Nothing happens in English.
 *
 * @param {Document} document The page's document.
 * @returns {void}
 */
export function localizePage(document) {
  if (uiLanguage() === 'en') return;
  document.documentElement.lang = uiLanguage();
  document.documentElement.dir = isRtl() ? 'rtl' : 'ltr';
  if (hasWords(document.title)) document.title = t(document.title);
  pageTexts(document.body, ({ text, set }) => {
    const translated = lookup(messageKey(text));
    if (translated) set(translated);
  });
  for (const link of document.querySelectorAll('a[href^="guide.html"]'))
    link.setAttribute('href', guideLink(link.getAttribute('href')));
}
/**
 * The usage guide in the interface's language, once it has one (scripts/locales.mjs names its
 * page).
 *
 * @param {string} href A link to `guide.html`, with or without a fragment.
 * @returns {string} The link to that language's page, else `href`.
 */
export const guideLink = href => href.replace('guide.html', lookup('guidePage') || 'guide.html');
