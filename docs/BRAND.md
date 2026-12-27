# Brand and design

How Lectrail looks and speaks. The design is called **Keyframe**: graphite and highlighter yellow, timestamps in a monospace face, and a mark with a video pane on the left and a notes pane on the right. It is dark first, because the panel sits beside a video player.

If you change a color or a term here, change the code with it. `npm test` compares the palette below with `extension/styles/tokens.css`.

## Names and words

- **Lectrail** is one word with a capital L. Its line is "Mark the moment. Keep the note."
- **Gemini Notebook** is Google's product, formerly NotebookLM.
- **Claude** and **OpenAI** are "AI services" in the interface, not "providers".
- Say **AI notes**, **Note mode** (Off, Real-time, Hybrid, Interval), **budget**, **credit**, **cap**, **usage** and **task**. Words such as ledger, lease, job, chunk and engine belong in the code.

## Palette

The same token names in both themes: the code swaps values, never names.

| Token | Light | Dark | Role |
| --- | --- | --- | --- |
| `--bg` | `#F3F4F6` | `#0F1114` | Page and panel background |
| `--surface` | `#FFFFFF` | `#16191E` | Reading and editing surfaces |
| `--surface2` | `#E9EBEF` | `#1E2228` | Header, chips, quiet fills |
| `--ink` | `#16181D` | `#E8EAED` | Body text, headings |
| `--muted` | `#555C68` | `#9AA1AC` | Secondary text, metadata |
| `--line` | `#D8DCE2` | `#2A2F37` | Hairlines and dividers |
| `--primary` | `#16181D` | `#FFD43B` | Primary button fill |
| `--onPrimary` | `#FFD43B` | `#16181D` | Text on primary |
| `--link` | `#16181D` | `#FFD43B` | Links and selected tabs |
| `--accent` | `#FFD43B` | `#FFD43B` | Brand accent: marks, rules, dots |
| `--tsText` | `#16181D` | `#FFE07A` | Timestamp text |
| `--tsBg` | `#FFE372` | `#332D10` | Timestamp chip fill |
| `--focus` | `#16181D` | `#FFD43B` | Keyboard focus ring |
| `--rec` | `#D0312D` | `#FF6B6B` | Recording indicator |
| `--meter` | `#16181D` | `#FFD43B` | Budget meter fill |
| `--meterTrack` | `#E1E4E9` | `#2A2F37` | Budget meter track |
| `--warnBg` | `#FFF4C2` | `#2B260F` | Needs attention and 80% warning fill |
| `--warnInk` | `#4D3B00` | `#FFE07A` | Text on warning fill |
| `--warnRule` | `#A88000` | `#FFD43B` | Warning rule and icon |

Use the tokens, never new hex values. The one exception is the toolbar badge, which the browser draws from JavaScript, not CSS: its fills are named constants in `extension/shared/brand.js`, the same in both themes: `BADGE_REC` `#D0312D`, `BADGE_CAP` `#5B6270`, `BADGE_ATTENTION` `#FFD43B`.

Usage rules:

- On light surfaces, yellow is only ever a **fill under graphite text**. Never yellow text or a thin yellow line on light.
- On graphite, yellow is text and fills.
- A keyframe sits on its line. A lone yellow diamond reads as a warning sign.
- Light theme primary buttons are graphite with yellow text; dark theme is yellow with graphite text.
- The UI uses no gradients and no extra hues. The red `--rec` is for recording only. The logo is the one exception: it keeps its own colors.

## Contrast

Text needs 4.5:1 against its background (WCAG 2). The focus ring, the recording dot and the budget meter need 3:1. `tests/unit/tokens.test.js` holds every pair and checks it in both themes, so a new pair of colors goes there too.

## Type

| Role | Stack |
| --- | --- |
| Headings, interface, body | `system-ui, -apple-system, "Segoe UI", sans-serif` (semibold for headings); in Arabic, the stack under Arabic below |
| Timestamps, metadata labels, code | `ui-monospace, "SF Mono", Menlo, Consolas, monospace` |

Emphasis in a note, `*like this*`, is italic in every language, as Obsidian shows it. The interface itself uses no italics.

Lectrail uses the system's own fonts and bundles none, except the ones KaTeX needs for formulas. The wordmark is drawn as outlines, so it needs no font.

## Timestamp chips

Mono, 11.5 px, weight 600, `--tsText` on `--tsBg`, 3 px radius, padding 1 px 5 px. Every timestamp in a note and in the panel is a chip that links back to that second of the video. Chips are the brand's signature; do not reuse the style for other labels. Metadata pills use `--surface2` with `--muted` text instead.

## Badge states

Chrome draws the badge over the 16 px icon.

| State | Badge | Tooltip |
| --- | --- | --- |
| Recording | `REC`, white on red | Lectrail: recording *lecture* |
| Recording from captions, after a restart | `REC`, white on red | Lectrail: recording *lecture* from captions. Click to resume screenshots. |
| AI paused at the cap | `CAP`, white on gray: paused, not broken | Lectrail: AI notes paused, Claude cap reached. Capture continues. |
| Needs attention | `!`, graphite on yellow | Lectrail: needs attention, *what* |

A click on the icon that Lectrail can't use shows `!` with the reason for 10 seconds. Then the badge goes back to its own state, so REC is never hidden for longer.

The panel repeats each state as a banner with one next action, such as Change cap or Reconnect vault.

## Interface patterns

- **Docked:** one row stays in view with Start or Pause, Screenshot, Snip, the time and **More**. Every other control is behind More. A shortened label keeps its full one as its accessible name.
- **Next update:** one muted line says what comes next, for example "Next update after about 20 s of speech", with the lecture's cost.
- **Problems:** a failed or waiting task shows a banner on Notes with what happened and one next action, never a dialog.
- **Optional setup:** a list of steps, each with a check mark, a plain label and one sentence. Setup that isn't done is never a warning.
- **Focus:** `outline: 3px solid var(--focus); outline-offset: 2px` on `:focus-visible`, in both themes. Never remove it.
- **Narrow windows:** the panel is designed at 360 px wide. Nothing scrolls sideways.
- **Notes** take the reading direction of their own text, line by line.

## Voice

Short: the state, the number, the next action. No hype. Examples: Pause, Capture, Evidence, Resets Dec 3, Vault saved 12 s ago.

A learner should understand every label without knowing what a token or a queue is. When a label is short for space, a tooltip or a banner says the whole sentence.

Say what was recorded, what is missing and what needs checking. Coverage is an estimate, so call it one, and never suggest that an AI statement has been proved right.

## Arabic

The interface follows the browser's language: Arabic when Chrome is in Arabic, English otherwise. The English text stays the source. Every Arabic text lives in `locales/ar.json`; `extension/_locales/` is generated from it.

**Voice.** The same instrument-panel tone, in plain Modern Standard Arabic. Buttons are verbal nouns (حفظ, إيقاف مؤقت), which address nobody by gender; steps use the short imperative (اختر, افتح). No dialect, no diacritics except where a word would be misread, no literal word order carried over from English. Arabic punctuation (، ؛ ؟). A sentence never starts with a Latin word when it can be avoided.

**Names stay in Latin letters:** Lectrail, Gemini Notebook, Google, Obsidian, Claude, OpenAI, Anki, Markdown, API, PDF, CSV, Chrome, and the platforms. Model ids, file names, paths and code are never translated.

| English | Arabic |
| --- | --- |
| Mark the moment. Keep the note. | حدِّد اللحظة. احتفظ بالملاحظة. |
| Note, AI notes, My notes | ملاحظة، ملاحظات الذكاء الاصطناعي، ملاحظاتي |
| Note mode: Off, Real-time, Hybrid, Interval | وضع الملاحظات: متوقف، فوري، مختلط، على فترات |
| Course, section, lecture, lesson | دورة، قسم، محاضرة، درس |
| Vault | خزنة (خزنة Obsidian) |
| Captions, transcript | الترجمة النصية، النص المكتوب |
| Screenshot, snip | لقطة شاشة، قصاصة |
| Evidence, source | الأدلة، مصدر |
| Timestamp, moment | التوقيت، لحظة |
| AI service, model, API key | خدمة الذكاء الاصطناعي، نموذج، مفتاح API |
| Budget, credit, cap, usage | الميزانية، الرصيد، الحد، الاستخدام |
| Task, Activity | مهمة، النشاط |
| Draft, final, redraft, cleanup | مسودة، نهائي، إعادة الكتابة، التنقيح |
| Preferences, library | التفضيلات، المكتبة |
| Upload | رفع |
| Flashcard, deck | بطاقة مراجعة، مجموعة بطاقات |
| Side panel, study window, dock | اللوحة الجانبية، نافذة الدراسة، إرساء |
| Backup, restore | نسخة احتياطية، استعادة |

**Numbers** are Western digits (0–9) in both languages, so times, prices and notes read the same. Counted nouns use all the Arabic plural forms (ملاحظة واحدة، ملاحظتان، 3 ملاحظات، 11 ملاحظة).

**Type.** The system's own Arabic face, no bundled or remote font: `system-ui, -apple-system, "Segoe UI", "Noto Sans Arabic", "Geeza Pro", Tahoma, sans-serif`. No letter-spacing (it breaks joined letters), no text smaller than 12 px, and a line height of at least 1.6. Timestamps, code and prices stay in the mono stack.

**Direction.** The layout mirrors: panels, lists, icons that point along the reading direction. These never mirror: the mark, code, timestamps, addresses, file paths and model ids, which read left to right wherever they stand. Notes, captions and titles take the direction of their own text, line by line.

## Mark

A video pane and a notes pane, side by side. The play triangle crosses into the notes and becomes a highlighted line.

| File | Use |
| --- | --- |
| `extension/assets/mark.svg` | The mark, from 20 px up |
| `extension/assets/icons/icon-16.svg` | The 16 px toolbar icon, drawn on the pixel grid. Never scale the mark down to 16 px |
| `extension/assets/wordmark.svg` | The mark with the name, from 20 px tall |
| `extension/assets/icons/icon-*.png` | Drawn from the SVG files by `npm run icons`. Don't edit them by hand |

Leave half the mark's height clear on every side. The video is always on the left and the notes on the right, in Arabic too. Don't recolor it or add effects, and don't use its colors or gradients in the interface.
