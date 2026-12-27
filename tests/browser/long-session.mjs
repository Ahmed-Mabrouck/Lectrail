/**
 * @file The long-session test (`npm run test:long`, run by browser-smoke.mjs): the real recording
 * engine, database, AI runner and vault writer on a fast clock. Each reading of the player moves
 * the clock one second, and the next reading starts as soon as the engine is done with the last, so
 * hours of lectures pass in minutes. It plays one long lecture, then shorter ones by auto-advance,
 * with a pause, a service worker that stops now and then, and a restart in the middle. Then it
 * checks that nothing was lost and that a second of recording still costs far less than a second at
 * the end.
 *
 * What it stands in for: Chrome's tab capture (a drawn canvas), the lesson page (the readings) and
 * the AI services (fixture answers, so nothing leaves the machine). Audio is off. `LECTRAIL_LONG`
 * is the first lecture's length in minutes (97 when unset).
 */
import assert from 'node:assert/strict';

const COURSE = 'long-course',
  CUE = 4, // seconds a caption lasts
  SLIDE = 15; // seconds a picture stays: a busy coding lecture

/** The lectures played, in order: length in minutes and playback speed. */
export const LECTURES = [
  { minutes: Number(process.env.LECTRAIL_LONG) || 97, rate: 1 },
  { minutes: 12, rate: 2 },
  { minutes: 12, rate: 1 }
];
/**
 * A lecture's length.
 *
 * @param {{ minutes: number }} lecture An entry of `LECTURES`.
 * @returns {number} Seconds of video.
 */
const seconds = lecture => lecture.minutes * 60;

// Runs in the page, before the engine.
const engineHost = `
if (location.pathname.endsWith('/offscreen.html')) {
  const LECTURES = ${JSON.stringify(LECTURES.map(l => ({ ...l, seconds: seconds(l) })))};
  const keep = JSON.parse(sessionStorage.getItem('long-session') || 'null') ||
    { epoch: Date.now(), clock: 0, lecture: 0, at: 0, pause: 60, outages: 0 };
  window.__long = { ...keep, ticks: [], done: false };
  const long = window.__long;
  let since = performance.now();
  Date.now = () => Math.floor(keep.epoch + long.clock * 1000 + Math.min(999, performance.now() - since));
  const every = window.setInterval.bind(window);
  window.setInterval = (work, ms) => every(work, ms >= 1000 ? 4 : 20);
  window.__engineListeners = [];
  window.__engineCommand = (type, extra = {}) => new Promise(resolve =>
    window.__engineListeners.find(fn => fn)({ target: 'engine', type, ...extra }, { id: 'fixture-extension' }, resolve));
  window.__aiRunner(
    async ({ jobId, owner }) => (await import('./background/ai-runner.js')).applyReply(await window.__engineCommand('apply', { jobId, owner })),
    async (text, error) => { await window.__engineCommand('ai-status', { text, error }); })
    // As the service worker does when it starts: a call the restart cut off goes on.
    .then(runner => runner.pump());
  const canvas = document.createElement('canvas'), ctx = canvas.getContext('2d');
  canvas.width = 1280; canvas.height = 720;
  let drawn = '';
  const draw = (lecture, at) => {
    const slide = lecture + ':' + Math.floor(at / ${SLIDE});
    if (slide === drawn) return;
    drawn = slide;
    let seed = lecture * 7919 + Math.floor(at / ${SLIDE}) * 104729 + 1;
    const next = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
    ctx.fillStyle = 'hsl(' + next() * 360 + ' 30% ' + (15 + next() * 70) + '%)'; ctx.fillRect(0, 0, 1280, 720);
    for (let i = 0; i < 60; i++) { ctx.fillStyle = 'hsl(' + next() * 360 + ' 60% 50%)'; ctx.fillRect(next() * 1200, next() * 680, 40 + next() * 300, 14); }
  };
  draw(0, 0);
  // A canvas nobody draws on sends no picture, so it is drawn again once it is captured.
  navigator.mediaDevices.getUserMedia = async () => {
    setTimeout(() => { const at = drawn.split(':'); drawn = ''; draw(+at[0], at[1] * ${SLIDE}); }, 50);
    return canvas.captureStream(60);
  };
  const read = () => {
    const lecture = LECTURES[long.lecture], now = performance.now();
    long.ticks.push([long.lecture, long.at, now - since]);
    since = now; long.clock++;
    // A minute's pause a third of the way into the long lecture.
    const paused = long.lecture === 0 && long.at > lecture.seconds / 3 && long.pause > 0;
    if (paused) long.pause--;
    else long.at = Math.min(lecture.seconds, long.at + lecture.rate);
    draw(long.lecture, long.at);
    const n = long.lecture + 1, last = Math.floor(long.at / ${CUE}), cues = [];
    for (let i = Math.max(0, last - 4); i <= last; i++)
      if (i * ${CUE} < lecture.seconds)
        cues.push({ id: 'cue-' + n + '-' + i, start: i * ${CUE}, end: Math.min(lecture.seconds, i * ${CUE} + ${CUE}),
          text: 'Point ' + i + ' of lecture ' + n + ' explains step ' + (i * 37 % 1009) + ' and names value ' + (i * 91 % 2003) + '.', source: 'fixture captions' });
    const sample = { video: true, platform: 'youtube', url: 'https://www.youtube.com/watch?v=long' + n + '&list=${COURSE}',
      courseId: '${COURSE}', course: 'Long course', lesson: 'Lecture ' + n, lessonId: 'long' + n, order: n, seconds: long.at,
      duration: lecture.seconds, paused, rate: lecture.rate, cues, outline: [],
      rect: { x: 0, y: 0, width: 1280, height: 720 }, viewport: { width: 1280, height: 720 } };
    if (long.at >= lecture.seconds) {
      if (long.lecture < LECTURES.length - 1) { if (long.over) { long.lecture++; long.at = 0; long.over = false; } else long.over = true; }
      else long.done = true;
    }
    return sample;
  };
  const local = window.chrome.storage.local;
  window.chrome = { storage: { local }, runtime: { id: 'fixture-extension', onMessage: { addListener(fn) { window.__engineListeners.push(fn); } }, sendMessage: async m => {
    if (m.target === 'workbench') return { ok: true };
    if (String(m.type).startsWith('AI_')) return window.__aiMessage(m);
    if (m.type === 'RESUME_TAB') return { value: { tabId: 1, streamId: 'fixture-stream' } };
    if (m.type === 'GOOGLE_STATUS') return { value: { connected: false } };
    if (m.type === 'SAMPLE') {
      if (long.hold) return new Promise(() => {});
      // The service worker stops about every ten minutes; the reading it was taking is lost.
      if (long.clock && long.clock % 600 === 0 && long.outages < long.clock / 600) { long.outages++; throw Error('Could not establish connection. Receiving end does not exist.'); }
      return { value: read() };
    }
    return { value: { ok: true } };
  } } };
}`;

/**
 * A draft for the evidence in a request: one section per call, its text from its first and last
 * cue, so no two are alike.
 *
 * @param {object} evidence The evidence of the request.
 * @returns {object} The answer.
 */
export function longNote(evidence) {
  const cues = evidence.cues,
    first = cues[0]?.text || 'A picture',
    last = cues.at(-1)?.text || '',
    number = c => Number(/^c(\d+)$/.exec(c.id)?.[1]),
    ids =
      cues.length > 1
        ? [`c${Math.min(...cues.map(number))}-c${Math.max(...cues.map(number))}`]
        : [cues[0]?.id || evidence.frames[0].id];
  return {
    summary: 'A long fixture lecture.',
    sections: [
      {
        action: 'new',
        id: 'n1',
        heading: first.split(' explains')[0],
        body: `- ${first}\n- ${last}\n- ${'It keeps the reasons and the numbers of this stretch. '.repeat(4)}`,
        evidenceIds: ids
      }
    ],
    screenshots: evidence.frames
      .slice(0, 1)
      .map(f => ({ id: f.id, sectionId: 'n1', caption: `The screen when ${first}` })),
    skipped: [],
    glossary: [],
    questions: [],
    tags: [],
    uncertainties: []
  };
}

const median = list => [...list].sort((a, b) => a - b)[Math.floor(list.length / 2)] || 0,
  high = list => [...list].sort((a, b) => a - b)[Math.floor(list.length * 0.99)] || 0,
  mb = bytes => (bytes / 1048576).toFixed(1);

/**
 * Records the lectures and checks what was kept, the cost of a second and the memory used.
 *
 * @param {object} page The smoke test's own tools.
 * @param {Function} page.cdp Sends a DevTools command.
 * @param {Function} page.evaluate Runs an expression in the page and returns its value.
 * @param {Function} page.until Waits for an expression to become truthy.
 * @param {string} page.base The address of the test server.
 * @param {object[]} page.requests Filled by the server with the size of each AI request.
 * @returns {Promise<void>} Resolves when every check has passed.
 * @throws {Error} When one fails or the recording stops.
 */
export async function longSession({ cdp, evaluate, until, base, requests }) {
  const total = LECTURES.reduce((sum, l) => sum + seconds(l), 0),
    started = performance.now();
  await cdp('Page.addScriptToEvaluateOnNewDocument', { source: engineHost });
  await cdp('Page.navigate', { url: base + '/seed.html' });
  await until(`document.readyState==='complete'`);
  await evaluate(`(async()=>{
    const db=await import('./library/db.js'),core=await import('./notes/core.js');
    localStorage.setItem('__chromeLocal',JSON.stringify({'apiKey:claude':'test-claude-key-LONG-0101'}));
    const vault=await(await navigator.storage.getDirectory()).getDirectoryHandle('long-vault',{create:true});
    await db.put('vault',vault);await db.put('vault-id','long-vault');
    await db.put('settings',core.settingsFrom({...core.DEFAULTS,noteMode:'realtime',autoSave:true,audio:false,screenshots:'changes',budgets:{claude:{credit:500},openai:{credit:500}}}));
    const url='https://www.youtube.com/watch?v=long1&list=${COURSE}';
    await db.saveSession({id:'long-1',identity:core.lessonIdentity(url),lessonId:'long1',courseId:'${COURSE}',course:'Long course',lesson:'Lecture 1',platform:'youtube',url,order:1,duration:${seconds(LECTURES[0])},cues:[],frames:[],events:[],result:null,personalNotes:''});
  })()`);
  const memory = async () => {
    await cdp('HeapProfiler.collectGarbage');
    return (await cdp('Runtime.getHeapUsage')).usedSize;
  };
  const open = async () => {
    await cdp('Page.navigate', { url: base + '/offscreen.html' });
    await until(`window.__engineListeners?.length > 0`);
  };
  /**
   * Waits for the engine's clock, however long the machine takes for it; a clock that stands still
   * for 15 s is a failure.
   *
   * @param {string} condition An expression in the page that becomes truthy.
   * @returns {Promise<void>} Resolves when it is.
   * @throws {Error} When the recording stops.
   */
  const reach = async condition => {
    let clock = -1,
      still = Date.now();
    for (;;) {
      const now = await evaluate(
        `(async()=>({clock:__long.clock,there:!!(${condition}),running:(await(await import('./library/db.js')).get('engine-state'))}))()`
      );
      if (now.there) return;
      if (now.clock !== clock) [clock, still] = [now.clock, Date.now()];
      if (Date.now() - still > 15000)
        throw Error(`The recording stopped at ${clock} s: ${JSON.stringify(now.running)}`);
      await new Promise(r => setTimeout(r, 200));
    }
  };
  await open();
  const answer = await evaluate(
    `window.__engineCommand('start',{sessionId:'long-1',tabId:1,streamId:'fixture-stream'})`
  );
  assert.equal(answer.ok, true, JSON.stringify(answer));
  await reach(`__long.at >= 60`);
  const early = await memory(),
    half = seconds(LECTURES[0]) / 2;
  await reach(`__long.at >= ${half} || __long.lecture > 0`);
  // A restart in the middle: the engine's page goes without a goodbye and a new one resumes.
  const before = await evaluate(
    `(()=>{const {ticks,...keep}=__long;keep.hold=false;sessionStorage.setItem('long-session',JSON.stringify(keep));__long.hold=true;return {ticks,at:keep.at};})()`
  );
  await open();
  await reach(`__long.lecture > 0 || __long.at >= ${seconds(LECTURES[0])}`);
  const late = await memory();
  await reach(`__long.done`);
  await evaluate(`window.__engineCommand('pause')`);
  await until(`(async()=>(await(await import('./library/db.js')).jobs()).length===0)()`);
  const end = await evaluate(`(async()=>{
    const db=await import('./library/db.js'),core=await import('./notes/core.js'),lessons=[];
    for(const entry of (await db.sessions()).filter(s=>s.courseId==='${COURSE}')){
      const s=await db.get('session:'+entry.id,false),cited=new Set((s.result?.sections||[]).flatMap(x=>x.evidenceIds));
      lessons.push({lesson:s.lesson,cues:s.cues.length,uncited:s.cues.filter(c=>!cited.has(c.id)).length,frames:s.frames.length,lost:0,sections:s.result?.sections.length||0,events:s.events,vault:s.vaultPath||s.lastVaultPath||'',size:JSON.stringify(s).length});
      for(const f of s.frames)if(!f.assetKey||!(await db.getAsset(f.assetKey))?.size)lessons.at(-1).lost++;
    }
    const files={};
    const walk=async(dir,path)=>{for await(const [name,handle] of dir.entries()){if(handle.kind==='directory')await walk(handle,path+name+'/');else if(name.endsWith('.md'))files[path+name]=await(await handle.getFile()).text();}};
    await walk(await db.get('vault'),'');
    return {lessons,files:Object.fromEntries(Object.entries(files).map(([k,v])=>[k,{size:v.length,points:new Set(v.match(/Point \\d+ of lecture \\d+/g)||[]).size}])),storage:(await navigator.storage.estimate()).usage,ticks:__long.ticks,clock:__long.clock,outages:__long.outages};
  })()`);
  end.lessons.sort((a, b) => (a.lesson < b.lesson ? -1 : 1));
  const ticks = [...before.ticks, ...end.ticks],
    // The first readings after a start load the lesson; what counts is the cost of a plain second.
    slice = (from, to) => ticks.filter(t => t[0] === 0 && t[1] >= from && t[1] < to).map(t => t[2]),
    length = seconds(LECTURES[0]),
    first = slice(60, 660),
    last = slice(length - 600, length),
    took = Math.round((performance.now() - started) / 1000);
  console.log(
    `Long session: ${(total / 3600).toFixed(1)} h of video in ${took} s, ${ticks.length} readings, ${end.outages} service worker stops, one restart at ${Math.round(before.at / 60)} min.`
  );
  console.log(
    `  A second of recording takes ${median(first).toFixed(1)} ms (99%: ${high(first).toFixed(1)}) in the first ten minutes and ${median(last).toFixed(1)} ms (99%: ${high(last).toFixed(1)}) in the last ten of ${length / 60} minutes.`
  );
  console.log(
    `  Memory ${mb(early)} MB after a minute, ${mb(late)} MB at the end of the long lecture; ${mb(end.storage)} MB of browser storage with the vault.`
  );
  for (const l of end.lessons)
    console.log(
      `  ${l.lesson}: ${l.cues} captions, ${l.frames} screenshots, ${l.sections} sections, record ${(l.size / 1024).toFixed(0)} KB`
    );
  const largest = part => Math.max(0, ...part.map(r => r.bytes)),
    drafts = requests.filter(r => r.kind === 'note');
  console.log(
    `  ${drafts.length} drafts; the largest request is ${(largest(drafts.slice(0, 10)) / 1024).toFixed(0)} KB in the first ten and ${(largest(drafts) / 1024).toFixed(0)} KB overall, pictures aside.`
  );
  assert.equal(end.lessons.length, LECTURES.length, 'every lecture is a lesson of its own');
  for (const [i, lecture] of LECTURES.entries()) {
    const l = end.lessons.find(x => x.lesson === `Lecture ${i + 1}`),
      cues = Math.ceil(seconds(lecture) / CUE);
    assert.equal(l.cues, cues, `${l.lesson}: every caption is kept, across stops and the restart`);
    assert.equal(l.uncited, 0, `${l.lesson}: every caption is behind a section of the notes`);
    assert.equal(l.lost, 0, `${l.lesson}: every screenshot has its image`);
    assert.ok(l.frames >= lecture.minutes, `${l.lesson}: ${l.frames} screenshots`);
    assert.ok(l.frames <= 6 * (lecture.minutes + 1), `${l.lesson}: ${l.frames} screenshots`);
    const note = Object.entries(end.files).find(([name]) => name.includes(`Lecture ${i + 1}.md`));
    assert.ok(note, `${l.lesson}: its note is in the vault`);
    assert.ok(note[1].points >= l.sections, `${l.lesson}: the vault note has every section`);
  }
  // A reading comes once a second at 1x; a tenth of that is the limit here.
  assert.ok(median(last) < 100, `a second of recording takes ${median(last)} ms at the end`);
  assert.ok(late < early + 150 * 1048576, `memory grew from ${mb(early)} to ${mb(late)} MB`);

  // The study window on that lesson: how long a refresh holds the page, once every 1.2 seconds.
  await cdp('Page.navigate', { url: `${base}/workbench.html?tab=1` });
  await until(`!!document.getElementById('appVersion')?.textContent`);
  const at = performance.now();
  await evaluate(
    `(async()=>{const db=await import('./library/db.js');await db.put('engine-state',{running:true,sessionId:'long-1',tabId:1,message:'Recording'});window.__long=[];new PerformanceObserver(list=>window.__long.push(...list.getEntries().map(e=>Math.round(e.duration)))).observe({entryTypes:['longtask']});})()`
  );
  await until(
    `document.querySelectorAll('#preview .note-section').length===${end.lessons[0].sections}`
  );
  const shown = Math.round(performance.now() - at);
  await new Promise(r => setTimeout(r, 2000));
  const tasks = await evaluate(
    `(async()=>{window.__long=[];await new Promise(r=>setTimeout(r,6000));return window.__long;})()`
  );
  console.log(
    `  The study window shows the ${LECTURES[0].minutes}-minute lesson in ${shown} ms; in 6 s of refreshes its longest hold is ${Math.max(0, ...tasks)} ms.`
  );
  assert.ok(
    Math.max(0, ...tasks) < 500,
    `the study window holds the page for ${Math.max(...tasks)} ms`
  );
}
