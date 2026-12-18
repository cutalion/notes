import { g, type dia } from '@joint/core';

type Point = dia.Point;
type Interval = [number, number];
type Bounds = Map<dia.Cell.ID, g.Rect>;
interface PreviousRoute {
  points: Point[];
  boxes: Bounds;
  travel: number;
  nudge: boolean;
  startSpace: number;
  endSpace: number;
}

// The nearest free point is either the preferred point or an end of an excluded interval.
function nearest(low: number, high: number, preferred: number, blocked: Interval[]) {
  const candidates = [preferred, low, high, ...blocked.flat()];
  return candidates.sort((x, y) => Math.abs(x - preferred) - Math.abs(y - preferred)).find((position) =>
    position >= low && position <= high && !blocked.some(([lo, hi]) => position > lo && position < hi));
}

// When the gap has room only for the markers, look just beyond the boxes and
// other labels. Each free region starts or ends at one of their borders.
export function labelOffset(mid: Point, w: number, h: number, occupied: g.Rect[], page: g.Rect, padding = 6) {
  const areas = occupied.map((rect) => rect.clone().inflate(w / 2 + padding, h / 2 + padding));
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
function straight(a: g.Rect, b: g.Rect, obstacles: g.Rect[], used: Point[], previous?: PreviousRoute) {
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
  const marks = marksOn(used, along, start, finish);
  // A small change in the overlap should slide a straight line along the edge,
  // without snapping it to the opposite side of another relationship.
  let value;
  if (previous?.points.length === 2 && previous.points[0][across] === previous.points[1][across]) {
    const prior = previous.points[0][across];
    const target = Math.max(prior - previous.travel, Math.min(prior + previous.travel, preferred));
    value = nearest(low, high, target, blocked.concat(marks.map((p): Interval => [p - 16, p + 16])));
  } else value = lane(low, high, preferred, marks, blocked);
  if (value === undefined) return;
  const point = (position: number) => horizontal ? { x: position, y: value } : { x: value, y: position };
  return [point(start), point(finish)];
}

function endpoint(id: dia.Cell.ID, origin: Point, point: Point, connection = 'anchor') {
  const args = { dx: point.x - origin.x, dy: point.y - origin.y, useModelGeometry: true };
  return { id, anchor: { name: 'topLeft', args }, connectionPoint: { name: connection, args: { useModelGeometry: true } } };
}

// Store just the resulting points. Leaving the grid router on a live link makes
// JointJS search again even when a single pixel is added to the last segment.
export function fixedRoute(from: string, to: string, boxes: Bounds, points: Point[]) {
  return {
    source: endpoint(from, boxes.get(from)!, points[0]),
    target: endpoint(to, boxes.get(to)!, points[points.length - 1]),
    vertices: points.slice(1, -1), router: { name: 'normal' },
  };
}

// Only the segment next to the moving box and its adjoining bend need to move.
// Keep their orientation until a segment doubles back or runs into a box.
function stretch(route: PreviousRoute, a: g.Rect, b: g.Rect, beforeA: g.Rect, beforeB: g.Rect, obstacles: g.Rect[]) {
  const { points: previous, startSpace, endSpace } = route;
  if (previous.length < 3) return;
  const points = previous.map(({ x, y }) => ({ x, y }));
  function move(i: number, next: number, dx: number, dy: number) {
    if (!dx && !dy) return;
    const end = points[i];
    const bend = points[next];
    const axis = Math.abs(end.x - bend.x) < 1 ? 'y' : 'x';
    const direction = Math.sign(bend[axis] - end[axis]);
    if (axis === 'y') bend.x += dx;
    else bend.y += dy;
    end.x += dx;
    end.y += dy;
    // A bar needs less space than a crow's foot with a circle. Let the crossbar
    // slide between the two markers as the tables get closer together.
    const space = Math.min(i === 0 ? startSpace : endSpace, Math.abs(previous[next][axis] - previous[i][axis]));
    if (points.length >= 4 && direction * (bend[axis] - end[axis]) < space) {
      bend[axis] = end[axis] + direction * space;
      points[2 * next - i][axis] = bend[axis];
    }
  }
  if (a === b) {
    for (const p of points) {
      p.x += a.x - beforeA.x;
      p.y += a.y - beforeA.y;
    }
  } else {
    move(0, 1, a.x - beforeA.x, a.y - beforeA.y);
    move(points.length - 1, points.length - 2, b.x - beforeB.x, b.y - beforeB.y);
  }
  for (let i = 1; i < points.length; i++) {
    const axis = Math.abs(previous[i].x - previous[i - 1].x) < 1 ? 'y' : 'x';
    const old = previous[i][axis] - previous[i - 1][axis];
    const length = (points[i][axis] - points[i - 1][axis]) * Math.sign(old);
    const minimum = i === 1 ? startSpace : i === points.length - 1 ? endSpace : 8;
    if (length < Math.min(minimum, Math.abs(old))) return;
  }
  const line = new g.Polyline(points);
  if ([a, b].some((box) => g.intersection.polylineWithRect(line, box.clone().inflate(-1)))) return;
  if (obstacles.some((box) => g.intersection.polylineWithRect(line, box.clone().inflate(4)))) return;
  return points;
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
  return { page, manhattan: { name: 'manhattan', args: { padding, step: 16, maximumLoops: 6000, isPointObstacle } } };
}

export function route(link: dia.Link, paper: dia.Paper, boxes: Bounds, used: Point[], router: ReturnType<typeof detourRouter>,
  previous?: PreviousRoute) {
  const from = link.source().id!;
  const to = link.target().id!;
  const a = boxes.get(from)!;
  const b = boxes.get(to)!;
  const obstacles = [...boxes.values()].filter((box) => box !== a && box !== b);
  const direct = straight(a, b, obstacles, used, previous);
  let retained;
  const saving = 80;
  if (previous && (!direct || previous.nudge)) {
    const path = stretch(previous, a, b, previous.boxes.get(from)!, previous.boxes.get(to)!, obstacles);
    const clear = (end: Point) => used.every((p) => Math.hypot(p.x - end.x, p.y - end.y) >= 16);
    if (path && clear(path[0]) && clear(path[path.length - 1]) && path.every((p) => router.page.containsPoint(p))) {
      // Once a table has travelled past its neighbour, stretching can leave a
      // long detour. Switch only if a new path actually saves a substantial bend.
      const dx = Math.max(0, a.x - b.corner().x, b.x - a.corner().x);
      const dy = Math.max(0, a.y - b.corner().y, b.y - a.corner().y);
      const length = new g.Polyline(path).length();
      if (previous.nudge || length < dx + dy + saving) return path;
      retained = { path, length };
    }
  }
  if (direct) return direct;
  link.set({
    source: endpoint(from, a, near(a, b, used), 'bbox'),
    target: endpoint(to, b, near(b, a, used), 'bbox'),
    vertices: [], router: router.manhattan,
  });
  const view = link.findView(paper);
  const points = [view.sourcePoint, ...view.route, view.targetPoint].map(({ x, y }) => ({ x, y }));
  if (retained && retained.length < new g.Polyline(points).length() + saving) return retained.path;
  return points;
}
