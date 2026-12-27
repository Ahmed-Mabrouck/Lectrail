/**
 * @file Region snips. The service worker runs `snipOverlay` in the top frame of the lesson page
 * with `chrome.scripting.executeScript`, in the extension's isolated world. A function run that
 * way can use nothing outside its own body, so everything it needs comes in its argument.
 */

/**
 * Draws a light layer over the page: the player stays clear inside a ring, the rest is dimmed, and
 * the learner drags a rectangle over the player. The page is otherwise untouched: one element is
 * added to the top layer (above a full-screen player too) and removed, with every listener, on
 * release, Escape, a click without a drag, a right click, a scroll or resize of the page, leaving
 * the page, a second request, or after a minute. The rectangle goes back to the engine in the CSS
 * pixels the sample measures the player in (content.js; under pinch zoom, the visual
 * viewport's), so live.js `snipArea` maps it to frame pixels with the same math as `cropArea`.
 *
 * By keyboard, an arrow key shows a frame in the middle of the player and moves it, Shift with an
 * arrow key resizes it, and Enter takes it. Those keys don't reach the page while the overlay is
 * open, so its player doesn't seek. The overlay has the page's focus meanwhile and gives it back.
 *
 * It runs inside the page and can read nothing outside its own body.
 *
 * @param {object} [options] Everything the overlay needs.
 * @param {string} [options.token] Sent back with the result, so the engine knows which request it
 *   answers.
 * @param {{ x: number, y: number, width: number, height: number }|null} [options.player] The
 *   player's rectangle in CSS pixels, as the sample measured it.
 * @param {boolean} [options.visual] Whether that rectangle is measured against the visual viewport,
 *   as it is for a player in the top frame.
 * @param {string} [options.css] The light color tokens, as a `:host` rule.
 * @param {string} [options.hint] What to do, shown by the player.
 * @param {string} [options.keys] The keyboard help, shown after the hint.
 * @param {string} [options.notice] When set, the overlay only shows this line for a few seconds
 *   (why a snip can't be taken) and doesn't catch the mouse.
 * @returns {boolean} False when there is neither a notice nor a player to draw over.
 */
export function snipOverlay({
  token = '',
  player = null,
  visual = true,
  css = '',
  hint = '',
  keys = '',
  notice = ''
} = {}) {
  const KEY = '__lectrailSnipClose',
    WAIT_MS = 60000,
    NOTICE_MS = 4000,
    // A drag shorter than this is a click: it cancels.
    CLICK = 6,
    // What an arrow key moves or resizes by, and the smallest frame it makes.
    STEP = 10,
    ARROWS = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
  if (!notice && !player) return false;
  const host = document.createElement('lectrail-snip'),
    root = host.attachShadow({ mode: 'closed' }),
    sheet = new CSSStyleSheet();
  // Style set through the CSS object model, which a page's Content-Security-Policy allows.
  host.style.cssText =
    'all:initial!important;display:block!important;position:fixed!important;inset:0!important;' +
    'width:auto!important;height:auto!important;margin:0!important;padding:0!important;' +
    'border:0!important;background:transparent!important;overflow:visible!important;' +
    'z-index:2147483647!important;pointer-events:none!important';
  sheet.replaceSync(
    `${css}
    :host{color-scheme:light}
    .layer{position:fixed;inset:0;pointer-events:auto;cursor:crosshair;touch-action:none;user-select:none}
    .notice{pointer-events:none;cursor:auto}
    .ring,.area{position:fixed;box-sizing:border-box;pointer-events:none}
    .ring{box-shadow:0 0 0 2px var(--accent),0 0 0 4px var(--ink),0 0 0 100vmax color-mix(in srgb,var(--ink) 35%,transparent)}
    .area{box-shadow:0 0 0 2px var(--accent),0 0 0 4px var(--ink),0 0 0 100vmax color-mix(in srgb,var(--ink) 45%,transparent)}
    .hint{position:fixed;margin:0;max-width:min(90vw,520px);padding:6px 10px;border-radius:4px;font:600 13px/1.4 var(--sans);color:var(--onPrimary);background:var(--primary);pointer-events:none;transform:translateX(-50%);white-space:normal;unicode-bidi:plaintext}`
  );
  root.adoptedStyleSheets = [sheet];
  const make = (className, parent) => {
    const element = document.createElement('div');
    element.className = className;
    parent.append(element);
    return element;
  };
  const layer = make(notice ? 'layer notice' : 'layer', root),
    tip = make('hint', layer);
  tip.setAttribute('role', 'status');
  tip.textContent = notice || [hint, keys].filter(Boolean).join(' ');
  host.setAttribute('popover', 'manual');
  document.documentElement.append(host);
  try {
    host.showPopover();
  } catch {
    // Without the top layer the element still covers the page.
  }
  if (notice) {
    Object.assign(tip.style, { left: '50%', top: '16px' });
    setTimeout(() => host.remove(), NOTICE_MS);
    return true;
  }

  // The player in layout-viewport pixels, where fixed elements and pointer events are measured.
  // A sample from the top frame is measured against the visual viewport under pinch zoom.
  const zoom = globalThis.visualViewport,
    zoomed = visual && zoom && Math.abs(zoom.scale - 1) > 0.01,
    dx = zoomed ? zoom.offsetLeft : 0,
    dy = zoomed ? zoom.offsetTop : 0,
    box = {
      left: player.x + dx,
      top: player.y + dy,
      right: player.x + dx + player.width,
      bottom: player.y + dy + player.height
    };
  const ring = make('ring', layer),
    area = make('area', layer);
  area.hidden = true;
  const place = (element, r) =>
    Object.assign(element.style, {
      left: r.x + 'px',
      top: r.y + 'px',
      width: r.width + 'px',
      height: r.height + 'px'
    });
  place(ring, {
    x: box.left,
    y: box.top,
    width: box.right - box.left,
    height: box.bottom - box.top
  });
  // The hint sits above the player when there is room, otherwise inside its top edge.
  const room = tip.offsetHeight + 8;
  Object.assign(tip.style, {
    left: (box.left + box.right) / 2 + 'px',
    top: (box.top >= room + 4 ? box.top - room : box.top + 8) + 'px'
  });

  const clamp = (v, low, high) => Math.min(high, Math.max(low, v)),
    point = e => ({
      x: clamp(e.clientX, box.left, box.right),
      y: clamp(e.clientY, box.top, box.bottom)
    });
  let from = null,
    drawn = null,
    closed = false,
    // Enter takes the frame when it is released, so the page doesn't hear that either.
    taking = false,
    before = null;
  // Listeners on the page's window are removed on close; the layer's go with the element, so the
  // click that ends a drag is still stopped there.
  const listeners = [];
  const listen = (target, type, handler, options) => {
    target?.addEventListener(type, handler, options);
    if (target !== layer) listeners.push(() => target?.removeEventListener(type, handler, options));
  };
  let timer;
  const wait = () => {
    clearTimeout(timer);
    timer = setTimeout(() => close({ canceled: 'timeout' }), WAIT_MS);
  };
  wait();
  /**
   * Removes the overlay and its listeners, and gives the focus back.
   *
   * @param {object|null} result `{ rect }` or `{ canceled }` for the engine; null when the engine
   *   itself closed the overlay, so nothing is sent.
   */
  function close(result) {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    for (const off of listeners) off();
    if (document.activeElement === host) before?.focus?.({ preventScroll: true });
    // Removed after the click that ends a drag, so that click lands here and not on the page.
    setTimeout(() => host.remove(), 0);
    if (globalThis[KEY] === quiet) delete globalThis[KEY];
    if (!result) return;
    try {
      chrome.runtime
        .sendMessage({ target: 'engine', type: 'snipped', token, ...result })
        .catch(() => {});
    } catch {
      // The extension was reloaded: nobody is waiting.
    }
  }
  const quiet = () => close(null);
  // One overlay at a time: an earlier one closes without a word.
  globalThis[KEY]?.();
  globalThis[KEY] = quiet;
  // The page's focus, for the keys below; a screen reader says the hint and lets the keys through.
  before = document.activeElement;
  layer.tabIndex = -1;
  layer.setAttribute('role', 'application');
  layer.setAttribute('aria-label', tip.textContent);
  layer.focus({ preventScroll: true });
  const stop = e => {
    e.preventDefault();
    e.stopPropagation();
  };
  // The drag ends on release. The layer covers the whole page, so it needs no pointer capture
  // (which would outlive the overlay and send the page's next click astray); a button released
  // outside the window ends it at the next move.
  const release = () => {
    if (!drawn || drawn.width < CLICK || drawn.height < CLICK)
      return close({ canceled: 'canceled' });
    close({ rect: { x: drawn.x - dx, y: drawn.y - dy, width: drawn.width, height: drawn.height } });
  };
  /** Draws the chosen rectangle in place of the ring around the player. */
  function showArea() {
    ring.hidden = true;
    area.hidden = false;
    place(area, drawn);
  }
  /**
   * Moves, resizes or takes the frame the keyboard controls. It starts in the middle, half the
   * player each way.
   *
   * @param {KeyboardEvent} e An arrow key or Enter.
   */
  function byKey(e) {
    const [across, down] = ARROWS[e.key] || [0, 0],
      width = box.right - box.left,
      height = box.bottom - box.top;
    wait();
    if (!drawn)
      drawn = {
        x: box.left + width / 4,
        y: box.top + height / 4,
        width: width / 2,
        height: height / 2
      };
    else if (e.key === 'Enter') return void (taking = true);
    else if (e.shiftKey) {
      drawn.width = clamp(drawn.width + across * STEP, 2 * STEP, box.right - drawn.x);
      drawn.height = clamp(drawn.height + down * STEP, 2 * STEP, box.bottom - drawn.y);
    } else {
      drawn.x = clamp(drawn.x + across * STEP, box.left, box.right - drawn.width);
      drawn.y = clamp(drawn.y + down * STEP, box.top, box.bottom - drawn.height);
    }
    showArea();
  }
  listen(layer, 'pointerdown', e => {
    stop(e);
    if (e.button !== 0) return close({ canceled: 'canceled' });
    from = point(e);
    drawn = { ...from, width: 0, height: 0 };
  });
  listen(layer, 'pointermove', e => {
    if (!from || closed) return;
    stop(e);
    if (!(e.buttons & 1)) return release();
    const to = point(e);
    drawn = {
      x: Math.min(from.x, to.x),
      y: Math.min(from.y, to.y),
      width: Math.abs(to.x - from.x),
      height: Math.abs(to.y - from.y)
    };
    showArea();
  });
  listen(layer, 'pointerup', e => {
    if (!from || closed) return;
    stop(e);
    release();
  });
  listen(layer, 'pointercancel', () => close({ canceled: 'canceled' }));
  for (const type of ['click', 'dblclick', 'mousedown', 'mouseup', 'contextmenu'])
    listen(layer, type, stop);
  listen(layer, 'wheel', stop, { passive: false });
  const onKey = e => {
    const mine = e.key === 'Enter' || Object.hasOwn(ARROWS, e.key);
    if (e.key !== 'Escape' && (!mine || e.ctrlKey || e.metaKey || e.altKey)) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    if (e.type === 'keyup') return void (taking && e.key === 'Enter' && release());
    if (e.key === 'Escape') close({ canceled: 'canceled' });
    // Not in the middle of a drag.
    else if (!from) byKey(e);
  };
  listen(globalThis, 'keydown', onKey, true);
  listen(globalThis, 'keyup', onKey, true);
  // The page moved under the drawing (the screen was taken before it): start again. Only a real
  // change counts, not an event that reports the view as it was.
  const view = () =>
      [
        scrollX,
        scrollY,
        innerWidth,
        innerHeight,
        zoom?.width,
        zoom?.height,
        zoom?.scale,
        zoom?.offsetLeft,
        zoom?.offsetTop
      ].join(),
    still = view();
  const moved = () => view() !== still && close({ canceled: 'moved' });
  listen(globalThis, 'scroll', moved);
  listen(globalThis, 'resize', moved);
  listen(zoom, 'scroll', moved);
  listen(zoom, 'resize', moved);
  listen(globalThis, 'pagehide', () => close({ canceled: 'canceled' }));
  return true;
}

/**
 * Closes an open overlay without sending a result: the engine canceled the snip itself. It runs
 * inside the page and can read nothing outside its own body.
 *
 * @returns {boolean} Always true.
 */
export function closeSnipOverlay() {
  globalThis.__lectrailSnipClose?.();
  return true;
}

/**
 * The light theme's color tokens from `tokens.css`, as the overlay's `:host` rule, since the page
 * has no tokens of its own (the export reads them the same way, vault.js).
 *
 * @param {string} css The text of `tokens.css`.
 * @returns {string} Its first `:root` block with `:host` in its place, or an empty string.
 */
export const hostTokens = css =>
  (css.match(/:root\s*\{[^}]*\}/)?.[0] ?? '').replace(':root', ':host');
