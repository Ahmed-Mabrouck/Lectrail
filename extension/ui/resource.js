/**
 * @file The page of an imported source (`resource.html?id=<lesson id>`): a local video, a PDF or
 * the text of a document, with links that open it at a given moment, page or passage. It also
 * answers the `local-source` message for its own tab with a player sample, so the source can be
 * studied like a lesson. It reads the lesson and its file from IndexedDB and changes neither.
 */
import { get, getAsset } from '../library/db.js';
import { lectrailSelf, trustedSender } from '../shared/senders.js';
import { localizePage, t } from '../shared/i18n.js';
// The page's own text first; what is set below is already translated.
localizePage(document);
/**
 * The page's element with this id. The `id` declared beside it is the lesson's, from the address.
 *
 * @param {string} id Element id.
 * @returns {HTMLElement|null} The element.
 */
const $ = id => document.getElementById(id),
  id = new URL(location.href).searchParams.get('id');
try {
  const s = await get('session:' + id, false);
  if (!s || s.deletedAt)
    throw Error(t('This source is unavailable. Restore its lesson from a backup or from Trash.'));
  const tab = await chrome.tabs.getCurrent(),
    blob = await getAsset(s.resourceKey);
  if (!blob) throw Error(t('The original source file is missing.'));
  // A PDF is shown in the frame below as a PDF, whatever type it was stored with: never as a page
  // in Lectrail's origin.
  const url = URL.createObjectURL(
    s.sourceKind === 'pdf' ? new Blob([blob], { type: 'application/pdf' }) : blob
  );
  $('sourceTitle').textContent = s.lesson;
  document.title = s.lesson + ' — Lectrail';
  if (/^https?:\/\//.test(s.originalUrl || '')) {
    $('originalSource').href = s.originalUrl;
    $('originalSource').hidden = false;
  }
  const video = $('localVideo');
  if (s.sourceKind === 'video') {
    video.hidden = false;
    video.src = url;
  } else {
    if (s.sourceKind === 'pdf') {
      $('pdfReader').hidden = false;
      $('pdfReader').src = url + (location.hash.startsWith('#page=') ? location.hash : '');
    }
    for (const cue of s.cues) {
      const section = document.createElement('section'),
        h = document.createElement('h2'),
        p = document.createElement('p');
      section.id = cue.page ? 'page=' + cue.page : 'passage=' + cue.start;
      h.textContent = cue.page
        ? t('Page {page}', { page: cue.page })
        : t('Passage {number}', { number: cue.start });
      p.textContent = cue.text;
      section.append(h, p);
      $('sourceText').append(section);
    }
  }
  /**
   * Goes to what the address's hash names: a video second (`#lt=90`), a PDF page (`#page=3`) or a
   * passage (`#passage=4`). The video seeks only once its metadata has loaded.
   */
  function seek() {
    // `lt` is the marker Lectrail writes; `hn-t` is read too: saved notes may hold links with it.
    const at = location.hash.match(/(?:^#|[?&])(?:lt|hn-t)=(\d+)/)?.[1];
    if (at && video.readyState) video.currentTime = Number(at);
    if (s.sourceKind === 'pdf')
      $('pdfReader').src = url + (location.hash.startsWith('#page=') ? location.hash : '');
    document.getElementById(location.hash.slice(1))?.scrollIntoView();
  }
  addEventListener('hashchange', seek);
  video.addEventListener('loadedmetadata', seek);
  seek();
  video.addEventListener('error', () => {
    $('sourceStatus').textContent = t(
      'Chrome cannot play this video codec. Convert it to MP4/H.264 or WebM and import again.'
    );
  });
  $('studySource').onclick = () =>
    chrome.windows.create({
      url: chrome.runtime.getURL('workbench.html?tab=' + tab.id + '&session=' + id),
      type: 'popup',
      width: 1280,
      height: 940
    });
  chrome.runtime.onMessage.addListener((m, sender, reply) => {
    if (
      m?.target !== 'local-source' ||
      m.tabId !== tab.id ||
      !trustedSender(sender, m, lectrailSelf())
    )
      return;
    const r = video.getBoundingClientRect();
    reply({
      video: s.sourceKind === 'video',
      platform: 'local',
      url: s.url,
      course: s.course,
      courseId: s.courseId,
      lesson: s.lesson,
      sourceKind: s.sourceKind,
      seconds: video.currentTime,
      duration: Number.isFinite(video.duration) ? video.duration : null,
      rate: video.playbackRate,
      paused: video.paused,
      cues: [],
      viewport: { width: innerWidth, height: innerHeight },
      rect: { x: r.x, y: r.y, width: r.width, height: r.height },
      outline: []
    });
  });
} catch (error) {
  $('sourceStatus').textContent = error.message;
  $('studySource').disabled = true;
}
