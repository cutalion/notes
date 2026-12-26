import { g, routers, type dia } from '@joint/core';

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
  separation?: number;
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
  const inset = page.clone().inflate(-w / 2, -h / 2);
  const corner = inset.corner();
  const rows = [mid.y, inset.y, corner.y, ...areas.flatMap((area) => [area.y, area.corner().y])];
  let best = Infinity;
  let offset;
  for (const y of rows) {
    if (y < inset.y || y > corner.y || Math.abs(y - mid.y) >= best) continue;
    const blocked = areas.filter((area) => area.y < y && area.corner().y > y);
    const x = nearest(inset.x, corner.x, mid.x, blocked.map((area) => [area.x, area.corner().x]));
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

// Prefer generous margins at both corners and between markers. Short edges and
// narrow overlaps can give up some of that space to keep a clear straight line.
const minInset = 12;
const minSeparation = 16;
const clearances = [[40, 88], [40, 80], [36, 64], [32, 48], [24, 40], [20, 32], [16, 24], [minInset, minSeparation]];
const slide = (prior: number, target: number, travel: number) =>
  Math.max(prior - travel, Math.min(prior + travel, target));

// ELK can fit more markers on a short side than the interactive router would
// choose. Keep that spacing while the same lines still fit there.
export function initialSeparation(points: Point[], ends: Point[]) {
  let gap = minSeparation;
  for (const point of [points[0], points[points.length - 1]]) {
    for (const end of ends) {
      if (point !== end) gap = Math.min(gap, Math.hypot(point.x - end.x, point.y - end.y));
    }
  }
  return gap;
}

function lane(low: number, high: number, preferred: number, marks: number[], obstacles: Interval[] = []) {
  if (high - low < 2 * minInset) return;
  for (const [inset, space] of clearances) {
    const margin = Math.min(inset, (high - low) / 2);
    const blocked = obstacles.concat(marks.map((p): Interval => [p - space, p + space]));
    const value = nearest(low + margin, high - margin, preferred, blocked);
    if (value !== undefined) return value;
  }
}

function marksOn(used: Point[], axis: 'x' | 'y', start: number, end = start) {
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
  const low = Math.max(a[across], b[across]);
  const high = Math.min(a.corner()[across], b.corner()[across]);
  if (gap <= 0 || high - low < 2 * minInset) return;

  // A table across the middle of the gap may still leave a clear path to either side.
  const blocked: Interval[] = [];
  for (const box of obstacles) {
    if (box[along] < Math.max(start, finish) && box.corner()[along] > Math.min(start, finish)) {
      blocked.push([box[across] - 8, box.corner()[across] + 8]);
    }
  }

  const size = horizontal ? 'height' : 'width';
  const center = (a[size] < b[size] ? a : b).center()[across];
  const preferred = center < low + minInset || center > high - minInset ? (low + high) / 2 : center;
  const marks = marksOn(used, along, start, finish);
  // A small change in the overlap should slide a straight line along the edge,
  // without snapping it to the opposite side of another relationship.
  let value;
  if (previous?.points.length === 2 && previous.points[0][across] === previous.points[1][across]) {
    const prior = previous.points[0][across];
    const target = previous.nudge ? prior : lane(low, high, slide(prior, preferred, previous.travel), marks, blocked);
    if (target === undefined) return;
    const separation = previous.separation ?? minSeparation;
    const inset = Math.min(minInset, separation);
    const limits = marks.map((p): Interval => [p - separation, p + separation]);
    value = nearest(low + inset, high - inset, slide(prior, target, previous.travel), blocked.concat(limits));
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

// Keep the order of the bends until a segment doubles back or runs into a box.
function stretch(route: PreviousRoute, a: g.Rect, b: g.Rect, beforeA: g.Rect, beforeB: g.Rect, obstacles: g.Rect[], used: Point[]) {
  const { startSpace, endSpace } = route;
  let previous = route.points;
  if (previous.length === 2) {
    // A packed side has no room to slide a straight line past its neighbours.
    // Let it bend halfway across the gap when its ends move out of line.
    if ((route.separation ?? minSeparation) >= minSeparation) return;
    const [start, end] = previous;
    const across = start.x === end.x ? 'x' : 'y';
    if (a[across] - beforeA[across] === b[across] - beforeB[across]) return;
    const mid = { x: (start.x + end.x) / 2, y: (start.y + end.y) / 2 };
    previous = [start, mid, mid, end];
  }
  const points = previous.map(({ x, y }) => ({ x, y }));
  function move(i: number, next: number, dx: number, dy: number) {
    if (!dx && !dy) return;
    const end = points[i];
    const bend = points[next];
    const axis = Math.abs(previous[i].x - previous[next].x) < 1 ? 'y' : 'x';
    const across = axis === 'x' ? 'y' : 'x';
    end.x += dx;
    end.y += dy;
    bend[across] = end[across];
    if (points.length < 4) return;

    const step = next - i;
    const turn = next + step;
    const after = turn + step;
    // A short jog at the end of a long run can double back after just one
    // pixel. Keep its two bends together while the longer run has room.
    if (route.nudge && points.length >= 6 && Math.abs(previous[next][across] - previous[turn][across]) < minInset) {
      points[turn][across] += end[across] - previous[i][across];
      points[after][across] = points[turn][across];
    }

    // Let each crossbar follow the nearer end. Otherwise a crow's foot can
    // push its bend past the next line's shorter marker as the gap closes.
    const distance = previous[next][axis] - previous[i][axis];
    const direction = Math.sign(distance);
    const length = Math.abs(distance);
    const other = Math.abs(previous[after][axis] - previous[turn][axis]);
    const space = Math.min(i === 0 ? startSpace : endSpace, length);
    if (route.nudge && length < other) {
      bend[axis] = end[axis] + distance;
    } else if (direction * (bend[axis] - end[axis]) < space) {
      bend[axis] = end[axis] + direction * space;
    }
    points[turn][axis] = bend[axis];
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
  // A single bend can slide along either face as room opens up. Leaving it
  // pinned can trap the next straight connection between it and a corner.
  if (!route.nudge && points.length === 3) {
    const bend = points[1];
    function adjust(p: Point, box: g.Rect, other: Point) {
      const axis = Math.abs(p.x - bend.x) < 1 ? 'y' : 'x';
      const across = axis === 'x' ? 'y' : 'x';
      const marks = marksOn(used, axis, p[axis]);
      const target = lane(box[across], box.corner()[across], other[across], marks);
      if (target === undefined) return;
      p[across] = bend[across] = slide(p[across], target, route.travel);
    }
    adjust(points[0], a, points[2]);
    adjust(points[2], b, points[0]);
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

// JointJS can leave a diagonal or obstructed connection on either axis. Allow
// for neighbouring markers on both until the router picks a side.
function near(a: g.Rect, b: g.Rect, used: Point[]) {
  const other = b.center();
  const end = a.corner();
  return {
    x: lane(a.x, end.x, other.x, marksOn(used, 'y', a.y, end.y)) ?? a.center().x,
    y: lane(a.y, end.y, other.y, marksOn(used, 'x', a.x, end.x)) ?? a.center().y,
  };
}

// Use the room on another side before squeezing in an extra marker.
function directions(a: g.Rect, { x, y }: Point, used: Point[]) {
  const end = a.corner();
  const sides = {
    top: { x, y: a.y }, bottom: { x, y: end.y },
    left: { x: a.x, y }, right: { x: end.x, y },
  };
  const free = Object.entries(sides).filter(([, p]) =>
    used.every((q) => Math.hypot(q.x - p.x, q.y - p.y) >= 32)).map(([side]) => side);
  return free.length ? free : Object.keys(sides);
}

// Two well-spaced ends can still lead to almost coincident lines in the
// middle. Slide only the stretch between bends, keeping both ends fixed.
export function separateBends(points: Point[], paths: Point[][], boxes: Bounds, travel: number) {
  for (let i = 1; i < points.length - 2; i++) {
    const a = points[i];
    const b = points[i + 1];
    const along = Math.abs(a.x - b.x) < 1 ? 'y' : 'x';
    const across = along === 'x' ? 'y' : 'x';
    const low = Math.min(a[along], b[along]);
    const high = Math.max(a[along], b[along]);
    const blocked: Interval[] = [];
    for (const path of paths) {
      for (let j = 1; j < path.length; j++) {
        const p = path[j - 1];
        const q = path[j];
        if (Math.abs(p[across] - q[across]) > 1) continue;
        const overlap = Math.min(high, Math.max(p[along], q[along])) - Math.max(low, Math.min(p[along], q[along]));
        if (overlap > 16) blocked.push([p[across] - 32, p[across] + 32]);
      }
    }
    const before = points[i - 1][across];
    const after = points[i + 2][across];
    const min = Math.min(before, after) + 28;
    const max = Math.max(before, after) - 28;
    const here = a[across];
    if (here < min || here > max) continue;
    const target = nearest(min, max, here, blocked);
    if (target === undefined || target === here) continue;
    const value = slide(here, target, travel);
    const swept = g.Rect.fromPointUnion(a, { ...b, [across]: value })!.inflate(4);
    if (![...boxes.values()].some((box) => box.intersect(swept))) a[across] = b[across] = value;
  }
}

// JointJS searches an unbounded grid by default. Keep bends inside the SVG
// even if the shortest detour would go behind the edge of the canvas.
export function detourRouter(boxes: Iterable<g.Rect>, page: g.Rect) {
  const padding = 24;
  const padded = Array.from(boxes, (box) => box.clone().inflate(padding));
  const isPointObstacle = (p: Point) => !page.containsPoint(p) || padded.some((box) => box.containsPoint(p));
  const args = { padding, step: 16, maximumLoops: 6000, isPointObstacle };
  // If all the roomier sides are blocked, try every side before letting
  // JointJS fall back to a route that ignores the other tables.
  const fallbackRouter = (vertices: Point[], _: unknown, view: dia.LinkView) =>
    routers.manhattan(vertices, { ...args, fallbackRouter: routers.orthogonal }, view);
  return { page, args: { ...args, fallbackRouter } };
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
    const path = stretch(previous, a, b, previous.boxes.get(from)!, previous.boxes.get(to)!, obstacles, used);
    const clear = (end: Point) => used.every((p) =>
      Math.hypot(p.x - end.x, p.y - end.y) >= (previous.separation ?? minSeparation));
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
  const start = near(a, b, used);
  const end = near(b, a, used);
  // JointJS reduces the grid step to the distance between nearly aligned
  // anchors. A subpixel step can exhaust the search before it clears a table.
  for (const axis of ['x', 'y'] as const) {
    if (Math.abs(start[axis] - end[axis]) >= router.args.step / 2) continue;
    const low = Math.max(a[axis], b[axis]) + minInset;
    const high = Math.min(a.corner()[axis], b.corner()[axis]) - minInset;
    if (low <= high) start[axis] = end[axis] = Math.max(low, Math.min(high, (start[axis] + end[axis]) / 2));
  }
  link.set({
    source: endpoint(from, a, start, 'bbox'),
    target: endpoint(to, b, end, 'bbox'),
    vertices: [], router: { name: 'manhattan', args: {
      ...router.args, startDirections: directions(a, start, used), endDirections: directions(b, end, used),
    } },
  });
  const view = link.findView(paper);
  const points = [view.sourcePoint, ...view.route, view.targetPoint].map(({ x, y }) => ({ x, y }));
  if (retained && retained.length < new g.Polyline(points).length() + saving) return retained.path;
  return points;
}
