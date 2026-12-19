import { memo } from 'react';
import { useLingui } from '@lingui/react/macro';
import {
  BaseEdge, EdgeLabelRenderer, Handle, Position, useNodesStore,
  type Edge, type EdgeProps, type Node, type NodeProps,
} from '@xyflow/react';
import type { NativeBackendId, WorkflowRun, WorkflowStep } from '@contracts';
import { AgentLogo } from '@/components/AgentLogo';
import { IconAtSign, IconBot, IconPlus, IconRepeat, IconUser, IconUsers } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { Tip } from '@/components/ui/tooltip';
import { useBackendLabel } from '@/lib/backends';
import { cn } from '@/lib/utils';
import { useLists } from '../../state/stores';
import { MemberAvatar } from '../../team/MemberAvatar';
import type { GraphEdge, Point } from './graphOps';
import { wirePath, type Port } from './flowGeometry';
import { current, Status } from './shared';
import './flow-parts.css';

export const RECONNECT_RADIUS = 12;

export type StepNode = Node<{
  step: WorkflowStep;
  handles: Port[];
  run?: WorkflowRun;
  missing?: boolean;
  preview?: 'new' | 'changed';
  stepState?: string;
  onAdd?: (id: string, anchor?: Point) => void;
}, 'step'>;

export type StepEdge = Edge<{
  relation: GraphEdge;
  highlight?: boolean;
  activeFlow?: boolean;
  lineageActive?: boolean;
  onInsert?: (edge: GraphEdge, anchor?: Point) => void;
}, 'step'>;

function buttonAnchor(event: React.MouseEvent<HTMLButtonElement>): Point {
  event.stopPropagation();
  const box = event.currentTarget.getBoundingClientRect();
  return { x: box.left + box.width / 2, y: box.bottom };
}

function StepCard({ id, data, isConnectable }: NodeProps<StepNode>) {
  const { t } = useLingui();
  const { step, run, missing, preview, onAdd } = data;
  const [agent, slot] = step.agent?.split('/') ?? [];
  const member = useLists(s => agent === 'member' ? s.teamMembers.find(m => m.id === slot) : undefined);
  const backendName = useBackendLabel();
  const name = step.title.trim() || t`未命名步骤`;
  const actor = step.agent === undefined ? t`由我决定` : !agent ? t`待指定执行者`
    : agent === '@current' ? t`当前 Agent` : agent === '@mention' ? t`第 ${slot} 位提及的 Agent`
      : agent === 'member' ? member?.name || step.agent : backendName(agent as NativeBackendId);
  const caption = [actor, missing && agent && t`不可用`, step.model].filter(Boolean).join(' · ');
  const connectable = isConnectable && !run;
  const portProps = connectable ? {
    role: 'button', tabIndex: 0,
    onKeyDown: (event: React.KeyboardEvent<HTMLDivElement>) => {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      event.preventDefault(); event.stopPropagation();
      event.currentTarget.click();
    },
  } : {};
  const ports = data.handles;
  return <>
    {ports.map(port => {
      if (port.position === Position.Right) return <Handle key={port.id} id={port.id} type={port.type}
        position={Position.Right} isConnectable={false} className="flow-return" />;
      const label = port.type === 'target' ? t`${name} 输入端口` : t`${name} 输出端口`;
      return <Handle key={port.id} {...portProps} id={port.id} type={port.type} position={port.position}
        aria-label={connectable ? port.ordinal ? label + ' ' + port.ordinal : label : undefined} isConnectable={connectable}
        style={{ left: port.x + port.width! / 2, width: port.width, height: port.height }}
        className={cn('flow-port', port.connected && 'flow-port-linked')} />;
    })}
    <div data-step-state={data.stepState} className="flow-card flex size-full items-center gap-3 rounded-floating border border-line bg-elevated px-4 text-left text-fg">
      <span className="flex shrink-0 items-center text-fg-2">
        {step.agent === undefined ? <IconUser className="size-6" /> : !agent || agent === '@current' ? <IconBot className="size-6" />
          : agent === '@mention' ? <IconAtSign className="size-6" /> : agent === 'member' ? <MemberAvatar member={member} size={28} />
            : <AgentLogo backend={agent} size={28} />}
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <div className="flex min-w-0 items-center gap-1.5 text-2xs">
          <Tip label={name} side="top"><span className="min-w-0 truncate text-base font-semibold">{name}</span></Tip>
          {preview && <span className="shrink-0 text-fg-2">{preview === 'new' ? t`新增` : t`已调整`}</span>}
          {step.mode === 'work' && <span className="shrink-0 font-medium text-warning">{t`可写`}</span>}
          {step.group && <Tip label={t`允许互发消息`}><span className="shrink-0 text-fg-3"><IconUsers className="size-3.5" /></span></Tip>}
        </div>
        <div className="flex min-w-0 items-center gap-1.5 text-sm text-fg-3">
          <Tip label={caption}><span className={cn('min-w-0 truncate', missing && 'text-warning')}>{caption}</span></Tip>
          {run && <Status status={current(run, step)?.status} />}
        </div>
      </div>
      {!run && onAdd && <Tip label={t`添加后续步骤`}>
        <Button className="flow-add nodrag nopan -mr-1 rounded-full bg-subtle"
          size="icon-xs" variant="ghost" aria-label={t`添加后续步骤`}
          onKeyDown={e => e.stopPropagation()} onClick={e => onAdd(id, buttonAnchor(e))}>
          <IconPlus />
        </Button>
      </Tip>}
    </div>
  </>;
}

function StepLink(props: EdgeProps<StepEdge>) {
  const { t } = useLingui();
  const { data, id } = props;
  const nodes = useNodesStore(s => s.nodes);
  if (!data) return null;
  const { relation, onInsert, highlight, activeFlow, lineageActive } = data;
  const repeat = relation.kind === 'repeat';
  const [path, x, y] = wirePath(props, nodes, repeat);
  return <>
    {/* The canvas-colored stroke separates crossings from joins without changing the hit area. */}
    <path d={path} className="flow-wire-gap" aria-hidden pointerEvents="none" fill="none" />
    <BaseEdge id={id} path={path} interactionWidth={24} markerEnd={props.markerEnd}
      className={cn(repeat && 'flow-loop', highlight && 'flow-drop', activeFlow && 'flow-edge-active', lineageActive && !activeFlow && 'flow-lineage-active')} />
    {props.selected && !repeat && onInsert && <g aria-hidden pointerEvents="none" fill="var(--bg-elevated)" stroke="var(--fg-2)" strokeWidth={1.5}>
      <circle cx={props.sourceX} cy={props.sourceY + RECONNECT_RADIUS} r={4} />
      <circle cx={props.targetX} cy={props.targetY - RECONNECT_RADIUS} r={4} />
    </g>}
    {relation.label && <EdgeLabelRenderer>
      <span className="pointer-events-none absolute inline-flex items-center gap-1 whitespace-nowrap rounded-small border border-line bg-elevated px-2 py-1 text-xs text-fg-2"
        style={{ transform: `translate(-50%, -50%) translate(${x}px, ${y}px)` }}>
        {repeat && <IconRepeat className="size-3.5" />}{relation.label}
      </span>
    </EdgeLabelRenderer>}
    {onInsert && relation.kind === 'dependency' && !highlight && (
      <foreignObject className="flow-insert" x={x - 22} y={y - 22} width={44} height={44}>
        <div className="grid size-full place-items-center">
          <Tip label={t`插入步骤`} side="top">
            <Button variant="ghost" size="icon-xs" aria-label={t`插入步骤`} className="nodrag nopan rounded-full border border-line-strong bg-elevated shadow-soft hover:border-fg-3 hover:bg-elevated no-hover:size-11"
              onClick={e => onInsert(relation, buttonAnchor(e))} onKeyDown={e => e.stopPropagation()}>
              <IconPlus />
            </Button>
          </Tip>
        </div>
      </foreignObject>
    )}
  </>;
}

export const nodeTypes = { step: memo(StepCard) };
export const edgeTypes = { step: memo(StepLink) };
