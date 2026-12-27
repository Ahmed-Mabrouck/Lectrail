/**
 * @file The native smoke test's check of a section's screenshots (`LECTRAIL_ONLY=notebook npm run
 * test:native` runs it alone). In Chrome itself, with a course of two finished lectures in the
 * library: Upload now sends the notes as text; Upload the notes' screenshots too, turned on in
 * Preferences afterwards, sends nothing by itself; Upload with screenshots sends one PDF, drawn by
 * the offscreen page from the same text and the stored screenshots, in place of the text; PDF.js
 * reads every line of it once, code with its indentation, and sees each of them on its page, English
 * and Arabic; the only images in it are the screenshots, as they are; and Upload again adds it as a new source, once. Then Google refuses
 * another section: Notes and Your courses say so with the reason, after a reload
 * too, until Retry sends it.
 * Google is the unit tests' fixture account: no request leaves this computer.
 */
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { googleError, notebookFixture } from '../support/notebook-fixture.mjs';
import { COURSE, KEY, lecture } from '../support/upload-lectures.mjs';
import { withExtension } from './native-chrome.mjs';

const CLIENT = '123456789012-fixture.apps.googleusercontent.com',
  TOKEN = 'native-fixture-google-token-NOT-REAL';

/**
 * Runs the check.
 *
 * @returns {Promise<void>} Resolves when it has passed.
 * @throws {Error} When Chrome doesn't start or the check fails.
 */
export async function nativeNotebook() {
  const google = notebookFixture({ states: ['ACTIVE'] }),
    problems = [];
  const path = fileURLToPath(new URL('../../extension/', import.meta.url));
  await withExtension({ path }, async ({ call, on, open, evaluate, until }) => {
    // Every request to Google is answered here. A file's bytes come in several entries.
    on(m => {
      if (m.method !== 'Fetch.requestPaused') return;
      const { requestId, request } = m.params;
      void (async () => {
        const body = Buffer.concat(
          (request.postDataEntries || []).map(x => Buffer.from(x.bytes || '', 'base64'))
        );
        google.clock.now = Date.now();
        const type = Object.entries(request.headers).find(x => /^content-type$/i.test(x[0]))?.[1],
          answer = await google.answer(request.url, {
            method: request.method,
            headers: { ...request.headers, 'Content-Type': type },
            body: /^multipart/.test(type) ? new Blob([body]) : body.toString()
          });
        await call('Fetch.fulfillRequest', {
          requestId,
          responseCode: answer.status,
          responseHeaders: [
            { name: 'Content-Type', value: 'application/json' },
            { name: 'Access-Control-Allow-Origin', value: '*' }
          ],
          body: Buffer.from(await answer.arrayBuffer()).toString('base64')
        });
      })().catch(error => problems.push(error));
    });
    await call('Fetch.enable', {
      patterns: [{ urlPattern: 'https://notebook.googleapis.com/*', requestStage: 'Request' }]
    });
    const setup = await open('privacy.html');
    // Two lectures whose notes show a screenshot each, drawn here, one of them wide and one tall,
    // and one with only a screenshot the learner took.
    await evaluate(
      setup,
      `(async()=>{const db=await import('./library/db.js'),core=await import('./notes/core.js'),auth=await import('./notebook/google-auth.js');
      const draw=async(width,height,text)=>{const c=new OffscreenCanvas(width,height),g=c.getContext('2d');g.fillStyle='#eef3ef';g.fillRect(0,0,width,height);g.fillStyle='#173d34';g.fillRect(width*.1,height*.1,width*.4,height*.4);g.font='48px sans-serif';g.fillText(text,width*.1,height*.8);return c.convertToBlob({type:'image/jpeg',quality:.88});};
      const sizes=[[1280,720],[480,900],[1280,720]];
      for(const [i,s] of ${JSON.stringify([lecture(1, 1), lecture(1, 2), lecture(1, 3)])}.entries()){
        s.frames=[{id:'shot-'+i,seconds:3+i,reason:'Visual change',blob:await draw(...sizes[i],'Port '+(3000+i))}];
        if(i===2){s.result=null;s.frames[0].reason=core.OWN_FRAMES.manual;await db.saveSession(s);continue;}
        s.result.screenshots=[{id:'shot-'+i,caption:'منفذ الخادم '+(3000+i),sectionId:'s1'}];
        s.result.sections[0].body+=${JSON.stringify('\n\n```yaml\nservices:\n  web:\n    ports: 3000\n  region: eu\nowner: ops\n```')};
        await db.saveSession(s);
      }
      await db.put('settings',core.settingsFrom({...await db.get('settings'),language:'Arabic',notebookUpload:true,notebookPictures:false,googleClientId:${JSON.stringify(CLIENT)}}));
      await chrome.storage.session.set({[auth.TOKEN_KEY]:{accessToken:${JSON.stringify(TOKEN)},expiresAt:Date.now()+3600000,scope:auth.NOTEBOOK_SCOPE,clientId:${JSON.stringify(CLIENT)}}});
      await chrome.storage.local.set({[auth.CONNECTION_KEY]:{clientId:${JSON.stringify(CLIENT)},connectedAt:Date.now()}});})()`
    );
    const page = await open('workbench.html?session=lec-1-1');
    await until('the lesson', () =>
      evaluate(page, `document.getElementById('activeTitle')?.textContent.includes('Lecture 1.1')`)
    );
    await evaluate(page, `document.getElementById('tab-course').click()`);
    const press = label =>
        until(`the button ${label}`, () =>
          evaluate(
            page,
            `(()=>{const b=[...document.querySelectorAll('#uploadSections li[data-section="01"] button')].find(x=>x.textContent===${JSON.stringify(label)}&&!x.disabled);b?.click();return !!b;})()`
          )
        ),
      section = file =>
        until(`the section to be there as ${file}`, async () => {
          if (problems.length) throw problems[0];
          return evaluate(
            setup,
            `(async()=>{const x=(await (await import('./library/db.js')).getUploads(${JSON.stringify(KEY)}))?.sections['01'];return x?.state==='active'&&(x.sources[0].file||'text')===${JSON.stringify(file)}?x:null;})()`
          );
        });
    await press('Upload now');
    await section('text');
    assert.deepEqual(
      google.all().map(x => x.mimeType),
      ['text/markdown'],
      'Turned off: the notes alone'
    );
    await evaluate(
      page,
      `(()=>{const box=document.querySelector('[name="notebookPictures"]');if(box.checked)throw Error('It was turned off above');box.click();document.getElementById('settings').requestSubmit();})()`
    );
    await until('the offer', () =>
      evaluate(
        page,
        `document.querySelector('#uploadSections .upload-pictures')?.textContent==='It is there as text. Its notes also show 3 screenshots.'`
      )
    );
    assert.equal(google.all().length, 1, 'Turning it on sends nothing by itself');
    await press('Upload with screenshots');
    const { sources, old } = await section('pdf'),
      [notes, file, ...more] = google.all();
    assert.equal(more.length, 0, 'One PDF, and nothing beside it');
    assert.match(notes.content, /\[صورة عند 0:03: منفذ الخادم 3000\]/);
    assert.match(file.displayName, /^01 Introduction · /);
    assert.equal(file.mimeType, 'application/pdf');
    assert.deepEqual([sources[0].name, sources[0].count], [file.name, 3]);
    assert.equal(sources[0].bytes, file.content.size, 'The whole file arrived');
    assert.deepEqual(
      old.map(x => [x.name, x.reason]),
      [[notes.name, 'replaced']]
    );
    // For print: on screen PDF.js waits for frames, which a page in the background doesn't get. The
    // screenshots are looked for where the file puts them.
    const drawn = await evaluate(
      setup,
      `(async()=>{const db=await import('./library/db.js'),pdfjs=await import('./vendor/pdfjs/pdf.mjs');pdfjs.GlobalWorkerOptions.workerSrc=chrome.runtime.getURL('vendor/pdfjs/pdf.worker.mjs');
      const doc=await pdfjs.getDocument({data:Uint8Array.from(atob(${JSON.stringify(Buffer.from(await file.content.arrayBuffer()).toString('base64'))}),c=>c.charCodeAt(0))}).promise,pages=[];
      for(let i=0;i<doc.numPages;i++){
        const page=await doc.getPage(i+1),view=page.getViewport({scale:1}),canvas=new OffscreenCanvas(Math.round(view.width),Math.round(view.height)),g=canvas.getContext('2d',{willReadFrequently:true});
        await page.render({canvasContext:g,viewport:view,canvas:null,intent:'print'}).promise;
        const items=(await page.getTextContent()).items,text=[...Map.groupBy(items,x=>Math.round(x.transform[5]))].map(([,x])=>x.map(y=>y.str).join('')).filter(x=>x.trim());
        const {fnArray,argsArray}=await page.getOperatorList(),places=[];let at=null;
        for(const [n,fn] of fnArray.entries()){if(fn===pdfjs.OPS.transform)at=argsArray[n];if(/^paint.*Image/.test(Object.keys(pdfjs.OPS).find(x=>pdfjs.OPS[x]===fn)))places.push(at);}
        // Whether each line is seen: the dark points from its first letter to its last.
        const dark=(from,to,y)=>{const top=Math.max(0,Math.floor(view.height-y-9)),data=g.getImageData(Math.floor(from),top,Math.max(1,Math.ceil(to-from)),10).data;let n=0;for(let k=0;k<data.length;k+=4)if(data[k]<150)n++;return n;},
          unseen=[...Map.groupBy(items.filter(x=>x.str.trim()),x=>Math.round(x.transform[5]))].filter(([y,x])=>!dark(Math.min(...x.map(z=>z.transform[4])),Math.max(...x.map(z=>z.transform[4]+z.width)),y)).map(([,x])=>x.map(z=>z.str).join('')),
          marks=items.filter(x=>/^␣+$/.test(x.str)).map(x=>dark(x.transform[4],x.transform[4]+x.width-1,x.transform[5]));
        const out={text,unseen,marks,pictures:places.length};
        if(i){
          const [[w,,,h,x,y]]=places,s=await db.get('session:lec-1-'+i,false),image=await createImageBitmap(await db.getAsset(s.frames[0].assetKey)),W=Math.floor(w)-2,H=Math.floor(h)-2,own=new OffscreenCanvas(W,H),o=own.getContext('2d');
          o.drawImage(image,(1-x%1)*image.width/w,(1-(view.height-y-h)%1)*image.height/h,W*image.width/w,H*image.height/h,0,0,W,H);
          const a=g.getImageData(Math.floor(x)+1,Math.floor(view.height-y-h)+1,W,H).data,b=o.getImageData(0,0,W,H).data;let far=0;for(let k=0;k<a.length;k+=4)if(Math.abs(a[k]-b[k])>64)far++;
          Object.assign(out,{far:far/(W*H),ratio:(w/h)/(image.width/image.height)});
        }
        pages.push(out);
      }return pages;})()`
    );
    assert.equal(drawn.length, 4, 'The header, then a page for each lecture, and none for strays');
    assert.ok(drawn[0].text.some(x => x.includes(COURSE.course)));
    assert.equal(drawn[0].pictures, 0, 'No page is there as a picture');
    assert.deepEqual(drawn[0].unseen, []);
    for (const [i, { text, unseen, marks, pictures, far, ratio }] of drawn.slice(1).entries()) {
      assert.equal(text[0], `0${i + 1} Lecture 1.${i + 1}`);
      const caption = i < 2 ? `منفذ الخادم ${3000 + i}` : 'لقطتي';
      assert.equal(
        text.filter(x => x.includes(`[صورة عند 0:0${i + 3}: ${caption}]`)).length,
        1,
        text.join('\n')
      );
      if (i < 2)
        assert.deepEqual(
          text.slice(text.indexOf('services:')).slice(0, 5),
          ['services:', '␣␣web:', '␣␣␣␣ports: 3000', '␣␣region: eu', 'owner: ops'],
          text.join('\n')
        );
      assert.deepEqual(
        unseen.map(x => x.slice(0, 17)),
        i < 2 ? ['In the code below'] : [],
        'Every line is seen on its page, but for the one about the marks'
      );
      assert.deepEqual(marks, i < 2 ? [0, 0, 0] : [], 'and so are none of the marks');
      assert.equal(pictures, 1, 'Its screenshot, and no other image');
      assert.ok(Math.abs(ratio - 1) < 0.02, `A screenshot keeps its shape (${ratio})`);
      assert.ok(far < 0.03, `A page shows its screenshot (${far} of it differs)`);
    }
    // Its bytes say the same: three images, each the file the lecture has.
    const images = Buffer.from(await file.content.arrayBuffer())
      .toString('latin1')
      .match(/\/Subtype\/Image/g);
    assert.equal(images.length, 3);
    // The same notes once more, on the learner's word only.
    await evaluate(
      page,
      `(()=>{const line=document.getElementById('uploadStatus');window.__lines=[];new MutationObserver(()=>window.__lines.push(line.textContent)).observe(line,{childList:true,characterData:true,subtree:true});})()`
    );
    await press('Upload again');
    const next = await until('the new source to be there', async () => {
      const x = await section('pdf');
      return x.old.length === 2 && x;
    });
    assert.deepEqual(
      next.old.map(x => x.name),
      [notes.name, file.name]
    );
    assert.equal(google.all().length, 3);
    assert.deepEqual([next.sources[0].count, next.sources[0].name], [3, google.all()[2].name]);
    assert.notEqual(google.all()[2].displayName, file.displayName);
    await until('the old source to be named', () =>
      evaluate(
        page,
        `[...document.querySelectorAll('#uploadSections li[data-section="01"] .upload-old li')].length===2`
      )
    );
    // The line that it is queued goes once it is there.
    const lines = await until('that line to go', async () => {
      const said = await evaluate(page, `window.__lines`);
      return said.at(-1) === '' && said;
    });
    assert.match(lines[0], /^01 Introduction is queued for Gemini Notebook as a new source\./);
    // Another section of the course, refused while a lecture of the first one is open.
    await evaluate(
      setup,
      `(async()=>{await (await import('./library/db.js')).saveSession(${JSON.stringify(lecture(2, 1))});})()`
    );
    google.fail = (method, path) =>
      method === 'POST' && /sources/.test(path)
        ? googleError(400, 'INVALID_ARGUMENT', 'Fixture refusal.')
        : null;
    await until('the button Upload now', () =>
      evaluate(
        page,
        `(()=>{const b=[...document.querySelectorAll('#uploadSections li[data-section="02"] button')].find(x=>x.textContent==='Upload now'&&!x.disabled);b?.click();return !!b;})()`
      )
    );
    const banner = () =>
      evaluate(
        page,
        `(()=>{const b=document.getElementById('uploadBanner');return b.hidden?null:{title:document.getElementById('uploadBannerTitle').textContent,text:document.getElementById('uploadBannerText').textContent,retry:!document.getElementById('uploadRetry').hidden,header:document.getElementById('notebookStatus').textContent};})()`
      );
    await until('the banner on Notes', banner);
    await call('Page.reload', {}, page);
    const refused = await until('the banner after a reload', () => banner().catch(() => null));
    assert.equal(refused.title, '02 Middleware is not in Gemini Notebook.');
    assert.match(refused.text, /Fixture refusal/);
    assert.equal(refused.retry, true);
    assert.equal(refused.header, 'Gemini Notebook: 01 Introduction · Active');
    const card = () =>
      evaluate(
        page,
        `(()=>{const x=[...document.querySelectorAll('#courseList .upload-error')];return x.map(b=>[b.parentElement.firstChild.textContent,b.querySelector('p').textContent,b.querySelector('button').getAttribute('aria-label')]);})()`
      );
    await evaluate(page, `document.getElementById('openCourses').click()`);
    const [[name, reason, retry], ...others] = await until('the course’s card', async () => {
      const x = await card();
      return x.length && x;
    });
    assert.equal(others.length, 0);
    assert.equal(name, '02 Middleware · Failed');
    assert.equal(reason, refused.text);
    assert.equal(retry, 'Retry: 02 Middleware');
    google.fail = null;
    await evaluate(page, `document.querySelector('#courseList .upload-error button').click()`);
    await until('the banner to go once it is sent', async () => !(await banner()));
    await until('the section to be there', () =>
      google.all().some(x => x.displayName.startsWith('02 Middleware · '))
    );
    await evaluate(page, `document.getElementById('refreshCourses').click()`);
    await until('the card without it', async () => !(await card()).length);
    assert.ok(
      google.requests.every(r => r.auth === `Bearer ${TOKEN}`),
      'Every request carries the stored sign-in'
    );
    console.log(
      `A section with its screenshots to Gemini Notebook passed: one ${Math.round(sources[0].bytes / 1024)} KB PDF from the offscreen page in place of the text, every line there once and seen, the screenshots its only images. Upload again added it once more. A refused section stays in view until Retry sends it.`
    );
  });
}
