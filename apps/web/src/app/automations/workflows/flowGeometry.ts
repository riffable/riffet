import { getBezierPath, getSmoothStepPath, Position, type EdgeProps, type Node, type NodeHandle } from '@xyflow/react';
import { NODE_HEIGHT, NODE_WIDTH, type GraphEdge, type Point } from './graphOps';
import type { WorkflowStep } from '@contracts';

const portSize = 8;
const margin = 24;
const turn = 20;
const maxPorts = 5;

export type Port = NodeHandle & { id: string; connected: boolean; ordinal?: number };

/** Freeze the port order during a drag. Only the persisted step positions, never DOM order,
 * determine which branch goes on the left. Dense joins share the nearest accessible port. */
export function flowPorts(steps: WorkflowStep[], edges: GraphEdge[]) {
  const byNode = new Map<string, Port[]>();
  const source = new Map<string, string>(), target = new Map<string, string>();
  const positions = new Map(steps.map(step => [step.id, step.position!]));
  const links = edges.filter(e => e.kind !== 'repeat');
  for (const step of steps) {
    const ports: Port[] = [];
    // A nearby branch arriving from the side belongs farther out than a long, nearly
    // vertical connection, even if that connection starts farther away horizontally.
    const here = positions.get(step.id)!;
    const bearing = (id: string) => {
      const there = positions.get(id)!;
      return (there.x - here.x) / Math.max(1, Math.abs(there.y - here.y) - NODE_HEIGHT);
    };
    for (const side of ['target', 'source'] as const) {
      const input = side === 'target', other = input ? 'source' : 'target';
      const siblings = links.filter(e => e[side] === step.id)
        .sort((a, b) => bearing(a[other]) - bearing(b[other]));
      const count = Math.min(maxPorts, Math.max(1, siblings.length));
      const gap = Math.min(48, (NODE_WIDTH - 2 * margin) / Math.max(1, count - 1));
      for (let i = 0; i < count; i++) {
        ports.push({
          id: side + i, type: side, position: input ? Position.Top : Position.Bottom,
          x: NODE_WIDTH / 2 + (i - (count - 1) / 2) * gap - portSize / 2,
          y: (input ? 0 : NODE_HEIGHT) - portSize / 2, width: portSize, height: portSize,
          connected: siblings.length > 0, ordinal: count > 1 ? i + 1 : undefined,
        });
      }
      siblings.forEach((edge, i) => {
        const index = Math.round(i * (count - 1) / Math.max(1, siblings.length - 1));
        (input ? target : source).set(edge.id, side + index);
      });
    }
    for (const input of [false, true]) {
      ports.push({
        id: input ? 'repeat-in' : 'repeat-out', type: input ? 'target' : 'source', position: Position.Right,
        width: portSize, height: portSize, x: NODE_WIDTH - portSize / 2,
        y: NODE_HEIGHT * (input ? 0.25 : 0.75) - portSize / 2, connected: false,
      });
    }
    byNode.set(step.id, ports);
  }
  return { byNode, source, target };
}

type Wire = Pick<EdgeProps, 'source' | 'target' | 'sourceX' | 'sourceY' | 'targetX' | 'targetY'>;
type Path = [path: string, x: number, y: number];

/** Route the horizontal run above or below intermediate cards if either end has
 * a clear vertical path. Use an outside lane only if both ends are obstructed. */
export function wirePath(edge: Wire, nodes: Node[], repeat: boolean): Path {
  const { sourceX: sx, targetX: tx, sourceY: sy, targetY: ty } = edge;
  const mid = (sy + ty) / 2;
  if (repeat) {
    const offset = 64;
    const [path] = getSmoothStepPath({ ...edge, sourcePosition: Position.Right, targetPosition: Position.Right, borderRadius: turn, offset });
    return [path, Math.max(sx, tx) + offset, mid];
  }
  const left = Math.min(sx, tx), right = Math.max(sx, tx);
  const obstacles = nodes.filter(n => !n.dragging && n.id !== edge.source && n.id !== edge.target &&
    n.position.y < Math.max(sy, ty) && n.position.y + NODE_HEIGHT > Math.min(sy, ty));
  const between = obstacles.filter(n => n.position.x < right + margin && n.position.x + NODE_WIDTH > left - margin);
  const spans = (p: Point, x: number) => p.x - margin < x && x < p.x + NODE_WIDTH + margin;
  const clear = (x: number) => !obstacles.some(n => spans(n.position, x));
  const top = Math.min(...between.map(n => n.position.y));
  const bottom = Math.max(...between.map(n => n.position.y + NODE_HEIGHT));
  const above = top - sy >= margin && clear(tx);
  const below = ty - bottom >= margin && clear(sx);
  if (ty > sy && (!between.length || above || below)) {
    if (!between.length && (right - left < turn * 2 || ty - sy < turn * 2)) {
      const [path, x, y] = getBezierPath(edge);
      return [path, x, y];
    }
    let centerY = mid;
    if (between.length) {
      if (above && (top - sy >= ty - bottom || !below)) {
        centerY = sy + Math.min((top - sy) / 3, 64);
      } else {
        centerY = ty - Math.min((ty - bottom) / 3, 64);
      }
    }
    const [path, x, y] = getSmoothStepPath({ ...edge, centerY, borderRadius: turn, offset: 0 });
    return [path, x, y];
  }

  // Candidate gutters run alongside the cards, including the endpoints for a return path.
  const cards = ty > sy ? obstacles : obstacles.concat(nodes.filter(n => n.id === edge.source || n.id === edge.target));
  const center = (sx + tx) / 2;
  const lanes = [center, ...cards.flatMap(n => [n.position.x - margin, n.position.x + NODE_WIDTH + margin])];
  const lane = lanes.filter(x => !cards.some(n => spans(n.position, x)))
    .sort((a, b) => Math.abs(a - center) - Math.abs(b - center))[0] ?? center;
  if (ty <= sy) {
    const [path] = getSmoothStepPath({ ...edge, centerX: lane, borderRadius: turn, offset: 36 });
    return [path, lane, mid];
  }
  const bend = Math.min((ty - sy) / 4, 48);
  const [start] = getSmoothStepPath({ sourceX: sx, sourceY: sy, targetX: lane, targetY: mid, centerY: sy + bend, offset: 0, borderRadius: turn });
  const [end] = getSmoothStepPath({ sourceX: lane, sourceY: mid, targetX: tx, targetY: ty, centerY: ty - bend, offset: 0, borderRadius: turn });
  return [start + ' ' + end, lane, mid];
}
