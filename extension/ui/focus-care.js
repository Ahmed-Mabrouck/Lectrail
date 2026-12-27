/**
 * @file Keeps keyboard focus in the study window. Lists are drawn again while a lecture records, a
 * button is off while its action runs, and a dialog can open after such a wait: each time the
 * browser drops the focus to the page, and somebody on a keyboard or a screen reader has lost their
 * place. keepFocus() gives it back to the same control, never to a similar one: when that control
 * is gone for good (a lesson restored from Trash), the part it stood in gets the focus. It never
 * takes the focus from a place the learner moved it to.
 */

/**
 * An element's visible words, with runs of space made one and cut at 300 characters.
 *
 * @param {Element|null} element The element to read.
 * @returns {string} Empty when there is no element.
 */
const textOf = element => (element?.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 300);
/**
 * What makes it the same control after a redraw. Two alike (each task has a Cancel task) are told
 * apart by the text around them.
 *
 * @param {Element} e The control.
 * @returns {string} Its tag, id, address, label and words.
 */
const keyOf = e =>
  [e.localName, e.id, e.getAttribute('href'), e.getAttribute('aria-label'), textOf(e)].join('|');

/**
 * Watches the page and puts the focus back on the control that lost it to a redraw, a busy button
 * or a closing dialog.
 *
 * @param {Document} document The study window's page.
 */
export function keepFocus(document) {
  const window = document.defaultView,
    openers = new WeakMap();
  // The control that has the focus, or lost it to a redraw: { element, key, near, homes }.
  let last = null;
  const lost = () => !document.activeElement || document.activeElement === document.body;
  const usable = e => e?.isConnected && !e.disabled && e.checkVisibility();
  const again = e => e.focus({ preventScroll: true });

  /**
   * The control drawn in place of the one that is gone, in the nearest part that is still there.
   *
   * @param {object} options What was remembered about the control.
   * @param {Element} options.element The control that is gone.
   * @param {string} options.key What identifies it (keyOf).
   * @param {string} options.near The words of its parent.
   * @param {Element[]} options.homes Its ancestors with an id, nearest first.
   * @returns {Element|null} Null when no control is certainly the same one.
   */
  function successor({ element, key, near, homes }) {
    const home = homes.find(x => x.isConnected);
    if (!home) return null;
    const same = [...home.querySelectorAll(element.localName)].filter(e => keyOf(e) === key),
      close = same.filter(e => textOf(e.parentElement) === near);
    if (close.length === 1) return close[0];
    return same.length === 1 && last.alone ? same[0] : null;
  }
  let waiting = 0;
  /**
   * Gives a lost focus back: to the control, its successor, or after a moment to the part it stood
   * in.
   */
  function restore() {
    if (!last || !lost()) return;
    const { element, homes } = last,
      target = element.isConnected ? element : successor(last);
    if (usable(target)) return again(target);
    // A list being drawn again may still bring it back; a button may be off while it works.
    if (element.isConnected && element.checkVisibility()) return;
    if (waiting) return;
    waiting = setTimeout(() => {
      waiting = 0;
      const home = homes.find(x => x.isConnected && x.checkVisibility());
      if (last?.element !== element || !lost() || !home) return;
      if (!home.hasAttribute('tabindex')) home.tabIndex = -1;
      again(home);
    }, 400);
  }

  document.addEventListener('focusin', ({ target }) => {
    const dialog = target.closest('dialog');
    if (dialog && last && !dialog.contains(last.element)) openers.set(dialog, last.element);
    const homes = [];
    for (let e = target.parentElement; e; e = e.parentElement) if (e.id) homes.push(e);
    const key = keyOf(target);
    last = {
      element: target,
      key,
      near: textOf(target.parentElement),
      homes,
      alone:
        homes.length > 0 &&
        [...homes[0].querySelectorAll(target.localName)].filter(e => keyOf(e) === key).length === 1
    };
  });
  // Leaving a control that is still there and usable (a click on the page) is the learner's own
  // choice.
  document.addEventListener('focusout', ({ target, relatedTarget }) => {
    if (relatedTarget) return;
    window.queueMicrotask(() => {
      if (last?.element === target && usable(target) && document.hasFocus() && lost()) last = null;
    });
  });
  new window.MutationObserver(restore).observe(document.body, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['disabled', 'hidden']
  });
  // `close` doesn't bubble, so it is heard on its way down.
  document.addEventListener(
    'close',
    ({ target }) => {
      const opener = openers.get(target);
      openers.delete(target);
      if (!opener || !lost()) return;
      if (usable(opener)) again(opener);
    },
    true
  );
}

/**
 * Keeps a row that stays in view (the docked lesson controls, the footer of Preferences) from
 * covering what the learner reaches with Tab below or above it. The scrolling part is told how much
 * room the row takes, as it is now: it grows when More opens or its text wraps.
 *
 * @param {Element} row The row that may be sticky.
 * @param {HTMLElement} scroller The element that scrolls.
 * @param {'block-start'|'block-end'} edge The edge of the scroller the row sticks to.
 */
export function leaveRoom(row, scroller, edge) {
  const measure = () => {
    const stays = getComputedStyle(row).position === 'sticky';
    scroller.style.setProperty(
      `scroll-padding-${edge}`,
      stays ? `${Math.ceil(row.getBoundingClientRect().height) + 8}px` : ''
    );
  };
  new ResizeObserver(measure).observe(row, { box: 'border-box' });
  addEventListener('resize', measure);
}
