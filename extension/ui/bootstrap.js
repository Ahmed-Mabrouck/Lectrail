/**
 * @file The first script of the study window and the docked panel (`workbench.html`). In the
 * extension it puts the page into the interface's language and then loads `workbench.js`; opened
 * as a plain file it only says it is a preview and disables the controls. A local test page that
 * sets `__LECTRAIL_TEST__` counts as the extension. It is a classic script, so it uses `import()`.
 */
const extensionContext = !!globalThis.chrome?.runtime?.id;
const fixtureContext = globalThis.__LECTRAIL_TEST__ === true && location.hostname === '127.0.0.1';
if (extensionContext || fixtureContext) {
  // The page's own text first, so the study window never shows English and then Arabic.
  import('../shared/i18n.js').then(async ({ localizePage, t }) => {
    try {
      localizePage(document);
      await import('./workbench.js');
    } catch (error) {
      document.getElementById('status').textContent = t(
        'Lectrail could not initialize: {message}',
        { message: error.message }
      );
      document.getElementById('status').classList.add('error');
    }
  });
} else {
  document.getElementById('setupNotice').hidden = false;
  // English only: the page opened as a file, outside the extension.
  document.getElementById('status').textContent =
    'Preview only. Install the extension and open a lesson to use these controls.';
  for (const control of document.querySelectorAll(
    'main input, main select, main textarea, main button, header button'
  ))
    control.disabled = true;
}
