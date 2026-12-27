/**
 * @file Lists what an ES module imports, for vendoring a library and for `npm run check`. The source
 * is parsed, so a string or a comment that mentions `import()` doesn't count.
 */
import { parse } from 'acorn';

/**
 * The modules a source file loads: static imports, re-exports and `import()` calls.
 *
 * @param {string} source An ES module.
 * @returns {{ specifier: string|null, start: number, end: number, dynamic: boolean }[]} The
 *   specifier and its place in the source. It is null for an `import()` whose path is computed.
 */
export function moduleSpecifiers(source) {
  const found = [];
  const visit = node => {
    if (!node || typeof node.type !== 'string') return;
    if (
      (node.type === 'ImportDeclaration' ||
        node.type === 'ExportAllDeclaration' ||
        node.type === 'ExportNamedDeclaration' ||
        node.type === 'ImportExpression') &&
      node.source
    ) {
      if (node.source.type === 'Literal' && typeof node.source.value === 'string')
        found.push({
          specifier: node.source.value,
          start: node.source.start,
          end: node.source.end,
          dynamic: node.type === 'ImportExpression'
        });
      else if (node.type === 'ImportExpression')
        found.push({ specifier: null, start: node.start, end: node.end, dynamic: true });
    }
    for (const value of Object.values(node))
      if (Array.isArray(value)) value.forEach(visit);
      else if (value && typeof value.type === 'string') visit(value);
  };
  visit(parse(source, { ecmaVersion: 'latest', sourceType: 'module' }));
  return found;
}

/**
 * Whether a specifier is a relative path, the only kind the browser resolves without a bundler.
 *
 * @param {string|null} specifier One from `moduleSpecifiers`.
 * @returns {boolean} False for a bare name, a `node:` module and a computed path.
 */
export const isRelative = specifier =>
  typeof specifier === 'string' && (specifier.startsWith('./') || specifier.startsWith('../'));
