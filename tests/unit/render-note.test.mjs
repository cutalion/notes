import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createNoteRenderer, mermaidTitle } from '../../scripts/render-note.mjs';

function temporaryDirectory(t, prefix) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(directory, { force: true, recursive: true }));
  return directory;
}

const source = `---
title: Renderer fixture
---

## Setup steps

:::caution
Mind the gap.
:::

\`\`\`ruby
puts 'hello'
\`\`\`

\`\`\`mermaid
flowchart LR
  A --> B
\`\`\`
`;

test('takes the title of a diagram out of its source', () => {
  assert.deepEqual(
    mermaidTitle('---\ntitle: "Order steps"\n---\nflowchart LR\n  A --> B'),
    { title: 'Order steps', code: 'flowchart LR\n  A --> B' },
  );
  // The rest of the front matter stays for Mermaid.
  assert.deepEqual(
    mermaidTitle('---\ntitle: Order steps\nconfig:\n  look: classic\n---\nflowchart LR\n  A --> B'),
    { title: 'Order steps', code: '---\nconfig:\n  look: classic\n---\nflowchart LR\n  A --> B' },
  );
  // An accessible title is not drawn in the picture, so the source keeps it.
  const sequence = 'sequenceDiagram\n  accTitle: Capture\n  A->>B: capture';
  assert.deepEqual(mermaidTitle(sequence), { title: 'Capture', code: sequence });
  assert.deepEqual(mermaidTitle('flowchart LR\n  A --> B'), { title: '', code: 'flowchart LR\n  A --> B' });
});

test('renders a note body with Starlight asides, heading links, highlighted code and mermaid', async (t) => {
  const root = temporaryDirectory(t, 'notes-root-');
  const file = path.join(root, 'topic', 'note.md');
  fs.mkdirSync(path.dirname(file));
  fs.writeFileSync(file, source);
  const renderer = await createNoteRenderer({ root, cacheRoot: temporaryDirectory(t, 'notes-cache-') });

  const { html, headings } = await renderer.render(file);

  assert.deepEqual(headings, [{ depth: 2, slug: 'setup-steps', text: 'Setup steps' }]);
  assert.match(html, /<h2 id="setup-steps">Setup steps<\/h2>/);
  assert.match(html, /class="sl-anchor-link" href="#setup-steps"/);
  assert.match(html, /<aside aria-label="Caution" class="starlight-aside starlight-aside--caution">/);
  assert.match(html, /<div class="notes-code"><pre class="shiki shiki-themes github-light-high-contrast github-dark-default"/);
  assert.match(html, /<button class="notes-code-copy" type="button"/);
  assert.match(html, /<pre class="mermaid">flowchart LR\n  A --> B<\/pre>/);
  assert.doesNotMatch(html, /Renderer fixture/);
});

test('a diagram whose title left its source carries the whole source for the copy button', async (t) => {
  const root = temporaryDirectory(t, 'notes-root-');
  const file = path.join(root, 'note.md');
  fs.writeFileSync(file, '---\ntitle: Diagrams\n---\n\n```mermaid\n---\ntitle: Order steps\n---\nflowchart LR\n  A --> B\n```\n');
  const renderer = await createNoteRenderer({ root, cacheRoot: temporaryDirectory(t, 'notes-cache-') });

  const { html } = await renderer.render(file);
  assert.match(html, /<pre class="mermaid" data-notes-title="Order steps" data-notes-source="---\ntitle: Order steps\n---\nflowchart LR\n  A --> B">flowchart LR\n  A --> B<\/pre>/);
});

test('a trace keeps calls, repeated paths and a short Markdown explanation in reading order', async (t) => {
  const root = temporaryDirectory(t, 'notes-root-');
  const file = path.join(root, 'trace.md');
  fs.writeFileSync(file, `# A request

Before.

\`\`\`ruby trace
# app/request.rb
class Request
  ...
  def send
    fetch
\`\`\`

The **client** retries \`fetch\` [once](https://example.org/retries).

\`\`\`js trace
# [lib/client.js](https://example.org/client.js#L5)
fetch(request)
\`\`\`

\`\`\`ruby trace
# app/request.rb
receive
\`\`\`

After.

## Another request

\`\`\`ruby trace
# app/request.rb
again
\`\`\`
`);
  const renderer = await createNoteRenderer({ root, cacheRoot: temporaryDirectory(t, 'notes-cache-') });
  const { html, headings } = await renderer.render(file);
  assert.deepEqual(headings.map(({ slug }) => slug), ['another-request']);
  assert.equal(html.match(/class="notes-trace"/g).length, 2);
  const ids = ['trace-1.1', 'trace-1.2', 'trace-1.3', 'trace-2.1'];
  assert.deepEqual([...html.matchAll(/href="#(trace-[^"]+)"/g)].map((match) => match[1]), [
    'trace-1.1', 'trace-1.3', 'trace-1.2', 'trace-2.1',
  ]);
  assert.match(html, /<span>request.rb<\/span><small>#1<\/small>/);
  assert.match(html, /<span>request.rb<\/span><small>#3<\/small>/);
  assert.match(html, /href="#trace-2.1" title="app\/request.rb"/);
  assert.deepEqual([...html.matchAll(/<summary id="([^"]+)"/g)].map((match) => match[1]), ids);
  assert.match(html, /<p>Before\.<\/p>\s*<div class="notes-trace">/);
  assert.match(html, /<\/div>\s*<p>After\.<\/p>/);
  assert.match(html, /<p>The <strong>client<\/strong> retries <code[^>]*>fetch<\/code> <a href="https:\/\/example.org\/retries">once<\/a>\.<\/p>/);
  assert.match(html, /href="https:\/\/example.org\/client.js#L5"/);
  assert.equal(html.match(/class="trace-source"/g).length, 1);
  assert.equal(html.match(/class="notes-code-copy"/g).length, 4);
  assert.doesNotMatch(html, /# app\/request.rb/);
});

test('a trace shares folders, joins single-child paths and leaves top-level files at the root', async (t) => {
  const root = temporaryDirectory(t, 'notes-root-');
  const file = path.join(root, 'trace.md');
  const paths = ['app/services/orders/create.rb', 'app/models/order.rb', 'app/services/orders/update.rb', 'main.rb'];
  fs.writeFileSync(file, paths.map((name) => `\`\`\`ruby trace\n# ${name}\ncall\n\`\`\``).join('\n\n'));
  const renderer = await createNoteRenderer({ root, cacheRoot: temporaryDirectory(t, 'notes-cache-') });
  const { html } = await renderer.render(file);
  const tree = html.match(/<nav [^>]*>(.*?)<\/nav>/s)[1];
  assert.deepEqual([...tree.matchAll(/<summary title="([^"]+)"/g)].map((match) => match[1]), [
    'app', 'app/services/orders', 'app/models',
  ]);
  assert.deepEqual([...tree.matchAll(/<span>([^<]+)<\/span>/g)].map((match) => match[1]), [
    'app', 'services/orders', 'create.rb', 'update.rb', 'models', 'order.rb', 'main.rb',
  ]);
  assert.match(tree, /<\/details><\/li><li><a href="#trace-1.4" title="main.rb"/);
});

test('only a marked fence with a path and code becomes a trace, and the path is plain text', async (t) => {
  const root = temporaryDirectory(t, 'notes-root-');
  const file = path.join(root, 'trace.md');
  fs.writeFileSync(file, `\`\`\`ruby
# [ordinary.rb](https://example.org/ordinary)
call
\`\`\`

\`\`\`ruby trace
no_header
\`\`\`

\`\`\`ruby trace
# empty.rb
\`\`\`

\`\`\`text trace
# <img src=x>.txt
<script>call()</script>
\`\`\`

\`\`\`ruby trace
# [example.rb](javascript:alert(1))
call
\`\`\`
`.replaceAll('\n', '\r\n'));
  const renderer = await createNoteRenderer({ root, cacheRoot: temporaryDirectory(t, 'notes-cache-') });
  const { html } = await renderer.render(file);
  assert.equal(html.match(/<details open>/g).length, 2);
  assert.equal(html.match(/class="notes-code"/g).length, 5);
  assert.match(html, /# \[ordinary.rb\]/);
  assert.match(html, /# empty.rb/);
  assert.match(html, /<span>&#x3C;img src=x>.txt/);
  assert.doesNotMatch(html, /<script>|<span><img |class="trace-source"|href="javascript:/);
});

test('reuses the cached render until the note changes', async (t) => {
  const root = temporaryDirectory(t, 'notes-root-');
  const cacheRoot = temporaryDirectory(t, 'notes-cache-');
  const file = path.join(root, 'note.md');
  fs.writeFileSync(file, '---\ntitle: Cached\n---\n\nFirst version.\n');
  const renderer = await createNoteRenderer({ root, cacheRoot });

  await renderer.render(file);
  const cacheFile = path.join(cacheRoot, 'note.md.json');
  const cached = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
  fs.writeFileSync(cacheFile, JSON.stringify({ ...cached, html: '<p>From cache.</p>' }));
  assert.equal((await renderer.render(file)).html, '<p>From cache.</p>');

  fs.writeFileSync(file, '---\ntitle: Cached\n---\n\nSecond version.\n');
  assert.match((await renderer.render(file)).html, /Second version\./);
});

test('a line break inside a paragraph is followed by a gap, and a break in a table cell is not', async (t) => {
  const root = temporaryDirectory(t, 'notes-root-');
  const cacheRoot = temporaryDirectory(t, 'notes-cache-');
  const file = path.join(root, 'note.md');
  fs.writeFileSync(file, '---\ntitle: Breaks\n---\n\nFirst thought.\nSecond thought.\n\n| A |\n| --- |\n| one<br>two |\n');
  const renderer = await createNoteRenderer({ root, cacheRoot });

  const { html } = await renderer.render(file);
  assert.match(html, /First thought\.<br><span class="notes-break"><\/span>\s*Second thought\./);
  assert.match(html, /one<br>two/);
});
