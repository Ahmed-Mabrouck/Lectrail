/**
 * @file The native smoke test's Arabic check (`LECTRAIL_UI_LANGUAGE=ar npm run test:native`, on a
 * Mac): Chrome itself in Arabic, with the extension loaded in an empty profile. The study window
 * lays out right to left, and the offscreen page, which has no chrome.i18n, translates too. While
 * the Arabic texts are missing, a copy of the extension with a stand-in translation is loaded
 * instead. `LECTRAIL_BROWSER` names another browser to run. No account is used and no request is
 * made to a service.
 */
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { messageKey } from '../../extension/shared/i18n.js';
import { standInMessages } from './arabic-smoke.mjs';
import { withExtension } from './native-chrome.mjs';
import { texts } from '../../scripts/locales.mjs';

/**
 * Starts Chrome in Arabic, checks the two pages and removes the profile.
 *
 * @returns {Promise<void>} Resolves when the check has passed.
 * @throws {Error} When Chrome doesn't start or a check fails.
 */
export async function nativeArabic() {
  const extension = fileURLToPath(new URL('../../extension/', import.meta.url)),
    folder = await mkdtemp(join(tmpdir(), 'lectrail-arabic-')),
    file = '_locales/ar/messages.json';
  // A whole text, without {values}, marks or a dollar sign, that the messages translate.
  const translated = messages =>
    [...texts().found.keys()].find(text => !/[{<$]/.test(text) && messages[messageKey(text)]);
  let path = extension,
    messages = JSON.parse(await readFile(join(extension, file), 'utf8'));
  if (!translated(messages)) {
    path = join(folder, 'extension');
    await cp(extension, path, { recursive: true });
    await writeFile(join(path, file), standInMessages());
    messages = JSON.parse(await readFile(join(path, file), 'utf8'));
  }
  const text = translated(messages);
  try {
    await withExtension(
      // Chrome on a Mac takes its language from here, not from --lang. These two stay last, and no
      // address may follow: Chrome reads one after them as part of the language.
      { path, flags: ['-AppleLanguages', '(ar)'] },
      async ({ id, call, open, attach, evaluate, until }) => {
        const page = await open('workbench.html');
        await until('the study window in Arabic', () =>
          evaluate(page, `document.documentElement.dir === 'rtl' && !!globalThis.chrome?.i18n`)
        );
        assert.deepEqual(
          await evaluate(
            page,
            `(async()=>({browser:chrome.i18n.getUILanguage().split('-')[0],lang:document.documentElement.lang,dir:getComputedStyle(document.body).direction,text:(await import('./shared/i18n.js')).t(${JSON.stringify(text)})}))()`
          ),
          { browser: 'ar', lang: 'ar', dir: 'rtl', text: messages[messageKey(text)].message }
        );
        // The service worker may be opening it at this moment, and there is only ever one.
        await evaluate(
          page,
          `chrome.offscreen.createDocument({url:'offscreen.html',reasons:['USER_MEDIA'],justification:'Arabic check'}).catch(()=>{})`
        );
        const offscreen = await until('the offscreen page', async () =>
            (await call('Target.getTargets')).targetInfos.find(
              t => t.url === `chrome-extension://${id}/offscreen.html`
            )
          ),
          engine = await attach(offscreen.targetId);
        assert.deepEqual(
          await evaluate(
            engine,
            `(async()=>{const i18n=await import('./shared/i18n.js');return {language:i18n.uiLanguage(),text:i18n.t(${JSON.stringify(text)})};})()`
          ),
          { language: 'ar', text: messages[messageKey(text)].message }
        );
        console.log(
          `Native Arabic check passed with ${path === extension ? 'the shipped translation' : 'a stand-in translation'}: Chrome in Arabic, the study window right to left, the offscreen page translated.`
        );
      }
    );
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}
