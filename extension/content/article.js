/**
 * @file The text of the article on a page, for Add source on the connected tab. The service worker
 * hands `readArticle` to `chrome.scripting.executeScript`, so it runs inside that page.
 */

/**
 * The article's headings, paragraphs, list items, code and quotes, in order. Menus, sidebars, forms
 * and scripts are left out. A block inside another (a paragraph in a list item) is part of the
 * outer one, so no text comes twice. It runs inside the page and can read nothing outside its own
 * body.
 *
 * @returns {{ title: string, url: string, text: string }} The page's title and address, and the
 *   text with blank lines between blocks, cut at 2,000,000 characters. A page with none of those
 *   blocks gives the whole text of its article or body.
 */
export function readArticle() {
  const blocks = 'h1,h2,h3,p,li,pre,blockquote',
    root = (document.querySelector('article,main,[role=main]') || document.body).cloneNode(true);
  root
    .querySelectorAll('script,style,nav,header,footer,aside,form,iframe,noscript')
    .forEach(n => n.remove());
  const text =
    [...root.querySelectorAll(blocks)]
      .filter(n => !n.parentElement.closest(blocks))
      .map(n => n.textContent.trim())
      .filter(Boolean)
      .join('\n\n') || root.textContent;
  return { title: document.title, url: location.href, text: text.slice(0, 2000000) };
}
