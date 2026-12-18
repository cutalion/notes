import type { dia, g } from '@joint/core';

type Point = dia.Point;
type Interval = [number, number];

// The nearest free point is either the preferred point or an end of an excluded interval.
function nearest(low: number, high: number, preferred: number, blocked: Interval[]) {
  const candidates = [preferred, low, high, ...blocked.flat()];
  return candidates.sort((x, y) => Math.abs(x - preferred) - Math.abs(y - preferred)).find((position) =>
    position >= low && position <= high && !blocked.some(([lo, hi]) => position > lo && position < hi));
}

// When the gap has room only for the markers, look just beyond the boxes and
// other labels. Each free region starts or ends at one of their borders.
export function labelOffset(mid: Point, w: number, h: number, occupied: g.Rect[], page: g.Rect) {
  const areas = occupied.map((rect) => rect.clone().inflate(w / 2 + 6, h / 2 + 6));
  const rows = [mid.y, h / 2, page.height - h / 2, ...areas.flatMap((area) => [area.y, area.corner().y])];
  let best = Infinity;
  let offset;
  for (const y of rows) {
    if (y < h / 2 || y > page.height - h / 2 || Math.abs(y - mid.y) >= best) continue;
    const blocked = areas.filter((area) => area.y < y && area.corner().y > y);
    const x = nearest(w / 2, page.width - w / 2, mid.x, blocked.map((area) => [area.x, area.corner().x]));
    if (x === undefined) continue;
    // Prefer a label aligned with the gap over a diagonal offset.
    const distance = Math.abs(x - mid.x) + Math.abs(y - mid.y);
    if (distance < best) {
      best = distance;
      offset = { x: x - mid.x, y: y - mid.y };
    }
  }
  return offset;
}

// Leave a larger gap between relationships when there is room on the same face.
function lane(low: number, high: number, preferred: number, marks: number[], obstacles: Interval[] = []) {
  for (const space of [40, 20, 16]) {
    const blocked = obstacles.concat(marks.map((p): Interval => [p - space, p + space]));
    const value = nearest(low, high, preferred, blocked);
    if (value !== undefined) return value;
  }
}

function marksOn(used: Point[], axis: 'x' | 'y', start: number, end: number) {
  const across = axis === 'x' ? 'y' : 'x';
  return used.filter((p) => Math.abs(p[axis] - start) < 1 || Math.abs(p[axis] - end) < 1).map((p) => p[across]);
}

// A straight line needs the same coordinate on both faces. Restrict the overlap to
// the flat parts of the borders so that the markers stay clear of the rounded corners.
function straight(a: g.Rect, b: g.Rect, obstacles: g.Rect[], used: Point[]) {
  const horizontal = a.x + a.width <= b.x || b.x + b.width <= a.x;
  const along = horizontal ? 'x' : 'y';
  const across = horizontal ? 'y' : 'x';
  const forward = a[along] < b[along];
  const start = forward ? a.corner()[along] : a[along];
  const finish = forward ? b[along] : b.corner()[along];
  const gap = forward ? finish - start : start - finish;
  const low = Math.max(a[across], b[across]) + 12;
  const high = Math.min(a.corner()[across], b.corner()[across]) - 12;
  if (gap <= 0 || low > high) return;

  // A table across the middle of the gap may still leave a clear path to either side.
  const blocked: Interval[] = [];
  for (const box of obstacles) {
    if (box[along] < Math.max(start, finish) && box.corner()[along] > Math.min(start, finish)) {
      blocked.push([box[across] - 8, box.corner()[across] + 8]);
    }
  }

  const size = horizontal ? 'height' : 'width';
  const center = (a[size] < b[size] ? a : b).center()[across];
  const preferred = center < low || center > high ? (low + high) / 2 : center;
  const value = lane(low, high, preferred, marksOn(used, along, start, finish), blocked);
  if (value === undefined) return;
  const point = (position: number) => horizontal ? { x: position, y: value } : { x: value, y: position };
  return { start: point(start), end: point(finish), gap };
}

export function endpoint(id: dia.Cell.ID, origin: Point, point: Point, connection = 'anchor') {
  const args = { dx: point.x - origin.x, dy: point.y - origin.y, useModelGeometry: true };
  return { id, anchor: { name: 'topLeft', args }, connectionPoint: { name: connection, args: { useModelGeometry: true } } };
}

// For a diagonal or obstructed connection, JointJS can choose any side. A point
// just inside the nearest corner shortens both legs without crowding the markers.
function near(a: g.Rect, b: g.Rect, used: Point[]) {
  const { x, y } = b.center();
  const corner = a.corner();
  const dx = Math.max(a.x + 12, Math.min(corner.x - 12, x));
  const dy = Math.max(a.y + 12, Math.min(corner.y - 12, y));
  return {
    x: lane(a.x + 12, corner.x - 12, dx, marksOn(used, 'y', a.y, corner.y)) ?? dx,
    y: lane(a.y + 12, corner.y - 12, dy, marksOn(used, 'x', a.x, corner.x)) ?? dy,
  };
}

// JointJS searches an unbounded grid by default. Keep bends inside the SVG
// even if the shortest detour would go behind the edge of the canvas.
export function detourRouter(boxes: Iterable<g.Rect>, page: g.Rect) {
  const padding = 24;
  const padded = Array.from(boxes, (box) => box.clone().inflate(padding));
  const isPointObstacle = (p: Point) => !page.containsPoint(p) || padded.some((box) => box.containsPoint(p));
  return { name: 'manhattan', args: { padding, step: 16, maximumLoops: 6000, isPointObstacle } };
}

export function route(link: dia.Link, boxes: Map<dia.Cell.ID, g.Rect>, used: Point[], router: ReturnType<typeof detourRouter>) {
  const from = link.source().id!;
  const to = link.target().id!;
  const a = boxes.get(from)!;
  const b = boxes.get(to)!;
  const obstacles = [...boxes.values()].filter((box) => box !== a && box !== b);
  const direct = straight(a, b, obstacles, used);
  if (direct) {
    link.set({
      source: endpoint(from, a, direct.start),
      target: endpoint(to, b, direct.end),
      vertices: [], router: { name: 'normal' },
    });
    return direct.gap;
  }
  link.set({
    source: endpoint(from, a, near(a, b, used), 'bbox'),
    target: endpoint(to, b, near(b, a, used), 'bbox'),
    vertices: [], router,
  });
}
