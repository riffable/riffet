import {
  readSurface, type SurfaceNavigationEdge, type SurfaceNavigationGraph, type SurfaceNavigationState,
  type TerminalSurfaceFrame,
} from '@riffet/plugin-api/kit';
import { CLAUDE_SURFACE_PROFILE, claudeBackgroundControls, claudeComposerControls } from '../../adapters/cli/claude-code.js';
import { parseClaudeScreenDialog, parseClaudeScreenQuestion } from './screen-dialog.js';
import { CLAUDE_CLI_VERSIONS } from './launch.js';

export type ClaudeNavigationNode = 'main' | 'tasks-entry' | 'agent-list' | 'subagent'
  | 'background-list' | 'background-detail' | 'background-empty' | 'question';

export const CLAUDE_FREE_TEXT_LABEL = 'Type something.';
const CHAT_LABEL = 'Chat about this';
const MAIN_LABEL = 'main';
const TASKS_LABEL = 'Background tasks';

export function readClaudeQuestion(frame: TerminalSurfaceFrame) {
  const question = parseClaudeScreenQuestion(frame.grid.plainText());
  const labels = question && [...question.options.map(option => option.label), CLAUDE_FREE_TEXT_LABEL, CHAT_LABEL];
  return question && labels && { question, labels, focus: labels[question.focus], identity: question.body };
}

function composer(frame: TerminalSurfaceFrame) {
  const reading = readSurface(frame, CLAUDE_SURFACE_PROFILE, { nativeTurnOpen: false, allowPlainPlaceholder: true });
  const { composer, footer } = reading.zones;
  if (!composer || composer.top === composer.input.top) return undefined;
  const controls = claudeComposerControls(frame.grid, composer.input.top, footer);
  const picked = controls.agents.filter(row => row.selected);
  const viewed = controls.agents.filter(row => row.focused);
  return {
    ...controls, keyboard: reading.keyboard,
    labels: controls.agents.map(row => row.name),
    focus: picked.length === 1 ? picked[0]!.name : undefined,
    viewing: viewed.length === 1 ? viewed[0]!.name : undefined,
    vacant: reading.draft === 'empty' || reading.draft === 'placeholder',
  };
}

function background(frame: TerminalSurfaceFrame) {
  const reading = readSurface(frame, CLAUDE_SURFACE_PROFILE);
  return reading.keyboard === 'dialog' ? claudeBackgroundControls(frame.grid) : undefined;
}

const nodes: SurfaceNavigationGraph<ClaudeNavigationNode>['nodes'] = {
  main(frame) {
    const view = composer(frame);
    if (view?.keyboard !== 'main_composer' || view.subagent) return undefined;
    return { identity: view.tasksShown && view.vacant ? TASKS_LABEL : undefined };
  },
  'tasks-entry'(frame) {
    const view = composer(frame);
    if (view?.keyboard !== 'footer' || view.subagent || !view.tasksShown || !view.tasksFocused || view.agents.some(row => row.selected)) return undefined;
    return { labels: [TASKS_LABEL], focus: TASKS_LABEL, identity: view.vacant ? TASKS_LABEL : undefined };
  },
  'agent-list'(frame) {
    const view = composer(frame);
    if (view?.keyboard !== 'footer' || view.tasksFocused || !view.labels.includes(MAIN_LABEL)
      || !view.viewing || !view.focus || view.subagent && view.focus === view.viewing) return undefined;
    return { labels: view.labels, focus: view.focus, identity: view.viewing };
  },
  subagent(frame) {
    const view = composer(frame);
    if (!view?.subagent || !view.viewing || view.viewing === MAIN_LABEL || !view.labels.includes(MAIN_LABEL)) return undefined;
    if (view.keyboard !== 'subagent_composer' && !(view.keyboard === 'footer' && !view.tasksFocused && view.focus === view.viewing)) return undefined;
    return { labels: view.labels, focus: view.focus, identity: view.viewing };
  },
  'background-list'(frame) {
    const panel = background(frame);
    return panel?.kind === 'list' ? { labels: panel.labels, focus: panel.focus } : undefined;
  },
  'background-detail'(frame) {
    const panel = background(frame);
    // The detail panel shows its command but has no row focus marker.
    return panel?.kind === 'task' ? { identity: panel.command, labels: [panel.command] } : undefined;
  },
  'background-empty'(frame) {
    return background(frame)?.kind === 'empty' ? {} : undefined;
  },
  question: frame => readClaudeQuestion(frame),
};

type State = SurfaceNavigationState<ClaudeNavigationNode>;
type Edge = SurfaceNavigationEdge<ClaudeNavigationNode>;

function adjacent(state: State, offset: number, node = state.node): readonly State[] {
  const labels = state.labels;
  const index = state.focus === undefined ? -1 : labels?.indexOf(state.focus) ?? -1;
  if (!labels || index < 0 || labels.lastIndexOf(state.focus!) !== index) return [];
  const focus = labels[index + offset];
  return focus === undefined ? [] : [{ ...state, node, focus }];
}

function questionShift(state: State, offset: number): readonly State[] {
  return state.focus === CHAT_LABEL ? [] : adjacent(state, offset).filter(next => next.focus !== CHAT_LABEL);
}

/** Keep the driver's verified CLI range. The transition recordings in `fixtures/frames/` use 2.1.332. */
const versions = [CLAUDE_CLI_VERSIONS];
const edges: readonly Edge[] = [
  { id: 'main-to-tasks', from: 'main', key: 'Down', to: ['tasks-entry'], kind: 'navigate', versions,
    project: state => state.identity === TASKS_LABEL ? [{ node: 'tasks-entry', identity: TASKS_LABEL, labels: [TASKS_LABEL], focus: TASKS_LABEL }] : [] },
  { id: 'tasks-to-main', from: 'tasks-entry', key: 'Up', to: ['main'], kind: 'navigate', versions, rollback: true },
  { id: 'open-tasks', from: 'tasks-entry', key: 'Enter', to: ['background-list', 'background-detail'], kind: 'navigate', versions,
    project: state => state.identity === TASKS_LABEL ? [{ node: 'background-list' }, { node: 'background-detail' }] : [] },
  { id: 'detail-to-tasks', from: 'background-detail', key: 'Left', to: ['background-list'], kind: 'navigate', versions },
  { id: 'open-detail', from: 'background-list', key: 'Enter', to: ['background-detail'], kind: 'navigate', versions,
    project: state => state.focus !== undefined && state.labels?.filter(label => label === state.focus).length === 1
      ? [{ node: 'background-detail', identity: state.focus }] : [] },
  { id: 'stop-focused-task', from: 'background-list', key: 'x', to: ['background-list', 'background-empty'], kind: 'commit', versions,
    confirm: (before, after) => after.node === 'background-empty' || !after.labels?.includes(before.focus!) },
  { id: 'close-empty-tasks', from: 'background-empty', key: 'Escape', to: ['main'], kind: 'navigate', versions },
  { id: 'close-tasks', from: 'background-list', key: 'Escape', to: ['main'], kind: 'navigate', versions, rollback: true },
  { id: 'subagent-to-list-up', from: 'subagent', key: 'Up', to: ['agent-list'], kind: 'navigate', versions,
    project: state => adjacent(state, -1, 'agent-list') },
  { id: 'subagent-to-list-down', from: 'subagent', key: 'Down', to: ['agent-list'], kind: 'navigate', versions,
    project: state => state.focus === undefined && state.labels?.[0] === MAIN_LABEL ? [{ ...state, node: 'agent-list', focus: MAIN_LABEL }] : [] },
  { id: 'agent-list-up', from: 'agent-list', key: 'Up', to: ['agent-list'], kind: 'navigate', versions: [],
    project: state => adjacent(state, -1) },
  { id: 'select-main', from: 'agent-list', key: 'Enter', to: ['agent-list'], kind: 'navigate', versions,
    project: state => state.focus === MAIN_LABEL && state.identity !== MAIN_LABEL && state.labels?.filter(label => label === MAIN_LABEL).length === 1
      ? [{ ...state, identity: MAIN_LABEL }] : [] },
  { id: 'agent-list-to-main', from: 'agent-list', key: 'Up', to: ['main'], kind: 'navigate', versions,
    project: state => state.focus === MAIN_LABEL && state.identity === MAIN_LABEL ? [{ node: 'main' }] : [] },
  { id: 'question-up', from: 'question', key: 'Up', to: ['question'], kind: 'navigate', versions, rollback: true,
    project: state => questionShift(state, -1) },
  { id: 'question-down', from: 'question', key: 'Down', to: ['question'], kind: 'navigate', versions, rollback: true,
    project: state => questionShift(state, 1) },
  { id: 'submit-answer', from: 'question', key: 'Enter', to: ['main'], kind: 'commit', versions,
    project: state => state.focus && state.focus !== CHAT_LABEL ? [{ node: 'main' }] : [] },
];

export const CLAUDE_NAVIGATION_GRAPH: SurfaceNavigationGraph<ClaudeNavigationNode> = { nodes, edges };

export type ClaudeConfirmFormNode = 'confirm-below' | 'confirm-above' | 'confirm-focused';

function readConfirmForm(frame: TerminalSurfaceFrame): ClaudeConfirmFormNode | undefined {
  const row = parseClaudeScreenDialog(frame.grid.plainText())?.confirmRow;
  return row === 'below' ? 'confirm-below' : row === 'above' ? 'confirm-above' : row === 'focused' ? 'confirm-focused' : undefined;
}

/** Closed-loop navigation for Claude Code forms whose Continue row must be focused before Enter. */
export const CLAUDE_FORM_NAVIGATION_GRAPH: SurfaceNavigationGraph<ClaudeConfirmFormNode> = {
  nodes: {
    'confirm-below': frame => (readConfirmForm(frame) === 'confirm-below' ? {} : undefined),
    'confirm-above': frame => (readConfirmForm(frame) === 'confirm-above' ? {} : undefined),
    'confirm-focused': frame => (readConfirmForm(frame) === 'confirm-focused' ? {} : undefined),
  },
  edges: [
    { id: 'form-down', from: 'confirm-below', key: 'Down', to: ['confirm-below', 'confirm-focused'], kind: 'navigate', versions },
    { id: 'form-up', from: 'confirm-above', key: 'Up', to: ['confirm-above', 'confirm-focused'], kind: 'navigate', versions },
  ],
};
