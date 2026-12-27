/**
 * @file The rules for documentation comments, part of `npm run check`. Run by itself it lists what
 * is missing in the files given, or in every file:
 *
 *     node scripts/jsdoc.mjs [file…]
 *
 * Every module starts with an `@file` comment. Every exported declaration, every top-level function
 * and every longer top-level arrow function has a description, with one `@param` per parameter in
 * order, and `@returns` when it returns a value.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { parse } from 'acorn';
import { extensionFiles } from './extension-files.mjs';

const root = new URL('../', import.meta.url);
const files = () => [
  ...extensionFiles('.js').map(file => 'extension/' + file),
  ...['scripts/', 'tests/browser/', 'tests/support/'].flatMap(folder =>
    readdirSync(new URL(folder, root))
      .filter(file => file.endsWith('.mjs'))
      .toSorted()
      .map(file => folder + file)
  )
];

const isFunction = node => /^(?:Arrow)?Function(?:Expression|Declaration)$/.test(node?.type);

/**
 * Whether a function hands back a value. The functions inside it don't count.
 *
 * @param {object} fn Its acorn node.
 * @returns {boolean} True for an arrow function that is one expression, too.
 */
function returnsValue(fn) {
  if (fn.body.type !== 'BlockStatement') return true;
  let found = false;
  const visit = node => {
    if (!node || typeof node.type !== 'string' || found || isFunction(node)) return;
    if (node.type === 'ReturnStatement' && node.argument) found = true;
    for (const value of Object.values(node))
      for (const child of Array.isArray(value) ? value : [value])
        if (child && typeof child.type === 'string') visit(child);
  };
  visit(fn.body);
  return found;
}

/**
 * A parameter's name.
 *
 * @param {object} param Its acorn node.
 * @returns {string|null} Null for a destructured one, which its comment may name freely.
 */
function nameOf(param) {
  if (param.type === 'AssignmentPattern') return nameOf(param.left);
  if (param.type === 'RestElement') return nameOf(param.argument);
  return param.type === 'Identifier' ? param.name : null;
}

/**
 * What the comment above a declaration lacks.
 *
 * @param {string} comment The JSDoc comment's text, or an empty string when there is none.
 * @param {object|false} [fn] The function's acorn node, when it is one.
 * @returns {string[]} The problems, in words.
 */
function missing(comment, fn) {
  if (!comment) return ['no JSDoc comment'];
  const text = comment.replace(/^\s*\* ?/gm, '').trim(),
    out = [];
  if (!text || text.startsWith('@')) out.push('no description');
  if (!fn) return out;
  const documented = [...text.matchAll(/^@param\s+\{(?:[^{}]|\{[^{}]*\})*\}\s+\[?([\w$]+)[^\s]*/gm)]
      .map(m => m[1])
      .filter((name, i, all) => all.indexOf(name) === i),
    expected = fn.params.map(nameOf);
  if (
    documented.length !== expected.length ||
    expected.some((name, i) => name && name !== documented[i])
  )
    out.push(`@param (${documented.join(', ')}) for (${expected.map(n => n ?? '{…}').join(', ')})`);
  if (returnsValue(fn) && !/^@returns\s+\{/m.test(text)) out.push('no @returns');
  return out;
}

/**
 * What a file's comments lack.
 *
 * @param {string} path The file's name in the messages, from the project folder.
 * @param {string} source Its content.
 * @returns {string[]} One line per problem: `path:line name: what is missing`.
 */
export function documentationProblems(path, source) {
  const comments = [],
    out = [],
    tree = parse(source, {
      ecmaVersion: 'latest',
      sourceType: 'module',
      locations: true,
      onComment: comments
    });
  const blocks = comments.filter(c => c.type === 'Block' && c.value.startsWith('*'));
  if (comments[0] !== blocks[0] || !/@file\s+\S/.test(blocks[0]?.value ?? ''))
    out.push(`${path}:1 the module doesn't start with an @file comment`);
  // The JSDoc comment right above a node; line comments may stand between them.
  const above = node => {
    let at = node.start;
    for (const comment of comments.filter(c => c.end <= node.start).toReversed()) {
      if (source.slice(comment.end, at).trim()) return '';
      if (blocks.includes(comment)) return /@file\s/.test(comment.value) ? '' : comment.value;
      at = comment.start;
    }
    return '';
  };
  const declared = (node, holder, exported) => {
    const say = (name, problems) => {
      for (const problem of problems)
        out.push(`${path}:${node.loc.start.line} ${name}: ${problem}`);
    };
    if (node.type === 'FunctionDeclaration')
      say(node.id?.name ?? 'default', missing(above(holder), node));
    else if (node.type === 'ClassDeclaration') say(node.id.name, missing(above(holder)));
    else if (node.type === 'VariableDeclaration') {
      const [first] = node.declarations,
        long = isFunction(first.init) && first.init.body.type === 'BlockStatement';
      if (exported || (long && node.declarations.length === 1))
        say(first.id.name ?? '{…}', missing(above(holder), isFunction(first.init) && first.init));
    }
  };
  const visit = body => {
    for (const node of body) {
      if (/^Export(?:Named|Default)Declaration$/.test(node.type))
        node.declaration && declared(node.declaration, node, true);
      else declared(node, node, false);
      // A classic script keeps everything inside one function that runs at once.
      const call = node.type === 'ExpressionStatement' && node.expression;
      if (call?.type === 'CallExpression' && isFunction(call.callee)) visit(call.callee.body.body);
    }
  };
  visit(tree.body);
  return out;
}

/**
 * What the comments of the project's files lack.
 *
 * @param {string[]} [paths] Files to look at; every module of the project by default.
 * @returns {string[]} One line per problem.
 */
export const allDocumentationProblems = (paths = files()) =>
  paths.flatMap(path => documentationProblems(path, readFileSync(new URL(path, root), 'utf8')));

if (process.argv[1] === new URL(import.meta.url).pathname) {
  const problems = allDocumentationProblems(
    process.argv.length > 2 ? process.argv.slice(2) : undefined
  );
  console.log(problems.join('\n') || 'Every module and function is documented.');
  process.exitCode = problems.length ? 1 : 0;
}
