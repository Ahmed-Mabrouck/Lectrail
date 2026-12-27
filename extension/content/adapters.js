/**
 * @file Course discovery: how each platform's page names its course, section and lecture, their
 * numbers, the course outline and the captions on screen. A classic content script with one adapter
 * per platform. content.js asks the frame's adapter for every answer, so a new platform is one more
 * adapter and a new signal one more field. Every injection loads this file before content.js (the
 * manifest and `inject` in background.js; `npm run check` compares the lists).
 *
 * An adapter has a name (the sample's platform), siteName, host and selectors, and answers
 * courseId(url), course(), sidebar(), heading(), lesson(), pageTitle(), section(), lecture(),
 * position(), outline(), sections(), captionText(), captionBoxes(picture) and protected(video). `platform` gives the
 * answers the course sites share; an adapter replaces the ones its site gives differently.
 *
 * Several adapters also try other sites' selectors, each marked with the platform it comes from.
 * The order matters, and narrowing detection needs a check on real pages first.
 */
(() => {
  // Injected again into a tab that has it (each toolbar click): keep the first copy.
  if (globalThis.__lectrailAdapters) return;
  /**
   * The text of the first selector whose first match on the page has any.
   *
   * @param {string[]} selectors CSS selectors, best first.
   * @returns {string} Trimmed text, or an empty string.
   */
  const first = selectors =>
    selectors.map(s => document.querySelector(s)?.textContent?.trim()).find(Boolean) || '';
  /**
   * An element's text with runs of white space made one space.
   *
   * @param {Node} [node] The element; may be missing.
   * @returns {string} An empty string without a node.
   */
  const text = node => node?.textContent?.replace(/\s+/g, ' ').trim() || '';
  /**
   * Splits a section heading such as "Section 3: Arrays" or "Week 4" into its number and name.
   *
   * @param {string} value The heading as shown.
   * @returns {{ number: number|null, name: string }} Without a number, the whole heading is the
   *   name.
   */
  const numbered = value => {
    const m = String(value || '').match(
      /^(?:section|module|week|part|chapter|unit|lesson)\s*(\d+)(?:\s*[:.\-–—|]\s*|\s+|$)(.*)$/i
    );
    // "Week 1" alone keeps its text as the name; "Unit 3D printing" is not unit 3.
    return m
      ? { number: Number(m[1]), name: m[2].trim() || value }
      : { number: null, name: value || '' };
  };
  /**
   * Splits a title such as "12. Introduction" (Udemy numbers lectures across the course).
   *
   * @param {string} value The lecture's title as shown.
   * @returns {{ number: number|null, name: string }} Without a number, the whole title is the name.
   */
  const lectureNumbered = value => {
    const m = String(value || '').match(/^(\d{1,4})\s*[.:)\-–—]\s+(\S.*)$/);
    return m
      ? { number: Number(m[1]), name: m[2].trim() || value }
      : { number: null, name: value || '' };
  };

  // The course's sections as the page shows them: [{ number, title, count,
  // lectures: [{ title, number, lectureNumber, url, current }] }]. `number` is the section's
  // number, lectures[].number the lecture's place in its section (1-based), lectureNumber the
  // platform's own course-wide number when it shows one, and count the section's lecture count
  // when the page states it. A section the page shows only as a heading stays, with no lectures.
  // At most 100 sections and 1,000 lectures (structure.js keeps the same caps); every signal is
  // optional. content.js puts the list in the sample; the engine merges it into the course's
  // stored structure (structure.js).
  const MAX_SECTIONS = 100,
    MAX_LECTURES = 1000,
    MAX_OUTLINE = 500;
  /**
   * Cuts a section list to the caps above; lectures past the total are dropped from the last
   * sections.
   *
   * @param {import('../shared/types.js').CourseSection[]} list The sections found.
   * @returns {import('../shared/types.js').CourseSection[]}
   */
  const capSections = list => {
    let room = MAX_LECTURES;
    return list.slice(0, MAX_SECTIONS).map(section => {
      const lectures = section.lectures.slice(0, Math.max(0, room));
      room -= lectures.length;
      return { ...section, lectures };
    });
  };
  /**
   * A whole number above zero.
   *
   * @param {number} value A number read from the page.
   * @returns {number|null} Null for anything else.
   */
  const positive = value => (Number.isInteger(value) && value > 0 ? value : null);
  /**
   * Whether `node`, an ancestor of it inside `box`, or an element inside it matches `selector`.
   *
   * @param {Element} node A curriculum item.
   * @param {Element} box The panel that bounds the search upwards.
   * @param {string} selector The mark of the current item.
   * @returns {boolean}
   */
  const markedWithin = (node, box, selector) => {
    const hit = node.closest(selector);
    return !!(node.matches(selector) || (hit && box.contains(hit)) || node.querySelector(selector));
  };

  // Udemy's course-content sidebar. Items are data-purpose="curriculum-item-S-I" and sections
  // data-purpose="section-panel-N", counted from 0; React renders aria-current="false" on the
  // items that are not current.
  const UDEMY_SIDEBAR = {
    // The current item's title, tried in this order.
    current: [
      '[aria-current="true"] [data-purpose="item-title"], [aria-current="page"] [data-purpose="item-title"]',
      '[class*="is-current"] [data-purpose="item-title"]',
      '[data-purpose^="curriculum-item-"][aria-current]:not([aria-current="false"]) [data-purpose="item-title"]'
    ],
    item: '[data-purpose^="curriculum-item-"]',
    itemIndex: /^curriculum-item-(\d+)-(\d+)$/,
    // The marked item when the title sits outside the curriculum-item element.
    active: '[aria-current]:not([aria-current="false"]), [class*="is-current"]',
    panel: '[data-purpose^="section-panel-"]',
    panelIndex: /^section-panel-(\d+)$/,
    heading:
      '[data-purpose="section-heading"] [class*="section-title"], [data-purpose="section-heading"] .ud-accordion-panel-title, [data-purpose="section-heading"] h3, [class*="section--section-title"]',
    // The section header's own line, which ends with "x / y | 21min": y is the lecture count.
    header: '[data-purpose="section-heading"]',
    itemTitle: '[data-purpose="item-title"]'
  };
  /**
   * Every section of Udemy's sidebar and the lectures it lists. A collapsed section can show only
   * its heading and its "x / y" count: it stays, with that count and no lectures.
   *
   * @param {typeof UDEMY_SIDEBAR} rules The sidebar's selectors.
   * @returns {import('../shared/types.js').CourseSection[]} Each lecture also has `current`, true
   *   for the one being watched.
   */
  function udemySections(rules) {
    const sections = [];
    for (const panel of document.querySelectorAll(rules.panel)) {
      const index = panel.getAttribute('data-purpose').match(rules.panelIndex);
      if (!index) continue;
      const name = numbered(text(panel.querySelector(rules.heading))),
        header = text(panel.querySelector(rules.header)),
        count = positive(Number(header.match(/\b\d+\s*\/\s*(\d+)\b/)?.[1])),
        lectures = [];
      for (const item of panel.querySelectorAll(rules.item)) {
        const at = item.getAttribute('data-purpose').match(rules.itemIndex),
          title = text(item.querySelector(rules.itemTitle)) || text(item);
        if (!title) continue;
        const shown = lectureNumbered(title);
        lectures.push({
          title: shown.name,
          number: at ? Number(at[2]) + 1 : lectures.length + 1,
          lectureNumber: shown.number,
          url: '',
          current: markedWithin(item, panel, rules.active)
        });
      }
      sections.push({
        number: name.number ?? Number(index[1]) + 1,
        title: name.name,
        count,
        lectures
      });
    }
    return capSections(sections);
  }
  /**
   * The current lecture, its section and their numbers from the sidebar. Every signal is optional:
   * a closed or missing sidebar leaves the other signals to decide.
   *
   * @param {typeof UDEMY_SIDEBAR} rules The sidebar's selectors.
   * @returns {{ title?: string, section?: string, sectionIndex?: number|null,
   *   lectureInSection?: number|null }} Numbers count from 1. Empty without a current item.
   */
  function sidebar(rules) {
    const item = rules.current.map(s => document.querySelector(s)).find(Boolean);
    if (!item) return {};
    const holder =
        item.closest(rules.item) || item.closest(rules.active)?.querySelector(rules.item),
      position = holder?.getAttribute('data-purpose').match(rules.itemIndex),
      panel = item.closest(rules.panel),
      heading = text(panel?.querySelector(rules.heading)),
      panelIndex = panel?.getAttribute('data-purpose').match(rules.panelIndex);
    return {
      title: text(item),
      section: heading,
      sectionIndex: position
        ? Number(position[1]) + 1
        : panelIndex
          ? Number(panelIndex[1]) + 1
          : null,
      lectureInSection: position ? Number(position[2]) + 1 : null
    };
  }
  /**
   * Links to the course's lectures, in page order and at most 500: same site, a lecture or video
   * address, some text, and part of this course when `ofCourse` says so.
   *
   * @param {{ links: string, href: RegExp, title?: string }} rules The link selector, the address
   *   pattern and, for links that hold more than a title, where the title is in them.
   * @param {(target: URL) => boolean} ofCourse Whether an address belongs to this course.
   * @returns {{ title: string, url: string, order: number }[]} `order` counts from 1; titles are
   *   cut at 200 characters.
   */
  function outline(rules, ofCourse) {
    return [...document.querySelectorAll(rules.links)]
      .filter(a => {
        try {
          const target = new URL(a.href);
          return (
            target.origin === location.origin &&
            rules.href.test(a.href) &&
            ofCourse(target) &&
            a.textContent.trim()
          );
        } catch {
          return false;
        }
      })
      .slice(0, MAX_OUTLINE)
      .map((a, i) => ({
        title: ((rules.title && text(a.querySelector(rules.title))) || a.textContent.trim()).slice(
          0,
          200
        ),
        url: a.href,
        order: i + 1
      }));
  }
  /**
   * Whether an element paints a background colour.
   *
   * @param {Element} el The element.
   * @returns {boolean}
   */
  const painted = el => {
    const colour = getComputedStyle(el).backgroundColor || 'transparent';
    return (
      colour !== 'transparent' &&
      !(colour.startsWith('rgba') && parseFloat(colour.split(',')[3]) === 0)
    );
  };
  /**
   * Where the page draws captions over the picture, so a new caption isn't taken for a new picture
   * (live.js VisualTracker): each line of caption text, and the background painted behind it, which
   * can reach further.
   *
   * @param {{ segments: string, text: string[] }} rules The platform's caption selectors.
   * @param {{ x: number, y: number, width: number, height: number }} picture The video's picture
   *   on the page, in CSS pixels.
   * @returns {{ x: number, y: number, width: number, height: number }[]} Shares (0–1) of the
   *   picture; captions beside or below it give none.
   */
  function captionBoxes(rules, picture) {
    const rects = [],
      seen = new Set();
    if (!(picture.width > 0 && picture.height > 0)) return [];
    for (const el of document.querySelectorAll([rules.segments, ...rules.text].join(','))) {
      if (el.checkVisibility?.({ opacityProperty: true, visibilityProperty: true }) === false)
        continue;
      const words = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      for (let node = words.nextNode(); node; node = words.nextNode()) {
        if (!node.data.trim() || seen.has(node)) continue;
        seen.add(node);
        const range = document.createRange();
        range.selectNodeContents(node);
        rects.push(...range.getClientRects());
        // The background is on an element around the text, seldom more than a few levels up; one
        // as high as half the picture is the player's own.
        let holder = node.parentElement;
        for (let level = 0; holder && level < 6; level++, holder = holder.parentElement) {
          if (seen.has(holder)) break;
          seen.add(holder);
          if (painted(holder))
            rects.push(...[...holder.getClientRects()].filter(r => r.height < picture.height / 2));
        }
      }
    }
    return rects
      .map(r => ({
        x: (r.x - picture.x) / picture.width,
        y: (r.y - picture.y) / picture.height,
        width: r.width / picture.width,
        height: r.height / picture.height
      }))
      .filter(b => b.x < 1 && b.y < 1 && b.x + b.width > 0 && b.y + b.height > 0)
      .slice(0, 40);
  }
  /**
   * The captions on screen, read when the player's text tracks give none: every segment of a
   * segmented caption box, else the first caption element with text.
   *
   * @param {{ segments: string, text: string[] }} rules The platform's caption selectors.
   * @returns {string}
   */
  const captionText = rules =>
    [...document.querySelectorAll(rules.segments)].map(x => x.textContent).join(' ') ||
    first(rules.text);

  /**
   * The answers of a course site, built on Udemy's rules.
   *
   * @param {object} adapter The platform's own name, host, selectors and replaced answers, which
   *   win over the shared ones.
   * @returns {object} The complete adapter.
   */
  const platform = adapter => ({
    courseId: url => url.pathname.match(/\/(?:course|learn)\/([^/]+)/)?.[1],
    course: () => first(adapter.selectors.course).replace(/\s+/g, ' '),
    sidebar: () => (adapter.selectors.sidebar ? sidebar(adapter.selectors.sidebar) : {}),
    heading: () => first(adapter.selectors.heading),
    // The lecture's own title. Udemy's page heading is the course title, so it names a lecture
    // only when it differs.
    lesson: ({ course, current, heading }) =>
      first(adapter.selectors.lesson) ||
      current.title ||
      (heading && heading !== course ? heading : ''),
    // The document title without the site name and the course title, when it names something
    // else.
    pageTitle: course => {
      let title = document.title.replace(siteSuffix, '').trim();
      if (course && title.startsWith(course))
        title = title.slice(course.length).replace(/^\s*[:|\-–—]\s*/, '');
      if (course && title.endsWith(course))
        title = title.slice(0, -course.length).replace(/\s*[:|\-–—]\s*$/, '');
      return title.trim();
    },
    section: current => numbered(first(adapter.selectors.section) || current.section),
    // Only the sidebar's title carries a lecture number; other headings keep their text.
    lecture: (lesson, current) =>
      lesson && lesson === current.title ? lectureNumbered(lesson) : { number: null, name: lesson },
    // Udemy shows course-wide lecture numbers ("12. Arrays"); lectureInSection is the lecture's
    // place inside its section.
    position: ({ section, lecture, current }) => ({
      sectionNumber: section.number ?? current.sectionIndex ?? null,
      // Only a number the platform shows; the place in the section is lectureInSection.
      lectureNumber: lecture.number ?? null,
      lectureInSection: current.lectureInSection ?? null
    }),
    outline: courseId =>
      outline(adapter.selectors.outline, target => target.pathname.includes('/' + courseId + '/')),
    // Udemy's sidebar (also what the generic web adapter tries); Coursera, LinkedIn and YouTube
    // give theirs in their own adapter.
    sections: () =>
      adapter.selectors.sidebar?.panel ? udemySections(adapter.selectors.sidebar) : [],
    captionText: () => captionText(adapter.selectors.captions),
    captionBoxes: picture => captionBoxes(adapter.selectors.captions, picture),
    // DRM: an EME session (MediaKeys) attached to the player's video. Tab capture of such a
    // player can be black (live.js screenSeen).
    protected: video => !!video?.mediaKeys,
    // Whether the course is the lecture itself (a video on its own), so their titles agree.
    courseIsLesson: () => false,
    ...adapter
  });

  /**
   * A time as the page writes it ("1:02:03", "12:30", "45"), in seconds.
   *
   * @param {string} value The text.
   * @returns {number} NaN when it is not a time.
   */
  const clock = value => {
    const parts = String(value || '')
      .trim()
      .split(':');
    return parts.length > 3 || !parts.every(p => /^\d+$/.test(p))
      ? NaN
      : parts.reduce((total, p) => total * 60 + Number(p), 0);
  };
  /**
   * The text of the first selector that finds something inside `node`.
   *
   * @param {Element} node Where to look.
   * @param {string[]} selectors CSS selectors, best first.
   * @returns {string}
   */
  const first1 = (node, selectors) =>
    selectors.map(s => text(node.querySelector(s))).find(Boolean) || '';
  /**
   * A playlist video's place in its playlist: the number its link in the playlist panel carries;
   * else the address's index, which also counts the playlist's hidden videos; else the panel's mark
   * on the video being watched; else its place among the panel's links.
   *
   * @param {URL} url The watch page's address.
   * @returns {number|null} From 1; null when the page doesn't tell.
   */
  function playlistIndex(url) {
    const indexOf = address => positive(Number(address.searchParams.get('index'))),
      inAddress = indexOf(url),
      links = youtube
        .outline()
        .map(link => ({ order: link.order, href: link.url, address: new URL(link.url) }))
        .filter(({ address }) => address.searchParams.get('v') === url.searchParams.get('v'))
        .map(({ order, href, address }) => ({ order, href, index: indexOf(address) })),
      { row, index } = youtube.selectors.current,
      playing = document.querySelector(row),
      marked = playing?.querySelector('a[href]')?.href,
      // A video can be in a playlist twice: the row marked as playing tells which.
      link =
        links.find(x => x.href === marked) || links.find(x => x.index === inAddress) || links[0];
    return (
      link?.index ||
      inAddress ||
      positive(Number(text(playing?.querySelector(index)))) ||
      link?.order ||
      null
    );
  }

  const udemy = platform({
    name: 'udemy',
    siteName: 'Udemy',
    host: /(^|\.)udemy\.com$/,
    selectors: {
      course: [
        '[data-purpose="course-header-title"]',
        '[data-purpose="course-title"]',
        '[data-e2e="course-name"]', // Coursera's
        // The course player's header: the course title links back to the course.
        '[class*="header--course-title"]',
        'header a[href*="/course/"] h1'
      ],
      lesson: [
        '[aria-current="true"] [data-purpose="curriculum-item-title"]',
        '[data-purpose="lecture-title"]'
      ],
      heading: ['h1'],
      section: [
        '[data-purpose="active-section-title"]',
        '[data-testid="module-title"]' // Coursera's
      ],
      sidebar: UDEMY_SIDEBAR,
      // [?&]v= is YouTube's.
      outline: { links: 'a[href]', href: /\/lecture\/|[?&]v=/ },
      captions: {
        segments: '.ytp-caption-segment', // YouTube's
        text: [
          '[data-purpose="captions-cue-text"]',
          '.vjs-text-track-display',
          '.rc-VideoPlayer .caption-text', // Coursera's
          '[data-testid="caption-text"]'
        ]
      }
    }
  });

  // Coursera's modules and their lectures, read in page order: a module title starts a section, and
  // every /lecture/ link of this course after it belongs to that section. Without a module title
  // the lectures form one section.
  const COURSERA_MODULES = {
    // The outline beside the player: a heading that holds the module's number and name apart
    // ("Module 2", "Practice"), then older or other layouts' titles.
    // English only: a CSS selector
    title:
      ':is(h2, h3, h4):has([data-testid="module-number-heading"]), [data-testid="module-title"], [data-test="module-title"], [data-testid*="module-name"], [class*="module-title"], [class*="ModuleTitle"]',
    number: '[data-testid="module-number-heading"]',
    name: '[class*="AccordionHeader-labelDetails"]',
    link: 'a[href*="/lecture/"]',
    // A link of that outline: its title, then a line with its kind and length.
    item: '[class*="outline-single-item-content"]',
    // "Video: Welcome • 4 min", "Lecture 3 - Intro (5:12)": the title without the kind and time.
    clean: value =>
      String(value || '')
        .replace(/^\s*(?:video|lecture|reading|ungraded plugin)\s*:\s*/i, '')
        .replace(/\s*[•·|]\s*\d+\s*(?:min|minutes?|sec|s)\b.*$/i, '')
        .replace(/\s*\(\d+:\d{2}(?::\d{2})?\)\s*$/, '')
        .trim()
  };
  /**
   * A module's number and name from its title.
   *
   * @param {Element} node The title, as `COURSERA_MODULES.title` finds it.
   * @returns {{ number: number|null, name: string }} Without a number, the whole title is the name.
   */
  function courseraModule(node) {
    const part = node.querySelector?.(COURSERA_MODULES.number);
    if (!part) return numbered(text(node));
    // The word before the number follows the page's language.
    const label = text(part),
      name =
        text(node.querySelector(COURSERA_MODULES.name)) || text(node).replace(label, '').trim();
    return { number: positive(Number(label.match(/\d+/)?.[0])), name: name || label };
  }
  /**
   * A lecture link's title, without its kind, length and state.
   *
   * @param {HTMLAnchorElement} link The link.
   * @returns {string}
   */
  function courseraTitle(link) {
    const item = link.querySelector?.(COURSERA_MODULES.item),
      title = item && [...item.querySelectorAll('div')].find(d => !d.children.length && text(d));
    return title ? text(title) : COURSERA_MODULES.clean(text(link));
  }
  /**
   * The sections of a Coursera course page. A module title starts a section, and every /lecture/
   * link of this course after it belongs to that section; without a module title the lectures form
   * one section. Unfolding the outline can leave a second copy of it in the page: a module met again
   * goes on where it was.
   *
   * @param {string} [courseId] The course's address segment; links of other courses are left out.
   * @returns {import('../shared/types.js').CourseSection[]} Each lecture also has `current`, true
   *   for the one being watched.
   */
  function courseraSections(courseId) {
    const rules = COURSERA_MODULES,
      sections = [];
    let section = null;
    for (const node of document.querySelectorAll(rules.title + ', ' + rules.link)) {
      if (node.matches(rules.title)) {
        const { number, name } = courseraModule(node);
        if (!name) continue;
        section = number && sections.find(s => s.number === number && s.title === name);
        if (section) continue;
        section = { number: number ?? sections.length + 1, title: name, count: null, lectures: [] };
        sections.push(section);
        continue;
      }
      let target;
      try {
        target = new URL(node.href);
      } catch {
        continue;
      }
      const title = courseraTitle(node);
      if (target.origin !== location.origin || !title) continue;
      if (courseId && !target.pathname.includes('/' + courseId + '/')) continue;
      if (!section) {
        section = { number: 1, title: '', count: null, lectures: [] };
        sections.push(section);
      }
      if (section.lectures.some(l => l.url === node.href)) continue;
      section.lectures.push({
        title,
        number: section.lectures.length + 1,
        lectureNumber: null,
        url: node.href,
        current:
          node.getAttribute('aria-current') === 'true' ||
          node.getAttribute('aria-current') === 'page' ||
          target.pathname === location.pathname
      });
    }
    return capSections(sections);
  }
  /**
   * The lecture being watched, its module and their numbers from the outline.
   *
   * @returns {{ title?: string, section?: string, sectionIndex?: number, lectureInSection?: number }}
   *   Empty when the outline doesn't list the lecture.
   */
  function courseraCurrent() {
    for (const section of courseraSections(coursera.courseId(new URL(location.href)))) {
      const lecture = section.lectures.find(l => l.current);
      if (lecture)
        return {
          title: lecture.title,
          section: section.title,
          sectionIndex: section.number,
          lectureInSection: lecture.number
        };
    }
    return {};
  }

  const coursera = platform({
    name: 'coursera',
    siteName: 'Coursera',
    host: /(^|\.)coursera\.org$/,
    selectors: {
      course: [
        '[data-purpose="course-header-title"]', // Udemy's
        '[data-purpose="course-title"]', // Udemy's
        '[data-e2e="course-name"]',
        '[data-testid="left-nav"] a[href*="/home/welcome"]' // the outline's head
      ],
      lesson: [
        '[aria-current="true"] [data-purpose="curriculum-item-title"]', // Udemy's
        '[data-purpose="lecture-title"]' // Udemy's
      ],
      heading: ['h1'],
      section: [
        '[data-purpose="active-section-title"]', // Udemy's
        '[data-testid="module-title"]'
      ],
      sidebar: UDEMY_SIDEBAR, // Udemy's
      // [?&]v= is YouTube's.
      outline: { links: 'a[href]', href: /\/lecture\/|[?&]v=/ },
      captions: {
        segments: '.ytp-caption-segment', // YouTube's
        text: [
          '[data-purpose="captions-cue-text"]', // Udemy's
          '.vjs-text-track-display',
          '.rc-VideoPlayer .caption-text',
          '[data-testid="caption-text"]'
        ]
      }
    },
    // The outline's mark first; Udemy's sidebar rules are tried too, as for the rest of this adapter.
    sidebar: () => {
      const own = courseraCurrent();
      return own.title ? own : sidebar(UDEMY_SIDEBAR);
    },
    section: current =>
      current.section && current.sectionIndex
        ? { number: current.sectionIndex, name: current.section }
        : numbered(first(coursera.selectors.section) || current.section),
    // A lecture's title carries no number of its own; its place in the module is the number.
    lecture: lesson => ({ number: null, name: lesson }),
    outline: courseId => {
      const listed = courseraSections(courseId).flatMap(section => section.lectures);
      return listed.length
        ? listed.slice(0, MAX_OUTLINE).map(({ title, url }, i) => ({ title, url, order: i + 1 }))
        : outline(coursera.selectors.outline, target =>
            target.pathname.includes('/' + courseId + '/')
          );
    },
    sections: courseId => {
      const own = courseraSections(courseId);
      if (own.some(s => s.lectures.length)) return own;
      const udemys = udemySections(UDEMY_SIDEBAR);
      return udemys.length ? udemys : own;
    }
  });

  // LinkedIn Learning's "Contents" sidebar, as a signed-in learner sees it. Chapters
  // ("1. Getting started") hold their items in page order; the current item, or its link, carries
  // aria-current. Every rule has a fallback that doesn't depend on a class name.
  const LINKEDIN_SIDEBAR = {
    // The current video's link: aria first, then the toc item's selected class.
    current: [
      'a[aria-current="true"][href*="/learning/"], a[aria-current="page"][href*="/learning/"]',
      '[aria-current="true"] a[href*="/learning/"], [aria-current="page"] a[href*="/learning/"]',
      '[class*="classroom-toc-item--selected"] a[href*="/learning/"], [class*="toc-item--active"] a[href*="/learning/"]'
    ],
    // A chapter: the toc chapter element, else any list item or section holding the video links.
    chapter:
      '.classroom-toc-chapter, [data-test-toc-chapter], [class*="toc-chapter"]:not([class*="toc-chapter__"]), section, li',
    // A chapter's title: the toggle's title, else its heading or button.
    chapterTitle:
      '[class*="toc-chapter__toggle-title"], [class*="toc-chapter__title"], h2, h3, h4, button[aria-expanded]',
    link: 'a[href*="/learning/"]',
    // A video link's own title, else the title with the duration, else the link's text.
    itemTitle: '[class*="toc-item__title"]',
    itemContent: '[class*="toc-item__content"]',
    // What only a screen reader says: "(Viewed)", "(In progress)", in the page's language.
    itemMark: '.a11y-text, .visually-hidden'
  };
  // English only: a mark in brackets at the end of a title, where the page gives it no class.
  const MARKED = /\s*\((?:viewed|in progress|current|video|locked)\)\s*$/i;
  const VIDEO_PATH = /^\/learning\/[^/]+\/[^/]+\/?$/;
  /**
   * Splits a LinkedIn chapter title: "1. Getting started", "Chapter 2: Basics" or an unnumbered
   * "Introduction".
   *
   * @param {string} value The title as shown.
   * @returns {{ number: number|null, name: string }} The number as shown, 0 included.
   */
  const chapterNumbered = value => {
    const m = String(value || '').match(
      /^(?:chapter\s+)?(\d{1,3})\s*[.:)\-–—]\s*(\S.*)$|^chapter\s+(\d{1,3})\s*$/i
    );
    return m
      ? { number: Number(m[1] ?? m[3]), name: (m[2] || value).trim() }
      : { number: null, name: value || '' };
  };
  /**
   * The title of a contents link without its duration and "Viewed" labels.
   *
   * @param {string} value The link's text.
   * @returns {string}
   */
  const cleanTitle = value =>
    String(value || '')
      .replace(/^\s*\((?:viewed|in progress|current|video|locked)\)\s*/i, '')
      .replace(/\s*\(?\b(?:viewed|in progress|current|video|locked)\b:?\)?\s*$/i, '')
      .replace(/\s*\b\d+\s*m(?:\s*\d+\s*s)?\s*$|\s*\b\d+\s*s\s*$/i, '')
      .trim();
  /**
   * The title of a video in the contents list. The item's own title element holds nothing else but
   * its marks, so a title that ends in "video" keeps the word there.
   *
   * @param {HTMLAnchorElement} link The video's link.
   * @param {typeof LINKEDIN_SIDEBAR} rules The sidebar's selectors.
   * @returns {string}
   */
  function itemName(link, rules) {
    const own = link.querySelector(rules.itemTitle),
      item = text(own) ? own : link.querySelector(rules.itemContent) || link,
      copy = item.cloneNode(true);
    copy.querySelectorAll(rules.itemMark).forEach(mark => mark.remove());
    const shown = text(copy) || text(item);
    return item === own ? shown.replace(MARKED, '').trim() : cleanTitle(shown);
  }
  /**
   * The numbers of a contents list's chapters, from their titles: as shown, else the next number
   * (an unnumbered intro before "1." is chapter 0). A list with no numbers at all counts from 1.
   *
   * @param {string[]} titles The chapter titles, in page order.
   * @returns {number[]}
   */
  function chapterNumbers(titles) {
    const names = titles.map(chapterNumbered),
      anyNumbered = names.some(n => n.number !== null);
    let previous = anyNumbered ? -1 : 0;
    return names.map(n => (previous = n.number ?? previous + 1));
  }
  /**
   * The address path of a link to one of the course's videos, `/learning/<course>/<video>`. An
   * article or a quiz of the course has a longer one.
   *
   * @param {HTMLAnchorElement} a The link.
   * @param {string} courseId The course's address segment.
   * @returns {string} Empty for a link to anything else.
   */
  const videoPath = (a, courseId) => {
    try {
      const { origin, pathname } = new URL(a.href);
      return origin === location.origin &&
        pathname.startsWith('/learning/' + courseId + '/') &&
        VIDEO_PATH.test(pathname)
        ? pathname
        : '';
    } catch {
      return '';
    }
  };
  /**
   * The contents list's chapters and their videos, in page order. A chapter is an innermost element
   * that holds a chapter title (the wrapper around all chapters holds other chapters, so it is not
   * one) and links to the course's videos, unlike the page's other headed parts. A collapsed
   * chapter with no video links stays when its sibling chapters have them.
   *
   * @param {typeof LINKEDIN_SIDEBAR} rules The sidebar's selectors.
   * @param {string} courseId The course's address segment.
   * @returns {import('../shared/types.js').CourseSection[]} Each lecture also has `current`, true
   *   for the one being watched.
   */
  function linkedinSections(rules, courseId) {
    const holders = [...document.querySelectorAll(rules.chapter)].filter(el =>
        el.querySelector(rules.chapterTitle)
      ),
      boxes = holders.filter(el => !holders.some(other => other !== el && el.contains(other))),
      withVideos = boxes.filter(b =>
        [...b.querySelectorAll(rules.link)].some(a => videoPath(a, courseId))
      ),
      linked = new Set(withVideos.map(b => b.parentElement)),
      chapters = boxes.filter(b => linked.has(b.parentElement)),
      numbers = chapterNumbers(chapters.map(c => text(c.querySelector(rules.chapterTitle))));
    const sections = chapters.map((box, i) => {
      const seen = new Set(),
        lectures = [];
      for (const a of box.querySelectorAll(rules.link)) {
        const key = videoPath(a, courseId),
          title = itemName(a, rules);
        if (!key || !title || seen.has(key)) continue;
        seen.add(key);
        lectures.push({
          title,
          number: lectures.length + 1,
          lectureNumber: null,
          url: a.href,
          current:
            a.getAttribute('aria-current') === 'true' ||
            a.getAttribute('aria-current') === 'page' ||
            !!a.closest('[class*="toc-item--selected"], [class*="toc-item--active"]')
        });
      }
      return {
        number: numbers[i],
        title: chapterNumbered(text(box.querySelector(rules.chapterTitle))).name,
        count: null,
        lectures
      };
    });
    return capSections(sections);
  }
  /**
   * The current video, its chapter and their numbers from the contents list, numbered as
   * `chapterNumbers` does.
   *
   * @param {typeof LINKEDIN_SIDEBAR} rules The sidebar's selectors.
   * @param {string} courseId The course's address segment.
   * @returns {{ title?: string, section?: string, sectionIndex?: number|null,
   *   lectureInSection?: number|null }} Empty without a marked video.
   */
  function linkedinSidebar(rules, courseId) {
    const link = rules.current.map(s => document.querySelector(s)).find(Boolean);
    if (!link) return {};
    const holder = link.matches(rules.link) ? link : link.querySelector(rules.link) || link;
    // li and section also match the video's own row: climb to the one that holds a chapter title.
    let box = holder.closest(rules.chapter);
    while (box && !box.querySelector(rules.chapterTitle) && box.parentElement)
      box = box.parentElement.closest(rules.chapter);
    const title = itemName(holder, rules),
      heading = text(box?.querySelector(rules.chapterTitle)),
      videos = box ? [...box.querySelectorAll(rules.link)].filter(a => videoPath(a, courseId)) : [],
      place = videos.findIndex(a => a === holder || a.href === holder.href);
    let sectionIndex = null;
    const chapters = box?.parentElement
      ? [...box.parentElement.children].filter(c => c.querySelector?.(rules.chapterTitle))
      : [];
    if (chapters.length)
      sectionIndex =
        chapterNumbers(chapters.map(c => text(c.querySelector(rules.chapterTitle))))[
          chapters.indexOf(box)
        ] ?? null;
    return {
      title,
      section: heading,
      sectionIndex,
      lectureInSection: place >= 0 ? place + 1 : null
    };
  }

  const linkedin = platform({
    name: 'linkedin',
    siteName: 'LinkedIn Learning|LinkedIn',
    host: /(^|\.)linkedin\.com$/,
    selectors: {
      // The course title above the player, then the page's first heading inside the classroom
      // layout.
      course: [
        '.classroom-nav__details h1',
        '[class*="classroom-nav"] h1',
        '[class*="classroom-layout"] h1',
        '[data-test-classroom-nav-title]',
        '[data-purpose="course-header-title"]', // Udemy's
        '.from-the-course__link' // the page a guest sees
      ],
      // The video's title beside the course's, or under the player.
      lesson: [
        '[class*="classroom-nav__subtitle"]',
        '.classroom-body__video-title',
        '[class*="classroom-body"] [class*="video-title"]',
        '[data-test-classroom-video-title]'
      ],
      // Any other heading around the player, outside the contents list and the tabs below it.
      lessonHeading: [
        '[class*="classroom-body"] h2:not([class*="sidebar"] *, [class*="workspace"] *)'
      ],
      heading: ['h1'],
      section: [
        '[class*="classroom-toc-chapter"][class*="--active"] [class*="toc-chapter__toggle-title"]',
        '[class*="toc-chapter"][class*="--selected"] [class*="toc-chapter__toggle-title"]'
      ],
      sidebar: LINKEDIN_SIDEBAR,
      // Every video link of the course: /learning/<course>/<video>.
      outline: {
        links: 'a[href*="/learning/"]',
        href: /\/learning\/[^/?#]+\/[^/?#]+\/?(?:[?#]|$)/
      },
      captions: {
        segments: '.ytp-caption-segment', // YouTube's
        text: [
          '.vjs-text-track-cue', // the line over LinkedIn's player
          '[data-purpose="captions-cue-text"]', // Udemy's
          '.vjs-text-track-display',
          '.rc-VideoPlayer .caption-text', // Coursera's
          '[data-testid="caption-text"]' // Coursera's
        ]
      },
      // The line being spoken in the transcript below the player, and the player's mark that its
      // own captions are on.
      transcriptLine: '[class*="transcript-line--active"], [class*="transcript-line--selected"]',
      captionsOn: '.vjs-captions-active'
    },
    // With the player's captions off, the transcript's marked line, while it is in view: a
    // transcript behind another tab keeps the line it had when that tab was opened.
    captionText: () => {
      const { captions, transcriptLine, captionsOn } = linkedin.selectors,
        shown = captionText(captions);
      if (shown || document.querySelector(captionsOn)) return shown;
      const line = document.querySelector(transcriptLine),
        tab = line?.closest('[role="tabpanel"]')?.getAttribute('aria-labelledby'),
        behind = tab && document.getElementById(tab)?.getAttribute('aria-selected') !== 'true';
      return !behind && line?.checkVisibility({ visibilityProperty: true }) ? text(line) : '';
    },
    // /learning/<course-slug>/<video-slug>
    courseId: url => url.pathname.match(/^\/learning\/([^/]+)/)?.[1],
    sidebar: () =>
      linkedinSidebar(LINKEDIN_SIDEBAR, linkedin.courseId(new URL(location.href)) || ''),
    // Chapters with their videos; the unnumbered "Introduction" before chapter 1 is section 0.
    sections: courseId => linkedinSections(LINKEDIN_SIDEBAR, courseId),
    // The current video's chapter in the contents list, else the page's marked chapter.
    section: current => {
      const { number, name } = chapterNumbered(
        current.section || first(linkedin.selectors.section)
      );
      return { number: number ?? current.sectionIndex ?? null, name };
    },
    // The contents list names the video before any heading does.
    lesson: ({ course, current, heading }) =>
      first(linkedin.selectors.lesson) ||
      current.title ||
      first(linkedin.selectors.lessonHeading) ||
      (heading && heading !== course ? heading : ''),
    // Video titles carry no number of their own here; the place in the chapter is the number.
    lecture: lesson => ({ number: null, name: lesson }),
    // The same video can be linked from the contents list more than once.
    outline: courseId => {
      const listed = linkedinSections(LINKEDIN_SIDEBAR, courseId).flatMap(
        section => section.lectures
      );
      if (listed.length)
        return listed
          .slice(0, MAX_OUTLINE)
          .map(({ title, url }, i) => ({ title, url, order: i + 1 }));
      const seen = new Set();
      return outline(linkedin.selectors.outline, target =>
        target.pathname.startsWith('/learning/' + courseId + '/')
      )
        .filter(item => {
          const key = new URL(item.url).pathname;
          return !seen.has(key) && seen.add(key);
        })
        .map((item, i) => ({
          ...item,
          title: cleanTitle(item.title.replace(/\s+/g, ' ')) || item.title,
          order: i + 1
        }));
    }
  });

  const youtube = platform({
    name: 'youtube',
    siteName: 'YouTube',
    host: /(^|\.)youtube\.com$/,
    selectors: {
      course: [
        'ytd-playlist-panel-renderer #title',
        'ytd-playlist-panel-renderer #header-description h3',
        'ytd-playlist-header-renderer h1'
      ],
      lesson: ['h1.ytd-watch-metadata', '#title h1'],
      heading: ['h1'],
      section: [
        '[data-purpose="active-section-title"]', // Udemy's
        '[data-testid="module-title"]' // Coursera's
      ],
      sidebar: null,
      // /lecture/ is Udemy's and Coursera's.
      outline: {
        links: 'ytd-playlist-panel-renderer a[href]',
        href: /\/lecture\/|[?&]v=/,
        // English only: a CSS selector
        title: '#video-title'
      },
      captions: {
        segments: '.ytp-caption-segment',
        text: [
          '[data-purpose="captions-cue-text"]', // Udemy's
          '.vjs-text-track-display',
          '.rc-VideoPlayer .caption-text', // Coursera's
          '[data-testid="caption-text"]'
        ]
      },
      // Unverified until a real page confirms them. A false "ad" stops
      // capture for as long as it lasts, so only the player's own marks count as they are; the
      // video ad's overlay counts only while it is visible (the page can keep it hidden), and
      // ad text is left out because banner ads over a playing lecture use it too.
      ads: [
        '#movie_player.ad-showing',
        '#movie_player.ad-interrupting',
        '.html5-video-player.ad-showing',
        '.html5-video-player.ad-interrupting'
      ],
      adOverlays: ['.ytp-ad-player-overlay', '.ytp-ad-player-overlay-layout'],
      transcript: {
        rows: 'ytd-transcript-segment-renderer, transcript-segment-view-model',
        time: ['.segment-timestamp', '[class*="TranscriptSegmentViewModelTimestamp"]'],
        text: [
          '.segment-text',
          '[class*="TranscriptSegmentViewModelSnippet"]',
          'span.yt-core-attributed-string',
          'span.ytAttributedStringHost'
        ]
      },
      // The playlist panel's row for the video being watched.
      current: {
        row: 'ytd-playlist-panel-video-renderer[selected]',
        index: '#index'
      }
    },
    // A playlist is the course; a video on its own is its own course.
    courseId: url => url.searchParams.get('list') || url.searchParams.get('v'),
    // The playlist's title; a video on its own is named after itself, while its id stays the
    // course id.
    course: () =>
      first(youtube.selectors.course) ||
      (youtube.courseIsLesson(new URL(location.href)) ? first(youtube.selectors.lesson) : ''),
    courseIsLesson: url => !url.searchParams.get('list'),
    // The video's title only: the page heading doesn't stand in for it here.
    lesson: () => first(youtube.selectors.lesson),
    // A playlist is section 1 and its index the lecture; a video on its own is 1/1.
    position: ({ url }) => {
      const index = youtube.courseIsLesson(url) ? 1 : playlistIndex(url);
      return { sectionNumber: 1, lectureNumber: index, lectureInSection: index };
    },
    // A playlist's videos share no course path.
    outline: () => outline(youtube.selectors.outline, () => true),
    // A playlist is section 1 with its videos in playlist order; a video on its own is section 1,
    // lecture 1.
    sections: () => {
      const url = new URL(location.href);
      if (youtube.courseIsLesson(url)) {
        const title = first(youtube.selectors.lesson);
        return title
          ? [
              {
                number: 1,
                title: '',
                count: 1,
                lectures: [
                  { title, number: 1, lectureNumber: 1, url: location.href, current: true }
                ]
              }
            ]
          : [];
      }
      const current = playlistIndex(url),
        seen = new Set(),
        lectures = [];
      for (const link of youtube.outline()) {
        let target;
        try {
          target = new URL(link.url);
        } catch {
          continue;
        }
        const video = target.searchParams.get('v');
        if (!video || seen.has(video)) continue;
        seen.add(video);
        const number = Number(target.searchParams.get('index')) || lectures.length + 1;
        lectures.push({
          title: link.title,
          number,
          lectureNumber: number,
          url: link.url,
          current: current === number
        });
      }
      return lectures.length ? capSections([{ number: 1, title: '', count: null, lectures }]) : [];
    },
    // The rolling on-screen captions are merged into whole lines (content.js RollingCaptions).
    rolling: true,
    // The player swaps its media for an ad and back (content.js keeps the lecture's positions).
    hasAds: true,
    // An ad is playing in the player: the player marks itself while it plays one that
    // interrupts the video, and the video ad's overlay is a further sign while it shows. Banner
    // ads over the lecture do not interrupt it and are not counted.
    ad: () =>
      youtube.selectors.ads.some(s => !!document.querySelector(s)) ||
      youtube.selectors.adOverlays.some(s =>
        [...document.querySelectorAll(s)].some(
          el => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden'
        )
      ),
    // The transcript panel's rows, when the page has them (open, or loaded and since closed):
    // each with its time in seconds and its text. The page's own words, read as they are.
    transcript: () => {
      const { rows, time, text: words } = youtube.selectors.transcript;
      return [...document.querySelectorAll(rows)]
        .map(row => ({
          start: clock(first1(row, time)),
          text: first1(row, words).replace(/\s+/g, ' ')
        }))
        .filter(row => Number.isFinite(row.start) && row.text);
    }
  });

  // Any other site with a video: the course sites' rules, with Udemy's and Coursera's selectors.
  const web = platform({
    name: 'web',
    siteName: null,
    host: null,
    selectors: {
      course: [
        '[data-purpose="course-header-title"]',
        '[data-purpose="course-title"]',
        '[data-e2e="course-name"]'
      ],
      lesson: [
        '[aria-current="true"] [data-purpose="curriculum-item-title"]',
        '[data-purpose="lecture-title"]'
      ],
      heading: ['h1'],
      section: ['[data-purpose="active-section-title"]', '[data-testid="module-title"]'],
      sidebar: UDEMY_SIDEBAR,
      outline: { links: 'a[href]', href: /\/lecture\/|[?&]v=/ },
      captions: {
        segments: '.ytp-caption-segment',
        text: [
          '[data-purpose="captions-cue-text"]',
          '.vjs-text-track-display',
          '.rc-VideoPlayer .caption-text',
          '[data-testid="caption-text"]'
        ]
      }
    }
  });

  const adapters = [udemy, coursera, linkedin, youtube, web];
  // "Adding sources | Udemy": the document title ends with the site's name.
  const siteNames = adapters
    .map(a => a.siteName)
    .filter(Boolean)
    .join('|');
  const siteSuffix = new RegExp(String.raw`\s*[|\-–—]\s*(${siteNames})\s*$`, 'i');
  globalThis.__lectrailAdapters = {
    adapters: { udemy, coursera, linkedin, youtube, web },
    // The frame's platform from its hostname; any other site is the generic web adapter.
    adapterFor: host => adapters.find(a => a.host?.test(host)) || web
  };
})();
