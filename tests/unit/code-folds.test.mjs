import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createNoteRenderer } from '../../scripts/render-note.mjs';

async function codeLines(t, language, source) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'notes-code-'));
  t.after(() => fs.rmSync(root, { force: true, recursive: true }));
  const file = path.join(root, 'example.md');
  fs.writeFileSync(file, `~~~${language}\n${source}\n~~~\n`);
  const renderer = await createNoteRenderer({ root, cacheRoot: path.join(root, 'cache') });
  const { html } = await renderer.render(file);
  return [...html.matchAll(/<span class="line"([^>]*)>/g)].map(([, attributes]) => attributes);
}

function ranges(lines) {
  return lines.flatMap((attributes, index) => {
    const end = attributes.match(/data-fold-end="(\d+)"/);
    const close = attributes.match(/data-fold-close="([^"]+)"/);
    return end ? [[index + 1, Number(end[1]), close?.[1] ?? '']] : [];
  });
}

test('JSON arrays and objects fold even without indentation, ignoring quoted brackets and comments', async (t) => {
  const lines = await codeLines(t, 'jsonc', String.raw`[
{
"label": "a \"quoted\" ] and }",
"values": [
1, /* ] */
2
]
}, {
"values": []
}
]`);
  assert.deepEqual(ranges(lines), [
    [1, 11, ']'],
    [2, 7, ''],
    [4, 7, ']'],
    [8, 10, '}'],
  ]);
});

test('an array and object opened together keep both closers, even in a partial response', async (t) => {
  const lines = await codeLines(t, 'json', `{
  "items": [{
    "sku": "blue"
  }, {
    "sku": "red"
  }],
  "more": true`);
  assert.deepEqual(ranges(lines), [
    [1, 7, ''],
    [2, 6, '}],'],
    [4, 5, ''],
  ]);
});

test('an indented block folds through blank lines and stops before the next branch', async (t) => {
  const lines = await codeLines(t, 'js', `class Order {
  pay() {
    if (this.paid) {
      return false
    } else {
      this.paid = true

      return true
    }
  }
}`);
  assert.deepEqual(ranges(lines), [
    [1, 11, '}'],
    [2, 10, '}'],
    [3, 4, ''],
    [5, 9, '}'],
  ]);
});

test('a trace can fold a module, class and methods even when the last closing lines are omitted', async (t) => {
  const lines = await codeLines(t, 'ruby trace', `# app/order.rb
module Shop
\tclass Order
\t\tdef total
\t\t\titems.sum
\t\tend

\t\tdef pay
\t\t\tcharge(total)`);
  assert.deepEqual(ranges(lines), [
    [1, 8, ''],
    [2, 8, ''],
    [3, 5, 'end'],
    [7, 8, ''],
  ]);
});

test('short blocks stay whole and long blocks get a preview even without syntax highlighting', async (t) => {
  const flat = Array.from({ length: 17 }, (_, index) => `row ${index}`);
  const short = await codeLines(t, '', flat.slice(0, 16).join('\n'));
  assert.equal(short.length, 16);
  assert.ok(short.every((attributes) => !attributes));
  const long = await codeLines(t, 'unknown-language', flat.join('\r\n'));
  assert.equal(long.length, 17);
  assert.deepEqual(ranges(long), []);
  assert.deepEqual(long.flatMap((attributes, index) => attributes.includes('data-preview-end') ? [index + 1] : []), [12]);
});
