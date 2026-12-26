import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import test, { after, before } from 'node:test';
import { promisify } from 'node:util';

import { chromium } from 'playwright-core';

const packageRoot = path.resolve(import.meta.dirname, '../..');
const fixtureRoot = path.join(packageRoot, 'tests', 'fixture');
const runFile = promisify(execFile);
const testPort = await findFreePort();
const baseUrl = `http://127.0.0.1:${testPort}`;
let browser;
let preview;

function findFreePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      const port = typeof address === 'object' && address ? address.port : undefined;
      probe.close((error) => error ? reject(error) : resolve(port));
    });
  });
}

function browserExecutable() {
  const configured = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  if (configured) return configured;

  const expected = chromium.executablePath();
  if (fs.existsSync(expected)) return expected;

  const browsersRoot = path.resolve(expected, '../../..');
  if (!fs.existsSync(browsersRoot)) return undefined;
  const revisions = fs.readdirSync(browsersRoot)
    .filter((name) => name.startsWith('chromium-'))
    .sort()
    .reverse();
  for (const revision of revisions) {
    const executable = path.join(browsersRoot, revision, 'chrome-linux64', 'chrome');
    if (fs.existsSync(executable)) return executable;
  }
  return undefined;
}

async function waitForPreview() {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      const response = await fetch(baseUrl);
      if (response.ok) return;
    } catch {
      // The preview process is still starting.
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('The preview did not become ready on localhost');
}

before(async () => {
  const env = { ...process.env, NOTES_PORT: String(testPort) };
  await runFile(process.execPath, [path.join(packageRoot, 'bin', 'notes.mjs'), 'build', '--strict'], { cwd: fixtureRoot, env });
  preview = spawn(process.execPath, [path.join(packageRoot, 'scripts', 'preview.mjs')], { cwd: fixtureRoot, env, stdio: 'pipe' });
  await waitForPreview();
  browser = await chromium.launch({ headless: true, executablePath: browserExecutable() });
});

after(async () => {
  await browser?.close();
  preview?.kill('SIGTERM');
});

test('representative Markdown renders without remote assets', async () => {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const requestedOrigins = new Set();
  const browserErrors = [];
  page.on('request', (request) => requestedOrigins.add(new URL(request.url()).origin));
  page.on('console', (message) => {
    if (message.type() === 'error') browserErrors.push(message.text());
  });
  page.on('pageerror', (error) => browserErrors.push(error.message));

  await page.goto(`${baseUrl}/models-overview/`);
  await page.waitForFunction(() => document.querySelectorAll('pre.mermaid svg').length === 3);
  assert.equal(await page.locator('pre.mermaid svg').count(), 3);
  assert.ok(await page.locator('table').count() > 0);
  assert.equal(await page.locator('.pagination-links').count(), 0);

  await page.goto(`${baseUrl}/payments/state-machines/`);
  await page.waitForFunction(() => document.querySelectorAll('pre.mermaid svg').length === 3, undefined, { timeout: 10000 })
    .catch(() => assert.fail(`State diagrams did not render: ${browserErrors.join(' | ')}`));
  assert.equal(await page.locator('pre.mermaid svg').count(), 3);

  await page.goto(`${baseUrl}/guide/payments/`);
  assert.equal(await page.locator('h1').first().textContent(), 'Как устроены платежи');
  assert.ok(await page.locator('.notes-code').count() > 0);

  await page.goto(`${baseUrl}/payments/review/`);
  await page.locator('starlight-theme-select select').first().selectOption('light');
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'light');
  const tokenColors = await page.locator('.notes-code').first().locator('code span').evaluateAll((tokens) => [
    ...new Set(tokens.map((token) => getComputedStyle(token).color)),
  ]);
  assert.ok(tokenColors.length >= 3);

  await page.goto(`${baseUrl}/topups/notes/`);
  assert.ok(await page.locator('.starlight-aside').count() > 0);
  assert.equal(await page.locator('.sl-markdown-content img').count(), 2);
  assert.ok(await page.locator('.sl-markdown-content img').first().evaluate((image) => image.complete && image.naturalWidth > 0));
  assert.deepEqual([...requestedOrigins], [baseUrl]);
  await page.close();
});

async function dragEntity(page, entity, dx, dy, whileDragging) {
  await entity.scrollIntoViewIfNeeded();
  const box = await entity.boundingBox();
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + dx, y + dy, { steps: 8 });
  if (whileDragging) await whileDragging();
  await page.mouse.up();
  const moved = await entity.boundingBox();
  assert.ok(Math.abs(moved.x - box.x - dx) < 2 && Math.abs(moved.y - box.y - dy) < 2, JSON.stringify({ box, dx, dy, moved }));
}

async function checkVisibleLabels(page) {
  const collisions = await page.locator('pre[data-notes-er]').evaluate((diagram) => {
    const boxes = [...diagram.querySelectorAll('.joint-element')].map((box) => box.getBoundingClientRect());
    return [...diagram.querySelectorAll('.joint-link text')].filter((label) => {
      const rect = label.getBoundingClientRect();
      const overlaps = boxes.some((box) => rect.right > box.left && rect.left < box.right && rect.bottom > box.top && rect.top < box.bottom);
      boxes.push(rect);
      return overlaps;
    }).map((label) => label.textContent);
  });
  assert.deepEqual(collisions, []);
}

test('dragging a banking entity keeps both Bridge relationships, remembers the layout and leaves the source intact', async () => {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, colorScheme: 'dark' });
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', { value: { writeText(text) { window.copied = text; } } });
  });
  await page.goto(`${baseUrl}/guide/banking-profiles/`);
  const diagram = page.locator('pre[data-notes-er]');
  const user = diagram.locator('[data-entity="USER"]');
  const banking = diagram.locator('[data-entity="BANKING_PROFILE"]');
  const links = diagram.locator('.joint-link');
  const paths = () => links.locator('[joint-selector="line"]').evaluateAll((lines) => lines.map((line) => line.getAttribute('d')));
  await user.waitFor();
  assert.equal(await diagram.locator('.joint-element').count(), 7);
  assert.equal(await diagram.locator('rect[stroke="#d97706"][stroke-width="3"]').count(), 5);
  assert.equal(await links.count(), 10);
  assert.equal(await diagram.locator('.joint-link [marker-start][marker-end]').count(), 10);
  assert.match(await user.textContent(), /person who signs in/);
  assert.match(await banking.textContent(), /unique with provider/);
  assert.match(await diagram.locator('[data-entity="BRIDGE_PROFILE"]').textContent(), /banking_profile_id/);
  const initial = await paths();
  const start = await user.getAttribute('transform');
  const stationary = await banking.getAttribute('transform');
  await dragEntity(page, user, 100, -45);
  const moved = await user.getAttribute('transform');
  assert.notEqual(moved, start);
  assert.equal(await banking.getAttribute('transform'), stationary);
  const changed = await paths();
  assert.equal(changed.filter((path, i) => path !== initial[i]).length, 4);
  // The personal profile and the profiles through the banking membership have distinct paths and ends.
  const parallel = links.filter({ hasText: /personal profile|bridge_profiles/ });
  const ends = await parallel.locator('[joint-selector="line"]').evaluateAll((lines) =>
    lines.map((line) => [line.getAttribute('d'), line.getAttribute('marker-end')]));
  assert.equal(ends.length, 2);
  assert.notEqual(ends[0][0], ends[1][0]);
  assert.notEqual(ends[0][1], ends[1][1]);
  await checkVisibleLabels(page);

  const dark = await user.locator('rect').evaluate((rect) => getComputedStyle(rect).fill);
  await page.locator('starlight-theme-select select').first().selectOption('light');
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'light');
  assert.notEqual(await user.locator('rect').evaluate((rect) => getComputedStyle(rect).fill), dark);
  assert.equal(await user.getAttribute('transform'), moved);
  await page.locator('.mermaid-fold').click();
  await page.reload();
  await page.locator('.mermaid-fold[aria-expanded="false"]').click();
  await user.waitFor();
  assert.equal(await user.getAttribute('transform'), moved);
  assert.deepEqual(await paths(), changed);
  await page.getByRole('button', { name: 'Copy the source of the diagram' }).click();
  const note = fs.readFileSync(path.join(fixtureRoot, 'docs/guide/banking-profiles.md'), 'utf8');
  assert.equal(await page.evaluate(() => window.copied), note.slice(note.indexOf('```mermaid')).trim());
  await page.getByRole('button', { name: 'Reset layout' }).click();
  assert.equal(await user.getAttribute('transform'), start);
  assert.deepEqual(await paths(), initial);
  await page.reload();
  await user.waitFor();
  assert.equal(await user.getAttribute('transform'), start);
  assert.deepEqual(errors, []);
  await page.close();
});

test('in full screen the whole ER diagram fits and a zoomed entity moves separately from the background', async () => {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await page.goto(`${baseUrl}/guide/banking-profiles/`);
  const pane = page.locator('.mermaid-pane');
  const entity = page.locator('[data-entity="BANKING_PROFILE"]');
  await page.getByRole('button', { name: 'Toggle full screen' }).click();
  await page.waitForFunction(() => document.fullscreenElement && !document.fullscreenElement.hasAttribute('data-wide'));
  await pane.evaluate((element) => Promise.all(element.getAnimations().map((animation) => animation.finished)));
  const clipped = await page.locator('.joint-element').evaluateAll((boxes) => boxes.filter((box) => {
    const rect = box.getBoundingClientRect();
    return rect.top < 0 || rect.bottom > innerHeight || rect.left < 0 || rect.right > innerWidth;
  }).map((box) => [box.dataset.entity, box.getBoundingClientRect()]));
  assert.deepEqual(clipped, []);
  await page.getByRole('button', { name: 'Zoom in' }).click();
  await pane.evaluate((element) => Promise.all(element.getAnimations().map((animation) => animation.finished)));
  const zoomed = await pane.evaluate((element) => element.style.transform);
  await dragEntity(page, entity, -35, 20);
  assert.equal(await pane.evaluate((element) => element.style.transform), zoomed);
  const moved = await entity.getAttribute('transform');
  await page.mouse.move(50, 120);
  await page.mouse.down();
  await page.mouse.move(130, 170, { steps: 5 });
  await page.mouse.up();
  assert.notEqual(await pane.evaluate((element) => element.style.transform), zoomed);
  assert.equal(await entity.getAttribute('transform'), moved);
  await page.getByRole('button', { name: 'Reset pan and zoom' }).click();
  assert.equal(await entity.getAttribute('transform'), moved);
  await entity.press('ArrowRight');
  assert.notEqual(await entity.getAttribute('transform'), moved);
  await page.close();
});

test('dragging past all four edges of a zoomed-out ER diagram grows the pane without moving the other tables', async () => {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1080 }, colorScheme: 'light' });
  await page.goto(`${baseUrl}/guide/provider-requests/`);
  const block = page.locator('.mermaid-block').first();
  const pane = block.locator('.mermaid-pane');
  const user = block.locator('[data-entity="User"]');
  const provider = block.locator('[data-entity="ProviderRequest"]');
  const support = block.locator('[data-entity="SupportRequest"]');
  const snapshot = () => block.locator('pre svg').evaluate((svg) => ({
    page: svg.getAttribute('viewBox'),
    positions: [...svg.querySelectorAll('.joint-element, .label')].map((el) => el.getAttribute('transform')),
    paths: [...svg.querySelectorAll('[joint-selector="line"]')].map((el) => el.getAttribute('d')),
  }));
  const initial = await snapshot();
  await block.getByRole('button', { name: 'Toggle full screen' }).click();
  await page.waitForFunction(() => document.fullscreenElement);
  await block.getByRole('button', { name: 'Fit width' }).click();
  for (let i = 0; i < 3; i++) await block.getByRole('button', { name: 'Zoom out' }).click();
  await pane.evaluate((el) => Promise.all(el.getAnimations().map((animation) => animation.finished)));
  const before = await pane.boundingBox();
  const fixed = await provider.boundingBox();
  const checkDrawing = async () => {
    const rect = await provider.boundingBox();
    assert.ok(Math.abs(rect.x - fixed.x) < 1 && Math.abs(rect.y - fixed.y) < 1 && Math.abs(rect.width - fixed.width) < 1);
    const clipped = await block.locator('pre svg').evaluate((svg) => {
      const frame = svg.getBoundingClientRect();
      return [...svg.querySelectorAll('.joint-element, .joint-link')].filter((el) => {
        const box = el.getBoundingClientRect();
        return box.left < frame.left || box.right > frame.right || box.top < frame.top || box.bottom > frame.bottom;
      }).map((el) => el.textContent);
    });
    assert.deepEqual(clipped, []);
  };
  await dragEntity(page, user, -280, -135, checkDrawing);
  const left = await pane.boundingBox();
  assert.ok(left.x < before.x && left.y < before.y);
  await dragEntity(page, support, 247, 156, checkDrawing);
  const both = await pane.boundingBox();
  assert.ok(both.width > left.width && both.height > left.height);
  await checkDrawing();
  await checkVisibleLabels(block);
  const expanded = await snapshot();
  // The reader can make room for another move even after reaching the previous zoom limit.
  await block.getByRole('button', { name: 'Zoom out' }).click();
  await pane.evaluate((el) => Promise.all(el.getAnimations().map((animation) => animation.finished)));
  const smaller = await pane.boundingBox();
  assert.ok(smaller.width < both.width);
  const ratio = smaller.width / both.width;
  const center = page.viewportSize().width / 2;
  assert.ok(Math.abs(smaller.x - center - (both.x - center) * ratio) < 1);
  await block.getByRole('button', { name: 'Reset pan and zoom' }).click();
  assert.deepEqual(await snapshot(), expanded);
  await page.reload();
  assert.deepEqual(await snapshot(), expanded);
  await block.getByRole('button', { name: 'Reset layout' }).click();
  assert.deepEqual(await snapshot(), initial);
  await page.close();
});

test('an ER table stays visible past the frame and the note fits the new layout after a drop or an arrow key', async () => {
  const page = await browser.newPage({ viewport: { width: 1660, height: 1200 }, colorScheme: 'dark' });
  await page.goto(`${baseUrl}/guide/provider-requests/`);
  const block = page.locator('.mermaid-block').first();
  const table = block.locator('[data-entity="SupportRequest"]');
  await table.waitFor();
  const frame = await block.boundingBox();
  await table.hover();
  await page.mouse.down();
  const x = frame.x + frame.width + 100;
  const y = frame.y + frame.height + 50;
  await page.mouse.move(x, y, { steps: 8 });
  assert.ok(await table.evaluate((el, { x, y }) => el.contains(document.elementFromPoint(x, y)), { x, y }));
  await page.mouse.up();
  const expanded = await block.boundingBox();
  assert.ok(expanded.width > frame.width && expanded.height > frame.height);
  await table.press('Shift+ArrowRight');
  await table.press('Shift+ArrowDown');
  const further = await block.boundingBox();
  assert.equal(further.width, expanded.width + 32);
  assert.equal(further.height, expanded.height + 32);
  await table.press('Shift+ArrowLeft');
  await table.press('Shift+ArrowUp');
  assert.deepEqual(await block.boundingBox(), expanded);
  await page.setViewportSize({ width: 360, height: 740 });
  assert.ok(await block.evaluate((el) => {
    const frame = el.querySelector('.mermaid-viewport').getBoundingClientRect();
    const picture = el.querySelector('pre svg').getBoundingClientRect();
    return picture.left >= frame.left - 1 && picture.right <= frame.right + 1 &&
      document.documentElement.scrollWidth <= innerWidth;
  }));
  await page.close();
});

// The fixture has the same layout coordinates at every screen size.
async function moveTable(page, name, x, y, whileDragging) {
  const entity = page.locator(`[data-entity="${name}"]`);
  const { dx, dy } = await entity.evaluate((element, { x, y }) => {
    const target = new DOMPoint(x, y).matrixTransform(element.ownerSVGElement.getScreenCTM());
    const rect = element.querySelector('rect').getBoundingClientRect();
    return { dx: target.x - rect.x, dy: target.y - rect.y };
  }, { x, y });
  await dragEntity(page, entity, dx, dy, whileDragging);
}

async function checkStraightLink(page, label, from, to, side) {
  const link = page.locator('.joint-link').filter({ hasText: label });
  const geometry = await link.evaluate((element, { from, to, side }) => {
    const line = element.querySelector('[joint-selector="line"]');
    const matrix = line.getScreenCTM();
    const length = line.getTotalLength();
    const start = line.getPointAtLength(0).matrixTransform(matrix);
    const end = line.getPointAtLength(length).matrixTransform(matrix);
    const rect = (id) => document.querySelector(`[data-entity="${id}"] rect`).getBoundingClientRect();
    const opposite = { top: 'bottom', bottom: 'top', left: 'right', right: 'left' }[side];
    const axis = ['top', 'bottom'].includes(side) ? 'y' : 'x';
    const a = rect(from)[side];
    const b = rect(to)[opposite];
    return { start: start[axis], end: end[axis], a, b, length: length * matrix.a };
  }, { from, to, side });
  const { start, end, a, b, length } = geometry;
  assert.ok(Math.abs(start - a) < 1 && Math.abs(end - b) < 1, JSON.stringify(geometry));
  assert.ok(Math.abs(length - Math.abs(a - b)) < 1, JSON.stringify(geometry));
}

test('moving the relationship between User and Business gives it two straight side connections', async () => {
  const page = await browser.newPage({ viewport: { width: 2020, height: 1870 } });
  await page.goto(`${baseUrl}/guide/banking-profiles/`);
  const paths = page.locator('.joint-link [joint-selector="line"]');
  await paths.first().waitFor();
  const initial = await paths.evaluateAll((lines) => lines.map((line) => line.getAttribute('d')));
  // The two narrow gaps are shorter than their labels and the tables differ in height.
  const checkSides = async () => {
    await checkStraightLink(page, 'creator = true', 'USER', 'BUSINESS_RELATIONSHIP', 'right');
    await checkStraightLink(page, /^business_id$/, 'BUSINESS', 'BUSINESS_RELATIONSHIP', 'left');
    await checkVisibleLabels(page);
  };
  await moveTable(page, 'BUSINESS', 656, 244);
  await moveTable(page, 'BUSINESS_RELATIONSHIP', 372, 260, checkSides);
  await checkSides();
  await page.reload();
  await checkSides();
  await page.getByRole('button', { name: 'Reset layout' }).click();
  assert.deepEqual(await paths.evaluateAll((lines) => lines.map((line) => line.getAttribute('d'))), initial);
  await page.close();
});

test('moving Country below Business flips both ends and keeps the crow’s foot on Business', async () => {
  const page = await browser.newPage({ viewport: { width: 2020, height: 1870 } });
  await page.goto(`${baseUrl}/guide/banking-profiles/`);
  const label = 'country_alpha2';
  const line = page.locator('.joint-link').filter({ hasText: label }).locator('[joint-selector="line"]');
  const markers = () => line.evaluate((path) => [path.getAttribute('marker-start'), path.getAttribute('marker-end')]);
  const original = await markers();
  await checkStraightLink(page, label, 'COUNTRY', 'BUSINESS', 'bottom');
  await moveTable(page, 'COUNTRY', 635, 390);
  await checkStraightLink(page, label, 'COUNTRY', 'BUSINESS', 'top');
  await checkVisibleLabels(page);
  assert.deepEqual(await markers(), original);
  await moveTable(page, 'COUNTRY', 675, 70);
  await checkStraightLink(page, label, 'COUNTRY', 'BUSINESS', 'bottom');
  await page.close();
});

async function checkBranches(block) {
  const crossings = await block.locator('.joint-link').evaluateAll((links) => {
    const lines = links.map((link) => link.querySelector('[joint-selector="line"]'));
    return lines.flatMap((line, i) => {
      const length = line.getTotalLength();
      const others = lines.slice(i + 1);
      for (let at = 0; at < length; at++) {
        const point = line.getPointAtLength(at);
        const other = others.find((path) => path.isPointInStroke(point));
        if (other) return [[links[i].textContent, other.closest('.joint-link').textContent]];
      }
      return [];
    });
  });
  assert.deepEqual(crossings, []);
  await checkVisibleLabels(block);
}

test('moving ProviderRequest keeps its branches apart and moving it back restores the lines and labels', async () => {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  await page.goto(`${baseUrl}/guide/provider-requests/`);
  const block = page.locator('.mermaid-block').first();
  const table = block.locator('[data-entity="ProviderRequest"]');
  const links = block.locator('.joint-link');
  const snapshot = () => links.evaluateAll((links) => links.map((link) => [
    link.querySelector('[joint-selector="line"]').getAttribute('d'),
    link.querySelector('.label').getAttribute('transform'),
  ]));
  await table.waitFor();
  const initial = await snapshot();
  await dragEntity(page, table, 4, 16, () => checkBranches(block));
  await checkBranches(block);
  const moved = await snapshot();
  await page.reload();
  await table.waitFor();
  assert.deepEqual(await snapshot(), moved);

  // The older router could save the bend to SupportRequest below the one to Answer.
  await links.filter({ hasText: 'is collected in' }).evaluate((link) => {
    const key = Object.keys(localStorage).find((key) => key.startsWith('notes:er:'));
    const layout = JSON.parse(localStorage.getItem(key));
    layout.routingVersion = 2;
    const { points } = layout.routes[link.getAttribute('model-id')];
    for (const point of points.slice(1, -1)) point.y += 20;
    localStorage.setItem(key, JSON.stringify(layout));
  });
  await page.reload();
  await table.waitFor();
  assert.deepEqual(await snapshot(), moved);
  await dragEntity(page, table, -4, -16, () => checkBranches(block));
  assert.deepEqual(await snapshot(), initial);

  // A single large step can otherwise switch one branch to the side of the table.
  await table.press('Shift+ArrowDown');
  await checkBranches(block);
  await table.press('Shift+ArrowDown');
  await checkBranches(block);
  await table.press('Shift+ArrowUp');
  await table.press('Shift+ArrowUp');
  assert.deepEqual(await snapshot(), initial);

  // Take the box far enough sideways to switch sides, then come back.
  await dragEntity(page, table, 160, 0);
  await dragEntity(page, table, -156, 16);
  assert.deepEqual(await snapshot(), moved);
  await dragEntity(page, table, -4, -16);
  assert.deepEqual(await snapshot(), initial);

  const support = block.locator('[data-entity="SupportRequest"]');
  await support.press('ArrowRight');
  await checkBranches(block);
  await support.press('ArrowLeft');
  assert.deepEqual(await snapshot(), initial);
  await page.close();
});

test('the connections on a short side stay in order when a table moves out of line', async () => {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  await page.goto(`${baseUrl}/guide/provider-requests/`);
  const block = page.locator('.mermaid-block').nth(1);
  const table = block.locator('[data-entity="ProviderRequest"]');
  const starts = () => table.evaluate((element) => {
    const box = element.querySelector('rect').getBoundingClientRect();
    const lines = element.ownerSVGElement.querySelectorAll('.joint-link [joint-selector="line"]');
    return [...lines].map((line) => {
      const p = line.getPointAtLength(0).matrixTransform(line.getScreenCTM());
      return [Math.round(p.x - box.right), Math.round(p.y - box.top)];
    });
  });
  const initial = await starts();
  assert.equal(initial.length, 3);
  await table.press('ArrowRight');
  assert.deepEqual(await starts(), initial);
  await checkBranches(block);
  await table.press('ArrowUp');
  assert.deepEqual(await starts(), initial);
  await checkBranches(block);
  await page.close();
});

test('nudging any banking table keeps unrelated lines still and nearby bends and labels close', async () => {
  const page = await browser.newPage({ viewport: { width: 2020, height: 1870 } });
  await page.goto(`${baseUrl}/guide/banking-profiles/`);
  // Previously, moving a table again rerouted every relationship on this rearranged diagram.
  const layout = {
    USER: [39, 220], BUSINESS: [770, 281], COUNTRY: [792, 104], BANKING_PROFILE: [635, 635],
    BRIDGE_PROFILE: [350, 1000], BRIDGE_CUSTOMER: [840, 1130], BUSINESS_RELATIONSHIP: [418, 40],
  };
  for (const [id, [x, y]] of Object.entries(layout)) await moveTable(page, id, x, y);
  const snapshot = () => page.locator('.joint-link').evaluateAll((links) => links.map((link) => {
    const path = link.querySelector('[joint-selector="line"]');
    const matrix = path.getScreenCTM();
    const label = link.querySelector('text').getBoundingClientRect();
    const points = [0, 0.25, 0.5, 0.75, 1].map((t) => {
      const { x, y } = path.getPointAtLength(path.getTotalLength() * t).matrixTransform(matrix);
      return [x, y];
    });
    return { name: link.textContent, points, label: [label.x, label.y] };
  }));
  let before = await snapshot();
  const distance = ([x, y], [a, b]) => Math.hypot(x - a, y - b);
  for (const id of Object.keys(layout).reverse()) {
    const table = page.locator(`[data-entity="${id}"]`);
    const rect = await table.boundingBox();
    const touches = ([x, y]) => x >= rect.x - 1 && x <= rect.x + rect.width + 1 &&
      y >= rect.y - 1 && y <= rect.y + rect.height + 1;
    const attached = before.map(({ points }) => touches(points[0]) || touches(points.at(-1)));
    const x = rect.x + rect.width / 2;
    const y = rect.y + rect.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    for (const dx of [-1, -2, -3, -2, -1, 0, 1, 2, 3]) {
      await page.mouse.move(x + dx, y - 1);
      const after = await snapshot();
      for (const [i, { name, points, label }] of after.entries()) {
        const delta = Math.max(distance(label, before[i].label),
          ...points.map((p, j) => distance(p, before[i].points[j])));
        assert.ok(delta <= (attached[i] ? 3 : 0), `${name} jumped by ${delta} when ${id} moved one pixel`);
      }
      before = after;
    }
    await page.mouse.up();
    assert.ok(Math.abs((await table.boundingBox()).x - rect.x - 3) < 1);
    assert.deepEqual(await snapshot(), before);
  }
  await page.reload();
  await page.locator('[data-entity="BUSINESS_RELATIONSHIP"]').waitFor();
  assert.deepEqual(await snapshot(), before);
  await page.close();
});

test('the two User relationships keep separate ends and labels as the gap to BridgeProfile narrows', async () => {
  const page = await browser.newPage({ viewport: { width: 2020, height: 1870 } });
  await page.goto(`${baseUrl}/guide/banking-profiles/`);
  await moveTable(page, 'USER', 860, 810);
  const parallel = page.locator('.joint-link').filter({ hasText: /personal profile|bridge_profiles/ });
  const points = await parallel.locator('[joint-selector="line"]').evaluateAll((lines) => lines.map((line) =>
    [0, line.getTotalLength()].map((offset) => {
      const { x, y } = line.getPointAtLength(offset);
      return { x, y };
    })));
  assert.equal(points.length, 2);
  for (const i of [0, 1]) {
    const [a, b] = points.map((ends) => ends[i]);
    assert.ok(Math.hypot(a.x - b.x, a.y - b.y) > 15, JSON.stringify(points));
  }
  await checkVisibleLabels(page);
  await moveTable(page, 'USER', 140, 816);
  await checkStraightLink(page, 'personal profile', 'USER', 'BRIDGE_PROFILE', 'bottom');
  await checkStraightLink(page, 'bridge_profiles', 'USER', 'BRIDGE_PROFILE', 'bottom');
  await checkVisibleLabels(page);
  await page.close();
});

test('connections leave room at the corners and between markers on a rearranged banking diagram', async () => {
  const page = await browser.newPage({ viewport: { width: 2020, height: 1870 } });
  await page.goto(`${baseUrl}/guide/banking-profiles/`);
  const layout = {
    BUSINESS: [920, 44], COUNTRY: [940, 371], USER: [34, 31], BRIDGE_CUSTOMER: [8, 868],
    BRIDGE_PROFILE: [8, 444], BANKING_PROFILE: [487, 462], BUSINESS_RELATIONSHIP: [363, 20],
  };
  for (const [id, [x, y]] of Object.entries(layout)) await moveTable(page, id, x, y);

  const checkSpacing = async () => {
    await checkStraightLink(page, 'personal profile', 'USER', 'BRIDGE_PROFILE', 'bottom');
    await checkStraightLink(page, 'bridge_profiles', 'USER', 'BRIDGE_PROFILE', 'bottom');
    await checkVisibleLabels(page);
    const gaps = await page.locator('pre[data-notes-er]').evaluate((diagram) => {
      const corners = [...diagram.querySelectorAll('.joint-element rect')].flatMap((box) => {
        const { left, top, right, bottom } = box.getBoundingClientRect();
        return [{ x: left, y: top }, { x: right, y: top }, { x: left, y: bottom }, { x: right, y: bottom }];
      });
      const ends = [...diagram.querySelectorAll('.joint-link [joint-selector="line"]')].flatMap((path) =>
        [0, path.getTotalLength()].map((at) => path.getPointAtLength(at).matrixTransform(path.getScreenCTM())));
      const scale = diagram.querySelector('svg').getScreenCTM().a;
      const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y) / scale;
      return {
        corner: Math.min(...ends.flatMap((p) => corners.map((q) => distance(p, q)))),
        other: Math.min(...ends.flatMap((p, i) => ends.slice(i + 1).map((q) => distance(p, q)))),
      };
    });
    assert.ok(gaps.corner >= 24 && gaps.other >= 40, JSON.stringify(gaps));
  };
  await checkSpacing();

  const banking = page.locator('[data-entity="BANKING_PROFILE"]');
  const label = page.locator('.joint-link').filter({ hasText: 'banking_profile_id' }).locator('text');
  const start = await label.boundingBox();
  const bridge = await page.locator('[data-entity="BRIDGE_PROFILE"]').boundingBox();
  assert.ok(start.x > bridge.x + bridge.width && start.x + start.width < (await banking.boundingBox()).x);
  await dragEntity(page, banking, 3, -1);
  const moved = await label.boundingBox();
  assert.ok(Math.hypot(moved.x - start.x, moved.y - start.y) < 4);

  // Pages saved with the old router can have two straight lines only 16 units apart.
  const boxes = () => page.locator('.joint-element').evaluateAll((els) => els.map((el) => el.getAttribute('transform')));
  const before = await boxes();
  await page.locator('.joint-link').filter({ hasText: /personal profile|bridge_profiles/ }).evaluateAll((links) => {
    const key = Object.keys(localStorage).find((key) => key.startsWith('notes:er:'));
    const { positions, routes } = JSON.parse(localStorage.getItem(key));
    for (const [index, link] of links.entries()) {
      for (const point of routes[link.getAttribute('model-id')].points) point.x = 165 - 16 * index;
    }
    localStorage.setItem(key, JSON.stringify({ positions, routes }));
  });
  await page.reload();
  await checkSpacing();
  assert.deepEqual(await boxes(), before);
  await page.close();
});

test('a detour to the far corner stays inside the ER diagram', async () => {
  const page = await browser.newPage({ viewport: { width: 2020, height: 1870 } });
  await page.goto(`${baseUrl}/guide/banking-profiles/`);
  await moveTable(page, 'BRIDGE_CUSTOMER', 16, 12);
  const diagram = page.locator('pre[data-notes-er]');
  const bounds = await diagram.locator('svg').boundingBox();
  const link = diagram.locator('.joint-link').filter({ hasText: 'bridge_profile_id' });
  const line = await link.locator('[joint-selector="line"]').boundingBox();
  assert.ok(line.x >= bounds.x && line.y >= bounds.y);
  assert.ok(line.x + line.width <= bounds.x + bounds.width && line.y + line.height <= bounds.y + bounds.height);
  await page.close();
});

test('dropping an entity on another relationship reroutes the line around the box', async () => {
  const page = await browser.newPage({ viewport: { width: 1640, height: 1660 } });
  await page.goto(`${baseUrl}/guide/banking-profiles/`);
  const country = page.locator('[data-entity="COUNTRY"]');
  const relation = page.locator('.joint-link').filter({ hasText: 'personal profile' });
  await country.waitFor();
  await country.scrollIntoViewIfNeeded();
  const box = await country.boundingBox();
  const label = await relation.locator('text').boundingBox();
  await dragEntity(page, country, label.x - box.x + label.width / 2 - box.width * 0.65,
    label.y - box.y + (label.height - box.height) / 2);
  // Neither the displaced line nor the one that now doubles back to Business may cut through a table.
  const crossings = await page.locator('.joint-link [joint-selector="line"]').evaluateAll((lines) => {
    const boxes = [...document.querySelectorAll('.joint-element rect')].map((box) => box.getBoundingClientRect());
    return lines.filter((line) => {
      const matrix = line.getScreenCTM();
      const length = line.getTotalLength();
      for (let i = 4; i < length - 4; i += 5) {
        const { x, y } = line.getPointAtLength(i).matrixTransform(matrix);
        if (boxes.some((box) => x > box.left + 1 && x < box.right - 1 && y > box.top + 1 && y < box.bottom - 1)) return true;
      }
      return false;
    }).map((line) => line.closest('.joint-link').textContent);
  });
  assert.deepEqual(crossings, []);
  await page.close();
});

test('an ER diagram still renders with Mermaid when the interactive layout cannot load', async () => {
  const page = await browser.newPage();
  await page.route('**/_astro/elk-worker*.js', (route) => route.abort());
  await page.goto(`${baseUrl}/guide/banking-profiles/`);
  await page.locator('.mermaid-viewport pre.mermaid > svg').waitFor();
  assert.equal(await page.locator('.mermaid-viewport .node').count(), 7);
  assert.equal(await page.getByRole('button', { name: 'Reset layout' }).count(), 0);
  await page.close();
});

test('Fit width fills the diagram frame with smaller margins on narrow screens', async () => {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, colorScheme: 'light' });
  await page.goto(`${baseUrl}/guide/order-lifecycle/`);
  const block = page.locator('.mermaid-block').nth(2);
  const fit = block.getByRole('button', { name: 'Fit width' });
  await fit.waitFor();
  const margins = () => block.evaluate((element) => {
    const frame = element.querySelector('.mermaid-viewport').getBoundingClientRect();
    const picture = element.querySelector('pre.mermaid svg').getBoundingClientRect();
    return [picture.left - frame.left, frame.right - picture.right, picture.top - frame.top, frame.bottom - picture.bottom];
  });
  await fit.click();
  assert.equal(await fit.getAttribute('aria-pressed'), 'true');
  const desktop = await margins();
  assert.ok(desktop.every((gap) => gap > 0 && Math.abs(gap - desktop[0]) < 1));
  assert.ok((await block.locator('.mermaid-viewport').boundingBox()).height > 800 * 0.8);

  await block.getByRole('button', { name: 'Zoom in' }).click();
  assert.equal(await fit.getAttribute('aria-pressed'), 'false');
  await fit.click();
  assert.equal(await fit.getAttribute('aria-pressed'), 'true');

  await page.setViewportSize({ width: 360, height: 740 });
  const mobile = await margins();
  assert.ok(mobile.every((gap) => gap > 0 && gap < desktop[0] && Math.abs(gap - mobile[0]) < 1));
  assert.ok(await block.evaluate((element) => element.scrollWidth <= element.clientWidth));
  await block.locator('.mermaid-fold').click();
  await block.locator('.mermaid-fold').click();
  assert.ok((await margins()).every((gap, index) => Math.abs(gap - mobile[index]) < 1));
  await block.locator('[data-mermaid-action="reset"]').click();
  assert.equal(await fit.getAttribute('aria-pressed'), 'false');
  await page.close();
});

test('theme switching persists and rerenders Mermaid', async () => {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: 'dark' });
  const page = await context.newPage();
  await page.goto(`${baseUrl}/models-overview/`);
  await page.waitForSelector('pre.mermaid svg');
  await page.waitForFunction(() => document.querySelectorAll('.mermaid-viewport').length === 3);
  assert.equal(await page.locator('.mermaid-viewport').count(), 3);
  const block = page.locator('.mermaid-block').first();
  assert.equal(await block.locator('.mermaid-header .mermaid-tools button').count(), 6);
  assert.equal(await block.locator('.mermaid-caption').textContent(), 'Diagram');

  const viewport = block.locator('.mermaid-viewport');
  const controlBoxes = await block.locator('.mermaid-tools button').evaluateAll((buttons) => (
    buttons.map((button) => {
      const box = button.getBoundingClientRect();
      return { height: box.height, top: box.top };
    })
  ));
  assert.equal(new Set(controlBoxes.map(({ height }) => height)).size, 1);
  assert.equal(new Set(controlBoxes.map(({ top }) => top)).size, 1);
  await block.locator('[data-mermaid-action="in"]').click();
  assert.equal(await viewport.evaluate((element) => element.classList.contains('is-zoomed')), true);
  assert.equal(await viewport.evaluate((element) => getComputedStyle(element).userSelect), 'none');
  assert.notEqual(
    await viewport.locator('.mermaid-pane').evaluate((element) => getComputedStyle(element).transitionDuration),
    '0s',
  );
  await block.locator('[data-mermaid-action="reset"]').click();
  assert.equal(await viewport.evaluate((element) => element.classList.contains('is-zoomed')), false);
  await block.evaluate((element) => {
    element.requestFullscreen = async () => { element.dataset.fullscreenRequested = 'true'; };
  });
  await block.locator('[data-mermaid-action="fullscreen"]').click();
  assert.equal(await block.getAttribute('data-fullscreen-requested'), 'true');
  const fullscreenWheelZoomed = await block.evaluate((element) => {
    const area = element.querySelector('.mermaid-viewport');
    Object.defineProperty(document, 'fullscreenElement', { configurable: true, get: () => element });
    area.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: -100 }));
    return area.classList.contains('is-zoomed');
  });
  assert.equal(fullscreenWheelZoomed, true);

  const darkId = await page.locator('pre.mermaid svg').first().getAttribute('id');

  await page.locator('starlight-theme-select select').first().selectOption('light');
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'light');
  await page.waitForFunction((previous) => document.querySelector('pre.mermaid svg')?.id !== previous, darkId);
  assert.equal(await page.evaluate(() => localStorage.getItem('starlight-theme')), 'light');

  await page.reload();
  assert.equal(await page.locator('html').getAttribute('data-theme'), 'light');

  await page.goto(`${baseUrl}/payments/services/`);
  await page.locator('starlight-theme-select select').first().selectOption('dark');
  await page.waitForSelector('pre.mermaid svg');
  await page.waitForSelector('.mermaid-viewport');
  // The switch of the theme draws the diagram again. Wait for a picture that has its colours.
  await page.waitForFunction(() => {
    const shape = document.querySelector('pre.mermaid .node.service :is(rect, polygon, circle, ellipse, path)');
    return shape && /\d/.test(getComputedStyle(shape).fill);
  });
  const nodeContrast = await page.locator('pre.mermaid .node.service').first().evaluate((node) => {
    const shape = node.querySelector('rect, polygon, circle, ellipse, path');
    const label = node.querySelector('.nodeLabel, .label, text');
    const parse = (color) => color.match(/[\d.]+/g).slice(0, 3).map(Number);
    const luminance = (color) => {
      const channels = parse(color).map((channel) => {
        const value = channel / 255;
        return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
      });
      return (0.2126 * channels[0]) + (0.7152 * channels[1]) + (0.0722 * channels[2]);
    };
    const a = luminance(getComputedStyle(shape).fill);
    const b = luminance(getComputedStyle(label).color);
    return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
  });
  assert.ok(nodeContrast >= 4.5);
  await context.close();
});

test('sidebar sorts by recency or title and persists the choice', async () => {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await page.goto(`${baseUrl}/models-overview/`);
  const select = page.locator('#notes-sidebar-sort');
  await select.waitFor();
  assert.equal(await page.locator('#notes-sidebar-filter').count(), 0);
  assert.equal(await select.inputValue(), 'recent-desc');
  assert.equal(await select.locator('option').count(), 4);

  const recentGroupTimes = await page.locator('ul.top-level').evaluate((list) => (
    [...list.children]
      .filter((item) => item.querySelector(':scope > details'))
      .map((item) => Math.max(...[...item.querySelectorAll('a[data-note-updated]')]
        .map((link) => Number(link.dataset.noteUpdated))))
  ));
  assert.deepEqual(recentGroupTimes, [...recentGroupTimes].sort((a, b) => b - a));

  await select.selectOption('title-asc');
  const groupTitles = await page.locator('ul.top-level > li > details > summary .group-label').allTextContents();
  const collator = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });
  assert.deepEqual(groupTitles, [...groupTitles].sort(collator.compare));

  const paymentTitles = await page
    .locator('a[data-note-group="payments"]')
    .allTextContents();
  assert.deepEqual(paymentTitles, [...paymentTitles].sort(collator.compare));
  assert.equal(await page.evaluate(() => localStorage.getItem('notes:sidebarSort')), 'title-asc');

  await page.reload();
  assert.equal(await page.locator('#notes-sidebar-sort').inputValue(), 'title-asc');
  await page.close();
});

test('desktop sidebars resize by dragging and persist their widths', async () => {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  await page.goto(`${baseUrl}/models-overview/`);

  const leftHandle = page.locator('[data-notes-resizer="left"]');
  const rightHandle = page.locator('[data-notes-resizer="right"]');
  await leftHandle.waitFor();
  await rightHandle.waitFor();
  const leftBefore = await page.locator('.sidebar-pane').evaluate((element) => element.getBoundingClientRect().width);
  const leftBox = await leftHandle.boundingBox();
  assert.ok(leftBox);
  await page.mouse.move(leftBox.x + (leftBox.width / 2), leftBox.y + 40);
  await page.mouse.down();
  await page.mouse.move(leftBox.x + (leftBox.width / 2) + 48, leftBox.y + 40);
  await page.mouse.up();
  const leftAfter = await page.locator('.sidebar-pane').evaluate((element) => element.getBoundingClientRect().width);
  assert.ok(leftAfter >= leftBefore + 45);

  const rightBefore = await page.locator('.right-sidebar-container').evaluate((element) => element.getBoundingClientRect().width);
  const rightBox = await rightHandle.boundingBox();
  assert.ok(rightBox);
  await page.mouse.move(rightBox.x + (rightBox.width / 2), rightBox.y + 40);
  await page.mouse.down();
  await page.mouse.move(rightBox.x + (rightBox.width / 2) - 40, rightBox.y + 40);
  await page.mouse.up();
  const rightAfter = await page.locator('.right-sidebar-container').evaluate((element) => element.getBoundingClientRect().width);
  assert.ok(rightAfter >= rightBefore + 37);

  const storedWidths = await page.evaluate(() => ({
    left: Number(localStorage.getItem('notes:leftSidebarWidth')),
    right: Number(localStorage.getItem('notes:rightSidebarWidth')),
  }));
  assert.equal(storedWidths.left, Math.round(leftAfter));
  assert.equal(storedWidths.right, Math.round(rightAfter));

  await page.reload();
  assert.equal(
    Math.round(await page.locator('.sidebar-pane').evaluate((element) => element.getBoundingClientRect().width)),
    storedWidths.left,
  );
  assert.equal(
    Math.round(await page.locator('.right-sidebar-container').evaluate((element) => element.getBoundingClientRect().width)),
    storedWidths.right,
  );
  await context.close();
});

test('desktop sizes every text from the note text and keeps the column readable', async () => {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  await page.goto(`${baseUrl}/proofs/investigation/`);
  await page.locator('[data-notes-resizer="right"]').waitFor();

  const styles = await page.evaluate(() => {
    const size = (selector) => parseFloat(getComputedStyle(document.querySelector(selector)).fontSize);
    const box = (selector) => document.querySelector(selector).getBoundingClientRect();
    const column = box('.sl-markdown-content');
    return {
      body: size('.sl-markdown-content p'),
      title: size('h1'),
      folder: size('#starlight__sidebar .large'),
      note: size('#starlight__sidebar ul ul a'),
      contents: size('starlight-toc a'),
      control: size('header .notes-copy-primary'),
      folderWeight: getComputedStyle(document.querySelector('#starlight__sidebar .large')).fontWeight,
      column: column.width,
      columnCenter: column.left + (column.width / 2),
      tree: box('.sidebar-pane').width,
      contentsLeft: box('.right-sidebar-container').left,
      contentsWidth: box('.right-sidebar-container').width,
      header: box('header').height,
      controlHeights: [...document.querySelectorAll('header .notes-panel-toggle, header site-search button[data-open-modal], header select, header .notes-width, header .notes-copy-control')]
        .map((control) => Math.round(control.getBoundingClientRect().height)),
      treeBorder: getComputedStyle(document.querySelector('.sidebar-pane')).borderInlineEndColor,
      resizer: getComputedStyle(document.querySelector('[data-notes-resizer="left"]'), '::after').backgroundColor,
    };
  });
  assert.equal(styles.title, styles.body * 2);
  assert.equal(styles.folder, styles.body * 0.875);
  assert.equal(styles.note, styles.folder);
  assert.equal(styles.contents, styles.folder);
  assert.equal(styles.control, styles.body * 0.75);
  assert.equal(styles.folderWeight, '600');
  // The column is set by the length of the line, and the two panels together stay narrower.
  assert.equal(styles.column, styles.body * 38);
  assert.ok(styles.tree + styles.contentsWidth < styles.column);
  assert.ok(Math.abs(styles.columnCenter - ((styles.tree + styles.contentsLeft) / 2)) <= 1, JSON.stringify(styles));
  assert.equal(styles.header, styles.body * 3);
  assert.equal(new Set(styles.controlHeights).size, 1, JSON.stringify(styles.controlHeights));
  // The border of a panel is a plain line. The drag handle over it stays invisible.
  assert.notEqual(styles.treeBorder, 'rgba(0, 0, 0, 0)');
  assert.equal(styles.resizer, 'rgba(0, 0, 0, 0)');

  // A wider window adds margin around the column and leaves the lines as long as they were.
  await page.setViewportSize({ width: 1900, height: 900 });
  assert.equal(await page.locator('.sl-markdown-content').evaluate((element) => element.getBoundingClientRect().width), styles.column);

  // A long name takes two lines in the tree, and the tooltip holds the whole name.
  const current = page.locator('#starlight__sidebar a[aria-current="page"]');
  assert.equal(await current.getAttribute('title'), 'Proof of payment investigation');
  assert.equal(await current.locator('span').evaluate((label) => getComputedStyle(label).webkitLineClamp), '2');
  await context.close();
});

test('the width button moves the text column through three widths, and the choice persists', async () => {
  const context = await browser.newContext({ viewport: { width: 1900, height: 900 } });
  const page = await context.newPage();
  await page.goto(`${baseUrl}/guide/order-lifecycle/`);
  const button = page.locator('[data-notes-width-switch]');
  await button.waitFor();
  const label = button.locator('[data-notes-width-label]');
  const columnWidth = () => page.locator('.sl-markdown-content').evaluate((element) => element.getBoundingClientRect().width);
  const text = await page.locator('.sl-markdown-content p').first().evaluate((element) => parseFloat(getComputedStyle(element).fontSize));
  const between = await page.locator('.main-pane').evaluate((element) => element.getBoundingClientRect().width);

  assert.equal(await label.innerText(), 'Regular');
  assert.equal(await columnWidth(), text * 38);

  await button.click();
  assert.equal(await label.innerText(), 'Wide');
  assert.equal(await page.locator('html').getAttribute('data-notes-width'), 'wide');
  assert.equal(await columnWidth(), text * 38 * 1.25);
  // The panels keep their width: they are measured by the regular column.
  assert.ok(await page.locator('.sidebar-pane').evaluate((element) => element.getBoundingClientRect().width) < text * 38 / 2);

  // The full column takes all the space between the panels, but for its side margins.
  await button.click();
  assert.equal(await label.innerText(), 'Full width');
  const full = await columnWidth();
  assert.ok(full > text * 38 * 1.25 && full <= between, `${full} of ${between}`);
  assert.ok(full > between - text * 14, `${full} of ${between}`);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);

  await page.reload();
  assert.equal(await label.innerText(), 'Full width');
  assert.equal(await columnWidth(), full);

  // The click after the last width returns to the first one. The keyboard reaches the button too.
  await button.focus();
  await page.keyboard.press('Enter');
  assert.equal(await label.innerText(), 'Regular');
  assert.equal(await page.locator('html').getAttribute('data-notes-width'), null);
  assert.equal(await columnWidth(), text * 38);
  await context.close();
});

test('paragraphs stand three steps apart, and the broken lines of one paragraph a step apart', async () => {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await page.goto(`${baseUrl}/guide/order-lifecycle/`);
  const spaces = await page.evaluate(() => {
    const content = document.querySelector('.sl-markdown-content');
    const first = content.querySelector(':scope > p');
    return {
      text: parseFloat(getComputedStyle(first).fontSize),
      paragraphs: first.nextElementSibling.getBoundingClientRect().top - first.getBoundingClientRect().bottom,
      lines: content.querySelector('.notes-break').getBoundingClientRect().height,
    };
  });
  assert.equal(spaces.paragraphs, spaces.text * 1.5);
  assert.equal(spaces.lines, spaces.text * 0.5);
  await page.close();
});

test('a wide table or diagram grows into the margins, and scrolls only past them', async () => {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  await page.goto(`${baseUrl}/guide/order-lifecycle/`);
  await page.locator('.sl-markdown-content > table[data-scroll]').waitFor();
  await page.locator('.mermaid-block[data-wide]').first().waitFor();

  const measure = () => page.evaluate(() => {
    const column = document.querySelector('.sl-markdown-content').getBoundingClientRect();
    const pane = document.querySelector('.main-pane').getBoundingClientRect();
    const describe = (element) => {
      const box = element.getBoundingClientRect();
      return {
        wide: 'wide' in element.dataset,
        scroll: 'scroll' in element.dataset,
        width: Math.round(box.width),
        center: box.left + (box.width / 2),
        inPane: box.left >= pane.left && box.right <= pane.right,
        overflows: element.scrollWidth > element.clientWidth,
      };
    };
    return {
      column: Math.round(column.width),
      columnCenter: column.left + (column.width / 2),
      pageScrolls: document.documentElement.scrollWidth > window.innerWidth,
      tables: [...document.querySelectorAll('.sl-markdown-content > table')].map(describe),
      diagrams: [...document.querySelectorAll('.sl-markdown-content > .mermaid-block')].map(describe),
      sticky: getComputedStyle(document.querySelector('table[data-scroll] td')).position,
      tableText: parseFloat(getComputedStyle(document.querySelector('.sl-markdown-content td')).fontSize),
      text: parseFloat(getComputedStyle(document.querySelector('.sl-markdown-content p')).fontSize),
    };
  });

  // The header of a diagram shows its title, from the front matter or from `accTitle`, and the
  // picture does not repeat it. A diagram without a title is just a diagram.
  const captions = await page.locator('.mermaid-caption').allTextContents();
  assert.deepEqual(captions.slice(0, 3), ['The four steps of an order', 'Diagram', 'From the order to the receipt']);
  assert.equal(await page.locator('.mermaid-block').first().locator('svg text, svg foreignObject').filter({ hasText: 'The four steps' }).count(), 0);

  const desktop = await measure();
  const [fits, wrapped, inMargins, scrolls] = desktop.tables;
  assert.equal(desktop.tableText, desktop.text * 0.875);
  // Prose wraps, so these two stay in the column.
  for (const table of [fits, wrapped]) {
    assert.deepEqual([table.wide, table.width, table.overflows], [false, desktop.column, false], JSON.stringify(table));
  }
  // Code does not wrap. The table takes the margins, shows everything, and stays centred.
  assert.ok(inMargins.wide && !inMargins.scroll && !inMargins.overflows, JSON.stringify(inMargins));
  assert.ok(inMargins.width > desktop.column && inMargins.inPane, JSON.stringify(inMargins));
  assert.ok(Math.abs(inMargins.center - desktop.columnCenter) <= 1, JSON.stringify(inMargins));
  // The widest table takes all the margins and scrolls inside itself, with the first column fixed.
  assert.ok(scrolls.scroll && scrolls.overflows && scrolls.inPane, JSON.stringify(scrolls));
  assert.ok(scrolls.width > inMargins.width);
  assert.equal(desktop.sticky, 'sticky');
  assert.equal(await page.locator('table[data-scroll]').getAttribute('tabindex'), '0');
  // Small diagrams stay in the column, large ones step out of it. The page never scrolls sideways.
  assert.ok(desktop.diagrams.some((diagram) => !diagram.wide && diagram.width === desktop.column));
  for (const diagram of desktop.diagrams.filter((diagram) => diagram.wide)) {
    assert.ok(diagram.width > desktop.column && diagram.inPane, JSON.stringify(diagram));
    assert.ok(Math.abs(diagram.center - desktop.columnCenter) <= 1, JSON.stringify(diagram));
  }
  assert.equal(desktop.pageScrolls, false);

  // A phone has no margins: every block keeps the width of the column, and wide tables scroll.
  await page.setViewportSize({ width: 390, height: 800 });
  await page.waitForFunction(() => document.querySelectorAll('.sl-markdown-content > table[data-scroll]').length > 1);
  const phone = await measure();
  for (const block of [...phone.tables, ...phone.diagrams]) {
    assert.equal(block.width, phone.column, JSON.stringify(block));
  }
  assert.equal(phone.pageScrolls, false);
  await context.close();
});

test('a heading folds its section, the choice persists, and a link opens the section again', async () => {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  await page.goto(`${baseUrl}/guide/order-lifecycle/`);
  const fold = (id) => page.locator(`.sl-heading-wrapper:has(#${id}) .notes-fold`);
  const visible = (id) => page.locator(`#${id}`).isVisible();
  await fold('checkout').waitFor({ state: 'attached' });
  // A diagram that is drawn moves the text below it, and the pointer must stay on the heading.
  await page.waitForFunction(() => document.querySelectorAll('.mermaid-block').length === document.querySelectorAll('pre.mermaid').length);

  // The mark hangs in the margin, to the left of the edge of the text, and shows on hover.
  const heading = page.locator('.sl-heading-wrapper:has(#checkout)');
  assert.equal(await fold('checkout').evaluate((button) => getComputedStyle(button).opacity), '0');
  await heading.hover();
  await page.waitForFunction(() => getComputedStyle(document.querySelector('.sl-heading-wrapper:has(#checkout) .notes-fold')).opacity === '1');
  const edges = await heading.evaluate((wrapper) => [
    wrapper.querySelector('.notes-fold').getBoundingClientRect().right,
    wrapper.querySelector('h2').getBoundingClientRect().left,
  ]);
  assert.ok(edges[0] <= edges[1], JSON.stringify(edges));

  // A folded section hides its text and its subsections, and nothing of the next section.
  await fold('checkout').click();
  assert.equal(await fold('checkout').getAttribute('aria-expanded'), 'false');
  assert.deepEqual(
    await Promise.all(['checkout', 'validation', 'stock-reservation', 'payment'].map(visible)),
    [true, false, false, true],
  );
  assert.equal(await fold('checkout').evaluate((button) => getComputedStyle(button).opacity), '1');

  // A subsection folds on its own, and stays folded when the section around it opens again.
  await fold('authorization').click();
  assert.deepEqual(await Promise.all(['authorization', 'capture'].map(visible)), [true, true]);
  assert.equal(await page.locator('.sl-heading-wrapper:has(#authorization) + *').isVisible(), false);

  await page.reload();
  await fold('checkout').waitFor({ state: 'attached' });
  assert.equal(await visible('validation'), false);
  assert.equal(await fold('authorization').getAttribute('aria-expanded'), 'false');

  // The contents lead into the folded section, so the section opens.
  await page.locator('starlight-toc a[href="#stock-reservation"]').click();
  await page.waitForFunction(() => document.querySelector('#stock-reservation').getClientRects().length > 0);
  assert.equal(await fold('checkout').getAttribute('aria-expanded'), 'true');
  assert.equal(await page.locator('.sl-markdown-content > table').first().isVisible(), true);

  // With Alt the mark folds every section of its level.
  await fold('payment').click({ modifiers: ['Alt'] });
  assert.deepEqual(await Promise.all(['checkout', 'validation', 'shipping', 'carriers'].map(visible)), [true, false, true, false]);
  await fold('payment').click({ modifiers: ['Alt'] });
  assert.equal(await page.locator('.sl-markdown-content > [data-notes-folded]:not(.sl-heading-wrapper:has(#authorization) ~ *)').count(), 0);
  await context.close();
});

test('the header buttons pin the tree and hide the contents, and the choice persists', async () => {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  await page.goto(`${baseUrl}/models-overview/`);

  const root = page.locator('html');
  const tree = page.locator('.sidebar-pane');
  const treeToggle = page.locator('[data-notes-toggle="tree"]');
  const tocToggle = page.locator('[data-notes-toggle="toc"]');
  const mainLeft = () => page.locator('.main-frame').evaluate((frame) => parseFloat(getComputedStyle(frame).paddingInlineStart));

  // The tree button is the first control of the header, the contents button the last one.
  const headerControls = await page.locator('header :is(button, a, select)').evaluateAll((controls) => (
    controls.filter((control) => control.getBoundingClientRect().width > 0).map((control) => control.dataset.notesToggle ?? control.tagName)
  ));
  assert.equal(headerControls.at(0), 'tree');
  assert.equal(headerControls.at(-1), 'toc');

  assert.equal(await treeToggle.getAttribute('aria-pressed'), 'true');
  assert.equal(await tree.isVisible(), true);
  assert.ok(await mainLeft() > 0);

  await treeToggle.click();
  assert.equal(await root.getAttribute('data-notes-tree'), 'unpinned');
  assert.equal(await treeToggle.getAttribute('aria-pressed'), 'false');
  assert.equal(await page.evaluate(() => localStorage.getItem('notes:mainSideBarCollapsed')), 'true');
  assert.equal(await mainLeft(), 0);
  assert.equal(await page.locator('[data-notes-resizer="left"]').isVisible(), false);

  // The click left the pointer on the button, so move away and let the tree go.
  await page.mouse.move(700, 500);
  await page.waitForFunction(() => getComputedStyle(document.querySelector('.sidebar-pane')).visibility === 'hidden');

  // The unpinned tree floats over the note while the pointer is on the button or on the tree.
  const columnLeft = await page.locator('.sl-markdown-content').evaluate((element) => element.getBoundingClientRect().left);
  await treeToggle.hover();
  await page.waitForFunction(() => document.documentElement.hasAttribute('data-notes-peek'));
  await page.waitForFunction(() => getComputedStyle(document.querySelector('.sidebar-pane')).opacity === '1');
  assert.equal(await tree.isVisible(), true);
  assert.equal(await page.locator('.sl-markdown-content').evaluate((element) => element.getBoundingClientRect().left), columnLeft);
  await page.locator('#notes-sidebar-sort').hover();
  await page.waitForTimeout(400);
  assert.equal(await root.getAttribute('data-notes-peek'), '');
  await page.keyboard.press('Escape');
  assert.equal(await root.getAttribute('data-notes-peek'), null);
  await page.mouse.move(700, 500);

  await tocToggle.click();
  assert.equal(await root.getAttribute('data-notes-toc'), 'hidden');
  assert.equal(await tocToggle.getAttribute('aria-pressed'), 'false');
  assert.equal(await page.evaluate(() => localStorage.getItem('notes:rightSideBarCollapsed')), 'true');
  await page.waitForFunction(() => getComputedStyle(document.querySelector('.right-sidebar')).visibility === 'hidden');
  assert.equal(await page.locator('.right-sidebar-container').evaluate((element) => element.getBoundingClientRect().width), 0);
  assert.equal(await tocToggle.isVisible(), true);

  // Unpinned contents float in the same way, from their own button.
  await page.mouse.move(700, 500);
  await tocToggle.hover();
  await page.waitForFunction(() => document.documentElement.hasAttribute('data-notes-toc-peek'));
  await page.waitForFunction(() => getComputedStyle(document.querySelector('.right-sidebar')).opacity === '1');
  assert.equal(await page.locator('starlight-toc a').first().isVisible(), true);
  await page.mouse.move(700, 500);
  await page.waitForFunction(() => !document.documentElement.hasAttribute('data-notes-toc-peek'));

  await page.reload();
  assert.equal(await root.getAttribute('data-notes-tree'), 'unpinned');
  assert.equal(await root.getAttribute('data-notes-toc'), 'hidden');
  assert.equal(await treeToggle.getAttribute('aria-pressed'), 'false');
  assert.equal(await page.locator('.right-sidebar').isVisible(), false);

  // The keyboard reaches the same button: Enter pins the tree back.
  await treeToggle.focus();
  await page.keyboard.press('Enter');
  assert.equal(await root.getAttribute('data-notes-tree'), null);
  assert.equal(await tree.isVisible(), true);
  assert.ok(await mainLeft() > 0);
  assert.equal(await root.getAttribute('data-notes-toc'), 'hidden');
  await context.close();
});

test('mobile keeps Starlight drawers and hides the panel buttons', async () => {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  await page.goto(`${baseUrl}/models-overview/`);
  const mainPane = await page.locator('.main-pane').boundingBox();
  assert.equal(mainPane.x, 0);
  assert.equal(mainPane.width, 390);
  assert.equal(await page.locator('[data-notes-toggle="tree"]').isVisible(), false);
  assert.equal(await page.locator('[data-notes-toggle="toc"]').isVisible(), false);
  // The theme switch has one place on each screen: on a phone it is in the menu.
  assert.equal(await page.locator('header starlight-theme-select').isVisible(), false);
  const margin = await page.locator('.sl-markdown-content').evaluate((element) => {
    const text = getComputedStyle(element.querySelector('p'));
    return { left: element.getBoundingClientRect().left, line: parseFloat(text.lineHeight) };
  });
  assert.ok(Math.round(margin.left) >= Math.round(margin.line), JSON.stringify(margin));
  assert.equal(await page.locator('#starlight__mobile-toc').isVisible(), true);

  await page.locator('starlight-menu-button button').click();
  assert.equal(await page.locator('body').getAttribute('data-mobile-menu-expanded'), '');
  assert.equal(await page.locator('#starlight__sidebar').isVisible(), true);
  assert.equal(await page.locator('#notes-sidebar-sort').isVisible(), true);
  await page.close();
});

test('a diagram folds to its header, the choice persists, and its source is copied in its code fence', async () => {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await context.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (value) => { window.__copiedDiagram = value; },
      },
    });
  });
  const page = await context.newPage();
  await page.goto(`${baseUrl}/guide/order-lifecycle/`);
  await page.waitForFunction(() => document.querySelectorAll('.mermaid-block').length === document.querySelectorAll('pre.mermaid').length);
  const block = page.locator('.mermaid-block').nth(2);
  const fold = block.locator('.mermaid-fold');
  const copy = block.locator('[data-mermaid-action="copy"]');
  await block.and(page.locator('[data-wide]')).waitFor();
  const column = await page.locator('.sl-markdown-content').evaluate((element) => element.getBoundingClientRect().width);

  // The caption folds the diagram. The picture and the zoom leave, the copy button stays, and
  // the header of a diagram that stood in the margins returns to the column.
  await fold.click();
  assert.equal(await fold.getAttribute('aria-expanded'), 'false');
  assert.equal(await block.locator('.mermaid-viewport').isVisible(), false);
  assert.equal(await block.locator('[data-mermaid-action="in"]').isVisible(), false);
  assert.equal(await copy.isVisible(), true);
  assert.equal(await block.evaluate((element) => element.getBoundingClientRect().width), column);
  assert.equal(await page.locator('.mermaid-block').nth(1).locator('.mermaid-viewport').isVisible(), true);

  await page.reload();
  await page.waitForFunction(() => document.querySelectorAll('.mermaid-block').length === document.querySelectorAll('pre.mermaid').length);
  assert.equal(await fold.getAttribute('aria-expanded'), 'false');
  assert.equal(await block.locator('.mermaid-viewport').isVisible(), false);

  // An unfolded diagram measures itself again: it is back in the margins with a picture of a size.
  await fold.click();
  await block.and(page.locator('[data-wide]')).waitFor();
  const picture = await block.locator('pre.mermaid svg').boundingBox();
  assert.ok(picture.width > column / 2 && picture.height > 100, JSON.stringify(picture));
  assert.equal(await page.evaluate(() => localStorage.getItem(`notes:foldedDiagrams:${location.pathname}`)), null);

  // The copied source stands in its code fence, with the title that the build moved into the header.
  await page.locator('.mermaid-block').first().locator('[data-mermaid-action="copy"]').click();
  await page.waitForFunction(() => window.__copiedDiagram === '```mermaid\n---\ntitle: The four steps of an order\n---\nflowchart LR\n  Cart --> Order --> Payment --> Shipment\n```');
  await page.locator('.mermaid-block').first().locator('[data-mermaid-action="copy"][data-copied]').waitFor();
  await page.locator('.mermaid-block').nth(1).locator('[data-mermaid-action="copy"]').click();
  await page.waitForFunction(() => window.__copiedDiagram.startsWith('```mermaid\nsequenceDiagram\n  participant Worker') && window.__copiedDiagram.endsWith('authorization id\n```'));
  await context.close();
});

// The diagrams above the trace move the divider while they render.
async function waitForTraceLayout(page) {
  await page.waitForFunction(() =>
    document.querySelectorAll('.mermaid-block').length === document.querySelectorAll('pre.mermaid').length);
}

test('the code preview counts visible lines and keeps nested JSON folds when expanded or reloaded', async () => {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, colorScheme: 'dark' });
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: async (text) => { window.__copiedCode = text; } },
    });
  });
  await page.goto(`${baseUrl}/guide/order-lifecycle/`);
  await waitForTraceLayout(page);
  const block = page.locator('.notes-code').filter({ hasText: 'ord_2048' });
  const lines = block.locator('.line');
  const visible = block.locator('.line:visible');
  const fold = (line) => lines.nth(line - 1).getByRole('button');
  const toggle = block.locator('.notes-code-toggle');
  const source = fs.readFileSync(path.join(fixtureRoot, 'docs/guide/order-lifecycle.md'), 'utf8').match(/```json\n([\s\S]*?)\n```/)[1];

  assert.equal(await page.locator('.notes-code-toggle').count(), 1);
  assert.equal(await block.locator('pre').innerText(), source.split('\n').slice(0, 12).join('\n'));
  assert.equal(await toggle.textContent(), 'Show 22 more lines');
  assert.equal(await toggle.getAttribute('aria-expanded'), 'false');

  await fold(9).press('Enter');
  assert.equal(await visible.count(), 12);
  assert.equal(await toggle.textContent(), 'Show 18 more lines');
  assert.equal(await lines.nth(9).isVisible(), false);
  assert.equal(await lines.nth(14).isVisible(), true);
  await fold(8).click();
  assert.equal(await toggle.textContent(), 'Show 11 more lines');
  await toggle.press('Space');
  assert.equal(await toggle.textContent(), 'Collapse code');
  assert.equal(await visible.count(), 23);
  assert.equal(await lines.last().isVisible(), true);

  await page.reload();
  await waitForTraceLayout(page);
  assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
  assert.equal(await fold(8).getAttribute('aria-expanded'), 'false');
  await fold(8).locator('svg').click();
  assert.equal(await fold(9).getAttribute('aria-expanded'), 'false');
  assert.equal(await visible.count(), 30);

  await toggle.click();
  assert.equal(await visible.count(), 12);
  await fold(1).click();
  assert.equal(await visible.count(), 1);
  assert.equal(await toggle.isVisible(), false);
  await block.locator('.notes-code-copy').click();
  await page.waitForFunction((expected) => window.__copiedCode === expected, source);

  await page.emulateMedia({ media: 'print' });
  assert.equal(await block.locator('pre').innerText(), source);
  assert.equal(await block.locator('button:visible').count(), 0);
  await page.emulateMedia({ media: 'screen' });
  assert.equal(await visible.count(), 1);
  await fold(1).click();
  await fold(9).click();
  assert.equal(await toggle.textContent(), 'Show 22 more lines');
  assert.equal(await page.evaluate(() => localStorage.getItem(`notes:codeFolds:${location.pathname}`)), null);
  await page.close();
});

test('a text match reveals the code beyond the preview and leaves unrelated folds closed', async () => {
  const page = await browser.newPage();
  const url = `${baseUrl}/guide/order-lifecycle/`;
  await page.goto(url);
  await waitForTraceLayout(page);
  const matches = await search(page, 'pay_836');
  assert.ok(matches.some((match) => match.url === '/guide/order-lifecycle/'));
  const block = page.locator('.notes-code').filter({ hasText: 'ord_2048' });
  await block.getByRole('button', { name: 'Fold lines 4–7' }).click();
  await block.getByRole('button', { name: 'Fold lines 1–34' }).click();
  await page.goto('about:blank');
  await page.goto(url + '#:~:text=pay_836');
  await block.locator('.line').filter({ hasText: 'pay_836' }).waitFor();
  assert.equal(await block.locator('.notes-code-toggle').getAttribute('aria-expanded'), 'true');
  assert.equal(await block.locator('.line').filter({ hasText: 'Alex Chen' }).isVisible(), false);
  await page.close();
});

test('the entire code example is readable without JavaScript', async () => {
  const page = await browser.newPage({ javaScriptEnabled: false });
  await page.goto(`${baseUrl}/guide/order-lifecycle/`);
  const block = page.locator('.notes-code').filter({ hasText: 'ord_2048' });
  assert.equal(await block.locator('.line:visible').count(), 34);
  await page.close();
});

test('a method stays folded inside its class, trace file and section on a phone', async () => {
  const page = await browser.newPage({ viewport: { width: 390, height: 800 }, hasTouch: true });
  await page.goto(`${baseUrl}/guide/order-lifecycle/`);
  await waitForTraceLayout(page);
  const file = page.locator('.trace-file').nth(1);
  const summary = file.locator('summary');
  const lines = file.locator('.line:visible');
  const method = file.locator('.line').nth(2).locator('button');
  const section = page.locator('.sl-heading-wrapper:has(#capture) .notes-fold');
  await method.press('Space');
  assert.equal(await lines.count(), 3);
  await file.getByRole('button', { name: 'Fold lines 2–5' }).tap();
  assert.equal(await lines.count(), 2);
  await summary.tap();
  await section.tap();
  await section.tap();
  assert.equal(await file.locator('pre').isVisible(), false);
  await summary.tap();
  assert.equal(await lines.count(), 2);
  await file.getByRole('button', { name: 'Unfold lines 2–5' }).tap();
  assert.equal(await method.getAttribute('aria-expanded'), 'false');
  assert.equal(await lines.count(), 3);
  await method.tap();
  assert.equal(await lines.count(), 5);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.close();
});

test('a trace groups files in folders that fold without hiding the code', async () => {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await page.goto(`${baseUrl}/guide/order-lifecycle/`);
  await waitForTraceLayout(page);
  const trace = page.locator('.notes-trace');
  const tree = trace.getByRole('navigation');
  const folder = tree.locator('summary[title="app/services/payments"]');
  const file = tree.getByRole('link', { name: 'app/services/payments/capture.rb' });
  assert.deepEqual(await tree.locator('summary').allTextContents(), ['app', 'jobs', 'services/payments', 'models']);
  assert.deepEqual(await tree.locator('a').allTextContents(), ['capture_job.rb', 'capture.rb', 'order.rb']);
  assert.ok((await file.boundingBox()).x > (await folder.boundingBox()).x);
  assert.equal(await file.getAttribute('title'), 'app/services/payments/capture.rb');
  await folder.press('Enter');
  assert.equal(await file.isVisible(), false);
  assert.equal(await tree.locator('a:visible').count(), 2);
  assert.equal(await trace.locator('pre:visible').count(), 3);
  await folder.click();
  await file.click();
  assert.equal(await file.getAttribute('aria-current'), 'location');
  assert.equal(await trace.locator('.trace-file summary:focus').textContent(), 'app/services/payments/capture.rb');

  // Less than a full tree fits beside the last excerpt. Its toggle and current row stay in reach.
  await tree.locator('a').last().click();
  await page.waitForFunction(() => {
    const panel = document.querySelector('.trace-panel');
    const top = document.querySelector('header').getBoundingClientRect().bottom;
    const toggle = panel.querySelector('button').getBoundingClientRect();
    const current = panel.querySelector('a[aria-current]').getBoundingClientRect();
    return toggle.top >= top && current.top >= toggle.bottom && current.bottom <= panel.getBoundingClientRect().bottom;
  });
  assert.equal(await tree.locator('a[aria-current]').textContent(), 'order.rb');
  await page.close();
});

test('a trace tree resizes by drag or keyboard and gives the space back to the code when collapsed', async () => {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await page.goto(`${baseUrl}/guide/order-lifecycle/`);
  await waitForTraceLayout(page);
  const trace = page.locator('.notes-trace');
  const panel = trace.locator('.trace-panel');
  const tree = trace.getByRole('navigation');
  const handle = trace.getByRole('separator', { name: 'Resize file tree' });
  const body = trace.locator('.trace-body');
  const width = async (element) => Math.round((await element.boundingBox()).width);
  const drag = async (distance) => {
    const { x, y, width: grip } = await handle.boundingBox();
    await page.mouse.move(x + grip / 2, y + 80);
    await page.mouse.down();
    await page.mouse.move(x + grip / 2 + distance, y + 80);
    await page.mouse.up();
  };
  await trace.scrollIntoViewIfNeeded();
  const before = await width(panel);
  const column = await width(trace);
  await drag(48);
  assert.equal(await width(panel), before + 48);
  assert.equal(await width(trace), column);
  await handle.press('ArrowLeft');
  assert.equal(await width(panel), before + 32);
  const resized = await width(body);
  await trace.getByRole('button', { name: 'Collapse file tree' }).click();
  assert.equal(await tree.isVisible(), false);
  assert.equal(await handle.isVisible(), false);
  assert.ok(await width(body) > resized);
  assert.equal(await trace.locator('pre:visible').count(), 3);
  await page.reload();
  await waitForTraceLayout(page);
  const expand = trace.getByRole('button', { name: 'Expand file tree' });
  await expand.waitFor();
  assert.equal(await expand.getAttribute('aria-expanded'), 'false');
  await expand.press('Enter');
  assert.equal(await tree.isVisible(), true);
  assert.equal(await width(body), resized);
  await handle.press('ArrowRight');
  assert.equal(await width(panel), before + 48);
  await page.waitForFunction(() => document.querySelector('.trace-resizer').hasAttribute('aria-valuemax'));
  const maximum = Number(await handle.getAttribute('aria-valuemax'));
  await trace.scrollIntoViewIfNeeded();
  await drag(column / 2);
  assert.equal(await width(panel), maximum);
  assert.ok(maximum <= column / 2);
  await drag(-column / 2);
  assert.equal(await width(panel), Number(await handle.getAttribute('aria-valuemin')));
  await page.close();
});

test('a trace jumps to a folded file, remembers other folds and links to the original lines', async () => {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const route = `${baseUrl}/guide/order-lifecycle/`;
  const trace = page.locator('.notes-trace');
  const files = trace.locator('.trace-file details');
  const links = trace.locator('nav a');
  const capture = files.nth(1);
  const summary = capture.locator('summary');
  const jump = links.nth(1);
  await page.goto(route);
  await waitForTraceLayout(page);
  assert.deepEqual(await files.locator('summary').allTextContents(), [
    'app/jobs/capture_job.rb', 'app/services/payments/capture.rb', 'app/models/order.rb',
  ]);
  assert.equal(await trace.locator('.trace-file details[open]').count(), 3);
  assert.equal(await links.first().getAttribute('aria-current'), 'location');
  assert.equal(await trace.locator('.trace-source').count(), 2);
  assert.equal((await page.request.get(`${baseUrl}/source/app/jobs/capture_job.rb/`)).status(), 404);
  assert.equal(await trace.locator('p code').textContent(), 'Order#pay!');

  await files.first().locator('summary').click();
  await summary.press('Enter');
  await page.waitForFunction(() => JSON.parse(localStorage.getItem(`notes:foldedTraceFiles:${location.pathname}`) || '[]').length === 2);
  assert.equal(await trace.locator('pre:visible').count(), 1);
  assert.equal(await trace.locator('p').isVisible(), true);
  await page.reload();
  await waitForTraceLayout(page);
  assert.equal(await trace.locator('pre:visible').count(), 1);

  const fragment = await jump.getAttribute('href');
  await jump.press('Enter');
  await page.waitForURL(route + fragment);
  await capture.locator('pre').waitFor();
  assert.equal(await jump.getAttribute('aria-current'), 'location');
  assert.equal(await files.first().locator('pre').isVisible(), false);
  assert.equal(await summary.evaluate((element) => element === document.activeElement), true);

  // Following the same fragment twice must also open the file.
  await summary.click();
  await jump.click();
  assert.equal(await capture.locator('pre').isVisible(), true);

  // A bookmarked file opens both its own disclosure and the section around it.
  await summary.click();
  await page.locator('.sl-heading-wrapper:has(#capture) .notes-fold').click();
  assert.equal(await trace.isVisible(), false);
  await page.reload();
  await waitForTraceLayout(page);
  await capture.locator('pre').waitFor();
  assert.equal(await files.first().locator('pre').isVisible(), false);
  await trace.getByRole('link', { name: 'Open app/services/payments/capture.rb' }).click();
  await page.waitForURL(`${baseUrl}/source/app/services/payments/capture.rb/#L3-L6`);
  assert.deepEqual(await page.locator('.line.is-range').evaluateAll((lines) => lines.map((line) => line.id)), ['L3', 'L4', 'L5', 'L6']);
  await page.close();
});

test('a trace numbers and copies each excerpt and keeps long lines inside the column on a phone', async () => {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, colorScheme: 'dark' });
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: async (text) => { window.__copiedExcerpt = text; } },
    });
  });
  await page.goto(`${baseUrl}/guide/order-lifecycle/`);
  await waitForTraceLayout(page);
  const trace = page.locator('.notes-trace');
  const nav = trace.locator('nav');
  const code = trace.locator('pre').last();
  const menu = await nav.boundingBox();
  assert.ok(menu.x + menu.width <= (await code.boundingBox()).x + 1);
  assert.equal(await code.locator('.line').count(), 6);
  assert.equal(await code.locator('.line').first().evaluate((line) => getComputedStyle(line, '::before').content), 'counter(line)');
  await trace.locator('.notes-code-copy').last().click();
  await page.waitForFunction(() => window.__copiedExcerpt);
  assert.equal(await page.evaluate(() => window.__copiedExcerpt),
    "class Order\n  ...\n  def pay!\n    raise ArgumentError, 'order is not pending' unless status == 'pending'\n\n    @status = 'paid'");

  const keyword = code.locator('.line span').first();
  const dark = await keyword.evaluate((token) => getComputedStyle(token).color);
  await page.locator('starlight-theme-select select').first().selectOption('light');
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'light');
  assert.notEqual(await keyword.evaluate((token) => getComputedStyle(token).color), dark);
  await page.setViewportSize({ width: 390, height: 800 });
  assert.equal(await trace.locator('.trace-resizer').isVisible(), false);
  await trace.getByRole('button', { name: 'Collapse file tree' }).click();
  assert.equal(await nav.isVisible(), false);
  await trace.getByRole('button', { name: 'Expand file tree' }).click();
  await nav.locator('a').last().click();
  const phoneMenu = await nav.boundingBox();
  const target = await trace.locator('.trace-file summary').last().boundingBox();
  assert.ok(phoneMenu.y + phoneMenu.height <= target.y && target.y < 800);
  assert.equal(await code.evaluate((pre) => pre.scrollWidth > pre.clientWidth && getComputedStyle(pre).overflowX === 'auto'), true);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);

  // Moving back through the code brings the corresponding file back into the narrow tree.
  await trace.locator('.trace-file summary').first().evaluate((element) => element.scrollIntoView());
  await nav.locator('a[href="#trace-1.1"][aria-current]').waitFor();
  const row = await nav.locator('a').first().boundingBox();
  assert.ok(row.x >= phoneMenu.x && row.x + row.width <= phoneMenu.x + phoneMenu.width);
  await page.close();
});

test('note actions copy raw Markdown and the project-relative file path', async () => {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await context.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (value) => { window.__copiedNoteValue = value; },
      },
    });
  });
  const page = await context.newPage();
  const noteRoute = '/proofs/investigation';
  const notePath = 'docs/proofs/investigation.md';
  const source = fs.readFileSync(path.join(fixtureRoot, 'docs', 'proofs', 'investigation.md'), 'utf8');

  await page.goto(`${baseUrl}${noteRoute}/`);
  const actions = page.locator('header [data-note-actions]');
  await actions.locator('[data-note-copy="markdown"]').first().click();
  await page.waitForFunction((expected) => window.__copiedNoteValue === expected, source);
  assert.equal(await actions.locator('[data-note-copy-label]').textContent(), 'Copied Markdown');

  await actions.locator('summary').click();
  await actions.locator('[data-note-copy="path"]').click();
  await page.waitForFunction((expected) => window.__copiedNoteValue === expected, notePath);
  assert.equal(await actions.locator('[data-note-copy-label]').textContent(), 'Copied path');

  const rawPage = await context.newPage();
  const response = await rawPage.goto(`${baseUrl}${noteRoute}.md`);
  assert.equal(response.headers()['content-type'], 'text/plain; charset=utf-8');
  assert.equal(response.headers()['content-disposition'], 'inline');
  assert.equal((await response.body()).toString(), source);
  await context.close();
});

async function search(page, query) {
  return page.evaluate(async (value) => {
    const pagefind = await import('/pagefind/pagefind.js');
    await pagefind.init();
    const response = await pagefind.search(value);
    return Promise.all(response.results.slice(0, 10).map(async (result) => {
      const data = await result.data();
      return { title: data.meta.title, url: data.url };
    }));
  }, query);
}

test('servers for different folders keep their own notes, sidebar and search results', { timeout: 300_000 }, async (t) => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'notes-serve-'));
  const repo = path.join(temporary, 'repo');
  const servers = [];
  t.after(async () => {
    for (const server of servers) {
      if (server.exitCode !== null || server.signalCode !== null) continue;
      const stopped = once(server, 'exit');
      server.kill('SIGTERM');
      await stopped;
    }
    fs.rmSync(temporary, { recursive: true, force: true });
  });
  fs.mkdirSync(repo);
  fs.copyFileSync(path.join(fixtureRoot, 'notes.config.mjs'), path.join(repo, 'notes.config.mjs'));

  async function serve(dir, title) {
    const root = path.join(repo, dir);
    fs.mkdirSync(root, { recursive: true });
    const source = `# ${title}\n\nOrchard inventory.\n`;
    fs.writeFileSync(path.join(root, 'shared.md'), source);
    fs.writeFileSync(path.join(root, `${title}.md`), `# About ${title}\n`);
    const args = [path.join(packageRoot, 'bin', 'notes.mjs'), 'serve', dir, '--out', '../output', '--port', '0'];
    const server = spawn(process.execPath, args, { cwd: repo, stdio: ['ignore', 'pipe', 'inherit'] });
    servers.push(server);
    for await (const line of createInterface({ input: server.stdout })) {
      const url = line.match(/Built site: (http:\/\/\S+)/)?.[1];
      if (url) return { url, title, source };
    }
    throw new Error(`The server for ${dir} exited before it was ready`);
  }

  // The first server must still serve its own pages after the other two have built theirs.
  const sites = [
    await serve('docs/foo', 'Apricot'),
    await serve('docs/bar', 'Pear'),
    await serve('docs-foo', 'Plum'),
  ];
  for (const { url, title, source } of sites) {
    const page = await browser.newPage();
    await page.goto(`${url}shared/`);
    assert.equal(await page.title(), `${title} | Fixture Notes`);
    const raw = await page.request.get(`${url}shared.md`);
    assert.equal(await raw.text(), source);
    const paths = await page.locator('a[data-note-path]').evaluateAll((links) => links.map((link) => link.dataset.notePath));
    assert.deepEqual(paths.sort(), [`${title}.md`, 'shared.md']);
    assert.deepEqual(await search(page, 'orchard inventory'), [{ title, url: '/shared/' }]);
    for (const other of sites) {
      const status = other.title === title ? 200 : 404;
      assert.equal((await page.request.get(`${url}${other.title}/`)).status(), status);
      assert.equal((await page.request.get(`${url}${other.title}.md`)).status(), status);
    }
    await page.close();
  }
});

test('Pagefind returns title and body matches but excludes source pages', async () => {
  const page = await browser.newPage();
  await page.goto(baseUrl);

  const titleResults = await search(page, 'Shop models overview');
  assert.ok(titleResults.some((result) => result.title === 'Shop models overview'));
  const bodyResults = await search(page, 'wallet_address populated');
  assert.ok(bodyResults.some((result) => result.url === '/topups/notes/'));
  assert.ok([...titleResults, ...bodyResults].every((result) => !result.url.startsWith('/source/')));
  await page.close();
});

async function openSearch(page, query) {
  await page.goto(baseUrl);
  await page.locator('site-search button[data-open-modal]').click();
  const input = page.locator('.pagefind-ui__search-input');
  await input.fill(query);
  await page.locator('.pagefind-ui__result:first-child a').first().waitFor();
  return input;
}

test('Enter in the search field opens the first note', async () => {
  const page = await browser.newPage();
  await openSearch(page, 'order');
  const first = page.locator('.pagefind-ui__result-link').first();
  const destination = await first.evaluate((link) => link.href);
  await Promise.all([page.waitForURL(destination), page.keyboard.press('Enter')]);
  assert.equal(await page.locator('site-search dialog').isVisible(), false);
  await page.close();
});

test('Enter never opens the previous results while the query changes', async () => {
  const page = await browser.newPage();
  const input = await openSearch(page, 'order');
  await input.fill('unmatchedquery987654');
  await page.keyboard.press('Enter');
  await page.locator('.pagefind-ui__results:empty').waitFor({ state: 'attached' });
  await page.keyboard.press('Enter');
  assert.equal(await page.locator('site-search dialog').isVisible(), true);
  assert.equal(page.url(), baseUrl + '/');
  await page.close();
});

test('arrow keys reach sections within a single note and only the focused row has a ring', async () => {
  const page = await browser.newPage();
  const input = await openSearch(page, 'reservation');
  const links = page.locator('.pagefind-ui__result-link');
  const section = page.locator('.pagefind-ui__result-nested a').first();
  await section.waitFor();

  for (const theme of ['light', 'dark']) {
    await page.evaluate((theme) => { document.documentElement.dataset.theme = theme; }, theme);
    for (const link of [links.first(), section]) {
      await page.keyboard.press('ArrowDown');
      assert.deepEqual(await link.evaluate((link) => {
        const row = link.closest('.pagefind-ui__result-nested') ?? link.parentElement;
        return [link === document.activeElement, getComputedStyle(link).outlineStyle, getComputedStyle(row).outlineStyle];
      }), [true, 'none', 'solid']);
    }
    await page.keyboard.press('ArrowUp');
    await page.keyboard.press('ArrowUp');
    assert.equal(await input.evaluate((field) => field === document.activeElement), true);
  }

  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  const destination = await section.evaluate((link) => link.href);
  await Promise.all([page.waitForURL(destination), page.keyboard.press('Enter')]);
  await page.close();
});

test('arrow keys traverse all search results and Enter loads more', async () => {
  const page = await browser.newPage();
  await openSearch(page, 'payment');
  const more = page.locator('.pagefind-ui__button');
  await more.waitFor();
  await page.locator('.pagefind-ui__loading').first().waitFor({ state: 'detached' });
  const notes = page.locator('.pagefind-ui__result');
  const count = await notes.count();
  const links = await page.locator('.pagefind-ui__result-link').all();
  for (const item of [...links, more]) {
    await page.keyboard.press('ArrowDown');
    assert.equal(await item.evaluate((item) => item === document.activeElement), true);
  }
  await page.keyboard.press('Enter');
  const firstNew = notes.nth(count).locator('a').first();
  await firstNew.waitFor();
  assert.equal(await firstNew.evaluate((link) => link === document.activeElement), true);
  await page.close();
});

test('the search shortcut works in a keyboard layout without the letter k', async () => {
  const page = await browser.newPage();
  await page.goto(baseUrl);

  const pressShortcut = () => page.evaluate(() => {
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'л', code: 'KeyK', ctrlKey: true, cancelable: true }));
    return document.querySelector('site-search dialog').open;
  });

  assert.equal(await pressShortcut(), true);
  assert.equal(await pressShortcut(), false);
  await page.close();
});

test('a source page copies the file as it is on disk', async () => {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await context.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (value) => { window.__copiedSource = value; },
      },
    });
  });
  const page = await context.newPage();
  const source = fs.readFileSync(path.join(fixtureRoot, 'app', 'models', 'order.rb'), 'utf8');
  await page.goto(`${baseUrl}/source/app/models/order.rb/`);

  // The button is quiet, as in a code block of a note: it shows when the pointer is on the file.
  const copy = page.locator('.source-code .notes-code-copy');
  assert.equal(await copy.evaluate((button) => getComputedStyle(button).opacity), '0');
  await page.locator('.source-code pre').hover();
  await page.waitForFunction(() => getComputedStyle(document.querySelector('.source-code .notes-code-copy')).opacity === '1');

  await copy.click();
  await page.waitForFunction((expected) => window.__copiedSource === expected, source);
  await page.locator('.source-code .notes-code-copy[data-copied]').waitFor();
  await context.close();
});

test('source pages expose line anchors and unavailable paths', async () => {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await page.goto(`${baseUrl}/source/app/models/order.rb/#L13`);
  assert.equal(await page.locator('#L13').count(), 1);
  assert.equal(await page.locator('main').getAttribute('data-pagefind-body'), null);
  assert.equal(await page.locator('meta[name="robots"]').getAttribute('content'), 'noindex,nofollow,noarchive');

  await page.goto(`${baseUrl}/source/app/reports/wide_report.rb/`);
  const sourceLayout = await page.locator('.source-code pre').evaluate((pre) => {
    const bounds = pre.getBoundingClientRect();
    const rightRail = document.querySelector('.right-sidebar-container')?.getBoundingClientRect();
    pre.scrollLeft = pre.scrollWidth;
    return {
      overflowX: getComputedStyle(pre).overflowX,
      scrollLeft: pre.scrollLeft,
      right: bounds.right,
      rightRailLeft: rightRail?.left,
    };
  });
  assert.equal(sourceLayout.overflowX, 'auto');
  assert.ok(sourceLayout.scrollLeft > 0);
  assert.ok(sourceLayout.rightRailLeft === undefined || sourceLayout.right <= sourceLayout.rightRailLeft);

  await page.goto(`${baseUrl}/source/app/models/legacy_account.rb/`);
  assert.equal(await page.locator('h2').filter({ hasText: 'Unavailable in this checkout' }).count(), 1);
  await page.close();
});
