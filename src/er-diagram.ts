import { dia, g, shapes } from '@joint/core';
import ELK, { type ElkPoint, type ElkNode } from 'elkjs/lib/elk-api.js';
import workerUrl from 'elkjs/lib/elk-worker.min.js?url';
import type { EntityNode } from 'mermaid/dist/diagrams/er/erTypes.js';
import { detourRouter, endpoint, labelOffset, route } from './er-routing';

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

function edgeLabel(label: string) {
  const lines = wrap(label, 168);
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
  rerouted: boolean;
}

// A new route can put the old label under a table. Prefer a free stretch of the same line,
// then a spot beside it. A crossing with another line is better than hiding the label.
function positionLabels(connections: Connection[], paper: dia.Paper, boxes: dia.Element[], page: g.Rect) {
  const occupied = boxes.map((box) => box.getBBox().inflate(4));
  const paths = connections.map(({ link, edge, scale }) => {
    const view = link.findView(paper);
    const start = Math.max(1, markerLength(edge.arrowTypeStart) * scale - 6);
    const end = Math.max(1, markerLength(edge.arrowTypeEnd) * scale - 6);
    occupied.push(g.Rect.fromPointUnion(view.sourcePoint, view.getPointAtLength(start))!.inflate(8),
      g.Rect.fromPointUnion(view.targetPoint, view.getPointAtLength(-end))!.inflate(8));
    return new g.Polyline([view.sourcePoint, ...view.route, view.targetPoint]);
  });

  connections.forEach(({ link, rerouted }, index) => {
    const label = link.label(0);
    if (!label?.size) return;
    const view = link.findView(paper);
    const { width: w, height: h } = label.size;
    const candidates = [0.5, 0.4, 0.6, 0.3, 0.7, 0.2, 0.8, 0.1, 0.9];
    if (!rerouted) candidates.unshift(label.preferred);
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
    for (const offset of offsets) {
      for (const { distance, point: { x, y } } of points) {
        const rect = new g.Rect(x - w / 2 + offset.x, y - h / 2 + offset.y, w, h);
        if (!page.containsRect(rect) || occupied.some((area) => area.intersect(rect))) continue;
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

function savedPositions(key: string): Record<string, ElkPoint> {
  try {
    return JSON.parse(localStorage.getItem(key) ?? '{}') ?? {};
  } catch {
    return {};
  }
}

export async function drawER(diagram: HTMLElement, { nodes, edges, direction }: Diagram, key: string) {
  // Leave groups and unsupported decorations to Mermaid so that the demo cannot hide information.
  if (!nodes.length || nodes.some((node) => node.shape !== 'erBox')) return;
  if (nodes.some((node) => [...node.cssCompiledStyles ?? [], ...node.cssStyles ?? []]
    .some((style) => !/^stroke(-width)?\s*:/.test(style)))) return;
  if (edges.some((edge) => edge.arrowTypeStart === 'md_parent' || edge.arrowTypeEnd === 'md_parent')) return;
  const boxes = nodes.map(entity);
  const layout = await autoLayout({
    id: 'root',
    layoutOptions: {
      'elk.algorithm': 'layered', 'elk.direction': directions[direction],
      'elk.padding': '[top=36,left=36,bottom=36,right=36]',
      'elk.spacing.nodeNode': '40', 'elk.layered.spacing.nodeNodeBetweenLayers': '30',
      'elk.layered.spacing.edgeNodeBetweenLayers': '28',
    },
    children: boxes.map((box) => ({ id: String(box.id), ...box.size() })),
    edges: edges.map(({ id, start, end, label }) => ({
      id, sources: [start], targets: [end], labels: label ? [edgeLabel(label)] : [],
    })),
  });

  const width = layout.width!;
  const height = layout.height!;
  const page = new g.Rect(0, 0, width, height);
  const original = new Map(layout.children!.map((node) => [node.id, node]));
  const routes = new Map(layout.edges!.map((path) => [path.id, path]));
  const graph = new dia.Graph({}, { cellNamespace: shapes });
  const paper = new dia.Paper({
    model: graph, cellViewNamespace: shapes, width: '100%', height: 'auto', async: false,
    interactive: (view) => view.model.isElement(),
    restrictTranslate: { x: 8, y: 8, width: width - 16, height: height - 16 },
  });
  paper.svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
  paper.el.style.setProperty('--notes-er-width', `${width}px`);
  paper.el.style.aspectRatio = `${width} / ${height}`;
  diagram.replaceChildren(paper.el);
  diagram.dataset.notesEr = '';
  const saved = savedPositions(key);
  function place(box: dia.Element, point?: ElkPoint) {
    const node = original.get(String(box.id))!;
    const x = point && Number.isFinite(point.x) ? point.x : node.x!;
    const y = point && Number.isFinite(point.y) ? point.y : node.y!;
    box.position(Math.max(8, Math.min(width - node.width! - 8, x)), Math.max(8, Math.min(height - node.height! - 8, y)));
  }
  for (const box of boxes) place(box);
  graph.addCells(boxes);

  // Retain the exact attachment points and bends for every untouched relationship and for reset.
  const connections = edges.map((edge) => {
    const path = routes.get(edge.id)!;
    const { startPoint, endPoint, bendPoints = [] } = path.sections![0];
    const automatic = {
      source: endpoint(edge.start, graph.getCell(edge.start).getBBox(), startPoint),
      target: endpoint(edge.end, graph.getCell(edge.end).getBBox(), endPoint),
      vertices: bendPoints, router: { name: 'normal' },
    };
    const label = path.labels?.[0];
    const link = new shapes.standard.Link({
      id: edge.id, z: 0, ...automatic,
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
        position: { distance }, preferred: distance, size: { width: label.width!, height: label.height! },
        attrs: {
          text: { text: label.text, fill: 'var(--notes-color-body)', fontSize: 14, lineHeight: 18 },
          rect: { fill: 'var(--notes-color-panel)', width: 'calc(w+8)', x: 'calc(x-4)' },
        },
      });
    }
    const line = new g.Polyline([startPoint, ...bendPoints, endPoint]);
    return { link, edge, automatic, line, startPoint, endPoint, scale: 1, rerouted: false };
  });

  // A move can also block a link between two other boxes. Reserve unchanged
  // endpoints first so that moving an entity and reloading give the same routes.
  function settle() {
    const bounds = new Map(boxes.map((box) => [box.id, box.getBBox()]));
    const moved = boxes.filter((box) => {
      const node = original.get(String(box.id))!;
      const { x, y } = box.position();
      return x !== node.x || y !== node.y;
    });
    const used: ElkPoint[] = [];
    const router = detourRouter(bounds.values(), page);
    for (const connection of connections) {
      const { edge, line, startPoint, endPoint } = connection;
      const blocked = moved.some((box) => edge.start === box.id || edge.end === box.id ||
        g.intersection.polylineWithRect(line, box.getBBox().inflate(4)));
      if (!blocked) {
        used.push(startPoint, endPoint);
        if (connection.rerouted) connection.link.set(connection.automatic);
      }
      connection.rerouted = blocked;
    }
    for (const connection of connections) {
      const { link, edge, rerouted } = connection;
      let gap;
      if (rerouted) {
        gap = route(link, bounds, used, router);
        const view = link.findView(paper);
        used.push(view.sourcePoint, view.targetPoint);
      }
      // JointJS caches a marker definition for each size. A fixed set keeps it bounded during a drag.
      const size = markerLength(edge.arrowTypeStart) + markerLength(edge.arrowTypeEnd);
      const scale = gap ? [1, 0.75, 0.5, 0.375].find((s) => size * s + 3 <= gap) ?? 0.25 : 1;
      if (connection.scale !== scale) {
        link.attr({ line: markers(edge, scale) });
        connection.scale = scale;
      }
    }
    if (moved.length) {
      positionLabels(connections, paper, boxes, page);
    } else {
      for (const { link } of connections) {
        const label = link.label(0);
        if (label) link.label(0, { position: { distance: label.preferred, offset: 0 } });
      }
    }
    return moved;
  }

  for (const box of boxes) if (saved[box.id]) place(box, saved[box.id]);
  if (Object.keys(saved).length) settle();
  function save() {
    const positions = settle().map((box) => [box.id, box.position()]);
    try {
      if (positions.length) localStorage.setItem(key, JSON.stringify(Object.fromEntries(positions)));
      else localStorage.removeItem(key);
    } catch {
      // Dragging still works when the browser blocks storage.
    }
  }
  paper.on('element:pointermove', settle);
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
      save();
    });
  }
  return () => {
    for (const box of boxes) place(box);
    save();
  };
}
