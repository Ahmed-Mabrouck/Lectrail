/**
 * @file The browser smoke test's section for a fresh or updated install, run by `npm run
 * test:browser`: what somebody sees who has just installed Lectrail or just updated it, and whether
 * it can be used without a mouse. It runs on http://localhost, which is another site than the rest
 * of the smoke test (127.0.0.1), so it starts with an empty library. No key, no AI answer and no
 * request to another host is used.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { sectionTops } from '../support/section-top.mjs';
import { accessibilityProblems } from './accessibility.mjs';

const library = JSON.parse(
  readFileSync(new URL('../fixtures/stored-library.json', import.meta.url), 'utf8')
);
// Words that must never leave in a diagnostics report.
const PLANTED = 'Quetzal';
const KEYS = { Tab: 9, Enter: 13, Escape: 27, ArrowRight: 39, ArrowLeft: 37 };

/**
 * Checks first run, the sample lecture, diagnostics, page and storage warnings and keyboard use.
 *
 * @param {object} page The smoke test's own tools.
 * @param {Function} page.cdp Sends a DevTools command.
 * @param {Function} page.evaluate Runs an expression in the page and returns its value.
 * @param {Function} page.until Waits for an expression to become truthy.
 * @param {string} page.base The address of the test server.
 * @param {Function} page.shot Saves a picture in artifacts/.
 * @returns {Promise<void>} Resolves when every check has passed.
 * @throws {Error} When one fails.
 */
export async function releaseSmoke({ cdp, evaluate, until, base, shot }) {
  const site = base.replace('127.0.0.1', 'localhost'),
    pause = ms => new Promise(resolve => setTimeout(resolve, ms)),
    size = (width, height = 900) =>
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
    press = async (key, modifiers = 0) => {
      const event = { key, code: key, modifiers, windowsVirtualKeyCode: KEYS[key] };
      await cdp('Input.dispatchKeyEvent', {
        type: key === 'Enter' ? 'keyDown' : 'rawKeyDown',
        ...event,
        ...(key === 'Enter' ? { text: '\r' } : {})
      });
      await cdp('Input.dispatchKeyEvent', { type: 'keyUp', ...event });
    },
    stored = key =>
      evaluate(`(async()=>(await import('./library/db.js')).get(${JSON.stringify(key)}))()`),
    store = (key, value) =>
      evaluate(
        `(async()=>{await (await import('./library/db.js')).put(${JSON.stringify(key)},${JSON.stringify(value)});})()`
      ),
    text = id => evaluate(`document.getElementById(${JSON.stringify(id)}).textContent`),
    // A page of this site, drawn. A new document each time, also at the address it is at.
    go = async (path, ready) => {
      await evaluate(`window.__leaving = true`);
      await cdp('Page.navigate', { url: site + path });
      await until(`!window.__leaving && document.readyState === 'complete' && (${ready})`);
    },
    fits = async what =>
      assert.equal(
        await evaluate(`document.documentElement.scrollWidth <= innerWidth`),
        true,
        `${what} is wider than its window`
      ),
    scan = async what =>
      assert.deepEqual(await evaluate(`(${accessibilityProblems})(document.body)`), [], what);

  /* ------------------------------- First run ------------------------------- */
  await size(1240);
  await theme('light');
  await cdp('Page.navigate', { url: site + '/workbench.html' });
  await until(
    `location.hostname === 'localhost' && !document.getElementById('welcomePanel')?.hidden`
  );
  assert.equal(await evaluate(`document.activeElement === document.body`), true, 'takes no focus');
  assert.equal(await stored('welcome'), undefined, 'showing the steps stores nothing');
  assert.equal(await text('notices'), '', 'a fresh install has nothing new to tell');
  await scan('First run');
  await shot('lectrail-welcome');
  const openStep = `document.querySelector('#welcomePanel [aria-expanded="true"]')?.closest('[data-step]').dataset.step`;
  await until(`${openStep} === 'vault'`);
  await evaluate(`document.querySelector('[data-step=vault] [data-skip]').click()`);
  await until(`${openStep} === 'service'`);
  assert.equal(
    await evaluate(`document.activeElement.closest('[data-step]').dataset.step`),
    'service',
    'the step that opens has the focus'
  );
  await evaluate(`document.querySelector('[name=welcomeService][value=openai]').click()`);
  await until(
    `(async()=>(await (await import('./library/db.js')).get('settings'))?.provider === 'openai')()`
  );
  await evaluate(`document.getElementById('welcomeServiceNext').click()`);
  await until(`${openStep} === 'key'`);
  // The key is typed in Preferences only: the one place that stores one.
  await evaluate(`document.getElementById('welcomeKey').focus()`);
  await press('Enter');
  await until(`document.getElementById('preferencesDialog').open`);
  assert.equal(
    await evaluate(`document.querySelector('[name=aiProvider]:checked').value`),
    'openai'
  );
  await press('Escape');
  await until(`!document.getElementById('preferencesDialog').open`);
  await until(`document.activeElement.id === 'welcomeKey'`);
  await evaluate(`document.querySelector('[data-step=key] [data-skip]').click()`);
  await until(`${openStep} === 'mode'`);
  assert.equal(
    await evaluate(`document.querySelector('[name=welcomeMode]:checked').value`),
    'off',
    'Note mode stays Off until you pick another'
  );
  await evaluate(`document.getElementById('welcomeModeNext').click()`);
  await until(`${openStep} === 'sample'`);
  await evaluate(`document.getElementById('welcomeFinish').click()`);
  await until(`document.getElementById('welcomePanel').hidden`);
  assert.equal((await stored('welcome')).state, 'done');
  assert.equal((await stored('settings')).noteMode, 'off');
  await go(
    '/workbench.html',
    `document.getElementById('sampleLibrary') && !document.getElementById('sampleLibrary').hidden`
  );
  assert.equal(await evaluate(`document.getElementById('welcomePanel').hidden`), true);
  // The learner can ask for the steps again.
  await evaluate(`document.getElementById('openWelcome').click()`);
  await until(
    `!document.getElementById('welcomePanel').hidden && document.activeElement.id === 'welcomeTitle'`
  );
  console.log(
    'First run passed: the steps show on an empty install without taking the focus, each can be skipped, the key is asked in Preferences only, Note mode stays Off, and they come back when asked for.'
  );

  /* ------------------------------- The sample ------------------------------- */
  for (const [width, scheme] of [
    [360, 'dark'],
    [1240, 'light']
  ]) {
    await size(width);
    await theme(scheme);
    await go('/sample.html', `document.querySelectorAll('#sampleNote .note-section').length > 1`);
    await fits(`The sample lecture at ${width}`);
    await scan('Sample lecture');
    await go('/privacy.html', `document.querySelector('h1')`);
    await fits(`What leaves your computer at ${width}`);
    await scan('What leaves your computer');
  }
  // Both pages with the real Arabic texts: right to left, and no line left in English. A line that
  // is only names, code or numbers has nothing to translate. The sample's lecture is in English, so
  // its title, captions and note are too.
  const { userAgent } = await cdp('Browser.getVersion');
  await cdp('Network.setUserAgentOverride', { userAgent, acceptLanguage: 'ar' });
  for (const [page, ready] of [
    ['/privacy.html', `document.querySelector('h1')`],
    ['/sample.html', `document.querySelectorAll('#sampleNote .note-section').length > 1`]
  ]) {
    await go(page, `${ready} && document.documentElement.dir === 'rtl'`);
    await size(360);
    await fits(`${page} in Arabic at 360`);
    assert.deepEqual(
      await evaluate(
        `[...document.querySelectorAll('h1,h2,h3,p,li,td,th,dt,dd,a,button,summary,label,caption,title')]
          .filter(x => !x.closest('#sampleTitle,#sampleCard,#sampleCues,#sampleNote,[hidden]'))
          .map(x => x.textContent.trim())
          .filter(x => /[A-Za-z]{2,}\\s+[a-z]{2,}/.test(x) && !/[\\u0600-\\u06ff]/.test(x))`
      ),
      [],
      `${page}: every text is in Arabic`
    );
  }
  await cdp('Network.setUserAgentOverride', { userAgent, acceptLanguage: 'en-US,en' });
  await go('/sample.html', `document.querySelectorAll('#sampleNote .note-section').length > 1`);
  const sampleTops = await evaluate(sectionTops('#sampleNote'));
  assert.deepEqual(
    sampleTops.off,
    [],
    'The times of the sample note are level with their diamonds'
  );
  assert.ok(sampleTops.measured > 1);
  await evaluate(`document.getElementById('sampleReplay').click()`);
  await until(`!document.getElementById('sampleFinish').disabled`);
  await evaluate(`document.getElementById('sampleFinish').click()`);
  await until(`document.getElementById('sampleFinish').disabled`);
  await evaluate(`document.getElementById('sampleMarkdown').click()`);
  await until(`document.getElementById('sampleMarkdown').getAttribute('aria-pressed') === 'true'`);
  assert.match(await text('sampleNote'), /^---\n[\s\S]*## Key ideas/);
  await evaluate(`document.getElementById('sampleRemove').click()`);
  await until(`document.getElementById('sampleRemoved').textContent`);
  assert.deepEqual(
    await evaluate(
      `(async()=>{const db=await import('./library/db.js');return [await db.sessions(true),await db.jobs(),await db.ledgerRows(),await db.allUploads()].map(x=>x.length??Object.keys(x).length)})()`
    ),
    [0, 0, 0, 0],
    'the sample is in no library, task list, usage or upload record'
  );
  await go('/workbench.html', `document.getElementById('sampleLibrary')`);
  await until(`document.getElementById('sampleLibrary').hidden`);
  console.log(
    'Sample lecture passed: it opens and replays with no key, shows its Markdown, leaves no lesson, task, usage or upload behind, and its card goes when it is removed.'
  );

  /* ---------------------------- After an update ---------------------------- */
  await evaluate(`(async()=>{const d=${JSON.stringify({
    records: library.records,
    jobs: library.jobs,
    uploads: library.uploads
  })},assets=${JSON.stringify(library.assets)},db=await import('./library/db.js');
    for (const [k,v] of d.records) await db.put(k,v);
    for (const [k,v] of assets) await db.putAsset(k,new Blob([Uint8Array.from(atob(v.base64),c=>c.charCodeAt(0))],{type:v.type}));
    for (const [,j] of d.jobs) await db.saveJob(j);
    for (const [k,u] of d.uploads) await db.updateUploads(k,()=>u);
    await db.put('whats-new',{from:'0.7.0',to:'1.0.0',at:Date.now()});
    await db.put('model-notice',{x:{provider:'claude',model:(await db.get('settings'))?.models?.claude?.cleanup||'claude-sonnet-5-5',step:'cleanup',using:'claude-haiku-5-5',at:Date.now()}});
  })()`);
  await go('/workbench.html', `document.querySelector('#sessionList .lesson-item')`);
  await until(
    `document.querySelector('[data-notice="whats-new"]') && document.querySelector('[data-notice="model"]')`
  );
  // Drawn once, not on every refresh, so a screen reader says it once.
  await evaluate(`window.__line = document.querySelector('[data-notice="whats-new"]')`);
  await pause(2500);
  assert.equal(
    await evaluate(`window.__line === document.querySelector('[data-notice="whats-new"]')`),
    true
  );
  await evaluate(`window.__line.querySelector('button').click()`);
  await until(`!document.querySelector('[data-notice="whats-new"]')`);
  assert.equal((await stored('whats-new')).dismissed, true);
  await evaluate(`document.querySelector('[data-notice="model"] button').click()`);
  await until(`document.getElementById('preferencesDialog').open`);
  assert.match(await evaluate(`document.activeElement.id`), /^claude-model-/);
  await press('Escape');
  await until(`!document.getElementById('preferencesDialog').open`);
  console.log(
    'Update passed: an older library opens, What’s new and the model notice are each said once, Dismiss is kept, and Choose a model opens Preferences at that model.'
  );

  /* ------------------------------ Diagnostics ------------------------------ */
  await store('settings', {
    ...(await stored('settings')),
    extraInstructions: `${PLANTED} instructions`
  });
  await evaluate(`(async()=>{const db=await import('./library/db.js');
    await db.saveSession({id:'planted',identity:'x',course:'${PLANTED} course',courseId:'${PLANTED}',lesson:'${PLANTED} lesson',platform:'udemy',url:'https://www.udemy.com/course/${PLANTED}/learn/lecture/5',order:5,cues:[{id:'c1',start:10,end:25,text:'${PLANTED} caption.'}],frames:[],result:null});
    await db.saveJob({id:'planted-job',kind:'save',sessionId:'planted',state:'blocked',attempts:5,nextAt:0,created:Date.now(),error:'Unknown path field: ${PLANTED}-frame'});
    Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText:async t=>{window.__copied=t}}});
    document.getElementById('processingPanel').open=true;
    document.getElementById('copyDiagnostics').click();})()`);
  await until(`window.__copied`);
  const report = await evaluate(`window.__copied`);
  assert.doesNotThrow(() => JSON.parse(report));
  assert.doesNotMatch(report, new RegExp(PLANTED, 'i'), 'a name, caption or instruction left');
  assert.match(report, /Unknown path field/);
  await until(`document.activeElement.id === 'copyDiagnostics'`);
  await evaluate(
    `(async()=>{const db=await import('./library/db.js');await db.deleteJob('planted-job');})()`
  );
  console.log(
    'Copy diagnostics passed: the report keeps Lectrail’s own words and leaves out every name, address, caption and instruction.'
  );

  /* ------------------------ A page that can't be read ------------------------ */
  // Read twice, a few seconds apart, before anything is said; quiet again once it reads well.
  const page = fields =>
    evaluate(
      `Object.assign(window.__fixtureSample,${JSON.stringify(fields)}),document.getElementById('detect').click()`
    );
  await go('/workbench.html?tab=1', `document.querySelector('#sessionList .lesson-item')`);
  await page({
    platform: 'udemy',
    url: 'https://www.udemy.com/course/changed/learn/lecture/5',
    courseId: 'changed',
    course: 'changed',
    lesson: 'changed',
    lessonProvisional: true
  });
  await until(`document.getElementById('course').value === 'changed'`);
  assert.equal(await evaluate(`!!document.querySelector('[data-notice="page"]')`), false);
  await until(`document.querySelector('[data-notice="page"]')`);
  await evaluate(`document.querySelector('[data-notice="page"] button').click()`);
  assert.equal(
    await evaluate(
      `document.activeElement.checkVisibility() && !!document.activeElement.closest('.lesson-fields')`
    ),
    true,
    'Lesson details leads to the names'
  );
  await page({ course: 'Changed course', lesson: 'Loops', lessonProvisional: false });
  await until(`!document.querySelector('[data-notice="page"]')`);

  /* --------------------- Screenshots the vault already has --------------------- */
  // With Note mode Off a saved lesson is finished at once; the library's Hybrid would still tidy
  // it.
  const settings = await stored('settings');
  await store('settings', { ...settings, noteMode: 'off' });
  await evaluate(`(async()=>{
    const db=await import('./library/db.js'),vault=await import('./library/vault.js'),canvas=new OffscreenCanvas(64,36);canvas.getContext('2d').fillRect(0,0,64,36);
    const blob=await canvas.convertToBlob({type:'image/jpeg'}),folder=await(await navigator.storage.getDirectory()).getDirectoryHandle('Release vault',{create:true});
    await db.put('vault',folder);await db.put('vault-id','release');
    await db.saveSession({id:'kept',identity:'k',course:'Kept course',courseId:'kept',lesson:'Kept lesson',lessonId:'5',platform:'udemy',url:'https://www.udemy.com/course/kept/learn/lecture/5',order:5,duration:600,sectionNumber:1,lectureInSection:1,cues:[{id:'c1',start:10,end:25,text:'A loop repeats a block.'}],frames:['f1','f2'].map(id=>({id,seconds:12,reason:'scene',blob,assetKey:'kept:'+id})),processedCueIds:['c1'],processedFrameIds:['f1','f2'],result:{sessionId:'kept',summary:'Loops.',sections:[{id:'s1',seconds:10,heading:'Loops',body:'- A loop repeats a block.'}],screenshots:[{id:'f1',caption:'A loop',sectionId:'s1'}],questions:[],uncertainties:[]}});
    const lesson=await db.get('session:kept');await vault.saveToVault(folder,(await import('./shared/settings.js')).DEFAULTS,lesson,[lesson],'release');await db.saveSession(lesson);})()`);
  const openKept = async () => {
    await go('/workbench.html', `document.querySelector('#sessionList .lesson-item')`);
    await evaluate(
      `[...document.querySelectorAll('#sessionList .lesson-item')].find(b=>/Kept lesson/.test(b.textContent)).click()`
    );
  };
  // With a vault connected and no lesson open yet, the line under Study notes names the vault.
  await go('/workbench.html', `document.querySelector('#sessionList .lesson-item')`);
  await until(
    `document.getElementById('vaultState').textContent === 'Ready to save into Release vault'`
  );
  await openKept();
  await until(`document.querySelector('#preview img')?.naturalWidth === 64`);
  // It was saved with the default preferences, and this window's give the note another form.
  assert.equal(
    await evaluate(`document.getElementById('vaultState').textContent`),
    'Local changes not saved to vault yet'
  );
  // The folder is no Obsidian vault: said once, not on every refresh, until it is dismissed.
  const folderLine = `document.querySelector('[data-notice="folder"]')`;
  await until(folderLine);
  // Get ready to learn, open: its third step no longer asks for a vault.
  await evaluate(`document.getElementById('gettingStarted').open = true`);
  assert.deepEqual(
    await evaluate(
      `['setupVault','setupChooseVault'].map(id=>document.getElementById(id).textContent)`
    ),
    ['Connected: Release vault', 'Change vault']
  );
  await scan('The notice about the folder');
  for (const width of [1240, 400]) {
    await size(width);
    await fits(`The notice about the folder at ${width}`);
    await shot(`lectrail-folder-${width}`);
  }
  // A section's time, its buttons and the diamond are level, at every width and while editing.
  for (const editing of [false, true]) {
    if (editing) await evaluate(`document.getElementById('editNotes').click()`);
    await until(`!!document.querySelector('#preview .section-top .section-edit') === ${editing}`);
    for (const width of [1240, 400, 320]) {
      await size(width);
      assert.deepEqual(
        await evaluate(sectionTops()),
        { measured: editing ? 3 : 2, off: [] },
        `A section's first row at ${width}${editing ? ', editing' : ''}`
      );
      await evaluate(`document.querySelector('.section-top').scrollIntoView({block:'center'})`);
      await shot(`lectrail-section-top-${width}${editing ? '-editing' : ''}`);
    }
  }
  await evaluate(`document.getElementById('editNotes').click()`);
  await size(1240);
  await evaluate(`window.__line = ${folderLine}`);
  await pause(1500);
  assert.equal(await evaluate(`window.__line === ${folderLine}`), true);
  await evaluate(`window.__line.querySelector('button:last-child').click()`);
  await until(`!${folderLine}`);
  assert.deepEqual(await stored('folder-notice'), { dismissed: 'release' });
  await evaluate(`document.getElementById('openRecovery').click()`);
  await until(`document.getElementById('recoveryDialog').open`);
  await evaluate(`document.getElementById('findSavedImages').click()`);
  await until(`!document.getElementById('imageConfirm').hidden`);
  assert.equal(await evaluate(`document.activeElement.id`), 'imageConfirmNo', 'keeping is first');
  assert.match(await text('imageConfirmText'), /^Remove 1 screenshot .*“Release vault”/);
  await evaluate(`document.getElementById('imageConfirmYes').click()`);
  await until(`/^Removed 1 /.test(document.getElementById('imageStatus').textContent)`);
  // Only what the vault holds goes; the screenshot no note uses, which was never saved, stays.
  assert.deepEqual(
    await evaluate(
      `(async()=>{const db=await import('./library/db.js');return [!!(await db.getAsset('kept:f1')),!!(await db.getAsset('kept:f2'))]})()`
    ),
    [false, true]
  );
  await openKept();
  await until(`document.querySelector('#preview img')?.naturalWidth === 64`);
  await evaluate(
    `(async()=>(await navigator.storage.getDirectory()).removeEntry('Release vault',{recursive:true}))()`
  );
  // A folder that is gone is not said to be no vault, also when nothing was dismissed.
  assert.equal(await evaluate(`!!${folderLine}`), false, 'Dismiss outlives a reload');
  await store('folder-notice', {});
  await openKept();
  await until(
    `/in your vault/.test(document.querySelector('#preview .image-missing')?.textContent)`
  );
  await pause(1500);
  assert.equal(await evaluate(`!!${folderLine}`), false);
  await evaluate(
    `(async()=>{const db=await import('./library/db.js');await db.put('vault',null);await db.put('vault-id',null);})()`
  );
  await store('settings', settings);
  console.log(
    'Notices and storage passed: an unreadable page is said after a second look and leads to the names; screenshots the vault holds can be removed after a question, are shown from the vault, and say where they are when it can’t be read.'
  );

  /* ---------------------------- Without a mouse ---------------------------- */
  /**
   * Scans a view or dialog with its lists drawn, then walks it with Tab. What has the focus must be
   * seen, and nothing may lie over it.
   *
   * @param {string} what The place, for the message.
   * @param {string} [scope] An expression for the element to stay inside.
   * @returns {Promise<void>} Resolves when the walk is complete.
   */
  const walk = async (what, scope = 'document') => {
    await scan(what);
    await evaluate(
      `(()=>{document.activeElement?.blur?.();window.__stops=new Set();const s=${scope};if(s!==document)s.focus();else scrollTo(0,0);})()`
    );
    const wrong = [];
    let empty = 0;
    for (let i = 0; i < 180 && empty < 2; i++) {
      await press('Tab');
      const stop = await evaluate(`(()=>{const e=document.activeElement;
        if(!e||e===document.body) return 'page';
        if(window.__stops.has(e)) return 'again';
        window.__stops.add(e);
        const r=e.getBoundingClientRect(),c=getComputedStyle(e),name=e.localName+(e.id?'#'+e.id:'')+' '+(e.innerText||e.title||'').slice(0,30),
          x=Math.min(innerWidth-1,Math.max(0,r.x+Math.min(r.width/2,20))),y=Math.min(innerHeight-1,Math.max(0,r.y+Math.min(r.height/2,10))),
          top=document.elementFromPoint(x,y);
        if(!e.checkVisibility({visibilityProperty:true})||!r.width) return 'not visible: '+name;
        if(r.bottom<=0||r.top>=innerHeight) return 'out of view: '+name;
        if(c.outlineStyle==='none'||!parseFloat(c.outlineWidth)) return 'no focus ring: '+name;
        if(top&&!e.contains(top)&&!top.contains(e)&&![...(e.labels||[])].some(l=>l.contains(top))) return 'covered by '+top.localName+'#'+top.id+': '+name;
        return '';})()`);
      if (stop === 'again') break;
      if (stop === 'page') empty++;
      else if (stop) wrong.push(stop);
    }
    // Everything that can be used was reached. Of a group of radio buttons or tabs, Tab stops at
    // one and the arrow keys do the rest.
    wrong.push(
      ...(await evaluate(
        `[...(${scope}).querySelectorAll('a[href],button,input,select,textarea,summary,[tabindex="0"]')].filter(e=>e.checkVisibility({visibilityProperty:true})&&!e.disabled&&!e.matches('[role=tab][tabindex="-1"],[type=radio]')&&!window.__stops.has(e)).map(e=>'never reached: '+e.localName+'#'+e.id+' '+(e.innerText||'').slice(0,30))`
      ))
    );
    assert.deepEqual(wrong, [], what);
    await fits(what);
  };
  const DIALOGS = {
    preferencesDialog: 'openSettings',
    shortcutsDialog: 'showShortcuts',
    recoveryDialog: 'openRecovery',
    historyDialog: 'openHistory',
    importDialog: 'openImport',
    packDialog: 'openPack',
    knowledgeDialog: 'searchKnowledge',
    redraftDialog: 'redraftNotes',
    exportDialog: 'exportCourse'
  };
  // The window at 100% and at 200% (half the room), and the docked panel.
  for (const [what, width, height, scheme, path] of [
    ['Window', 1240, 900, 'light', '/workbench.html'],
    ['Window at 200%', 620, 450, 'dark', '/workbench.html'],
    ['Docked', 360, 800, 'dark', '/workbench.html?docked=1']
  ]) {
    await size(width, height);
    await theme(scheme);
    await go(path, `document.querySelector('#sessionList .lesson-item')`);
    // Chosen with Enter: the library is drawn again around the lesson that has the focus.
    await evaluate(
      `[...document.querySelectorAll('#sessionList .lesson-item')].find(b=>/Sampling a wave/.test(b.textContent)).focus()`
    );
    await press('Enter');
    await until(`document.querySelector('#preview .note-section')`);
    await pause(700);
    assert.match(
      await evaluate(`document.activeElement.textContent`),
      /Sampling a wave/,
      `${what}: the lesson keeps the focus`
    );
    for (const view of ['notes', 'evidence', 'course', 'study']) {
      await evaluate(`document.querySelector('[data-view="${view}"]').click()`);
      await until(`!document.getElementById('panel-${view}').hidden`);
      await pause(500);
      await walk(`${what}: ${view}`);
    }
    await evaluate(`document.querySelectorAll('details').forEach(d => (d.open = true))`);
    await evaluate(
      `(()=>{const more=document.getElementById('moreControls');if(more.checkVisibility()&&more.getAttribute('aria-expanded')!=='true')more.click();document.getElementById('openJourney').click();})()`
    );
    await until(`document.activeElement.id === 'journeyPanel'`);
    for (const [dialog, opener] of Object.entries(DIALOGS)) {
      await evaluate(`(()=>{const b=document.getElementById('${opener}'),view=b.closest('[role=tabpanel]');
        if(view?.hidden)document.querySelector('[aria-controls="'+view.id+'"]').click();
        const more=document.getElementById('moreControls');if(!b.checkVisibility()&&more.getAttribute('aria-expanded')!=='true')more.click();
        b.focus();})()`);
      assert.equal(await evaluate(`document.activeElement.id`), opener, `${what}: ${opener}`);
      await press('Enter');
      await until(`document.getElementById('${dialog}').open`);
      assert.equal(
        await evaluate(`document.getElementById('${dialog}').contains(document.activeElement)`),
        true,
        `${what}: ${dialog} has the focus`
      );
      await evaluate(
        `document.querySelectorAll('#${dialog} details').forEach(d => (d.open = true))`
      );
      await pause(300);
      await walk(`${what}: ${dialog}`, `document.getElementById('${dialog}')`);
      await press('Escape');
      await until(`!document.getElementById('${dialog}').open`);
      // Its opener has the focus again, also when it was off while the dialog was prepared.
      await until(`document.activeElement.id === '${opener}'`);
    }
  }
  // Tabs by arrow key, and a list drawn again while one of its buttons has the focus.
  await size(1240);
  await theme('light');
  await go('/workbench.html', `document.querySelector('#sessionList .lesson-item')`);
  await evaluate(`document.querySelector('[role=tab][aria-selected=true]').focus()`);
  await press('ArrowRight');
  assert.equal(await evaluate(`document.activeElement.getAttribute('aria-selected')`), 'true');
  await evaluate(`document.getElementById('processingPanel').open = true`);
  await until(
    `[...document.querySelectorAll('#jobList button')].filter(b=>b.textContent==='Cancel task').length > 2`
  );
  await evaluate(
    `(()=>{const b=[...document.querySelectorAll('#jobList button')].filter(b=>b.textContent==='Cancel task').at(-1);b.focus();window.__button=b;window.__task=b.parentElement.textContent;})()`
  );
  await evaluate(
    `(async()=>{const db=await import('./library/db.js');await db.deleteJob((await db.jobs())[0].id);})()`
  );
  await until(`!window.__button.isConnected && document.activeElement.textContent==='Cancel task'`);
  assert.equal(
    await evaluate(`document.activeElement.parentElement.textContent === window.__task`),
    true,
    'the same task’s button, not another one’s'
  );
  console.log(
    'Accessibility passed: every view and dialog in the window, at 200% and docked has named controls and sound references, is reached whole with Tab, shows what has the focus uncovered, and gives the focus back after a dialog, a redraw or a wait.'
  );
}
