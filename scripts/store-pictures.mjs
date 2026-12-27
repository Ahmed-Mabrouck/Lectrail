/**
 * @file The pictures of the documentation and the Chrome Web Store (`npm run pictures`), taken from
 * the real pages in headless Chrome, in English and in Arabic.
 *
 * - `dist/store-pictures/`: the store's, at the 1280×800 it asks for, and its 440×280 tile. Not in
 *   the repository.
 * - `docs/images/<language>-….png`: those of them that the documents show too.
 * - `docs/images/guide/<language>-….png`: one part of the window each, for the README and the guides.
 *
 * The lecture is the sample lecture that ships with Lectrail. The courses, the usage, the answer and
 * the lesson page are invented, and no real site is shown.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { SAMPLE } from '../extension/notes/sample-lecture.js';
import { DEFAULTS } from '../extension/shared/settings.js';
import { NOTE_AR } from './store-note-ar.mjs';

const out = new URL('../docs/images/', import.meta.url);
const store = new URL('../dist/store-pictures/', import.meta.url);
const DAY = 24 * 3600 * 1000;
/**
 * The pictured lesson's id. A deleted lesson's id is never used again, so each language has its own.
 *
 * @param {string} language `en` or `ar`.
 * @returns {string}
 */
const lessonId = language => `picture-${language}`;
const TEXTS = {
  en: {
    dir: 'ltr',
    subject: 'Computer science',
    course: 'Algorithms, step by step',
    lesson: SAMPLE.lesson,
    section: 'Searching',
    path: 'Interview preparation',
    personal: 'Try it by hand with 16 numbers before the quiz.',
    note: SAMPLE.result,
    others: ['Node.js from the ground up', 'Statistics for data work', 'Design basics'],
    subjects: ['Programming', 'Data', 'Design'],
    noted: [
      [
        [
          'What Node.js is for',
          'Runs JavaScript outside the browser, and waits for files and the network without blocking.'
        ],
        [
          'Modules and imports',
          'Each file has its own scope. What another file needs has to be exported.'
        ],
        [
          'Reading a file',
          'Prefer the promise version: the blocking one stops every other request.'
        ],
        ['Streams', 'Handle a large file piece by piece, so memory stays flat.'],
        ['A small HTTP server', 'One function receives the request and writes the response.']
      ],
      [
        [
          'Mean and median',
          'The median is the middle value of a sorted list, so one extreme value barely moves it.'
        ],
        ['Spread', 'Two sets can share a mean and still look nothing alike.'],
        ['Histograms', 'The width of the bins decides what you see. Try more than one.'],
        ['Correlation', 'Two things that move together need not cause each other.'],
        ['Sampling', 'How the sample was picked matters more than how large it is.']
      ],
      [
        ['Contrast', 'The most important thing should differ most from what is around it.'],
        ['Spacing', 'Things that belong together stand closer together.'],
        ['Type scale', 'Four sizes are enough for most pages.'],
        ['Color with purpose', 'Keep one color for actions and use it for nothing else.'],
        ['Hierarchy', 'Squint: what still stands out is what people read first.']
      ]
    ],
    sections: ['Getting started', 'Searching', 'Sorting', 'Graphs'],
    page: 'Your course site',
    lectures: [
      'Binary search: throw half away',
      'Search in two dimensions',
      'Hash tables',
      'When to index'
    ],
    ask: 'Why does low move to middle + 1 and not to middle?',
    answer:
      'Because the middle was already checked and ruled out [S1]. If low stays on it, a range of two items stops shrinking: the middle is low again, and the loop never ends [S2].',
    practice: 'Search for 40 in the same eight numbers. Which positions do you look at?',
    practiceAnswer: 'Positions 3, 5 and 6: 17, 31, then 40.',
    search: 'sorted list'
  },
  ar: {
    dir: 'rtl',
    subject: 'علوم الحاسب',
    course: 'الخوارزميات خطوة بخطوة',
    lesson: 'البحث الثنائي: تخلَّص من النصف',
    section: 'البحث',
    path: 'التحضير للمقابلات',
    personal: 'أجرّبه يدويًا على 16 رقمًا قبل الاختبار.',
    note: { ...SAMPLE.result, ...NOTE_AR(SAMPLE.result) },
    others: ['Node.js من البداية', 'الإحصاء للعمل على البيانات', 'أساسيات التصميم'],
    subjects: ['البرمجة', 'البيانات', 'التصميم'],
    noted: [
      [
        ['ما فائدة Node.js', 'يشغّل JavaScript خارج المتصفح، وينتظر الملفات والشبكة دون أن يتوقف.'],
        ['الوحدات والاستيراد', 'لكل ملف نطاقه، وما يحتاج إليه ملف آخر يجب تصديره.'],
        ['قراءة ملف', 'فضِّل النسخة التي تعيد وعدًا، فالأخرى توقف كل طلب سواها.'],
        ['التدفقات', 'عالِج الملف الكبير جزءًا جزءًا ليبقى استهلاك الذاكرة ثابتًا.'],
        ['خادم HTTP صغير', 'دالة واحدة تستقبل الطلب وتكتب الرد.']
      ],
      [
        ['المتوسط والوسيط', 'الوسيط هو القيمة الوسطى في قائمة مرتّبة، فلا تكاد قيمة شاذة تحرّكه.'],
        ['التشتّت', 'قد يتساوى متوسطا مجموعتين ولا تتشابهان في شيء.'],
        ['المدرّج التكراري', 'عرض الفئات يحدد ما تراه، فجرِّب أكثر من عرض.'],
        ['الارتباط', 'شيئان يتحركان معًا لا يعني أن أحدهما سبب الآخر.'],
        ['العيّنات', 'طريقة اختيار العيّنة أهم من حجمها.']
      ],
      [
        ['التباين', 'أهم ما في الصفحة يجب أن يكون أكثرها اختلافًا عمّا حوله.'],
        ['المسافات', 'ما ينتمي إلى بعضه يقترب من بعضه.'],
        ['مقاسات الخط', 'أربعة مقاسات تكفي معظم الصفحات.'],
        ['لون له وظيفة', 'اجعل لونًا واحدًا للأزرار ولا تستخدمه لغيرها.'],
        ['التسلسل البصري', 'أغمض عينيك قليلًا: ما بقي ظاهرًا هو ما يُقرأ أولًا.']
      ]
    ],
    sections: ['البداية', 'البحث', 'الترتيب', 'الرسوم البيانية'],
    page: 'موقع الدورة',
    lectures: ['البحث الثنائي: تخلَّص من النصف', 'البحث في بُعدين', 'جداول التجزئة', 'متى تُنشئ فهرسًا'],
    ask: 'لماذا تنتقل low إلى middle + 1 لا إلى middle؟',
    answer:
      'لأن الوسط فُحص واستُبعد من قبل [S1]. فإن بقيت low عنده، توقف المجال المكوّن من عنصرين عن التقلّص: يعود الوسط إلى low نفسها ولا تنتهي الحلقة [S2].',
    practice: 'ابحث عن 40 في الأعداد الثمانية نفسها. ما المواضع التي تنظر فيها؟',
    practiceAnswer: 'المواضع 3 و5 و6: ‏17، ثم 31، ثم 40.',
    search: 'مرتّبة'
  }
};

/**
 * What a learner a few weeks in would have: the sample lecture, three more courses with some of their
 * lectures noted, and what the notes cost.
 *
 * @param {string} language `en` or `ar`.
 * @returns {{ lessons: object[], structures: Record<string, object>, ledger: object[] }} The lessons
 *   without their images, the courses' outlines, and a cost for each course.
 */
function library(language) {
  const x = TEXTS[language],
    lessons = [
      {
        ...SAMPLE,
        course: x.course,
        courseId: `algorithms-${language}`,
        lesson: x.lesson,
        module: x.section,
        section: x.section,
        sectionNumber: 2,
        lectureInSection: 1,
        order: 5,
        subject: x.subject,
        learningPath: x.path,
        personalNotes: x.personal,
        noteLanguage: language,
        processedCueIds: SAMPLE.cues.map(c => c.id),
        processedFrameIds: SAMPLE.frames.map(f => f.id),
        left: true,
        result: { ...x.note, sessionId: lessonId(language) },
        updated: new Date(Date.now() - 60000).toISOString()
      }
    ],
    structures = {},
    ledger = [];
  const course = (id, platform, title, subject, sizes, noted, cost, days, notes = []) => {
    structures[`structure:${platform}:${id}`] = {
      source: 'detected',
      updatedAt: new Date().toISOString(),
      sections: sizes.map((size, i) => ({
        number: i + 1,
        title: x.sections[i],
        count: size,
        lectures: []
      }))
    };
    for (let n = 1; n <= noted; n++) {
      const [heading, line] = notes[n - 1] ?? [`${x.sections[0]} ${n}`, notes[1][1]];
      lessons.push({
        ...SAMPLE,
        id: `${id}-${n}`,
        lessonId: `${id}-${n}`,
        identity: `${platform}:${id}-${n}`,
        platform,
        courseId: id,
        course: title,
        lesson: heading,
        subject,
        sectionNumber: 1,
        lectureInSection: n,
        order: n,
        frames: [],
        cues: [],
        left: true,
        result: {
          sessionId: `${id}-${n}`,
          summary: line,
          sections: [
            { id: `${id}-${n}-s1`, heading, body: '- ' + line, seconds: 0, evidenceIds: [] }
          ],
          screenshots: [],
          terms: [],
          questions: [],
          uncertainties: []
        },
        updated: new Date(Date.now() - days * DAY - n * 60000).toISOString()
      });
    }
    ledger.push({ courseId: id, course: title, cost });
  };
  course(`algorithms-${language}`, 'web', x.course, x.subject, [4, 4, 5, 7], 0, 0.21, 0);
  structures[`structure:web:algorithms-${language}`].sections[1].lectures = x.lectures.map(
    (title, i) => ({
      title,
      number: i + 1,
      lectureNumber: null,
      url: `https://course.example/${i}`
    })
  );
  course(
    `node-${language}`,
    'udemy',
    x.others[0],
    x.subjects[0],
    [8, 12, 9],
    21,
    0.64,
    1,
    x.noted[0]
  );
  course(
    `statistics-${language}`,
    'coursera',
    x.others[1],
    x.subjects[1],
    [6, 7, 7, 6],
    9,
    0.3,
    3,
    x.noted[1]
  );
  course(
    `design-${language}`,
    'youtube',
    x.others[2],
    x.subjects[2],
    [14],
    14,
    0.27,
    9,
    x.noted[2]
  );
  const id = lessonId(language);
  lessons[0] = { ...lessons[0], id, identity: 'web:' + id, platform: 'web' };
  return { lessons, structures, ledger };
}

/**
 * The lesson page of the docked picture: a plain player with the sample's drawing.
 *
 * @param {object} x One language's entry of `TEXTS`.
 * @param {string} panel The address of the panel beside it.
 * @returns {string} The page.
 */
const lessonPage = (x, panel) => `<!doctype html><meta charset="utf-8">
  <style>*{box-sizing:border-box}body{margin:0;display:flex;height:100vh;font:16px system-ui,sans-serif;background:#f4f5f7;color:#16181d}
  main{flex:1;min-width:0;padding:20px 24px}.bar{height:12px;width:150px;border-radius:6px;background:#d5d9e0;margin:4px 0 22px}
  .player{position:relative;background:#101216;border-radius:10px;overflow:hidden}.player img{display:block;width:100%}
  .controls{display:flex;align-items:center;gap:12px;padding:10px 14px;color:#fff;font:13px system-ui}.controls i{flex:1;height:4px;border-radius:2px;background:linear-gradient(90deg,#fff 52%,#5b616d 52%)}
  h1{font-size:21px;margin:20px 0 6px}p{margin:0;color:#555c68}iframe{width:400px;border:0;border-inline-start:1px solid #cdd2da}</style>
  <main><div class="bar" title="${x.page}"></div><div class="player"><img src="assets/sample-search.svg" alt=""><div class="controls" dir="ltr">❚❚ <span>1:34</span><i></i><span>3:00</span></div></div>
  <h1>${x.lesson}</h1><p>${x.course}</p></main><iframe src="${panel}"></iframe>`;

const tile = `<!doctype html><meta charset="utf-8"><style>body{margin:0;width:440px;height:280px;background:#16181d;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:20px;color:#fff;font:600 44px system-ui,sans-serif}
  div{display:flex;align-items:center;gap:16px}img{width:64px;height:64px}p{margin:0;font:400 18px system-ui,sans-serif;color:#c9ced8}</style><div><img src="assets/mark.svg" alt="">Lectrail</div><p>Mark the moment. Keep the note.</p>`;

/**
 * Takes every picture. The arguments are the browser test's own.
 *
 * @param {object} page
 * @param {(method: string, params?: object) => Promise<object>} page.cdp Sends Chrome a command.
 * @param {(code: string) => Promise<any>} page.evaluate Runs code in the page.
 * @param {(code: string) => Promise<void>} page.until Waits for an expression to be true.
 * @param {string} page.base The address the extension's files are served at.
 * @param {(path: string, body: string|null) => void} page.serve Serves a page, or with null stops.
 * @returns {Promise<void>}
 */
export async function storePictures({ cdp, evaluate, until, base, serve }) {
  await mkdir(new URL('guide/', out), { recursive: true });
  await mkdir(store, { recursive: true });
  const size = (width, height) =>
      cdp('Emulation.setDeviceMetricsOverride', {
        width,
        height,
        deviceScaleFactor: 1,
        mobile: false
      }),
    open = async url => {
      await cdp('Page.navigate', { url: base + '/' + url });
      await until(`document.readyState==='complete'`);
    },
    settled = () => new Promise(resolve => setTimeout(resolve, 700)),
    // One picture of the whole window, for the store, for the documents, or for both.
    picture = async (name, ...folders) => {
      await settled();
      const { data } = await cdp('Page.captureScreenshot', { format: 'png' });
      for (const folder of folders)
        await writeFile(new URL(name + '.png', folder), Buffer.from(data, 'base64'));
      console.log('Picture: ' + name + '.png');
    };
  await cdp('Emulation.setScrollbarsHidden', { hidden: true });
  const { userAgent } = await cdp('Browser.getVersion');
  await cdp('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-color-scheme', value: 'light' }]
  });
  const setLanguage = async language => {
    await cdp('Network.setUserAgentOverride', { userAgent, acceptLanguage: language });
    await open('seed.html');
    await until(`navigator.language.startsWith(${JSON.stringify(language)})`);
  };
  for (const language of ['en', 'ar']) {
    const x = TEXTS[language],
      { lessons, structures, ledger } = library(language);
    await size(1280, 800);
    await setLanguage(language);
    // An empty library, then this one. The drawings become the screenshots a recording keeps.
    await evaluate(`(async()=>{
      const db=await import('./library/db.js'),ledger=await import('./ai/ledger.js'),{settingsFrom}=await import('./notes/core.js');
      const old=(await db.sessions(true)).map(s=>s.id);for(const id of old)await db.patchSession(id,{deletedAt:new Date().toISOString()});if(old.length)await db.deleteLessonsForever(old);
      const drawn=async file=>{const img=new Image();img.src=file;await img.decode();const canvas=new OffscreenCanvas(1280,720);canvas.getContext('2d').drawImage(img,0,0,1280,720);return canvas.convertToBlob({type:'image/png'});};
      const DEFAULT_BUDGETS=settingsFrom({}).budgets,settings=settingsFrom({...${JSON.stringify(DEFAULTS)},noteMode:'hybrid',provider:'claude',noteLanguage:${JSON.stringify(language === 'ar' ? 'Arabic' : 'English')},budgets:{...DEFAULT_BUDGETS,claude:{credit:20,capPercent:95,resetDay:1}}});
      await db.put('settings',settings);await db.put('welcome',{state:'done'});
      for(const [key,value] of Object.entries(${JSON.stringify(structures)}))await db.put(key,value);
      for(const s of ${JSON.stringify(lessons.toReversed())}){s.frames=await Promise.all(s.frames.map(async ({file,...f})=>({...f,reason:'Visual change candidate',blob:await drawn(file)})));await db.saveSession(s);}
      for(const row of ${JSON.stringify(ledger)}){const model='claude-haiku-5-5';await db.appendLedger({...ledger.ledgerRow({at:Date.now()-60000,provider:'claude',model,step:'live',lecture:'',lectureId:'',usage:{input:1,output:1},...row},settings.prices),cost:row.cost});}
      localStorage.setItem('__chromeLocal',JSON.stringify({'apiKey:claude':'x'}));
      const vault=await(await navigator.storage.getDirectory()).getDirectoryHandle('Knowledge',{create:true});await vault.getDirectoryHandle('.obsidian',{create:true});await db.put('vault',vault);await db.put('vault-id','picture-vault');
      await db.put('engine-state',{running:false,message:''});
    })()`);
    const lesson = `workbench.html?tab=1&session=${lessonId(language)}`,
      ready = `document.querySelectorAll('#preview .note-section').length===5`;
    await open(lesson);
    await until(ready);
    // Focus hides the library; the note starts near the top.
    await evaluate(
      `document.getElementById('focusMode').click();document.querySelector('.view-tabs').scrollIntoView();document.querySelector('.view-tabs').scrollIntoView();`
    );
    await picture(`${language}-1-notes`, store, out);

    serve(
      '/picture.html',
      lessonPage(x, `${lesson}&docked=1`).replace(
        '<!doctype html>',
        `<!doctype html><html dir="${x.dir}" lang="${language}">`
      )
    );
    await open('picture.html');
    await until(
      `(()=>{const d=document.querySelector('iframe').contentDocument;return d&&d.querySelectorAll('#preview .note-section').length===5;})()`
    );
    // What stands above the notes can still change its height.
    await settled();
    await evaluate(
      `document.querySelector('iframe').contentDocument.querySelectorAll('#preview .note-section')[1].scrollIntoView()`
    );
    await picture(`${language}-2-beside-a-lesson`, store, out);
    serve('/picture.html', null);

    await open(lesson);
    await until(ready);
    await evaluate(`document.getElementById('openCourses').click()`);
    await until(`document.querySelectorAll('#courseList .course-card').length===4`);
    await picture(`${language}-3-courses`, store, out);

    await open(lesson);
    await until(ready);
    await evaluate(`document.getElementById('openSettings').click()`);
    await until(`document.getElementById('preferencesDialog').open`);
    await until(`/\\$/.test(document.getElementById('noteCost').textContent)`);
    await evaluate(`document.querySelector('[name=noteMode]').closest('label').scrollIntoView()`);
    await picture(`${language}-4-preferences`, store);
    // The dark theme, for the README.
    if (language === 'en') {
      await cdp('Emulation.setEmulatedMedia', {
        features: [{ name: 'prefers-color-scheme', value: 'dark' }]
      });
      await open(lesson);
      await until(ready);
      await evaluate(
        `document.getElementById('focusMode').click();document.querySelectorAll('#preview .note-section')[2].scrollIntoView();`
      );
      await picture('guide/en-dark', out);
      await cdp('Emulation.setEmulatedMedia', {
        features: [{ name: 'prefers-color-scheme', value: 'light' }]
      });
    }
    await guidePictures(language, { open, until, evaluate, cdp });
  }
  await size(440, 280);
  serve('/picture.html', tile);
  await open('picture.html');
  await picture('tile', store);
  serve('/picture.html', null);
}

/**
 * The guides' pictures: one part of the window each, larger than life so text stays sharp. They use
 * the library `storePictures` has just made.
 *
 * @param {string} language `en` or `ar`, whose library is there.
 * @param {object} page `storePictures`'s helpers: `open`, `until`, `evaluate` and `cdp`.
 * @returns {Promise<void>}
 */
async function guidePictures(language, { open, until, evaluate, cdp }) {
  const folder = new URL('guide/', out);
  // The picture of the box around some elements, with a margin, at most `height` high.
  const shoot = async (name, selectors, { height = 1600, margin = 8 } = {}) => {
    await new Promise(resolve => setTimeout(resolve, 500));
    const box = await evaluate(`(()=>{
      const boxes=${JSON.stringify([selectors].flat())}.map(s=>document.querySelector(s).getBoundingClientRect());
      const left=Math.min(...boxes.map(b=>b.left)),top=Math.min(...boxes.map(b=>b.top));
      return {x:left+scrollX,y:top+scrollY,width:Math.max(...boxes.map(b=>b.right))-left,height:Math.max(...boxes.map(b=>b.bottom))-top};
    })()`);
    const { data } = await cdp('Page.captureScreenshot', {
      format: 'png',
      clip: {
        x: Math.max(0, box.x - margin),
        y: Math.max(0, box.y - margin),
        width: box.width + 2 * margin,
        height: Math.min(box.height, height) + 2 * margin,
        scale: 1
      }
    });
    await writeFile(new URL(name + '.png', folder), Buffer.from(data, 'base64'));
    console.log('Picture: docs/images/guide/' + name + '.png');
  };
  const click = id => evaluate(`document.getElementById(${JSON.stringify(id)}).click()`);
  const x = TEXTS[language],
    id = lessonId(language),
    lesson = `workbench.html?tab=1&session=${id}`,
    ready = `document.querySelectorAll('#preview .note-section').length===5`;
  await cdp('Emulation.setDeviceMetricsOverride', {
    width: 1100,
    height: 2400,
    deviceScaleFactor: 1.5,
    mobile: false
  });
  await open('seed.html');
  const at = Date.now() - 3600000;
  await evaluate(`(async()=>{
      const db=await import('./library/db.js');
      const s=await db.get('session:${id}',false),notes=s.result.sections;
      const source=(n,i)=>({id:n,sessionId:s.id,lesson:s.lesson,course:s.course,url:s.url,seconds:notes[i].seconds,text:notes[i].body.split('\\n')[0].replace(/^- /,''),kind:'note'});
      await db.put('chat:'+s.id+':lesson:'+s.platform+':'+s.courseId,[{id:'answer',question:${JSON.stringify(x.ask)},sources:[source('S1',1),source('S2',2)],created:${at},
        result:{answer:${JSON.stringify(x.answer)},citationIds:['S1','S2'],practice:${JSON.stringify(x.practice)},practiceAnswer:${JSON.stringify(x.practiceAnswer)}}}]);
    })()`);
  await open(lesson);
  await until(ready);
  await shoot(`${language}-note-section`, [
    '#preview .note-section:nth-of-type(2)',
    '#preview .note-section:nth-of-type(3)'
  ]);
  await shoot(`${language}-controls`, '.lesson-control');
  await click('tab-evidence');
  await shoot(`${language}-evidence`, '#panel-evidence section');
  await click('tab-course');
  await shoot(`${language}-organize`, '#panel-course section');
  await shoot(`${language}-gemini-notebook`, '#notebookUploads');
  await click('tab-study');
  await shoot(`${language}-ask`, '#panel-study section');
  // The review queue stays on from one language to the next, and its button is a switch.
  await evaluate(
    `document.getElementById('reviewCard').childElementCount||document.getElementById('enableReview').click()`
  );
  await until(`document.getElementById('reviewCard').childElementCount>0`);
  await shoot(`${language}-review`, '#panel-study section:nth-of-type(2)');
  await open(lesson);
  await until(ready);
  await click('searchKnowledge');
  await evaluate(
    `document.getElementById('knowledgeQuery').value=${JSON.stringify(x.search)};document.getElementById('knowledgeSearchForm').requestSubmit()`
  );
  await until(`document.getElementById('knowledgeResults').childElementCount>0`);
  await shoot(`${language}-search`, '#knowledgeDialog', { height: 900 });
  await open(lesson);
  await until(ready);
  await click('redraftNotes');
  await until(`document.getElementById('redraftDialog').open`);
  await shoot(`${language}-redraft`, '#redraftDialog');
  await open(lesson);
  await until(ready);
  await click('openSettings');
  await until(`document.getElementById('preferencesDialog').open`);
  await until(`/\\$/.test(document.getElementById('noteCost').textContent)`);
  await evaluate(`document.getElementById('aiSettings').scrollIntoView()`);
  await shoot(`${language}-ai-settings`, '#aiSettings', { height: 1000 });
  await open(lesson);
  await until(ready);
  await click('openJourney');
  await shoot(`${language}-journey`, '#journeyPanel');
  await click('openRecovery');
  await until(`document.getElementById('recoveryDialog').open`);
  await shoot(`${language}-backup`, '#recoveryDialog');
  // The first steps as they stand on the first day: no vault, no key.
  await evaluate(`(async()=>{
    const db=await import('./library/db.js');
    await db.put('settings',{...await db.get('settings'),noteMode:'off'});await db.remove('vault');await db.remove('vault-id');localStorage.removeItem('__chromeLocal');
  })()`);
  await open(lesson);
  await until(ready);
  await click('openWelcome');
  await shoot(`${language}-setup`, '#welcomePanel');
}
