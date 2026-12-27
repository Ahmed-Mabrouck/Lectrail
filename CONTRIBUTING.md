# Contributing

Thank you for taking a look. Bug reports, translations and fixes are all welcome. Before you build something bigger, open an issue, so we can agree on it first.

## Report a bug

Open an issue and paste what **Activity → Copy diagnostics** gives you. It holds versions, settings, counts and errors, and none of your notes, courses or keys. Tell us what you did, what you expected and what happened instead.

A security problem goes [another way](SECURITY.md), please.

## Set up

You need Chrome and Node 24 or newer.

```bash
npm ci
```

Open `chrome://extensions`, turn on **Developer mode**, choose **Load unpacked** and pick the `extension` folder. After a change, choose the reload arrow on Lectrail's card. There is nothing to build.

Use a separate Chrome profile for this if you also use Lectrail for real. The library belongs to the profile.

[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) shows how the parts fit together.

## Test a change

| Command | What it checks | Time |
| --- | --- | --- |
| `npm test` | The rules, in Node | seconds |
| `npm run check` | Manifest, syntax, imports, translations, comments | seconds |
| `npm run lint`, `npm run format:check` | Style. `npm run format` fixes it | seconds |
| `npm run test:browser` | The window and the engine, in headless Chrome | minutes |
| `npm run test:native` | The extension as Chrome loads it | minutes |
| `npm run test:long` | A long recording: speed, memory, storage | about a minute |

The first three run on every pull request. Run the browser tests yourself when you touch recording, the queue or the window.

No test calls an AI service or opens a course site. Answers are recorded, and pages are invented. Please keep it that way, and never put a real key or somebody's course material in the repository.

`node scripts/live-provider-check.mjs` is the one exception. It makes a few small real calls with your own key, so it costs a little. Nothing runs it for you.

## How the code is written

- Plain JavaScript modules, no framework, and no new runtime dependency without a good reason.
- Put a decision in a pure function where you can, with a unit test, and keep browser calls at the edges.
- Every module starts with an `@file` comment that says what it owns. Every function has a JSDoc comment with its parameters and result, and says what the code can't: a unit, a limit, a reason. `npm run check` finds a missing one; `node scripts/jsdoc.mjs` lists them.
- Colors come from `extension/styles/tokens.css`. The [brand and design guide](docs/BRAND.md) explains them, and how the interface speaks.
- Leave `key` in `manifest.json` alone. It gives everyone who installs by hand the same extension id, which their library and Google's sign-in depend on.

Some things aren't up for change: no server, no tracking, nothing loaded from the web, keys only in the browser's extension storage. And nobody's library may break: a change to stored data comes with a migration and a test that opens an older library.

## Texts and translations

English is written in the code, through `t()`, `tn()` for counted things, and `fill()` for sentences with links inside. See `extension/shared/i18n.js`. The HTML pages are translated as they stand.

To correct a translation, edit `locales/<language>.json` and run `npm run locales`.

To add a language:

1. Add its code to `LANGUAGES` in `extension/shared/i18n.js`, and to `RTL` if it reads right to left. Add its texts to `locales/manifest.json`.
2. Run `npm run -s locales -- todo <code> > locales/<code>.json` and fill in the file. Keep every `{value}` and `<0>…</0>`.
3. Run `npm run locales` and `npm run check`.

## Documents, pictures and libraries

- After a change to `docs/USAGE-GUIDE.md` or `docs/USAGE-GUIDE.ar.md`, run `npm run guide`. Both need the same headings. It writes the guide that opens inside Lectrail, which leaves the pictures out.
- `npm run pictures` takes every picture in `docs/images/` again, from invented courses.
- `npm run icons` draws the icons from the SVG files.
- `npm run vendor` copies the libraries into `extension/vendor/`. Don't edit them there.
- `npm run package` makes the two zip files of a release.

## License

What you contribute is published under the project's license, the [GPLv3](LICENSE).
