import { dia, g, shapes } from '@joint/core';
import ELK, { type ElkPoint, type ElkNode } from 'elkjs/lib/elk-api.js';
import workerUrl from 'elkjs/lib/elk-worker.min.js?url';
import type { EntityNode } from 'mermaid/dist/diagrams/er/erTypes.js';
import { detourRouter, fixedRoute, initialSeparation, labelOffset, route, separateBends } from './er-routing';

interface Relationship {
  id: string;
  start: string;
  end: string;
  label: string;
  arrowTypeStart: string;
  arrowTypeEnd: string;
  pattern: string;
}

interface Diagram {
  nodes: EntityNode[];
  edges: Relationship[];
  direction: string;
}

export interface ERLayout {
  reset(): void;
  onResize?: (dragging: boolean) => void;
}

const directions: Record<string, string> = { TB: 'DOWN', BT: 'UP', LR: 'RIGHT', RL: 'LEFT' };

// ELK's API waits for messages indefinitely if the worker script cannot load.
async function autoLayout(graph: ElkNode) {
  const worker = new Worker(workerUrl);
  const elk = new ELK({ workerFactory: () => worker });
  const failed = new Promise<never>((_, reject) => {
    worker.onerror = () => reject(new Error('Could not load the ER layout worker'));
  });
  try {
    return await Promise.race([elk.layout(graph), failed]);
  } finally {
    elk.terminateWorker();
  }
}

const pen = document.createElement('canvas').getContext('2d')!;
const family = getComputedStyle(document.documentElement).getPropertyValue('--__sl-font') || 'sans-serif';

function wrap(text: string, width: number, size = 14, weight = 400) {
  pen.font = `${weight} ${size}px ${family}`;
  const lines: string[] = [];
  let line = '';
  for (const word of text.split(/\s+/)) {
    const next = line ? `${line} ${word}` : word;
    if (line && pen.measureText(next).width > width) {
      lines.push(line);
      line = word;
    } else line = next;
  }
  if (line) lines.push(line);
  return lines;
}

// The source controls the outline, but it must never supply SVG markup or a paint server URL.
function outline(node: EntityNode) {
  let stroke = 'var(--notes-color-muted)';
  let thickness = 1.5;
  for (const style of [...node.cssCompiledStyles ?? [], ...node.cssStyles ?? []]) {
    const [key, value] = style.split(':').map((part) => part.trim());
    if (key === 'stroke' && CSS.supports('color', value)) stroke = value;
    if (key === 'stroke-width' && /^\d+(\.\d+)?(px)?$/.test(value)) thickness = parseFloat(value);
  }
  return { stroke, 'stroke-width': thickness };
}

function entity(node: EntityNode) {
  const [title, description] = (node.alias || node.label).split(/ — (.*)/);
  // Identifiers stay intact. Long column names need room alongside their type and keys.
  pen.font = `600 14px ${family}`;
  const fields = node.attributes.map(({ name, type, keys }) => pen.measureText([name, type, ...keys].join(' ')).width + 44);
  pen.font = `600 18px ${family}`;
  const words = title.split(/\s+/).map((word) => pen.measureText(word).width + 28);
  const width = Math.ceil(Math.max(node.attributes.length ? 316 : description ? 262 : 160, ...words, ...fields));
  const content: dia.MarkupJSON = [];
  let y = 12;
  function line(text: string, size: number, weight = 400, muted = false) {
    y += size;
    const fill = muted ? 'var(--notes-color-body)' : 'var(--notes-color-ink)';
    content.push({
      tagName: 'text', textContent: text,
      attributes: { x: 14, y, 'font-size': size, 'font-weight': weight, fill },
    });
    y += 4;
  }
  for (const row of wrap(title, width - 28, 18, 600)) line(row, 18, 600);
  for (const row of wrap(description ?? '', width - 28)) line(row, 14, 400, true);
  for (const field of node.attributes) {
    y += 6;
    content.push({ tagName: 'path', attributes: { d: `M 1 ${y} H ${width - 1}`, stroke: 'var(--notes-color-line)' } });
    y += 6;
    line(field.name, 14, 600);
    content.push({
      tagName: 'text', textContent: [field.type, ...field.keys].join(' '),
      attributes: { x: width - 14, y: y - 4, 'text-anchor': 'end', 'font-size': 13, fill: 'var(--notes-color-muted)' },
    });
    for (const row of wrap(field.comment, width - 28, 13)) line(row, 13, 400, true);
  }
  const height = y + 10;
  const body = { tagName: 'rect', attributes: { width, height, rx: 8, fill: 'var(--notes-color-layer)', ...outline(node) } };
  return new dia.Element<dia.Element.Attributes>({
    id: node.id, type: 'er.Entity', z: 1, size: { width, height }, markup: [body, ...content],
    attrs: { root: { tabindex: 0, 'aria-label': node.alias || node.label, 'data-entity': node.label } },
  });
}

function edgeLabel(label: string, width = 168) {
  const lines = wrap(label, width);
  return {
    text: lines.join('\n'), width: Math.ceil(Math.max(0, ...lines.map((line) => pen.measureText(line).width))) + 14,
    height: 18 * lines.length + 6, layoutOptions: { 'elk.edgeLabels.inline': 'true' },
  };
}

function marker(kind: string, scale: number, target = false) {
  const count = kind.endsWith('_more') ? 'M 1 -7 L 13 0 L 1 7 M 1 0 H 13' : 'M 7 -7 V 7';
  const minimum = kind.startsWith('zero_') ? 'M 13 0 a 5 5 0 1 0 10 0 a 5 5 0 1 0 -10 0' : 'M 14 -7 V 7';
  const transform = `${target ? 'rotate(180) ' : ''}scale(${scale})`;
  return { type: 'path', d: `${count} ${minimum}`, transform, fill: 'var(--notes-color-panel)', 'stroke-width': Math.min(2.4, 1.6 / scale) };
}

const markerLength = (kind: string) => kind.startsWith('zero_') ? 23 : 14;

function markers(edge: Relationship, scale = 1) {
  return { sourceMarker: marker(edge.arrowTypeStart, scale), targetMarker: marker(edge.arrowTypeEnd, scale, true) };
}

interface Connection {
  link: dia.Link;
  edge: Relationship;
  scale: number;
  initial: ElkPoint[];
  points: ElkPoint[];
  compact?: ReturnType<typeof edgeLabel>;
}

interface SavedRoute {
  points: ElkPoint[];
  label?: { distance: number; offset: ElkPoint };
}

function snapshot({ link, points }: Connection): SavedRoute {
  const position = link.label(0)?.position;
  if (typeof position !== 'object' || typeof position.offset !== 'object') return { points };
  return { points, label: { distance: position.distance ?? 0.5, offset: position.offset } };
}

// Reuse saved paths only when their endpoints still meet the rendered boxes.
// Fonts or the sizes of the tables can change even with the same diagram source.
function usable(saved: SavedRoute | undefined, a: g.Rect, b: g.Rect, page: g.Rect) {
  const point = (p: ElkPoint) => p && Number.isFinite(p.x) && Number.isFinite(p.y);
  const touches = (box: g.Rect, p: ElkPoint) =>
    box.clone().inflate(1).containsPoint(p) && !box.clone().inflate(-1).containsPoint(p);
  if (!saved || !Array.isArray(saved.points) || saved.points.length < 2) return false;
  const { points, label } = saved;
  return points.every((p) => point(p) && page.containsPoint(p)) &&
    touches(a, points[0]) && touches(b, points[points.length - 1]) &&
    (!label || (Number.isFinite(label.distance) && point(label.offset)));
}

// A new route can put the old label under a table. Prefer a free stretch of the same line,
// then a spot beside it. A crossing with another line is better than hiding the label.
function positionLabels(connections: Connection[], paper: dia.Paper, boxes: dia.Element[], page: g.Rect,
  changed: Set<Connection>, fresh: Set<Connection>) {
  const corner = page.corner();
  const occupied = boxes.map((box) => box.getBBox().inflate(4));
  const paths = connections.map(({ link, edge, scale }) => {
    const view = link.findView(paper);
    const start = Math.max(1, markerLength(edge.arrowTypeStart) * scale - 6);
    const end = Math.max(1, markerLength(edge.arrowTypeEnd) * scale - 6);
    occupied.push(g.Rect.fromPointUnion(view.sourcePoint, view.getPointAtLength(start))!.inflate(8),
      g.Rect.fromPointUnion(view.targetPoint, view.getPointAtLength(-end))!.inflate(8));
    return new g.Polyline([view.sourcePoint, ...view.route, view.targetPoint]);
  });

  // Labels already on the page get first choice. Moving a line past a label
  // should not send that label to a different part of the diagram.
  const retained = new Set<Connection>();
  const byChange = [...connections].sort((a, b) => Number(changed.has(a)) - Number(changed.has(b)));
  for (const connection of byChange) {
    const { link } = connection;
    const label = link.label(0);
    if (!label?.size || typeof label.position !== 'object' || fresh.has(connection)) continue;
    const { width: w, height: h } = label.size;
    const view = link.findView(paper);
    const { x, y } = view.getLabelCoordinates(label.position);
    const rect = new g.Rect(x - w / 2, y - h / 2, w, h);
    if (!page.containsRect(rect) || occupied.some((area) => area.intersect(rect))) {
      const shift = labelOffset({ x, y }, w, h, occupied, page, 0.5);
      if (!shift || Math.hypot(shift.x, shift.y) > 16) continue;
      const at = view.getPointAtRatio(label.position.distance ?? 0.5);
      const offset = { x: x + shift.x - at.x, y: y + shift.y - at.y };
      link.label(0, { position: { offset } });
      rect.offset(shift);
    }
    retained.add(connection);
    occupied.push(rect);
  }
  connections.forEach((connection, index) => {
    if (retained.has(connection)) return;
    const { link } = connection;
    const label = link.label(0);
    if (!label?.size) return;
    const view = link.findView(paper);
    const { width: w, height: h } = label.size;
    const candidates = [0.5, 0.4, 0.6, 0.3, 0.7, 0.2, 0.8, 0.1, 0.9];
    if (!changed.has(connection)) candidates.unshift(label.preferred);
    const offsets = [
      { x: 0, y: 0 }, { x: w / 2 + 10, y: 0 }, { x: -w / 2 - 10, y: 0 },
      { x: 0, y: h / 2 + 10 }, { x: 0, y: -h / 2 - 10 },
    ];
    function place(rect: g.Rect, distance: number, offset: ElkPoint) {
      occupied.push(rect);
      link.label(0, { position: { distance, offset } });
    }
    let fallback;
    const points = candidates.map((distance) => ({ distance, point: view.getPointAtRatio(distance) }));
    for (const candidate of offsets) {
      for (const { distance, point: { x, y } } of points) {
        // Near the page edge, moving the label a few units inward can keep
        // it on its own connector instead of over a parallel line.
        const left = Math.max(page.x, Math.min(corner.x - w, x - w / 2 + candidate.x));
        const top = Math.max(page.y, Math.min(corner.y - h, y - h / 2 + candidate.y));
        const rect = new g.Rect(left, top, w, h);
        if (!page.containsRect(rect) || occupied.some((area) => area.intersect(rect))) continue;
        const offset = { x: left + w / 2 - x, y: top + h / 2 - y };
        if (!paths.some((path, i) => i !== index && g.intersection.polylineWithRect(path, rect))) return place(rect, distance, offset);
        fallback ??= () => place(rect, distance, offset);
      }
    }
    if (fallback) return fallback();
    const mid = view.getPointAtRatio(0.5);
    const offset = labelOffset(mid, w, h, occupied, page);
    if (offset) place(new g.Rect(mid.x - w / 2 + offset.x, mid.y - h / 2 + offset.y, w, h), 0.5, offset);
  });
}

// Keep readers' table positions when the routing rules change. Reusing older
// paths would also bring back crossings introduced by a small move.
const routingVersion = 3;
function savedLayout(key: string): { positions: Record<string, ElkPoint>; routes?: Record<string, SavedRoute> } {
  try {
    const data = JSON.parse(localStorage.getItem(key) ?? '{}') ?? {};
    if (!data.positions) return { positions: data };
    return data.routingVersion === routingVersion ? data : { positions: data.positions };
  } catch {
    return { positions: {} };
  }
}

export async function drawER(diagram: HTMLElement, { nodes, edges, direction }: Diagram, key: string) {
  // Leave groups and unsupported decorations to Mermaid so that the demo cannot hide information.
  if (!nodes.length || nodes.some((node) => node.shape !== 'erBox')) return;
  if (nodes.some((node) => [...node.cssCompiledStyles ?? [], ...node.cssStyles ?? []]
    .some((style) => !/^stroke(-width)?\s*:/.test(style)))) return;
  if (edges.some((edge) => edge.arrowTypeStart === 'md_parent' || edge.arrowTypeEnd === 'md_parent')) return;
  const boxes = nodes.map(entity);
  const margin = 36;
  const layout = await autoLayout({
    id: 'root',
    layoutOptions: {
      'elk.algorithm': 'layered', 'elk.direction': directions[direction],
      'elk.padding': `[top=${margin},left=${margin},bottom=${margin},right=${margin}]`,
      'elk.spacing.nodeNode': '40', 'elk.layered.spacing.nodeNodeBetweenLayers': '30',
      'elk.layered.spacing.edgeNodeBetweenLayers': '28',
    },
    children: boxes.map((box) => ({ id: String(box.id), ...box.size() })),
    edges: edges.map(({ id, start, end, label }) => ({
      id, sources: [start], targets: [end], labels: label ? [edgeLabel(label)] : [],
    })),
  });

  const initialPage = new g.Rect(0, 0, layout.width!, layout.height!);
  const original = new Map(layout.children!.map((node) => [node.id, node]));
  const routes = new Map(layout.edges!.map((path) => [path.id, path]));
  const graph = new dia.Graph({}, { cellNamespace: shapes });
  const paper = new dia.Paper({
    model: graph, cellViewNamespace: shapes, width: '100%', height: 'auto', async: false,
    interactive: (view) => view.model.isElement(),
  });
  function sizePaper({ x, y, width, height }: g.Rect) {
    paper.svg.setAttribute('viewBox', `${x} ${y} ${width} ${height}`);
    paper.el.style.setProperty('--notes-er-width', `${width}px`);
    paper.el.style.aspectRatio = `${width} / ${height}`;
  }
  sizePaper(initialPage);
  diagram.replaceChildren(paper.el);
  diagram.dataset.notesEr = '';
  const saved = savedLayout(key);
  function place(box: dia.Element, point?: ElkPoint) {
    const node = original.get(String(box.id))!;
    const x = point && Number.isFinite(point.x) ? point.x : node.x!;
    const y = point && Number.isFinite(point.y) ? point.y : node.y!;
    box.position(x, y);
  }
  for (const box of boxes) place(box);
  graph.addCells(boxes);
  const bounds = () => new Map(boxes.map((box) => [box.id, box.getBBox()]));
  const initialBounds = bounds();
  let current = initialBounds;
  const controls: ERLayout = { reset };
  let page = initialPage;
  let dragStart: g.Rect | undefined;
  let resizing = false;

  const tableBounds = () => initialPage.union(g.Rect.fromRectUnion(...current.values())!.inflate(8));

  // Growing left or up changes the viewBox origin, so the other tables and
  // their saved paths can keep their coordinates. Unused space falls away again.
  function resize(next: g.Rect) {
    // JointJS's fallback can put a bend outside the routing area, particularly
    // when a table at the edge has a relationship to itself.
    for (const { points } of connections) {
      if (!points.every((point) => next.containsPoint(point))) {
        next = next.union(g.Rect.fromPointUnion(...points)!.inflate(8));
      }
    }
    if (next.equals(page)) return;
    page = next;
    sizePaper(page);
    resizing = !!dragStart;
    controls.onResize?.(resizing);
  }

  // Retain the exact attachment points and bends for every untouched relationship and for reset.
  const connections = edges.map((edge) => {
    const path = routes.get(edge.id)!;
    const { startPoint, endPoint, bendPoints = [] } = path.sections![0];
    const initial = [startPoint, ...bendPoints, endPoint];
    const label = path.labels?.[0];
    const link = new shapes.standard.Link({
      id: edge.id, z: 0, ...fixedRoute(edge.start, edge.end, current, initial),
      connector: { name: 'rounded', args: { radius: 8 } },
      attrs: {
        line: {
          stroke: 'var(--notes-color-muted)', strokeWidth: 1.6,
          strokeDasharray: edge.pattern === 'dashed' ? '6 4' : 'none',
          ...markers(edge),
        },
      },
    });
    graph.addCell(link);
    if (label) {
      const view = paper.findViewByModel<dia.LinkView>(link);
      const distance = view.getClosestPointRatio({ x: label.x! + label.width! / 2, y: label.y! + label.height! / 2 });
      link.appendLabel({
        position: { distance, offset: { x: 0, y: 0 } }, preferred: distance, size: { width: label.width!, height: label.height! },
        attrs: {
          text: { text: label.text, fill: 'var(--notes-color-body)', fontSize: 14, lineHeight: 18 },
          rect: { fill: 'var(--notes-color-panel)', width: 'calc(w+8)', x: 'calc(x-4)' },
        },
      });
    }
    // A fixed second width avoids rewrapping individual words on every pixel of a drag.
    const compact = label ? edgeLabel(edge.label, 128) : undefined;
    return { link, edge, initial, points: initial, scale: 1, compact };
  });

  function draw(connection: Connection, points: ElkPoint[]) {
    const { link, edge, compact } = connection;
    link.set(fixedRoute(edge.start, edge.end, current, points));
    connection.points = points;
    // JointJS caches a marker definition for each size. A fixed set bounds the cache during a drag.
    const size = markerLength(edge.arrowTypeStart) + markerLength(edge.arrowTypeEnd);
    const gap = points.length === 2 ? Math.hypot(points[1].x - points[0].x, points[1].y - points[0].y) : Infinity;
    const scale = [1, 0.75, 0.5, 0.375].find((s) => size * s + 3 <= gap) ?? 0.25;
    if (scale !== connection.scale) link.attr({ line: markers(edge, scale) });
    connection.scale = scale;

    // On a short horizontal link, an extra line of text can keep the label
    // between its own tables instead of on a neighbouring relationship.
    const normal = routes.get(edge.id)!.labels?.[0];
    if (!normal || !compact) return;
    const short = points !== connection.initial && points[0].y === points[1].y &&
      compact.width + 8 <= gap && gap < normal.width! + 8;
    const label = short ? compact : normal;
    if (link.label(0).attrs?.text?.text !== label.text) {
      link.label(0, {
        size: { width: label.width!, height: label.height! }, attrs: { text: { text: label.text } },
        position: { distance: 0.5, offset: { x: 0, y: 0 } },
      });
    }
  }

  function movedBoxes() {
    return boxes.filter(({ id }) => !current.get(id)!.equals(initialBounds.get(id)!));
  }

  function restore(connection: Connection, { points, label }: SavedRoute) {
    draw(connection, points);
    if (label && connection.link.label(0)) {
      const { x, y } = label.offset;
      connection.link.label(0, { position: { distance: label.distance, offset: { x, y } } });
    }
  }

  function drawInitial(connection: Connection, points = connection.initial) {
    draw(connection, points);
    const { link } = connection;
    const label = link.label(0);
    if (label) link.label(0, { position: { distance: label.preferred, offset: { x: 0, y: 0 } } });
  }

  const initialEnds = connections.flatMap(({ initial }) => [initial[0], initial[initial.length - 1]]);
  const nudgeDistance = 40;
  const across = direction === 'LR' || direction === 'RL' ? 'y' : 'x';
  const inOriginalLane = (id: string) => Math.abs(current.get(id)![across] - initialBounds.get(id)![across]) < nudgeDistance;

  // A table may briefly cross another relationship on the way to its destination.
  // Give it back its previous path as soon as the table has passed.
  const displaced = new Map<Connection, SavedRoute>();
  function update(active?: dia.Element) {
    const before = current;
    // JointJS snaps a drag to whole units, but ELK can place a box between them.
    if (active && active.position().equals(initialBounds.get(active.id)!.origin().snapToGrid(1))) place(active);
    current = bounds();
    if (active && before.get(active.id)!.equals(current.get(active.id)!)) return;
    if (active && current.get(active.id)!.equals(initialBounds.get(active.id)!) && !movedBoxes().length) {
      displaced.clear();
      for (const connection of connections) drawInitial(connection);
      resize(initialPage);
      return;
    }
    const moved = active ? [active] : movedBoxes();
    const travel = active ? active.position().distance(before.get(active.id)!) : Infinity;
    // A fast pointer can cover an entire nudge in one event.
    const nudge = !!active && active.position().distance(dragStart ?? initialBounds.get(active.id)!) < nudgeDistance;
    const hasMovedEnd = ({ start, end }: Relationship) => moved.some(({ id }) => start === id || end === id);
    const obstacles = moved.map((box) => box.getBBox().inflate(4));
    const blocked = (points: ElkPoint[]) => {
      const line = new g.Polyline(points);
      return obstacles.some((box) => g.intersection.polylineWithRect(line, box));
    };
    const changed = new Set<Connection>();
    const fresh = new Set<Connection>();
    const used: ElkPoint[] = [];
    const paths: ElkPoint[][] = [];
    function reserve(points: ElkPoint[]) {
      used.push(points[0], points[points.length - 1]);
      paths.push(points);
    }
    for (const connection of connections) {
      const { edge } = connection;
      const attached = hasMovedEnd(edge);
      const prior = displaced.get(connection);
      if (prior && !blocked(prior.points)) {
        restore(connection, prior);
        displaced.delete(connection);
      }
      if (attached || blocked(connection.points)) {
        if (!attached && !prior) displaced.set(connection, snapshot(connection));
        changed.add(connection);
      } else {
        reserve(connection.points);
      }
    }
    const area = tableBounds();
    const router = detourRouter(current.values(), area);
    for (const connection of changed) {
      const { link, edge, points } = connection;
      // Moving along a column (or row) should keep ELK's spacing as long as
      // the bends still fit, even after a detour put a line on another side.
      const attached = hasMovedEnd(edge);
      const aligned = attached && inOriginalLane(edge.start) && inOriginalLane(edge.end);
      const previous = aligned || (active && attached) ? {
        points: aligned ? connection.initial : points,
        boxes: aligned ? initialBounds : before,
        nudge: aligned || nudge, travel,
        separation: aligned ? initialSeparation(connection.initial, initialEnds) : undefined,
        startSpace: markerLength(edge.arrowTypeStart) + 2, endSpace: markerLength(edge.arrowTypeEnd) + 2,
      } : undefined;
      const result = route(link, paper, current, used, router, previous);
      if (!previous?.nudge) separateBends(result, paths, current, travel);
      if (aligned) drawInitial(connection, result);
      else draw(connection, result);
      if (!previous || (!previous.nudge && travel > 24)) fresh.add(connection);
      reserve(result);
    }
    resize(area);
    positionLabels(connections, paper, boxes, page, changed, fresh);
  }

  // Two equally short routes can go around different sides of a table. Remember
  // the visible one so that a reload cannot undo the reader's arrangement.
  for (const box of boxes) if (saved.positions[box.id]) place(box, saved.positions[box.id]);
  current = bounds();
  if (movedBoxes().length) {
    const area = tableBounds();
    // A saved detour can use the same outer margin as the automatic layout.
    const limit = area.clone().inflate(margin);
    const stored = saved.routes;
    if (stored && connections.every(({ edge }) =>
      usable(stored[edge.id], current.get(edge.start)!, current.get(edge.end)!, limit))) {
      for (const connection of connections) restore(connection, stored[connection.edge.id]);
      resize(area);
    } else update();
    displaced.clear();
  }

  function save() {
    dragStart = undefined;
    if (resizing) controls.onResize?.(false);
    resizing = false;
    displaced.clear();
    const moved = movedBoxes();
    try {
      if (moved.length) {
        const positions = Object.fromEntries(moved.map((box) => [box.id, box.position()]));
        const routes = Object.fromEntries(connections.map((c) => [c.edge.id, snapshot(c)]));
        localStorage.setItem(key, JSON.stringify({ routingVersion, positions, routes }));
      } else localStorage.removeItem(key);
    } catch {
      // Dragging still works when the browser blocks storage.
    }
  }
  paper.on('element:pointerdown', (view: dia.ElementView) => { dragStart = current.get(view.model.id); });
  paper.on('element:pointermove', (view: dia.ElementView) => update(view.model));
  paper.on('element:pointerup', save);
  for (const box of boxes) {
    const view = paper.findViewByModel(box);
    view.el.addEventListener('keydown', (event) => {
      const step = event.shiftKey ? 32 : 8;
      const { x, y } = box.position();
      const arrows: Record<string, ElkPoint> = {
        ArrowLeft: { x: x - step, y }, ArrowRight: { x: x + step, y },
        ArrowUp: { x, y: y - step }, ArrowDown: { x, y: y + step },
      };
      if (!arrows[event.key]) return;
      event.preventDefault();
      place(box, arrows[event.key]);
      update(box);
      save();
    });
  }
  function reset() {
    for (const box of boxes) place(box);
    current = bounds();
    for (const connection of connections) drawInitial(connection);
    resize(initialPage);
    save();
  }
  return controls;
}
