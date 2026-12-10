// @vitest-environment node
import { readFileSync, readdirSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import { dirname, join, relative, resolve, sep } from 'node:path';
import ts from 'typescript';
import { expect, it } from 'vitest';
import app from '../package.json';
import library from 'strategl/package.json';

const root = resolve(import.meta.dirname, '..');
const entryPoints = new Set(
  Object.keys(library.exports).map((key) => library.name + (key === '.' ? '' : key.slice(1))),
);
const dependencies = new Set(Object.keys({ ...app.dependencies, ...app.devDependencies }));

function permitted(name: string, file: string): boolean {
  if (name.startsWith('./') || name.startsWith('../')) {
    const segments = relative(root, resolve(dirname(file), name)).split(sep);
    return segments[0] !== '..' && !segments.includes('node_modules');
  }
  if (name === library.name || name.startsWith(library.name + '/')) {
    return entryPoints.has(name);
  }
  const parts = name.split('/');
  const dependency = name.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0]!;
  return isBuiltin(name) || (dependencies.has(dependency) && !parts.includes('..'));
}

function violations(file: string, source: string): string[] {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest);
  const errors: string[] = [];
  function visit(node: ts.Node) {
    let path: ts.Node | undefined;
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      path = node.moduleSpecifier;
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
      path = node.argument.literal;
    } else if (ts.isExternalModuleReference(node)) {
      path = node.expression;
    } else if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === 'require'))
    ) {
      path = node.arguments[0];
    }
    if (path && (!ts.isStringLiteralLike(path) || !permitted(path.text, file))) {
      errors.push(relative(root, file) + ': ' + path.getText(tree));
    }
    ts.forEachChild(node, visit);
  }
  visit(tree);
  return errors;
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const file = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (['node_modules', 'dist', 'release', 'coverage'].includes(entry.name)) {
        return [];
      }
      return sourceFiles(file);
    }
    return /\.[cm]?[jt]sx?$/.test(entry.name) ? [file] : [];
  });
}

it('imports library code only through declared package entry points throughout the Workbench', () => {
  const failures = sourceFiles(root).flatMap((file) =>
    violations(file, readFileSync(file, 'utf8')),
  );
  expect(failures).toEqual([]);
});

it('rejects private imports, type imports, re-exports, aliases and dynamic path bypasses', () => {
  const file = join(root, 'src', 'fixture.ts');
  for (const statement of [
    "import 'strategl/src/index';",
    "import type { Node } from '@core/model';",
    "export * from '../../../packages/strategl/dist/index.mjs';",
    "type Engine = import('strategl/dist/index.mjs').Engine;",
    "void import('../node_modules/strategl/dist/layout.mjs');",
    'void import(variable);',
  ]) {
    expect(violations(file, statement), statement).toHaveLength(1);
  }
  expect(
    violations(file, "const route = { path: '../../packages/strategl/dist/index.mjs' };"),
  ).toEqual([]);
});

it('checks CommonJS requires against the same package and directory boundaries', () => {
  const file = join(root, 'src', 'fixture.cjs');
  for (const statement of [
    "require('../../../packages/strategl/dist/layout.mjs');",
    "require('../../workbench-extra/module.cjs');",
    "require('../..');",
    "require('strategl/dist/layout.mjs');",
    'require(variable);',
  ]) {
    expect(violations(file, statement), statement).toHaveLength(1);
  }
  expect(violations(file, "require('strategl/layout'); require('./helpers.cjs');")).toEqual([]);
});
