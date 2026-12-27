/**
 * @file What keeps somebody with a keyboard or a screen reader from using a page. One check with
 * two readers: the unit test on the page files (tests/unit/accessibility.test.js), and the browser
 * smoke test (`npm run test:browser`), which runs it on the study window as it stands with its
 * lists drawn.
 */
/**
 * Lists what is wrong under a node: names, references, roles, focus and headings.
 *
 * It uses only nodeType, localName, getAttribute and childNodes, which a parsed page file and a
 * live page both have, and nothing outside its own body, so the smoke test can run its source in
 * the page.
 *
 * @param {object} root A document or element.
 * @returns {string[]} One line per problem; empty when there is none.
 */
export function accessibilityProblems(root) {
  const problems = [],
    REFERENCES = [
      'aria-labelledby',
      'aria-describedby',
      'aria-controls',
      'aria-owns',
      'aria-activedescendant',
      'aria-errormessage',
      'for'
    ],
    ROLES = new Set(
      (
        'alert alertdialog button checkbox dialog document group heading img link list listbox ' +
        'listitem log main menu menubar menuitem menuitemcheckbox menuitemradio navigation none note option ' +
        'presentation progressbar radio radiogroup region search separator status switch tab tablist ' +
        'tabpanel textbox timer toolbar tooltip'
      ).split(' ')
    ),
    // Widgets that hold other controls, so what is in them is not nested by mistake.
    CONTROLS = new Set(['button', 'select', 'textarea', 'input', 'summary']),
    byId = new Map(),
    labels = new Map(),
    all = [];
  const attr = (node, name) => node.getAttribute(name),
    has = (node, name) => attr(node, name) !== null && attr(node, name) !== undefined,
    children = node => [...(node.childNodes || [])],
    isHidden = node => has(node, 'hidden') || attr(node, 'aria-hidden') === 'true';
  // What a reader says for an element's content; a picture says its alt.
  function textOf(node) {
    if (node.nodeType === 3) return node.data;
    if (node.nodeType !== 1 || ['script', 'style', 'template'].includes(node.localName)) return '';
    if (attr(node, 'aria-hidden') === 'true') return '';
    if (node.localName === 'img') return attr(node, 'alt') || '';
    if (has(node, 'aria-label')) return attr(node, 'aria-label');
    return children(node).map(textOf).join(' ');
  }
  const words = text => /[\p{L}\p{N}]/u.test(text || '');
  const interactive = node =>
    (CONTROLS.has(node.localName) && attr(node, 'type') !== 'hidden') ||
    (node.localName === 'a' && has(node, 'href')) ||
    (has(node, 'tabindex') && Number(attr(node, 'tabindex')) >= 0);
  const say = (node, what) => {
    const id = attr(node, 'id'),
      name = attr(node, 'class'),
      text = textOf(node).replace(/\s+/g, ' ').trim().slice(0, 40);
    problems.push(
      `${node.localName}${id ? '#' + id : name ? '.' + name.split(/\s+/)[0] : ''}${text ? ` “${text}”` : ''}: ${what}`
    );
  };
  (function read(node, parents) {
    if (node.nodeType !== 1) {
      if (node.nodeType === 9) children(node).forEach(x => read(x, parents));
      return;
    }
    if (node.localName === 'template') return;
    all.push([node, parents]);
    const id = attr(node, 'id');
    if (id) {
      if (byId.has(id)) say(node, 'another element has this id');
      else byId.set(id, node);
    }
    if (node.localName === 'label' && has(node, 'for')) labels.set(attr(node, 'for'), node);
    children(node).forEach(x => read(x, [node, ...parents]));
  })(root, []);

  function nameOf(node, parents) {
    const ids = (attr(node, 'aria-labelledby') || '').split(/\s+/).filter(Boolean),
      field = ['input', 'select', 'textarea', 'meter', 'progress'].includes(node.localName),
      label = field && (labels.get(attr(node, 'id')) || parents.find(p => p.localName === 'label'));
    return (
      ids.map(id => (byId.has(id) ? textOf(byId.get(id)) : '')).join(' ') ||
      attr(node, 'aria-label') ||
      (label && textOf(label)) ||
      (!field && node.localName !== 'dialog' && textOf(node)) ||
      (node.localName === 'input' && ['button', 'submit'].includes(attr(node, 'type'))
        ? attr(node, 'value')
        : '') ||
      attr(node, 'title')
    );
  }
  const NAMED_ROLES = ['tab', 'tablist', 'tabpanel', 'dialog', 'group', 'region', 'radiogroup'];
  let lastHeading = 0;
  for (const [node, parents] of all) {
    const role = attr(node, 'role'),
      hidden = [node, ...parents].some(isHidden);
    for (const name of REFERENCES)
      for (const id of (attr(node, name) || '').split(/\s+/).filter(Boolean))
        if (!byId.has(id)) say(node, `${name} names “${id}”, which is not on the page`);
    if (role && !role.split(/\s+/).every(r => ROLES.has(r))) say(node, `unknown role “${role}”`);
    if (Number(attr(node, 'tabindex')) > 0) say(node, 'a positive tabindex breaks the focus order');
    const needsName =
      interactive(node) ||
      ['dialog', 'meter', 'progress', 'iframe', 'nav'].includes(node.localName) ||
      NAMED_ROLES.includes(role);
    // A part the code fills when it shows it is hidden until then; the smoke reads it shown.
    if (needsName && node.localName !== 'summary' && !has(node, 'hidden'))
      if (!words(nameOf(node, parents))) say(node, 'has no name');
    if (node.localName === 'summary' && !words(textOf(node))) say(node, 'has no name');
    if (node.localName === 'img' && !has(node, 'alt')) say(node, 'has no alt');
    if (role === 'tab' && !has(node, 'aria-selected')) say(node, 'a tab without aria-selected');
    if (interactive(node)) {
      const inside = parents.find(
        p =>
          ['button', 'summary', 'select'].includes(p.localName) ||
          (p.localName === 'a' && has(p, 'href'))
      );
      if (inside) say(node, `a control inside a ${inside.localName}`);
      if (parents.some(p => attr(p, 'aria-hidden') === 'true' && !has(p, 'hidden')))
        say(node, 'can take the focus inside a part hidden from screen readers');
      if (attr(node, 'aria-hidden') === 'true') say(node, 'can take the focus while hidden');
    }
    const level = /^h([1-6])$/.exec(node.localName)?.[1];
    if (level && !hidden) {
      // A dialog starts its own outline at h2.
      const start = parents.some(p => p.localName === 'dialog') ? 1 : lastHeading;
      if (!parents.some(p => p.localName === 'dialog')) {
        if (start && level - start > 1) say(node, `h${level} follows h${start}`);
        lastHeading = Number(level);
      }
    }
  }
  return problems;
}
