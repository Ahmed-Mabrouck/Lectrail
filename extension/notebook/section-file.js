/**
 * @file How the service worker gets a section's PDF. Drawing one needs a document (section-pdf.js),
 * which a worker doesn't have, so the offscreen page makes the file when the worker asks. Chrome's
 * messages carry no files: the answer comes as a message, and the file itself over a
 * BroadcastChannel. It is kept nowhere, so an upload that stops leaves nothing behind.
 */
import { lectrailSelf, trustedSender } from '../shared/senders.js';

/** The messages' target, and the channel's name. */
const SECTION_FILE = 'section-file';
/** How long a file may take, in milliseconds: far longer than the largest one does. */
const LIMIT_MS = 600_000;

/**
 * The worker's side: asks the offscreen page for a section's PDF.
 *
 * @param {{ markdown: string, pictures: object[], title: string }} source As section-pdf.js
 *   `sectionPdf` takes it.
 * @returns {Promise<{ blob: Blob, pages: number, count: number }>} The file, its pages and how many
 *   pictures are in it.
 * @throws {Error} When it can't be made, with the code `vault` when a picture is in a vault that
 *   can't be read now.
 */
export async function sectionFile(source) {
  const id = crypto.randomUUID(),
    channel = new BroadcastChannel(SECTION_FILE);
  let timer;
  try {
    const arrived = new Promise(resolve => {
      channel.onmessage = ({ data }) => data.id === id && resolve(data.blob);
    });
    const late = new Promise((_resolve, reject) => {
      // English only: never shown: the upload runner says it in its own words
      timer = setTimeout(() => reject(Error('The file did not arrive.')), LIMIT_MS);
    });
    const { error, code, ...made } =
      (await Promise.race([
        chrome.runtime.sendMessage({ target: SECTION_FILE, id, source }),
        late
      ])) || {};
    // English only: never shown: the upload runner says it in its own words
    if (error !== undefined || !made.pages)
      throw Object.assign(Error(error || 'No file.'), { code });
    return { ...made, blob: await Promise.race([arrived, late]) };
  } finally {
    clearTimeout(timer);
    channel.close();
  }
}

/**
 * The offscreen page's side: makes the files the worker asks for.
 *
 * @param {(picture: object) => Promise<Blob|null>} read Reads a picture (pictures.js
 *   `readPicture`).
 */
export function answerSectionFiles(read) {
  const make = async ({ id, source }) => {
    const { sectionPdf } = await import('./section-pdf.js'),
      { blob, ...made } = await sectionPdf(source, read),
      channel = new BroadcastChannel(SECTION_FILE);
    channel.postMessage({ id, blob });
    channel.close();
    return made;
  };
  chrome.runtime.onMessage.addListener((message, sender, reply) => {
    if (message?.target !== SECTION_FILE || !trustedSender(sender, message, lectrailSelf())) return;
    make(message).then(reply, error => reply({ error: String(error?.message), code: error?.code }));
    return true;
  });
}
