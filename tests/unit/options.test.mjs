import assert from 'node:assert/strict';
import test from 'node:test';

import { resolveOptions } from '../../scripts/options.mjs';

test('a repository without a config file gets useful defaults', () => {
  const { site, ...options } = resolveOptions({ repoRoot: '/work/shop-api' });
  assert.match(site, /^\/work\/shop-api\/\.notes\/sites\/docs-[a-f0-9]+$/);
  assert.deepEqual(options, {
    dir: '/work/shop-api/docs',
    out: '/work/shop-api/.notes',
    title: 'shop-api Notes',
    description: 'Notes of shop-api',
    port: 4321,
    portIsDefault: true,
    strict: false,
    remarkPlugins: [],
  });
});

test('the config file overrides the defaults, and the command line overrides the file', () => {
  const plugin = () => {};
  const options = resolveOptions({
    repoRoot: '/work/shop-api',
    config: { dir: 'team/docs', title: 'Shop Notes', port: 5000, remarkPlugins: [plugin] },
    env: { NOTES_DIR: 'handbook', NOTES_PORT: '5001' },
  });

  assert.equal(options.dir, '/work/shop-api/handbook');
  assert.equal(options.title, 'Shop Notes');
  assert.equal(options.port, 5001);
  assert.equal(options.portIsDefault, false);
  assert.deepEqual(options.remarkPlugins, [plugin]);
});

test('broken links fail the build only when the config file or the command line asks', () => {
  const repoRoot = '/work/shop-api';
  assert.equal(resolveOptions({ repoRoot, config: { strict: true } }).strict, true);
  assert.equal(resolveOptions({ repoRoot, env: { NOTES_STRICT: '1' } }).strict, true);
});

test('different notes folders keep separate sites even when their names look the same on disk', () => {
  const site = (dir) => resolveOptions({ repoRoot: '/work/shop-api', env: { NOTES_DIR: dir } }).site;
  const folders = ['docs/foo', 'docs/bar', 'docs-foo', 'docs foo', 'docs/один', 'docs/два', '.', 'root', '../handbook', 'up-handbook'];

  assert.equal(new Set(folders.map(site)).size, folders.length);
  assert.equal(site('docs/foo'), site('./docs/bar/../foo/'));
  assert.equal(site('docs/foo'), site('/work/shop-api/docs/foo'));
});

test('two repositories can use the same output folder for their docs', () => {
  const site = (repoRoot) => resolveOptions({ repoRoot, env: { NOTES_OUT: '/work/cache' } }).site;
  assert.notEqual(site('/work/shop-api'), site('/work/shop-web'));
});
