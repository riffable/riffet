import { useCallback, useId, useLayoutEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import { useLingui } from '@lingui/react/macro';
import {
  Background, getViewportForBounds, ReactFlow, SelectionMode, type ReactFlowInstance, type ReactFlowProps,
} from '@xyflow/react';
import '@xyflow/react/dist/base.css';
import { WORKFLOW_BUDGET, type WorkflowPlan, type WorkflowRun, type WorkflowStep } from '@contracts';
import { IconGraph, IconHand, IconMaximize, IconZoomOut, IconZoomIn, IconPlus, IconPointer } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { Tip } from '@/components/ui/tooltip';
import { edgeTypes, nodeTypes, RECONNECT_RADIUS, type StepEdge, type StepNode } from './FlowParts';
import { flowPorts } from './flowGeometry';
import { connect, graphEdges, insertStep, moveSteps, NODE_HEIGHT, NODE_WIDTH, type GraphEdge, type Point } from './graphOps';

export interface CanvasSelection { nodes: string[]; edges: string[] }
export const emptySelection: CanvasSelection = { nodes: [], edges: [] };
export type Insertion = NonNullable<Parameters<typeof insertStep>[2]>;
export type FlowInstance = ReactFlowInstance<StepNode, StepEdge>;
type FlowProps = ReactFlowProps<StepNode, StepEdge>;
type Edit = {
  mobileHistory: React.ReactNode;
  onSelect: Dispatch<SetStateAction<CanvasSelection>>;
  add: (options: Insertion, anchor?: Point) => void;
  commit: (plan: WorkflowPlan) => void;
  arrange: () => void;
  inspect: () => void;
  clear: () => void;
  invalid: () => void;
};
interface Props {
  plan: WorkflowPlan;
  run?: WorkflowRun;
  original?: WorkflowPlan;
  selection: CanvasSelection;
  edit?: Edit;
  onVisit?: (id: string) => void;
  onInit?: (instance: FlowInstance) => void;
  missing?: (step: WorkflowStep) => boolean;
  children?: React.ReactNode;
}

export const fitOptions = { padding: { top: 28, bottom: 84, x: 24 }, maxZoom: 1, minZoom: 0.12 };

function screenPoint(event: MouseEvent | TouchEvent | React.MouseEvent) {
  const pointer = 'changedTouches' in event ? event.changedTouches[0]! : event;
  return { x: pointer.clientX, y: pointer.clientY };
}

export function atCenter(p: Point) {
  return { x: Math.round(p.x - NODE_WIDTH / 2), y: Math.round(p.y - NODE_HEIGHT / 2) };
}

function mergeSelection(ids: string[], changes: { id: string; selected: boolean }[]) {
  const next = new Set(ids);
  for (const { id, selected } of changes) selected ? next.add(id) : next.delete(id);
  return [...next];
}

/** Only transient pointer positions live here. A drag ends in one edit to the workflow plan. */
export function WorkflowCanvas({ plan, run, original, selection, edit, onVisit, onInit, missing, children }: Props) {
  const { t } = useLingui();
  const id = useId();
  const root = useRef<HTMLDivElement>(null);
  const [instance, setInstance] = useState<FlowInstance>();
  const [hand, setHand] = useState(false);
  const [zoom, setZoom] = useState(1);
  const [moving, setMoving] = useState<Map<string, Point>>();
  const [drop, setDrop] = useState<GraphEdge>();
  const dropRef = useRef<GraphEdge | undefined>(undefined);
  const replacing = useRef<GraphEdge | undefined>(undefined);
  const relations = useMemo(() => graphEdges(plan), [plan, t]);
  const ports = useMemo(() => flowPorts(plan.steps, relations), [plan.steps, relations]);
  const canEdit = Boolean(edit && !hand);
  const runView = Boolean(run);
  const lineage = useMemo(() => {
    if (!run || selection.nodes.length !== 1) return undefined;
    const focusId = selection.nodes[0]!;
    const nodes = new Set<string>([focusId]);
    const edges = new Set<string>();
    const queue = [focusId];
    while (queue.length) {
      const target = queue.pop()!;
      for (const rel of relations) {
        if (rel.kind === 'repeat' || rel.target !== target) continue;
        edges.add(rel.id);
        if (!nodes.has(rel.source)) {
          nodes.add(rel.source);
          queue.push(rel.source);
        }
      }
    }
    return { nodes, edges };
  }, [run, selection.nodes, relations]);
  const statusByStep = useMemo(() => {
    if (!run) return undefined;
    const map = new Map<string, string>();
    for (const step of plan.steps) {
      const attempt = run.attempts.findLast(a => a.stepId === step.id && !a.supersededAt);
      if (attempt) map.set(step.id, attempt.inputRequired ? 'waiting' : attempt.status);
    }
    return map;
  }, [run, plan.steps]);
  const centerSelection = useRef<Point | undefined>(undefined);
  centerSelection.current = selection.nodes.length === 1
    ? plan.steps.find(step => step.id === selection.nodes[0])?.position : undefined;
  const ready = useCallback((flow: FlowInstance) => { setInstance(flow); onInit?.(flow); }, [onInit]);
  const add = edit?.add;
  const afterNode = useCallback((nodeId: string, anchor?: Point) => add?.({ after: [nodeId] }, anchor), [add]);
  const insert = useCallback((edge: GraphEdge, anchor?: Point) => add?.({ edge }, anchor), [add]);
  // A pointer move changes only the dragged cards. Keep unrelated cards and their contents stable.
  const placed = useMemo(() => plan.steps.map<StepNode>(step => {
    const handles = ports.byNode.get(step.id)!;
    const old = original?.steps.find(s => s.id === step.id);
    const preview = original && (!old ? 'new' : JSON.stringify(old) !== JSON.stringify(step) ? 'changed' : undefined);
    const dimmed = Boolean(lineage && !lineage.nodes.has(step.id));
    return {
      id: step.id, type: 'step', width: NODE_WIDTH, height: NODE_HEIGHT, ariaLabel: step.title || t`未命名步骤`,
      position: step.position!, handles,
      className: dimmed ? 'flow-lineage-dim' : undefined,
      data: { step, handles, run, preview, missing: missing?.(step), stepState: statusByStep?.get(step.id), onAdd: canEdit ? afterNode : undefined },
      selected: selection.nodes.includes(step.id),
    };
  }), [plan, ports, original, run, lineage, statusByStep, canEdit, missing, afterNode, selection.nodes, t]);
  const nodes = moving ? placed.map(node => {
    const position = moving.get(node.id);
    return position ? { ...node, position, dragging: true } : node;
  }) : placed;
  const edges = useMemo(() => relations.map<StepEdge>(relation => {
    const repeat = relation.kind === 'repeat';
    const from = plan.steps.find(s => s.id === relation.source)?.title || t`未命名步骤`;
    const to = plan.steps.find(s => s.id === relation.target)?.title || t`未命名步骤`;
    const activeFlow = Boolean(!repeat && statusByStep?.get(relation.source) === 'completed' && statusByStep?.get(relation.target) === 'running');
    const lineageActive = Boolean(lineage && lineage.edges.has(relation.id));
    const dimmed = Boolean(lineage && !lineage.edges.has(relation.id));
    return {
      id: relation.id, type: 'step', source: relation.source, target: relation.target,
      sourceHandle: repeat ? 'repeat-out' : ports.source.get(relation.id),
      targetHandle: repeat ? 'repeat-in' : ports.target.get(relation.id),
      className: [
        selection.nodes.includes(relation.source) || selection.nodes.includes(relation.target) ? 'flow-adjacent' : '',
        dimmed ? 'flow-lineage-dim' : '',
      ].filter(Boolean).join(' ') || undefined,
      selected: selection.edges.includes(relation.id), reconnectable: canEdit && !repeat,
      ariaLabel: [from, relation.label, to].filter(Boolean).join(' → '),
      data: { relation, highlight: drop?.id === relation.id, activeFlow, lineageActive, onInsert: canEdit ? insert : undefined },
    };
  }), [plan, ports, relations, selection, statusByStep, lineage, canEdit, drop, insert, t]);

  const moveOver: FlowProps['onNodeDrag'] = (event, node, group) => {
    if (group.length > 1 || relations.some(e => e.source === node.id || e.target === node.id)) return;
    const { x, y } = screenPoint(event);
    const path = document.elementsFromPoint(x, y).find(el => root.current?.contains(el) && el.closest('.react-flow__edge'));
    const edgeId = path?.closest('.react-flow__edge')?.getAttribute('data-id');
    const target = relations.find(e => e.kind === 'dependency' && e.id === edgeId);
    if (target?.id !== dropRef.current?.id) { dropRef.current = target; setDrop(target); }
  };
  const changeNodes: FlowProps['onNodesChange'] = changes => {
    if (!edit) return;
    const selected = changes.getByType('select');
    if (selected.length) edit.onSelect(current => ({ ...current, nodes: mergeSelection(current.nodes, selected) }));
    const moves = changes.getByType('position');
    if (!moves.length) return;
    const positions = new Map(moves.flatMap(m => m.position ? [[m.id, m.position] as const] : []));
    if (moves.some(m => m.dragging)) { setMoving(positions); return; }
    const target = dropRef.current;
    dropRef.current = undefined; setDrop(undefined); setMoving(undefined);
    const dragged = moves.length === 1 && plan.steps.find(s => s.id === moves[0]!.id);
    if (target && dragged) {
      const inserted = insertStep(plan, dragged, { edge: target });
      if (inserted) { edit.commit(inserted); return; }
    }
    edit.commit(moveSteps(plan, positions));
  };
  const changeEdges: FlowProps['onEdgesChange'] = changes => {
    const selected = changes.getByType('select');
    if (selected.length) edit?.onSelect(current => ({ ...current, edges: mergeSelection(current.edges, selected) }));
  };
  const join = (source: string, target: string, replace?: GraphEdge) => {
    const next = connect(plan, source, target, replace);
    if (!next) return edit?.invalid();
    edit?.commit(next);
    edit?.clear();
  };
  const endConnection: FlowProps['onConnectEnd'] = (event, state) => {
    if (!edit || replacing.current || state.isValid || !state.fromNode || !instance) return;
    const anchor = screenPoint(event);
    const target = document.elementFromPoint(anchor.x, anchor.y);
    if (target?.closest('.react-flow__node')) { edit.invalid(); return; }
    if (!target?.classList.contains('react-flow__pane') || !root.current?.contains(target)) return;
    const at = atCenter(instance.screenToFlowPosition(anchor));
    const node = state.fromNode.id;
    edit.add(state.fromHandle?.type === 'target' ? { at, before: [node] } : { at, after: [node] }, anchor);
  };
  // A side panel changes the viewport, never the saved coordinates.
  useLayoutEffect(() => {
    const element = root.current;
    if (!instance || !element) return;
    let w = element.clientWidth, h = element.clientHeight;
    const observer = new ResizeObserver(() => {
      const width = element.clientWidth, height = element.clientHeight;
      if (!width || !height || (w === width && h === height)) return;
      const view = instance.getViewport();
      const bounds = instance.getNodesBounds(instance.getNodes());
      const fitted = getViewportForBounds(bounds, width, height, fitOptions.minZoom, fitOptions.maxZoom, fitOptions.padding);
      if (runView || !w || !h || height !== h || width < 600 || w < 600 ||
        (width < w && fitted.zoom >= view.zoom * 0.75 && fitted.zoom <= view.zoom)) {
        void instance.setViewport(fitted);
      } else {
        let x = view.x + (width - w) / 2, y = view.y + (height - h) / 2;
        const point = centerSelection.current;
        if (point) {
          const left = x + point.x * view.zoom, top = y + point.y * view.zoom;
          // When a panel opens, keep the whole selection visible without zooming the graph.
          x += Math.max(0, 16 - left) - Math.max(0, left + NODE_WIDTH * view.zoom + 16 - width);
          y += Math.max(0, 16 - top) - Math.max(0, top + NODE_HEIGHT * view.zoom + 64 - height);
        }
        void instance.setViewport({ x, y, zoom: view.zoom });
      }
      w = width; h = height;
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [instance, runView]);
  const bound = WORKFLOW_BUDGET.canvasExtent;
  const selectLabel = t`选择`, panLabel = t`平移`, arrangeLabel = t`自动整理`, fitLabel = t`适应画布`;
  const zoomIn = t`放大`, zoomOut = t`缩小`, addLabel = t`添加步骤`;
  return <div ref={root} tabIndex={edit ? 0 : -1} className="collaboration-flow @container/canvas relative size-full overflow-hidden outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-focus"
    role="region" aria-label={t`协作画布`}
    onKeyDown={event => {
      if (!(event.target instanceof HTMLElement || event.target instanceof SVGElement)) return;
      if (event.key === 'Tab' && event.target === root.current && edit && !event.shiftKey) {
        event.preventDefault();
        edit.add({});
      }
      if (event.key === 'Enter' && event.target.classList.contains('react-flow__edge')) edit?.inspect();
      if (event.key !== 'Enter' || !event.target.classList.contains('react-flow__node-step')) return;
      const key = event.target.dataset.id;
      if (onVisit && key) onVisit(key);
      else edit?.inspect();
    }}
    onPointerDown={event => {
      if (event.target instanceof Element && event.target.classList.contains('react-flow__pane')) root.current?.focus({ preventScroll: true });
    }}
    onDoubleClick={event => {
      if (!canEdit || !instance || !(event.target as Element).classList.contains('react-flow__pane')) return;
      const point = screenPoint(event);
      edit?.add({ at: atCenter(instance.screenToFlowPosition(point)) }, point);
    }}>
    <ReactFlow<StepNode, StepEdge> id={id} nodes={nodes} edges={edges} nodeTypes={nodeTypes} edgeTypes={edgeTypes}
      onInit={ready} fitView fitViewOptions={fitOptions} minZoom={fitOptions.minZoom} maxZoom={2}
      elevateEdgesOnSelect nodeDragThreshold={0}
      nodeExtent={[[-bound, -bound], [bound, bound]]} proOptions={{ hideAttribution: true }}
      onMoveEnd={(_, viewport) => setZoom(viewport.zoom)}
      onNodesChange={changeNodes} onEdgesChange={changeEdges} onNodeDrag={moveOver}
      nodesDraggable={canEdit} nodesConnectable={canEdit} edgesReconnectable={canEdit}
      elementsSelectable={canEdit} nodesFocusable={canEdit || Boolean(onVisit)} edgesFocusable={canEdit}
      onNodeClick={(event, node) => {
        if ((event.target as Element).closest('.react-flow__handle')) return;
        if (onVisit) onVisit(node.id);
        else if (canEdit && !event.shiftKey && !event.metaKey && !event.ctrlKey) edit?.inspect();
      }}
      onEdgeClick={canEdit ? edit?.inspect : undefined} onPaneClick={() => edit?.clear()}
      onConnect={c => join(c.source, c.target)} onConnectEnd={endConnection}
      isValidConnection={c => canEdit && c.sourceHandle !== 'repeat-out' && c.targetHandle !== 'repeat-in' && Boolean(connect(plan, c.source, c.target, replacing.current))}
      onReconnectStart={(_, edge) => { replacing.current = edge.data?.relation; }}
      onReconnect={(edge, c) => join(c.source, c.target, edge.data?.relation)}
      onReconnectEnd={() => { replacing.current = undefined; }}
      deleteKeyCode={null} selectionKeyCode={null} selectionOnDrag={canEdit} selectionMode={SelectionMode.Partial}
      multiSelectionKeyCode={['Meta','Control','Shift']} panOnDrag={canEdit ? [1] : true}
      panOnScroll={Boolean(edit)} zoomOnScroll={false} zoomOnDoubleClick={false} zoomOnPinch
      preventScrolling={!run} connectOnClick connectionRadius={24} reconnectRadius={RECONNECT_RADIUS}>
      <Background id={id} gap={20} size={1.25} color="var(--fg-4)" patternClassName="opacity-40" />
    </ReactFlow>
    {children}
    <div className="absolute inset-x-0 bottom-3 mx-auto flex w-fit max-w-[calc(100%-2rem)] items-center gap-0.5 overflow-x-auto rounded-floating border border-line bg-elevated p-1 shadow-soft @lg/canvas:bottom-5">
      {edit && <>
        {edit.mobileHistory}
        <span className="hidden items-center md:flex">
        <Tip label={selectLabel} side="top"><Button aria-label={selectLabel} variant={hand ? 'quiet' : 'secondary'} size="icon" aria-pressed={!hand} onClick={() => setHand(false)}><IconPointer /></Button></Tip>
        <Tip label={panLabel} side="top"><Button aria-label={panLabel} variant={hand ? 'secondary' : 'quiet'} size="icon" aria-pressed={hand} onClick={() => setHand(true)}><IconHand /></Button></Tip>
        <span className="mx-1 h-4 w-px bg-line" />
        </span>
        <Tip label={addLabel} side="top"><Button aria-label={addLabel} variant="ghost" size="md" className="px-2 @lg/canvas:px-3" onClick={event => {
          const box = event.currentTarget.getBoundingClientRect();
          edit.add({}, { x: box.left + box.width / 2, y: box.top });
        }}><IconPlus /><span className="hidden @lg/canvas:inline">{addLabel}</span></Button></Tip>
        <Tip label={arrangeLabel} side="top"><Button aria-label={arrangeLabel} variant="quiet" size="icon" disabled={!nodes.length} onClick={edit.arrange}><IconGraph /></Button></Tip>
        <span className="mx-1 h-4 w-px bg-line" />
      </>}
      <Tip label={zoomOut} side="top"><Button size="icon" variant="quiet" aria-label={zoomOut} onClick={() => void instance?.zoomOut()}><IconZoomOut /></Button></Tip>
      <Button size="sm" variant="ghost" className="hidden w-14 px-1 tabular-nums @lg/canvas:inline-flex" onClick={() => void instance?.zoomTo(1)}>{Math.round(100 * zoom)}%</Button>
      <Tip label={zoomIn} side="top"><Button size="icon" variant="quiet" aria-label={zoomIn} onClick={() => void instance?.zoomIn()}><IconZoomIn /></Button></Tip>
      <Tip label={fitLabel} side="top"><Button size="icon" variant="quiet" aria-label={fitLabel} onClick={() => void instance?.fitView(fitOptions)}><IconMaximize /></Button></Tip>
    </div>
  </div>;
}
