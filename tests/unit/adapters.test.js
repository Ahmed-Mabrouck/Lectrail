/**
 * @file The course page adapters (content/adapters.js): what each platform's page yields, run
 * against stand-in documents.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { lessonIdentity } from '../../extension/notes/core.js';

const source = readFileSync(
  new URL('../../extension/content/adapters.js', import.meta.url),
  'utf8'
);

// adapters.js is a classic content script, so it runs here as in a page, against a stand-in
// document: querySelector finds an element for a selector given in `elements`, or one whose text
// is given in `text`; querySelectorAll returns the `links` given for a selector.
function load({
  url = 'https://example.com/',
  title = '',
  text = {},
  elements = {},
  links = {}
} = {}) {
  const context = vm.createContext({
    URL,
    location: new URL(url),
    document: {
      title,
      querySelector: s => elements[s] || (s in text ? { textContent: text[s] } : null),
      querySelectorAll: s => links[s] || []
    },
    getComputedStyle: el => ({ visibility: el.visibility || 'visible' })
  });
  vm.runInContext(source, context);
  return context.__lectrailAdapters;
}
// Answers built inside the page's realm, as plain values that compare across realms.
const plain = value => JSON.parse(JSON.stringify(value));
const { adapters } = load();
const url = href => new URL(href);

// Udemy's sidebar as the DOM gives it: the current item's title inside curriculum-item-2-3, in
// section-panel-2 under a "Section 3: Arrays" heading.
function udemySidebarPage(
  rules = adapters.udemy.selectors.sidebar,
  holderIndex = 'curriculum-item-2-3'
) {
  const holder = { getAttribute: () => holderIndex },
    panel = {
      getAttribute: () => 'section-panel-2',
      querySelector: s => (s === rules.heading ? { textContent: ' Section 3:  Arrays ' } : null)
    },
    item = {
      textContent: '14. Sorting arrays',
      closest: s => (s === rules.item ? holder : s === rules.panel ? panel : null)
    };
  return { elements: { [rules.current[0]]: item } };
}

// A link of YouTube's playlist panel. With a length, it is the 2026 link, whose title is an element
// of its own.
const playlistLink = (video, index, title, length = '') => ({
  href: `https://www.youtube.com/watch?v=${video}&list=PL1&index=${index}`,
  textContent: length ? `${index}  ${length}Now playing\n ${title}` : title,
  querySelector: s => (length && s === '#video-title' ? { textContent: ` ${title}\n` } : null)
});

// Row by row: every signal the page is read for, on each platform that reads it.
const SIGNALS = [
  [
    'Platform',
    'youtube',
    'hostname',
    () => {
      for (const host of ['www.youtube.com', 'm.youtube.com', 'youtube.com'])
        assert.equal(load().adapterFor(host).name, 'youtube', host);
    }
  ],
  [
    'Platform',
    'udemy',
    'hostname',
    () => {
      for (const host of ['www.udemy.com', 'acme.udemy.com'])
        assert.equal(load().adapterFor(host).name, 'udemy', host);
    }
  ],
  [
    'Platform',
    'coursera',
    'hostname',
    () => assert.equal(load().adapterFor('www.coursera.org').name, 'coursera')
  ],
  [
    'Platform',
    'linkedin',
    'hostname',
    () => {
      for (const host of ['www.linkedin.com', 'linkedin.com'])
        assert.equal(load().adapterFor(host).name, 'linkedin', host);
      assert.equal(load().adapterFor('notlinkedin.com').name, 'web');
    }
  ],
  [
    'Platform',
    'web',
    'any other site',
    () => {
      for (const host of ['example.com', 'notyoutube.com', 'udemy.com.example.org', ''])
        assert.equal(load().adapterFor(host).name, 'web', host);
    }
  ],
  [
    'Course id',
    'youtube',
    '`list` param, else the video id',
    () => {
      assert.equal(
        adapters.youtube.courseId(url('https://www.youtube.com/watch?v=abc&list=PL1')),
        'PL1'
      );
      assert.equal(adapters.youtube.courseId(url('https://www.youtube.com/watch?v=abc')), 'abc');
    }
  ],
  [
    'Course id',
    'linkedin',
    '/learning/<course-slug>, with a query string',
    () => {
      for (const tail of ['', '?autoplay=true&resume=false', '?u=1#x'])
        assert.equal(
          adapters.linkedin.courseId(
            url('https://www.linkedin.com/learning/excel-tips/the-video' + tail)
          ),
          'excel-tips'
        );
      assert.equal(adapters.linkedin.courseId(url('https://www.linkedin.com/feed/')), undefined);
    }
  ],
  [
    'Course id',
    'udemy',
    '/course/<slug>',
    () =>
      assert.equal(
        adapters.udemy.courseId(url('https://www.udemy.com/course/kit/learn/lecture/5')),
        'kit'
      )
  ],
  [
    'Course id',
    'coursera',
    '/learn/<slug>',
    () =>
      assert.equal(
        adapters.coursera.courseId(url('https://www.coursera.org/learn/ml/lecture/a/b')),
        'ml'
      )
  ],
  ...[
    ['youtube', 'playlist panel', 'ytd-playlist-panel-renderer #title'],
    ['youtube', 'playlist panel, 2026', 'ytd-playlist-panel-renderer #header-description h3'],
    ['youtube', 'playlist header', 'ytd-playlist-header-renderer h1'],
    ['udemy', 'course-header-title', '[data-purpose="course-header-title"]'],
    ['udemy', 'course-title', '[data-purpose="course-title"]'],
    ['coursera', 'course-name', '[data-e2e="course-name"]'],
    // New in 9fc7319: Udemy's course player header.
    ['udemy', 'player header (9fc7319)', '[class*="header--course-title"]'],
    ['udemy', 'player header link (9fc7319)', 'header a[href*="/course/"] h1']
  ].map(([platform, signal, selector]) => [
    'Course title',
    platform,
    signal,
    () =>
      assert.equal(
        load({ text: { [selector]: ' The course ' } }).adapters[platform].course(),
        'The course'
      )
  ]),
  ...[
    ['youtube', 'h1.ytd-watch-metadata'],
    ['udemy', '[aria-current="true"] [data-purpose="curriculum-item-title"]'],
    ['udemy', '[data-purpose="lecture-title"]']
  ].map(([platform, selector]) => [
    'Lecture title',
    platform,
    selector,
    () =>
      assert.equal(
        load({ text: { [selector]: 'The lecture' } }).adapters[platform].lesson({
          course: 'C',
          current: {},
          heading: ''
        }),
        'The lecture'
      )
  ]),
  ...['udemy', 'coursera'].map(platform => [
    'Lecture title',
    platform,
    'h1, when it is not the course title',
    () => {
      const adapter = load({ text: { h1: 'Welcome' } }).adapters[platform];
      assert.equal(adapter.heading(), 'Welcome');
      assert.equal(adapter.lesson({ course: 'C', current: {}, heading: 'Welcome' }), 'Welcome');
      assert.equal(adapter.lesson({ course: 'Welcome', current: {}, heading: 'Welcome' }), '');
    }
  ]),
  ...[
    ['udemy', '[data-purpose="active-section-title"]', 'Section 3: Arrays'],
    ['coursera', '[data-testid="module-title"]', 'Module 2 - Basics']
  ].map(([platform, selector, title]) => [
    'Section (module)',
    platform,
    selector,
    () =>
      assert.deepEqual(
        plain(load({ text: { [selector]: title } }).adapters[platform].section({})),
        {
          number: title.startsWith('Section') ? 3 : 2,
          name: title.startsWith('Section') ? 'Arrays' : 'Basics'
        }
      )
  ]),
  [
    'Outline',
    'youtube',
    'playlist links',
    () => {
      const playlist = [playlistLink('a', 1, ' One '), playlistLink('b', 2, '')];
      const { youtube } = load({
        url: 'https://www.youtube.com/watch?v=a&list=PL1',
        links: {
          'ytd-playlist-panel-renderer a[href]': playlist,
          'a[href]': [...playlist, ...playlist]
        }
      }).adapters;
      assert.deepEqual(plain(youtube.outline('PL1')), [
        { title: 'One', url: playlist[0].href, order: 1 }
      ]);
    }
  ],
  ...['udemy', 'coursera'].map(platform => [
    'Outline',
    platform,
    'same-course a[href] containing /lecture/, up to 500',
    () => {
      const base =
          platform === 'udemy'
            ? 'https://www.udemy.com/course/kit'
            : 'https://www.coursera.org/learn/kit',
        lecture = n => ({ href: `${base}/lecture/${n}`, textContent: 'Lecture ' + n });
      const adapter = load({
        url: base + '/lecture/1',
        links: {
          'a[href]': [
            { href: base.replace('/kit', '/other') + '/lecture/2', textContent: 'Another course' },
            { href: base + '/quiz/3', textContent: 'A quiz' },
            { href: 'https://elsewhere.example/course/kit/lecture/4', textContent: 'Another site' },
            { href: base + '/lecture/5', textContent: '  ' },
            ...Array.from({ length: 600 }, (_, n) => lecture(n + 10))
          ]
        }
      }).adapters[platform];
      const outline = plain(adapter.outline('kit'));
      assert.equal(outline.length, 500);
      assert.deepEqual(outline[0], { title: 'Lecture 10', url: base + '/lecture/10', order: 1 });
    }
  ]),
  // Not read from the page: core.js derives it from the URL.
  [
    'Lesson identity (core.js)',
    'youtube',
    'youtube:<v>',
    () =>
      assert.equal(lessonIdentity('https://www.youtube.com/watch?v=abc&list=PL1'), 'youtube:abc')
  ],
  [
    'Lesson identity (core.js)',
    'udemy',
    'host, path and lecture id',
    () => {
      assert.equal(
        lessonIdentity('https://www.udemy.com/course/kit/learn/lecture/5#overview'),
        'udemy:www.udemy.com/course/kit/learn/lecture/5'
      );
      assert.equal(
        lessonIdentity('https://www.udemy.com/course/kit/learn/#/lecture/7'),
        'udemy:www.udemy.com/course/kit/learn/:lecture:7'
      );
    }
  ],
  [
    'Lesson identity (core.js)',
    'coursera',
    'host and path',
    () =>
      assert.equal(
        lessonIdentity('https://www.coursera.org/learn/ml/lecture/a/b'),
        'coursera:www.coursera.org/learn/ml/lecture/a/b'
      )
  ],
  [
    'Lecture title (9fc7319)',
    'udemy',
    'the active sidebar item: aria-current true or page, is-current, a curriculum item not aria-current="false"',
    () => {
      const { current } = adapters.udemy.selectors.sidebar;
      assert.deepEqual(
        [...current],
        [
          '[aria-current="true"] [data-purpose="item-title"], [aria-current="page"] [data-purpose="item-title"]',
          '[class*="is-current"] [data-purpose="item-title"]',
          '[data-purpose^="curriculum-item-"][aria-current]:not([aria-current="false"]) [data-purpose="item-title"]'
        ]
      );
      assert.equal(load(udemySidebarPage()).adapters.udemy.sidebar().title, '14. Sorting arrays');
    }
  ],
  [
    'Lecture title (9fc7319)',
    'udemy',
    'the document title without the site and course names',
    () => {
      for (const [title, expected] of [
        ['Kit: Adding sources | Udemy', 'Adding sources'],
        ['Adding sources - Kit — Udemy', 'Adding sources'],
        ['Kit | Udemy', ''],
        ['Lecture 3 - YouTube', 'Lecture 3'],
        ['Welcome | Coursera', 'Welcome']
      ])
        assert.equal(load({ title }).adapters.udemy.pageTitle('Kit'), expected, title);
    }
  ],
  [
    'Section (9fc7319)',
    'udemy',
    'the heading of the section-panel holding the active item',
    () => {
      assert.equal(adapters.udemy.selectors.sidebar.panel, '[data-purpose^="section-panel-"]');
      const adapter = load(udemySidebarPage()).adapters.udemy;
      assert.equal(adapter.sidebar().section, 'Section 3: Arrays');
      assert.equal(adapter.section(adapter.sidebar()).name, 'Arrays');
    }
  ],
  [
    'Section number',
    'youtube',
    '1',
    () => {
      for (const href of [
        'https://www.youtube.com/watch?v=a&list=PL&index=4',
        'https://www.youtube.com/watch?v=a'
      ])
        assert.equal(adapters.youtube.position({ url: url(href) }).sectionNumber, 1);
    }
  ],
  [
    'Section number',
    'udemy',
    'the "Section N:" prefix, else the panel or curriculum-item index plus 1',
    () => {
      const { udemy } = adapters,
        lecture = { number: null };
      assert.equal(
        udemy.position({
          section: udemy.section({ section: 'Section 4: Trees' }),
          lecture,
          current: { sectionIndex: 9 }
        }).sectionNumber,
        4
      );
      assert.equal(
        udemy.position({
          section: udemy.section({ section: 'Trees' }),
          lecture,
          current: { sectionIndex: 9 }
        }).sectionNumber,
        9
      );
      assert.equal(
        load(udemySidebarPage()).adapters.udemy.sidebar().sectionIndex,
        3,
        'curriculum-item-2-3'
      );
      assert.equal(
        load(udemySidebarPage(undefined, 'not-an-item')).adapters.udemy.sidebar().sectionIndex,
        3,
        'section-panel-2'
      );
    }
  ],
  [
    'Section number',
    'coursera',
    'the "Module N" prefix, if shown',
    () => {
      const { coursera } = adapters,
        lecture = { number: null };
      assert.equal(
        coursera.position({
          section: coursera.section({ section: 'Module 2: Basics' }),
          lecture,
          current: {}
        }).sectionNumber,
        2
      );
      assert.equal(
        coursera.position({
          section: coursera.section({ section: 'Basics' }),
          lecture,
          current: {}
        }).sectionNumber,
        null
      );
    }
  ],
  [
    'Lecture number',
    'youtube',
    'the playlist index, or 1 for a standalone video',
    () => {
      assert.equal(
        adapters.youtube.position({ url: url('https://www.youtube.com/watch?v=a&list=PL&index=4') })
          .lectureNumber,
        4
      );
      assert.equal(
        adapters.youtube.position({ url: url('https://www.youtube.com/watch?v=a&list=PL') })
          .lectureNumber,
        null
      );
      assert.equal(
        adapters.youtube.position({ url: url('https://www.youtube.com/watch?v=a') }).lectureNumber,
        1
      );
    }
  ],
  [
    'Lecture number',
    'udemy',
    'the number before the sidebar title; null when none',
    () => {
      const { udemy } = adapters,
        section = { number: null };
      const numbered = udemy.lecture('12. Arrays', { title: '12. Arrays' });
      assert.deepEqual(plain(numbered), { number: 12, name: 'Arrays' });
      assert.equal(udemy.position({ section, lecture: numbered, current: {} }).lectureNumber, 12);
      // Only the sidebar's title carries a number.
      assert.equal(udemy.lecture('12. Arrays', {}).number, null);
      assert.equal(
        udemy.position({
          section,
          lecture: udemy.lecture('Arrays', { title: 'Arrays' }),
          current: {}
        }).lectureNumber,
        null
      );
    }
  ],
  [
    'Lecture number',
    'coursera',
    'null',
    () =>
      assert.equal(
        adapters.coursera.position({
          section: { number: null },
          lecture: adapters.coursera.lecture('Welcome', {}),
          current: {}
        }).lectureNumber,
        null
      )
  ],
  [
    'Lecture in section',
    'youtube',
    'the playlist index, or 1',
    () => {
      assert.equal(
        adapters.youtube.position({ url: url('https://www.youtube.com/watch?v=a&list=PL&index=4') })
          .lectureInSection,
        4
      );
      assert.equal(
        adapters.youtube.position({ url: url('https://www.youtube.com/watch?v=a') })
          .lectureInSection,
        1
      );
    }
  ],
  [
    'Lecture in section',
    'udemy',
    'curriculum-item-<s>-<l> plus 1',
    () => {
      const adapter = load(udemySidebarPage()).adapters.udemy;
      assert.equal(adapter.sidebar().lectureInSection, 4);
      assert.equal(
        adapter.position({
          section: { number: null },
          lecture: { number: null },
          current: adapter.sidebar()
        }).lectureInSection,
        4
      );
    }
  ],
  [
    'Lecture in section',
    'coursera',
    'null',
    () =>
      assert.equal(
        adapters.coursera.position({
          section: { number: null },
          lecture: { number: null },
          current: {}
        }).lectureInSection,
        null
      )
  ]
];
for (const [row, platform, signal, check] of SIGNALS)
  test(`course discovery ${row}, ${platform}: ${signal}`, check);

// The captions on screen, read when the player's text tracks give none.
const CAPTIONS = [
  '[data-purpose="captions-cue-text"]',
  '.vjs-text-track-display',
  '.rc-VideoPlayer .caption-text',
  '[data-testid="caption-text"]'
];
test('visible captions: every caption element, on every platform', () => {
  for (const platform of Object.keys(adapters)) {
    const segments = [{ textContent: 'first part' }, { textContent: 'second part' }];
    assert.equal(
      load({ links: { '.ytp-caption-segment': segments } }).adapters[platform].captionText(),
      'first part second part',
      platform
    );
    for (const selector of CAPTIONS)
      assert.equal(
        load({ text: { [selector]: ' cue ' } }).adapters[platform].captionText(),
        'cue',
        platform + ' ' + selector
      );
  }
});

// A player with an EME session (video.mediaKeys) is protected.
test('every adapter reports a protected player from its MediaKeys', () => {
  for (const [platform, adapter] of Object.entries(adapters)) {
    assert.equal(adapter.protected({ mediaKeys: {} }), true, platform);
    assert.equal(adapter.protected({ mediaKeys: null }), false, platform);
    assert.equal(adapter.protected(undefined), false, platform);
  }
});

// What content.js read before the adapters (1507db9). An adapter may add selectors, but rule 3
// keeps these, in this order, until a real-page check and the user's approval drop one.
const NOT_YOUTUBE = {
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
  captions: CAPTIONS
};
const BEFORE = {
  udemy: {
    ...NOT_YOUTUBE,
    course: [
      ...NOT_YOUTUBE.course,
      '[class*="header--course-title"]',
      'header a[href*="/course/"] h1'
    ]
  },
  coursera: NOT_YOUTUBE,
  web: NOT_YOUTUBE,
  youtube: {
    course: ['ytd-playlist-panel-renderer #title', 'ytd-playlist-header-renderer h1'],
    lesson: ['h1.ytd-watch-metadata', '#title h1'],
    heading: ['h1'],
    section: NOT_YOUTUBE.section,
    captions: CAPTIONS
  }
};
const inOrder = (kept, list) => {
  let at = 0;
  for (const item of list) if (item === kept[at]) at++;
  return at === kept.length;
};
test('every adapter keeps the selectors content.js read before, in their order', () => {
  for (const [platform, fields] of Object.entries(BEFORE)) {
    const { selectors } = adapters[platform];
    for (const [field, kept] of Object.entries(fields)) {
      const list = field === 'captions' ? selectors.captions.text : selectors[field];
      assert.ok(inOrder(kept, list), `${platform} ${field}: ${JSON.stringify(list)}`);
    }
    assert.equal(selectors.captions.segments, '.ytp-caption-segment', platform);
    assert.ok(selectors.outline.href.test('/course/kit/lecture/1'), platform + ' /lecture/');
    assert.ok(selectors.outline.href.test('/watch?v=a'), platform + ' v=');
    assert.equal(
      selectors.outline.links,
      platform === 'youtube' ? 'ytd-playlist-panel-renderer a[href]' : 'a[href]',
      platform
    );
    // The Udemy sidebar was read on every site but YouTube.
    if (platform !== 'youtube')
      assert.equal(selectors.sidebar, adapters.udemy.selectors.sidebar, platform);
  }
});

test('adapters.js reads no page while loading and keeps its first copy when injected again', () => {
  const context = vm.createContext({ URL });
  vm.runInContext(source, context);
  const first = context.__lectrailAdapters;
  vm.runInContext(source, context);
  assert.equal(context.__lectrailAdapters, first);
  assert.deepEqual(Object.keys(first.adapters), [
    'udemy',
    'coursera',
    'linkedin',
    'youtube',
    'web'
  ]);
});

// LinkedIn Learning: its selectors are unverified against the live player,
// so the browser smoke's fixture page carries the DOM walk; here the rules that need no DOM.
test('LinkedIn Learning answers every question the other platforms answer', () => {
  const { linkedin, udemy } = adapters;
  for (const key of Object.keys(udemy)) assert.ok(key in linkedin, 'linkedin answers ' + key);
  assert.equal(linkedin.siteName.split('|')[0], 'LinkedIn Learning');
  assert.deepEqual(plain(linkedin.sidebar()), {});
  assert.deepEqual(plain(linkedin.section({ section: '2. Working with data' })), {
    number: 2,
    name: 'Working with data'
  });
  // Chapter 0 and an unnumbered chapter take the list's number when it has one.
  assert.deepEqual(plain(linkedin.section({ section: '0. Introduction' })), {
    number: 0,
    name: 'Introduction'
  });
  assert.deepEqual(plain(linkedin.section({ section: 'Introduction', sectionIndex: 0 })), {
    number: 0,
    name: 'Introduction'
  });
  assert.deepEqual(plain(linkedin.section({ section: 'Conclusion', sectionIndex: 4 })), {
    number: 4,
    name: 'Conclusion'
  });
  assert.deepEqual(plain(linkedin.section({})), { number: null, name: '' });
  assert.deepEqual(plain(linkedin.lecture('3. Cleaning', {})), {
    number: null,
    name: '3. Cleaning'
  });
  assert.deepEqual(
    plain(
      linkedin.position({
        section: { number: 2 },
        lecture: { number: null },
        current: { lectureInSection: 2 }
      })
    ),
    { sectionNumber: 2, lectureNumber: null, lectureInSection: 2 }
  );
  assert.equal(linkedin.protected({ mediaKeys: {} }), true);
});

// YouTube: standalone names, playlist positions, ads, transcript rows.
test('a standalone video is named after its title and is 1/1; its id stays the course id', () => {
  const page = load({
    url: 'https://www.youtube.com/watch?v=abc',
    text: { 'h1.ytd-watch-metadata': 'A talk on gradients' }
  }).adapters.youtube;
  const u = url('https://www.youtube.com/watch?v=abc');
  assert.equal(page.course(), 'A talk on gradients');
  assert.equal(page.courseId(u), 'abc');
  assert.equal(page.courseIsLesson(u), true);
  assert.deepEqual(plain(page.position({ url: u })), {
    sectionNumber: 1,
    lectureNumber: 1,
    lectureInSection: 1
  });
});

test('a playlist video is named by its playlist; its place is the panel’s, else the address’s', () => {
  const links = [
    playlistLink('a', 1, 'One', '12:40'),
    playlistLink('b', 2, 'Two', '9:05'),
    playlistLink('c', 3, 'Three', '1:02:03')
  ];
  const panel = {
    'ytd-playlist-panel-renderer #title': 'The playlist',
    'h1.ytd-watch-metadata': 'Two'
  };
  const make = (address, extra = {}) =>
    load({
      url: address,
      text: panel,
      links: { 'ytd-playlist-panel-renderer a[href]': links },
      ...extra
    }).adapters.youtube;
  const place = (y, address) => plain(y.position({ url: url(address) }));
  const withIndex = 'https://www.youtube.com/watch?v=b&list=PL1&index=2';
  assert.equal(make(withIndex).course(), 'The playlist');
  assert.equal(make(withIndex).courseIsLesson(url(withIndex)), false);
  assert.equal(place(make(withIndex), withIndex).lectureNumber, 2);
  assert.deepEqual(
    plain(make(withIndex).sections())[0].lectures.map(l => [l.title, l.number, l.current]),
    [
      ['One', 1, false],
      ['Two', 2, true],
      ['Three', 3, false]
    ]
  );
  // A hidden video counts in the address and not in the panel, which the learner sees.
  const shifted = 'https://www.youtube.com/watch?v=b&list=PL1&index=3';
  assert.equal(place(make(shifted), shifted).lectureNumber, 2);
  // Before the panel has loaded, the address decides; a video that is in twice is told apart by it.
  assert.equal(place(make(shifted, { links: {} }), shifted).lectureNumber, 3);
  const twice = [...links, playlistLink('b', 4, 'Two', '9:05')],
    second = 'https://www.youtube.com/watch?v=b&list=PL1&index=4',
    inTwice = make(second, { links: { 'ytd-playlist-panel-renderer a[href]': twice } });
  assert.equal(place(inTwice, second).lectureNumber, 4);
  // Twice, and the address counts a hidden video as well: the row marked as playing decides.
  const third = 'https://www.youtube.com/watch?v=b&list=PL1&index=5',
    playing = { querySelector: s => (s === 'a[href]' ? twice.at(-1) : null) },
    marksRow = make(third, {
      links: { 'ytd-playlist-panel-renderer a[href]': twice },
      elements: { 'ytd-playlist-panel-video-renderer[selected]': playing }
    });
  assert.equal(place(marksRow, third).lectureNumber, 4);
  // No index in the address, and no link yet: the panel marks the video being watched.
  const bare = 'https://www.youtube.com/watch?v=b&list=PL1';
  const marked = make(bare, {
    links: {},
    elements: {
      'ytd-playlist-panel-video-renderer[selected]': {
        querySelector: () => ({ textContent: ' 7 ' })
      }
    }
  });
  assert.equal(place(marked, bare).lectureInSection, 7);
  // Or its link in the panel.
  assert.equal(place(make(bare), bare).lectureNumber, 2);
  const unknown = 'https://www.youtube.com/watch?v=zz&list=PL1';
  assert.equal(place(make(unknown), unknown).lectureNumber, null);
});

test('an ad is any of the player’s ad markers; none means the lecture', () => {
  const marked = selector => load({ elements: { [selector]: {} } }).adapters.youtube.ad();
  for (const selector of ['#movie_player.ad-showing', '.html5-video-player.ad-interrupting'])
    assert.equal(marked(selector), true, selector);
  assert.equal(load().adapters.youtube.ad(), false);
  assert.equal(load().adapters.udemy.ad, undefined, 'only YouTube plays ads');
});

test('a video ad’s overlay counts only while it shows; banner ad text never does', () => {
  const overlay = (rects, visibility) => ({ getClientRects: () => rects, visibility });
  const ad = links => load({ links }).adapters.youtube.ad();
  assert.equal(ad({ '.ytp-ad-player-overlay': [overlay([{}])] }), true, 'shown');
  assert.equal(ad({ '.ytp-ad-player-overlay-layout': [overlay([{}])] }), true, 'new layout');
  assert.equal(ad({ '.ytp-ad-player-overlay': [overlay([])] }), false, 'kept but not laid out');
  assert.equal(ad({ '.ytp-ad-player-overlay': [overlay([{}], 'hidden')] }), false, 'hidden');
  // A banner ad over a playing lecture carries ad text; capture must go on.
  assert.equal(load({ elements: { '.ytp-ad-text': {} } }).adapters.youtube.ad(), false);
});

test('the transcript panel’s rows come with their times in seconds', () => {
  const row = (time, words, at = '.segment-timestamp', said = '.segment-text') => ({
    querySelector: s =>
      s === at ? { textContent: time } : s === said ? { textContent: words } : null
  });
  const { youtube } = load({
    links: {
      'ytd-transcript-segment-renderer, transcript-segment-view-model': [
        row('0:05', ' Hello   there '),
        row('1:02:03', 'Later'),
        // The rows of 2026.
        row(
          '1:02:09',
          'Later still',
          '[class*="TranscriptSegmentViewModelTimestamp"]',
          'span.ytAttributedStringHost'
        ),
        row('bad', 'Not a time'),
        row('0:09', '')
      ]
    }
  }).adapters;
  assert.deepEqual(plain(youtube.transcript()), [
    { start: 5, text: 'Hello there' },
    { start: 3723, text: 'Later' },
    { start: 3729, text: 'Later still' }
  ]);
  assert.deepEqual(plain(load().adapters.youtube.transcript()), []);
});
