/**
 * @file The browser smoke test's section for the cost line in Preferences, run by `npm run
 * test:browser`: it follows every choice while it is made, before anything is saved, says what the
 * saved preferences cost, and stays in sight at the side panel's 360 px. No AI service is called.
 */
import assert from 'node:assert/strict';

const FORM = '#preferencesDialog';
/** An hour of Real-time notes on Claude, as the usage record holds it. */
const LESSON = { id: 'cost-lesson', lessonId: 'cost-lecture' };

/**
 * Checks the cost line in Preferences.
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
export async function costSmoke({ cdp, evaluate, until, base, shot }) {
  const stored = () =>
      evaluate(
        `(async()=>JSON.stringify(await (await import('./library/db.js')).get('settings')))()`
      ),
    line = () => evaluate(`document.getElementById('noteCost').textContent`),
    /** The dollars the line starts with; the page writes it in the same task as the event. */
    amount = async why => {
      const said = await line(),
        [, usd] = said.match(/^About \$(\d+\.\d{3}) per hour of video/) || [];
      assert.ok(usd, `${why}: ${said}`);
      return Number(usd);
    },
    pick = (selector, value) =>
      evaluate(
        `(()=>{const c=document.querySelector(${JSON.stringify(selector)});c.value=${JSON.stringify(value)};for(const type of ['input','change'])c.dispatchEvent(new Event(type,{bubbles:true}));})()`
      ),
    click = selector => evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`),
    /** Types as a person does: the field gets `input` events and no `change`. */
    type = async (selector, text) => {
      await evaluate(
        `(()=>{const c=document.querySelector(${JSON.stringify(selector)});for(let d=c.closest('details');d;d=d.parentElement.closest('details'))d.open=true;c.focus();c.select();})()`
      );
      await (text ? cdp('Input.insertText', { text }) : evaluate(`document.execCommand('delete')`));
    };

  await cdp('Emulation.setDeviceMetricsOverride', {
    width: 360,
    height: 800,
    deviceScaleFactor: 1,
    mobile: false
  });
  await cdp('Page.navigate', { url: base + '/seed.html' });
  await until(`document.title === 'Legacy data fixture'`);
  await evaluate(
    `(async()=>{const db=await import('./library/db.js'),{settingsFrom}=await import('./shared/settings.js');await db.put('cost-settings',(await db.get('settings'))??null);await db.put('settings',settingsFrom({noteMode:'interval'}));
    await db.saveSession({...${JSON.stringify(LESSON)},platform:'udemy',courseId:'cost-course',course:'Cost course',lesson:'Cost lecture',cues:[],frames:[],noteMode:'realtime',playClock:3.6e6});
    await db.appendLedger({id:'cost-row',at:Date.now(),provider:'claude',model:'claude-haiku-5-5',step:'draft',lectureId:'cost-lecture',cost:0.0634,priced:true});})()`
  );
  await cdp('Page.navigate', { url: base + '/workbench.html?tab=1&docked=1' });
  await until(`!!document.getElementById('noteCost')?.textContent`);
  await click('#openSettings');
  await until(`document.getElementById('preferencesDialog').open`);

  const before = await stored(),
    saved = await amount('the saved preferences');
  assert.equal(await line(), `About $${saved.toFixed(3)} per hour of video (estimate).`);
  let cost = saved;
  /** Makes one choice, and checks that the line follows it the right way. */
  const choose = async (what, act, dearer) => {
    await act();
    const next = await amount(what);
    assert.ok(dearer ? next > cost : next < cost, `${what}: ${cost}, then ${next}`);
    cost = next;
  };
  const named = name => `${FORM} [name=${name}]`;
  await choose('Concise', () => pick(named('detail'), 'concise'), false);
  await choose('Comprehensive', () => pick(named('detail'), 'comprehensive'), true);
  await choose('the cleanup pass', () => click(named('cleanupPass')), true);
  await choose('a typed interval', () => type(named('noteInterval'), '1'), true);
  await choose('a typed limit', () => type(named('screenshotCap'), '1'), false);
  await choose('a typed gap', () => type(named('screenshotGap'), '60'), false);
  await choose('no screenshots', () => pick(named('screenshots'), 'off'), false);
  await choose(
    'typed guidance',
    () => type(named('extraInstructions'), 'Terms. '.repeat(90)),
    true
  );
  await choose('typed screenshot rules', () => type(named('screenshotPolicy'), ''), false);
  await choose(
    'a dearer model',
    async () => {
      await pick('#claude-model-interval', '__other__');
      await type('#claude-model-interval-other', 'claude-sonnet-5-5');
    },
    true
  );
  await choose(
    'a typed price',
    () => type('#priceTable [data-model="claude-sonnet-5-5"][data-field=output]', '1'),
    false
  );
  // A field that is left first: one that goes away while it has the focus reports a change too.
  await evaluate(`document.activeElement.blur()`);
  await choose('Reset to defaults', () => click('#claude-reset-models'), false);
  // A draft every 45 seconds is more calls than notes every minute.
  await choose('Real-time', () => pick(named('noteMode'), 'realtime'), true);
  await choose('a typed trigger', () => type(named('realtimeSeconds'), '20'), true);
  await choose('OpenAI', () => click('#aiProviderOpenai'), true);
  await choose('Claude again', () => click('#aiProviderClaude'), false);
  assert.match(
    await line(),
    new RegExp(
      `With your saved preferences: \\$${saved.toFixed(3)}\\. Your 1\\.0 hours in this mode so far: \\$0\\.063 per hour\\.$`
    )
  );
  // An hour that has to be transcribed, and an hour of code, have figures of their own.
  await click(named('audio'));
  assert.match(await line(), /An hour without captions adds \$0\.180 for transcription\./);
  // Only a request with screenshots goes to the stronger model.
  await click(named('codeEscalation'));
  assert.doesNotMatch(await line(), /coding on screen/);
  await pick(named('screenshots'), 'changes');
  assert.match(await line(), /or about \$\d\.\d\d+ per hour of coding on screen/);
  // A model without a price is named, never counted as nothing.
  await pick('#claude-model-draft', '__other__');
  await type('#claude-model-draft-other', 'claude-unpriced');
  assert.match(await line(), /^No price is set for claude-unpriced\./);
  await click('#claude-reset-models');
  await amount('the default models');
  // Off costs nothing, and the saved mode is still said.
  await pick(named('noteMode'), 'off');
  assert.match(await line(), /^No AI service is called.*With your saved preferences: \$0\.\d{3}\./);
  await pick(named('noteMode'), 'realtime');

  // In sight wherever the dialog is scrolled to, with nothing wider than the panel.
  for (const place of ['settings', 'aiSettings', 'priceTable', 'claude-model-draft']) {
    const seen = await evaluate(
      `(()=>{const d=document.getElementById('preferencesDialog');document.getElementById('${place}').scrollIntoView({block:'center'});const r=document.getElementById('noteCost').getBoundingClientRect(),f=document.getElementById('preferencesFooter').getBoundingClientRect(),b=d.getBoundingClientRect();return {top:r.top-b.top,bottom:b.bottom-r.bottom,footer:f.height/b.height,wide:d.scrollWidth-d.clientWidth};})()`
    );
    assert.ok(seen.top >= 0 && seen.bottom >= 0, `In sight at ${place}: ${JSON.stringify(seen)}`);
    assert.ok(seen.footer < 0.5, `Half is left for the choices: ${JSON.stringify(seen)}`);
    assert.ok(seen.wide <= 0, `Nothing scrolls sideways: ${JSON.stringify(seen)}`);
  }
  await shot('lectrail-cost-360');

  // What a save would refuse is said in the words of that refusal.
  await type(named('realtimeSeconds'), '999');
  assert.equal(
    await line(),
    'Real-time trigger (seconds): ' +
      (await evaluate(`document.querySelector('${named('realtimeSeconds')}').validationMessage`))
  );
  await type(named('realtimeSeconds'), '45');
  await type(named('folderPattern'), '{nowhere}');
  const refused = await line();
  assert.match(refused, /no field \{nowhere\}/);
  await click('#savePreferences');
  await until(
    `document.getElementById('preferencesStatus').textContent===${JSON.stringify('Nothing was saved. ' + refused)}||document.getElementById('status').textContent===${JSON.stringify('Nothing was saved. ' + refused)}`
  );
  assert.equal(await stored(), before, 'Nothing was stored while choosing');
  // Closing without saving brings the saved preferences back, and their cost.
  await click('#discardPreferences');
  await click('#openSettings');
  assert.equal(await amount('after closing without saving'), saved);
  await click('[data-close=preferencesDialog]');

  await evaluate(
    `(async()=>{const db=await import('./library/db.js'),s=await db.get('cost-settings');s?await db.put('settings',s):await db.remove('settings');await db.remove('cost-settings');await db.saveSession({...(await db.get('session:${LESSON.id}',false)),deletedAt:Date.now()});await db.deleteLessonsForever(['${LESSON.id}']);})()`
  );
  console.log(
    'Cost line passed: it follows every choice before a save, in sight at 360 px, and says why a save would be refused.'
  );
}
