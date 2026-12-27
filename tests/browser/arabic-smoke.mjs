/**
 * @file The browser smoke test's Arabic section, run by `npm run test:browser` (docs/BRAND.md
 * "Arabic"): the study window, the docked panel, Preferences, every dialog, the Courses view, a
 * source page and the usage guide, laid out right to left in light and dark. The texts are a
 * stand-in translation made here, so this checks the layout whatever the real translation says;
 * nothing is written to extension/.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { guidePage, guideSource } from '../../scripts/guide.mjs';
import { messagesFile, problems, texts } from '../../scripts/locales.mjs';
import { sectionTops } from '../support/section-top.mjs';

// Names that stay in Latin letters (docs/BRAND.md), in the stand-in and in the report of texts
// that are still English.
const NAMES =
  /\b(?:Gemini Notebook|Lectrail|Google Cloud|Google|Obsidian|Claude|OpenAI|Anthropic|Anki|Markdown|API|PDF|CSV|HTML|JSON|VTT|SRT|USD|OAuth|URIs?|Chrome|YouTube|Udemy|Coursera|LinkedIn Learning|Alt|Shift|Option|Mac|AI|Python)\b/g;
const LETTERS = 'ملاحظاتالمحاضرةوالترجمةالنصيةمعالتوقيتواللقطاتفينافذةالدراسةوالمصادر';
/**
 * Arabic letters about 1.2 times as long as an English word, in words of up to 7 letters.
 *
 * @param {string} english The word it stands for.
 * @param {number} at Its position in the text, which picks the letters.
 * @returns {string} The stand-in.
 */
function word(english, at) {
  const length = Math.max(2, Math.round(english.length * 1.2)),
    from = (at * 5) % (LETTERS.length - (length % LETTERS.length)),
    letters = (LETTERS + LETTERS).slice(from, from + length);
  return letters.match(length > 7 ? /.{1,6}(?=..)|.+/g : /.+/g).join(' ');
}
const translateWords = text =>
  text
    .replace(/[A-Za-z][A-Za-z’'-]*/g, word)
    .replaceAll('→', '←')
    .replaceAll('?', '؟');
/**
 * Translates a text except what `kept` matches: names, {values} and <0> marks.
 *
 * @param {string} text English.
 * @param {RegExp} kept What stays as it is; a global expression.
 * @returns {string} The stand-in.
 */
const standIn = (text, kept) => {
  let out = '',
    from = 0;
  for (const m of text.matchAll(kept)) {
    out += translateWords(text.slice(from, m.index)) + m[0];
    from = m.index + m[0].length;
  }
  return out + translateWords(text.slice(from));
};
const either = (...patterns) => new RegExp(patterns.map(p => p.source).join('|'), 'g');
const FORMS = new Intl.PluralRules('ar').resolvedOptions().pluralCategories;
/**
 * A stand-in Arabic translation of every text of the interface, checked to be whole.
 *
 * @returns {string} The content of a `_locales/ar/messages.json`.
 */
export function standInMessages() {
  const all = texts(),
    kept = either(/\{\w+\}|<\/?\d+\/?>/, NAMES),
    given = Object.fromEntries(
      [...all.found].map(([text, { plural }]) => {
        const translated = standIn(text, kept);
        return [
          text,
          plural ? Object.fromEntries(FORMS.map(form => [form, translated])) : translated
        ];
      })
    );
  assert.deepEqual(problems('ar', all, given).errors, [], 'The stand-in translation is whole');
  const file = JSON.parse(messagesFile('ar', all, given));
  // The Arabic guide is served below, whether or not it is written yet.
  file.guidePage = { message: 'guide.ar.html' };
  return JSON.stringify(file);
}
/**
 * A stand-in Arabic usage guide: code blocks, code spans and link targets stay.
 *
 * @param {string} english The guide's Markdown.
 * @returns {string} The stand-in Markdown.
 */
function standInGuide(english) {
  let code = false;
  const kept = either(/`[^`]+`|\]\([^)]+\)/, NAMES);
  return english
    .split('\n')
    .map(line => {
      if (/^\s*```/.test(line)) code = !code;
      return code || /^\s*```/.test(line) ? line : standIn(line, kept);
    })
    .join('\n');
}

const LESSON = 'arabic-fixture',
  ENGLISH = 'arabic-fixture-english',
  SOURCE = 'arabic-fixture-source';
const CODE = '```python\nw = w - lr * grad  # step\n```';
const note = (sessionId, english) => ({
  sessionId,
  summary: english
    ? 'Middleware handles a request, step by step.'
    : 'تشرح المحاضرة خفض الخطأ خطوة بخطوة.\n\n- النقطة الأولى.\n- النقطة الثانية.',
  sections: [
    {
      id: 'a1',
      seconds: 30,
      heading: english ? 'The update rule' : 'قاعدة التحديث',
      body: english
        ? `- Subtract the gradient, scaled by \`lr\`.\n- See the docs.\n\n${CODE}`
        : `- اطرح التدرج مضروبًا في \`lr\`.\n- Middleware هو مكوّن يعالج الطلب.\n- This one is an English line.\n- \`w\` هو الوزن، انظر [الشرح](https://example.com/docs/gradient/descent/weights/update/rule/notes).\n\n${CODE}\n\n| الاسم | القيمة |\n| --- | --- |\n| lr | 0.01 |\n\n$$w = w - \\eta g$$`,
      evidenceIds: ['ar1']
    },
    {
      id: 'a2',
      seconds: 3725,
      heading: 'Learning rate',
      body: english
        ? '1. Too high overshoots.\n2. هذا سطر عربي.'
        : '1. المعدل العالي يتجاوز الهدف.\n2. المعدل المنخفض بطيء.',
      evidenceIds: ['en1', 'shot']
    }
  ],
  terms: [
    { term: 'Gradient', definition: 'اتجاه الصعود الأشد' },
    { term: 'المعدل', definition: 'حجم الخطوة' }
  ],
  questions: ['لماذا نطرح التدرج؟', 'What if the rate is too high?'],
  uncertainties: [],
  screenshots: [{ id: 'shot', sectionId: 'a2', caption: 'منحنى الخطأ' }]
});
const lesson = (id, more) => ({
  id,
  identity: 'youtube:' + id,
  lessonId: id,
  courseId: 'arabic-course',
  course: 'أساسيات تعلم الآلة',
  section: 'Optimization basics',
  module: 'Optimization basics',
  sectionNumber: 3,
  lectureInSection: 7,
  order: 7,
  platform: 'youtube',
  url: `https://www.youtube.com/watch?v=${id}&list=arabic-course`,
  duration: 3900,
  lastSeconds: 150,
  playClock: 150000,
  cues: [
    { id: 'ar1', start: 10, end: 25, text: 'ننزل عكس اتجاه التدرج.', source: 'fixture' },
    { id: 'en1', start: 130, end: 145, text: 'The learning rate sets the step.', source: 'fixture' }
  ],
  processedCueIds: ['ar1', 'en1'],
  frames: [],
  events: [],
  personalNotes: 'سؤال عن حجم الخطوة.',
  subject: 'علوم الحاسب',
  learningPath: '',
  tags: ['optimization'],
  created: '2026-12-01T10:00:00Z',
  ...more
});
const SESSIONS = [
  lesson(LESSON, { lesson: 'خفض التدرج عمليًا', result: note(LESSON, false) }),
  lesson(ENGLISH, {
    lesson: 'Is a bigger step better?',
    order: 8,
    lectureInSection: 8,
    result: note(ENGLISH, true)
  }),
  lesson(SOURCE, {
    identity: 'local:' + SOURCE,
    platform: 'local',
    courseId: 'arabic-papers',
    course: 'Papers',
    lesson: 'ورقة عن خفض التدرج',
    sourceKind: 'text',
    resourceKey: 'asset:' + SOURCE,
    originalUrl: 'https://example.com/paper',
    cues: [{ id: 'p1', start: 1, end: 2, text: 'السطر الأول.\nAn English line.', source: 'text' }]
  })
];
const TASK = {
  id: 'arabic-failed',
  sessionId: LESSON,
  kind: 'generate',
  state: 'blocked',
  error: 'Fixture: refused.',
  attempts: 2,
  created: 1,
  nextAt: 0,
  payload: { input: { lesson: 'خفض التدرج عمليًا' } }
};

/**
 * Runs the Arabic section and puts the browser's language, theme and files back afterwards.
 *
 * @param {object} page The smoke test's own tools.
 * @param {Function} page.cdp Sends a DevTools command.
 * @param {Function} page.evaluate Runs an expression in the page and returns its value.
 * @param {Function} page.until Waits for an expression to become truthy.
 * @param {string} page.base The address of the test server.
 * @param {Function} page.serve Answers a path with a text in place of the file (null: the file
 *   again).
 * @param {Function} page.shot Saves a picture in artifacts/.
 * @returns {Promise<void>} Resolves when every check has passed.
 * @throws {Error} When one fails.
 */
export async function arabicSmoke({ cdp, evaluate, until, base, serve, shot }) {
  const size = (width, height = 900) =>
      cdp('Emulation.setDeviceMetricsOverride', {
        width,
        height,
        deviceScaleFactor: 1,
        mobile: false
      }),
    theme = value =>
      cdp('Emulation.setEmulatedMedia', {
        features: [{ name: 'prefers-color-scheme', value }]
      }),
    pause = ms => new Promise(resolve => setTimeout(resolve, ms));
  const guide = readFileSync(guideSource('en'), 'utf8'),
    guides = { en: guide, ar: standInGuide(guide) };
  serve('/_locales/ar/messages.json', standInMessages());
  serve('/guide.html', guidePage('en', guides));
  serve('/guide.ar.html', guidePage('ar', guides));
  // navigator.language, which i18n.js reads where there is no chrome.i18n, follows this header.
  const { userAgent } = await cdp('Browser.getVersion');
  await cdp('Network.setUserAgentOverride', { userAgent, acceptLanguage: 'ar' });
  try {
    await cdp('Page.navigate', { url: base + '/seed.html' });
    await until(`document.title === 'Legacy data fixture' && navigator.language === 'ar'`);
    await evaluate(`(async()=>{const db=await import('./library/db.js'),canvas=new OffscreenCanvas(320,180),c=canvas.getContext('2d');c.fillStyle='navy';c.fillRect(0,0,320,180);
      const blob=await canvas.convertToBlob({type:'image/png'});
      for(const s of ${JSON.stringify(SESSIONS)}){if(s.platform!=='local')s.frames=[{id:'shot',seconds:40,capturedAt:0,reason:'Manual capture',blob}];await db.saveSession(s);}
      await db.putAsset(${JSON.stringify('asset:' + SOURCE)},new Blob(['x'],{type:'text/plain'}));
      await db.saveJob(${JSON.stringify(TASK)});
      await db.put('engine-state',{...(await db.get('engine-state')),running:true,sessionId:${JSON.stringify(LESSON)},tabId:1,message:''});})()`);
    const english = new Set();
    /**
     * Adds to `english` what the open page still shows in English, but for names and the fixture's
     * own texts.
     *
     * @returns {Promise<void>} Resolves once read.
     */
    const collectEnglish = async () => {
      for (const text of await evaluate(`(()=>{const out=[],walk=document.createTreeWalker(document.body,NodeFilter.SHOW_TEXT);
        while(walk.nextNode()){const n=walk.currentNode,e=n.parentElement;if(!n.data.trim()||e.closest('script,style,pre,code,kbd,.katex,[dir=ltr]')||!e.getClientRects().length)continue;out.push(n.data.trim().replace(/\\s+/g,' '));}
        for(const e of document.querySelectorAll('[placeholder]'))if(e.getClientRects().length)out.push(e.placeholder);return out;})()`))
        if (
          /[A-Za-z]{2}/.test(text.replace(NAMES, '')) &&
          !JSON.stringify(SESSIONS).includes(text.slice(0, 40))
        )
          english.add(text.slice(0, 80));
    };
    /**
     * Checks that nothing makes the page or a part of it scroll sideways.
     *
     * @param {string} what The place, for the message.
     * @param {string} [selector] The part; the whole page without it.
     * @returns {Promise<void>} Resolves when it fits.
     */
    const fits = async (what, selector) => {
      const over = await evaluate(
        `(()=>{const box=${selector ? `document.querySelector(${JSON.stringify(selector)})` : 'document.documentElement'},wide=box.scrollWidth-${selector ? 'box.clientWidth' : 'innerWidth'};if(wide<=0)return null;const r=box.getBoundingClientRect(),left=${selector ? 'r.left' : '0'},right=${selector ? 'r.right' : 'innerWidth'};return {wide,by:[...box.querySelectorAll('*')].filter(e=>{const b=e.getBoundingClientRect();return b.width&&(b.left<left-1||b.right>right+1)}).slice(0,6).map(e=>e.localName+'#'+e.id+'.'+e.className+' '+e.textContent.trim().slice(0,30))};})()`
      );
      assert.equal(over, null, `Horizontal overflow, ${what}: ${JSON.stringify(over)}`);
    };
    /**
     * Checks the Arabic type rules on what the page shows now, still in English or not. A line
     * height of "normal" is wrong too.
     *
     * @param {string} what The place, for the message.
     * @returns {Promise<void>} Resolves when the type is right.
     */
    const typeIsRight = async what => {
      const wrong =
        await evaluate(`(()=>{const out=[],walk=document.createTreeWalker(document.body,NodeFilter.SHOW_TEXT);
        while(walk.nextNode()){const n=walk.currentNode,e=n.parentElement;if(!/\\p{L}/u.test(n.data)||!e.getClientRects().length||e.closest('option,code,pre,kbd,.katex'))continue;
          const s=getComputedStyle(e),size=parseFloat(s.fontSize),line=parseFloat(s.lineHeight);
          if(size<12||!(line>=size*1.599)||parseFloat(s.letterSpacing))out.push([e.localName,e.id,e.className,s.fontSize,s.lineHeight,s.letterSpacing,n.data.trim().slice(0,20)].join(' '));}
        return [...new Set(out)];})()`);
      assert.deepEqual(wrong, [], `Arabic type, ${what}`);
    };
    for (const [width, docked] of [
      [360, true],
      [390, false],
      [1240, false]
    ])
      for (const mode of ['light', 'dark']) {
        const at = `${width}px${docked ? ' docked' : ''}, ${mode}`,
          picture = `lectrail-arabic-${docked ? 'docked' : width}-${mode}`;
        await size(width);
        await theme(mode);
        await cdp('Page.navigate', { url: base + '/seed.html' });
        await until(`document.title === 'Legacy data fixture'`);
        await cdp('Page.navigate', {
          url: `${base}/workbench.html?tab=1&session=${LESSON}${docked ? '&docked=1' : ''}`
        });
        await until(
          `document.querySelectorAll('#preview .note-section').length === 2 && !document.getElementById('taskBanner').hidden && document.querySelectorAll('#sessionList .lesson-item').length > 1 && !!document.getElementById('appVersion').textContent && document.getElementById('dockPanel').hidden === ${docked}`
        );
        assert.deepEqual(
          await evaluate(
            `[document.documentElement.dir,document.documentElement.lang,document.body.classList.contains('docked')]`
          ),
          ['rtl', 'ar', docked]
        );
        // The four tabs show whole, first to last from the right, and the arrow keys follow what
        // the learner sees: Left moves to the tab on the left.
        const tabs = () =>
          evaluate(
            `(()=>{const bar=document.querySelector('.view-tabs'),all=[...bar.querySelectorAll('[role=tab]')],box=bar.getBoundingClientRect(),rects=all.map(t=>t.getBoundingClientRect());return {over:bar.scrollWidth-bar.clientWidth,inside:rects.every(r=>r.left>=box.left-1&&r.right<=box.right+1),lefts:rects.map(r=>Math.round(r.left)),selected:all.findIndex(t=>t.getAttribute('aria-selected')==='true'),focus:all.indexOf(document.activeElement)};})()`
          );
        const press = async key => {
          for (const type of ['keyDown', 'keyUp'])
            await cdp('Input.dispatchKeyEvent', {
              type,
              key,
              code: key,
              windowsVirtualKeyCode: key === 'ArrowLeft' ? 37 : 39
            });
        };
        let bar = await tabs();
        assert.ok(bar.over <= 0 && bar.inside, `The tabs fit, ${at}: ${JSON.stringify(bar)}`);
        assert.deepEqual(
          bar.lefts,
          bar.lefts.toSorted((a, b) => b - a),
          `The tabs run right to left, ${at}`
        );
        await evaluate(`document.getElementById('tab-notes').focus()`);
        for (const [key, to] of [
          ['ArrowLeft', 1],
          ['ArrowLeft', 2],
          ['ArrowRight', 1],
          ['ArrowRight', 0]
        ]) {
          const before = bar.lefts[bar.selected];
          await press(key);
          bar = await tabs();
          assert.deepEqual([bar.selected, bar.focus], [to, to], `${key}, ${at}`);
          assert.equal(
            bar.lefts[to] < before,
            key === 'ArrowLeft',
            `${key} moves on screen, ${at}`
          );
        }
        // Code, times, formulas and keys read left to right; each line of a note in its own
        // direction, with its marker on that side.
        const reads =
          await evaluate(`(()=>{const direction=e=>getComputedStyle(e).direction,all=s=>[...document.querySelectorAll(s)],section=document.querySelector('#preview .note-section');
          return {ltr:all('#preview pre,#preview code,#preview .source-time,#preview .katex,kbd').filter(e=>direction(e)!=='ltr').length,
            code:all('#preview pre').length,times:all('#preview .source-time').map(e=>e.textContent),
            clock:getComputedStyle(document.getElementById('time')).unicodeBidi,
            lines:[...section.querySelectorAll('li')].map(direction),body:direction(section.querySelector('.note-body')),
            rail:section.getBoundingClientRect().right-section.querySelector('h3').getBoundingClientRect().right>0};})()`);
        assert.equal(reads.ltr, 0, `Code and times read left to right, ${at}`);
        assert.ok(reads.code >= 1);
        assert.deepEqual(reads.times.slice(0, 2), ['0:30', '1:02:05']);
        assert.equal(reads.clock, 'plaintext');
        assert.deepEqual(reads.lines, ['rtl', 'rtl', 'ltr', 'rtl'], `Note lines, ${at}`);
        assert.equal(reads.body, 'rtl', `A note's code and links don't turn it, ${at}`);
        assert.ok(reads.rail, `The note timeline is on the right, ${at}`);
        await fits(`Notes, ${at}`);
        await typeIsRight(`Notes, ${at}`);
        await collectEnglish();
        await shot(picture);
        if (docked) {
          await evaluate(`document.getElementById('moreControls').click()`);
          await fits(`More, ${at}`);
          await evaluate(`document.getElementById('moreControls').click()`);
        }
        await evaluate(`document.getElementById('editNotes').click()`);
        await until(`!!document.querySelector('#preview .section-edit')`);
        await fits(`Editing, ${at}`);
        const tops = await evaluate(sectionTops());
        assert.deepEqual(tops.off, [], `The first row of each section is level, ${at}`);
        assert.ok(tops.measured > 2);
        await evaluate(`document.getElementById('editNotes').click()`);
        for (const view of ['evidence', 'course', 'study']) {
          await evaluate(
            `document.getElementById('tab-${view}').click();for(const d of document.querySelectorAll('#panel-${view} details'))d.open=true`
          );
          await pause(400);
          await fits(`${view}, ${at}`);
          await typeIsRight(`${view}, ${at}`);
          await collectEnglish();
        }
        await evaluate(`document.getElementById('tab-notes').click()`);
        // Every dialog, with its parts open and its warnings shown.
        const dialogs = await evaluate(`[...document.querySelectorAll('dialog')].map(d=>d.id)`);
        assert.ok(dialogs.length >= 9);
        for (const id of dialogs) {
          await evaluate(
            id === 'preferencesDialog'
              ? `document.getElementById('openSettings').click()`
              : `document.getElementById('${id}').showModal()`
          );
          await until(`document.getElementById('${id}').open`);
          await evaluate(
            `(()=>{const d=document.getElementById('${id}');if(d.id==='preferencesDialog'){const m=d.querySelector('[name=noteMode]');m.value='hybrid';m.dispatchEvent(new Event('change',{bubbles:true}));}for(const x of d.querySelectorAll('details'))x.open=true;for(const x of d.querySelectorAll('.notice,meter'))x.hidden=false;d.scrollTop=0;})()`
          );
          await pause(150);
          await fits(`${id}, ${at}`, '#' + id);
          await fits(`page behind ${id}, ${at}`);
          await typeIsRight(`${id}, ${at}`);
          await collectEnglish();
          if (id === 'preferencesDialog') {
            await shot(`${picture}-preferences`);
            await evaluate(`document.getElementById('aiSettings').scrollIntoView()`);
            await shot(`${picture}-ai-notes`);
          }
          await evaluate(`document.getElementById('${id}').close()`);
        }
        await evaluate(`document.getElementById('openCourses').click()`);
        await until(`document.querySelectorAll('#courseList .course-card').length > 0`);
        await fits(`Courses, ${at}`);
        assert.equal(
          await evaluate(
            `[...document.querySelectorAll('.course-facts dd')].every(e=>getComputedStyle(e).unicodeBidi==='plaintext')`
          ),
          true,
          `Prices read left to right, ${at}`
        );
        await typeIsRight(`Courses, ${at}`);
        await collectEnglish();
        await shot(`${picture}-courses`);
        await evaluate(`document.getElementById('openJourney').click()`);
        await pause(300);
        await fits(`Your journey, ${at}`);
        await evaluate(`document.getElementById('closeJourney').click()`);
        // An English lecture in the Arabic window.
        if (!docked) continue;
        await until(
          `(b=>{b?.click();return !!b;})([...document.querySelectorAll('.lesson-item')].find(b=>b.textContent.includes('Is a bigger step')))`
        );
        await until(`document.getElementById('activeTitle').textContent.startsWith('Is a bigger')`);
        await fits(`An English lecture, ${at}`);
        await shot(`${picture}-english-notes`);
      }
    // The usage guide in Arabic, opened by the interface's link, and each guide's way to the other.
    assert.equal(
      await evaluate(`document.querySelector('footer a[href^="guide"]').getAttribute('href')`),
      'guide.ar.html'
    );
    for (const width of [1240, 390]) {
      await size(width);
      await cdp('Page.navigate', { url: `${base}/guide.ar.html` });
      await until(`document.dir === 'rtl' && document.querySelectorAll('main h2').length > 0`);
      await fits(`the Arabic guide, ${width}px`);
      assert.deepEqual(
        await evaluate(
          `({lang:document.documentElement.lang,other:document.querySelector('header .language').getAttribute('href'),lost:[...document.querySelectorAll('nav a')].filter(a=>document.querySelector(a.getAttribute('href'))?.textContent!==a.textContent).length,code:[...document.querySelectorAll('main code')].filter(e=>getComputedStyle(e).direction!=='ltr').length,navRight:${width} < 850 || document.querySelector('nav').getBoundingClientRect().right===innerWidth-(innerWidth-document.documentElement.clientWidth)})`
        ),
        { lang: 'ar', other: 'guide.html', lost: 0, code: 0, navRight: true }
      );
      await typeIsRight(`the Arabic guide, ${width}px`);
      if (width === 1240) await shot('lectrail-arabic-guide');
      await cdp('Page.navigate', { url: `${base}/guide.html` });
      await until(`document.querySelector('header .language')?.textContent === 'العربية'`);
      await fits(`the English guide's link, ${width}px`);
    }
    // A source page.
    for (const width of [1240, 390]) {
      await size(width);
      await cdp('Page.navigate', { url: `${base}/resource.html?id=${SOURCE}` });
      await until(`document.querySelectorAll('#sourceText section').length === 1`);
      assert.equal(await evaluate(`document.dir`), 'rtl');
      await fits(`a source, ${width}px`);
      await typeIsRight(`a source, ${width}px`);
      await collectEnglish();
      if (width === 1240) await shot('lectrail-arabic-source');
    }
    console.log(
      'Arabic smoke passed: right to left at 360 px docked, 390 px and 1240 px, light and dark: the study window, every dialog, Preferences, Courses, a source and the guide without sideways scroll; tabs whole, arrow keys as seen, code and times left to right, each note line in its own direction, Arabic type rules.'
    );
    console.log(
      english.size
        ? `Still English in the Arabic interface (${english.size}):\n  ${[...english].toSorted().join('\n  ')}`
        : 'Nothing is still English in the Arabic interface.'
    );
  } finally {
    // The browser's own language, theme and files again.
    await cdp('Network.setUserAgentOverride', { userAgent: '' });
    await cdp('Emulation.setEmulatedMedia', { features: [] });
    for (const path of ['/_locales/ar/messages.json', '/guide.html', '/guide.ar.html'])
      serve(path, null);
  }
}
