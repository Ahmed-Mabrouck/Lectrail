# Third-party notices

Lectrail is free software under the GNU General Public License, version 3 (see `LICENSE`). It includes the libraries below, unchanged except where noted. Each is under its own license, and each license is compatible with the GPL, version 3.

| Library | Version | License | Where | Used for |
| --- | --- | --- | --- | --- |
| [KaTeX](https://katex.org), with its fonts | 0.19.1 | MIT | `extension/vendor/katex/` (`LICENSE`) | Showing formulas in notes |
| [PDF.js](https://mozilla.github.io/pdf.js/) | 6.5.438 | Apache-2.0 | `extension/vendor/pdfjs/` (`LICENSE`) | Reading the text of an imported PDF |
| Adobe CMap resources, distributed with PDF.js | 6.5.438 | BSD-3-Clause | `extension/vendor/pdfjs/cmaps/` (`LICENSE`) | Reading PDF text in Chinese, Japanese and Korean |
| [Anthropic SDK for TypeScript](https://github.com/anthropics/anthropic-sdk-typescript) | 1.14.0 | Apache-2.0, with earlier parts under MIT | `extension/vendor/anthropic-sdk/` (`LICENSE`, `LICENSE-MIT`) | Calling Claude |
| [OpenTelemetry API for JavaScript](https://github.com/open-telemetry/opentelemetry-js) | 1.10.0 | Apache-2.0 | `extension/vendor/anthropic-sdk/_deps/opentelemetry-api/` (`LICENSE`) | Imported by the Anthropic SDK. Lectrail sends no telemetry |

**Changes to the Anthropic SDK.** `scripts/vendor.mjs` copies only the files Lectrail loads, uses the SDK's own browser versions of its Node modules, and makes its two package imports relative. One of them, `standardwebhooks`, is replaced by a stub, since Lectrail receives no webhooks.

Everything else in `extension/`, the mark and the wordmark included, is Lectrail's own.

Lectrail is an independent project. YouTube, Udemy, Coursera, LinkedIn Learning, Obsidian, Anki, Claude, OpenAI, Gemini Notebook and Google Chrome are names of their owners, used here only to say what Lectrail works with. None of them makes, sponsors or endorses Lectrail.
