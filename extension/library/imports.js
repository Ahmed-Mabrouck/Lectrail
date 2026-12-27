/**
 * @file Imports a file from the learner's device (PDF, text, Markdown, HTML or video) as a lesson
 * of its own. The page that takes the file runs it. Nothing is sent anywhere: PDF text is read on
 * this device with the vendored PDF.js, and the file is stored in the `assets` store.
 */

import { putAsset, saveSession, storageHealth, sessions } from './db.js';
import { t } from '../shared/i18n.js';

/**
 * Cuts a document's text into cues, one per paragraph, at most 2,400 characters each. A passage's
 * number stands where a video's seconds would.
 *
 * @param {string} text The document's text.
 * @param {string} [source='document passage'] What each cue records as its source.
 * @returns {import('../shared/types.js').Cue[]} The passages, numbered from 1.
 */
function textPassages(text, source = 'document passage') {
  const paragraphs = String(text)
    .replace(/\r/g, '')
    .split(/\n\s*\n/)
    .filter(x => x.trim());
  const passages = [];
  for (const paragraph of paragraphs)
    for (let i = 0; i < paragraph.length; i += 2400)
      passages.push(paragraph.slice(i, i + 2400).trim());
  return passages.map((text, i) => ({
    id: 'passage-' + crypto.randomUUID(),
    start: i + 1,
    end: i + 1,
    text,
    source
  }));
}

/**
 * Takes the readable text of a saved web page, without navigation, forms and scripts.
 *
 * @param {string} html The page's HTML. It is parsed, never run.
 * @returns {{ title: string, text: string }} The page's title and its text.
 */
function articleText(html) {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  for (const node of doc.querySelectorAll(
    'script,style,nav,header,footer,aside,form,iframe,noscript'
  ))
    node.remove();
  const root = doc.querySelector('article,main,[role=main]') || doc.body;
  return {
    title: doc.title || root.querySelector('h1')?.textContent || 'Article',
    text:
      [...root.querySelectorAll('h1,h2,h3,p,li,pre,blockquote')]
        .map(x => x.textContent.trim())
        .filter(Boolean)
        .join('\n\n') || root.textContent.trim()
  };
}

/**
 * Makes a lesson from a file and saves it with the file itself.
 *
 * @param {File} file The chosen file, under 150 MB.
 * @param {{ course: string, title?: string, subject?: string, url?: string }} metadata What the
 *   learner filled in. An empty course name becomes "Independent learning".
 * @param {(message: string) => void} [progress] Told what is being read.
 * @returns {Promise<import('../shared/types.js').Lesson>} The saved lesson.
 * @throws {Error} In words the learner reads, when the file is empty, too large, of an unsupported
 *   type or holds no text, or there isn't room.
 */
export async function importSource(file, metadata, progress = () => {}) {
  if (!file || !file.size) throw Error(t('Choose a source file with content.'));
  if (file.size > 150 * 1024 * 1024)
    throw Error(
      t('Choose a file smaller than 150 MB. Larger videos can be played on a supported website.')
    );
  const health = await storageHealth();
  if (health.quota && health.quota - health.usage < file.size * 2)
    throw Error(t('There is not enough browser storage for this file.'));
  // English only: a stored course name
  const id = crypto.randomUUID(),
    index = await sessions(),
    course = metadata.course.trim() || 'Independent learning';
  const session = {
    id,
    lessonId: id,
    courseId: course,
    course,
    lesson: metadata.title?.trim() || file.name.replace(/\.[^.]+$/, ''),
    subject: metadata.subject?.trim() || '',
    platform: 'local',
    url: chrome.runtime.getURL('resource.html?id=' + id),
    originalUrl: metadata.url || '',
    cues: [],
    frames: [],
    events: [],
    result: null,
    order: index.filter(s => s.courseId === course && s.platform === 'local').length + 1,
    created: new Date().toISOString(),
    personalNotes: '',
    sourceKind: 'text'
  };
  if (metadata.url && !/^https?:\/\//.test(metadata.url))
    throw Error(t('Use an HTTP or HTTPS source URL.'));
  session.identity = 'local:' + id;
  if (/\.pdf$/i.test(file.name)) {
    session.sourceKind = 'pdf';
    progress(t('Reading PDF pages on this device…'));
    const pdfjs = await import('../vendor/pdfjs/pdf.mjs');
    pdfjs.GlobalWorkerOptions.workerSrc = new URL(
      '../vendor/pdfjs/pdf.worker.mjs',
      import.meta.url
    ).href;
    const loading = pdfjs.getDocument({
      data: new Uint8Array(await file.arrayBuffer()),
      isEvalSupported: false,
      useWasm: false,
      cMapUrl: new URL('../vendor/pdfjs/cmaps/', import.meta.url).href,
      cMapPacked: true
    });
    const pdf = await loading.promise;
    try {
      for (let page = 1; page <= pdf.numPages; page++) {
        const content = await (await pdf.getPage(page)).getTextContent();
        const text = content.items
          .map(x => x.str + (x.hasEOL ? '\n' : ' '))
          .join('')
          .trim();
        for (const cue of textPassages(text, 'document PDF page'))
          session.cues.push({ ...cue, start: page, end: page, page });
        progress(t('Read page {page} of {pages}', { page, pages: pdf.numPages }));
      }
      session.pages = pdf.numPages;
    } finally {
      await loading.destroy();
    }
    if (!session.cues.length)
      throw Error(
        t(
          'This PDF has no extractable text. Use OCR on the file, then import the text-enabled PDF.'
        )
      );
  } else if (file.type.startsWith('video/') || /\.(mp4|webm|mov|m4v|ogv)$/i.test(file.name))
    session.sourceKind = 'video';
  else if (/\.(html?|md|txt)$/i.test(file.name) || /^text\//.test(file.type)) {
    if (file.size > 10 * 1024 * 1024) throw Error(t('Text and HTML sources must be under 10 MB.'));
    const raw = await file.text(),
      article = /\.html?$/i.test(file.name) ? articleText(raw) : null;
    session.sourceKind = article ? 'article' : 'text';
    session.cues = textPassages(article?.text || raw);
    if (article && !metadata.title?.trim()) session.lesson = article.title;
    if (!session.cues.length) throw Error(t('No readable text was found in this source.'));
  } else throw Error(t('Choose a PDF, text, Markdown, HTML, or supported video file.'));
  session.resourceKey = `${id}:source`;
  session.resourceName = file.name;
  await putAsset(session.resourceKey, file);
  await saveSession(session);
  return session;
}
