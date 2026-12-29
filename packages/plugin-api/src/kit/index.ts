// The agent kit: pure helpers the core and the plugins share (docs/design/plugin-system.md §5.1).
// Each file keeps the behaviour it had in the core, whose old path re-exports it, so a plugin and
// the core run the same code and agree on it (`AppError` is one class, so `instanceof` holds across).
// No file here may import the core: structural types stand in for its hosts and requests.
export * from './activity.js';
export * from './screen-frame.js';
export * from './approval-surface.js';
export * from './attachments.js';
export * from './awake-clock.js';
export * from './child-process.js';
export * from './cli-check.js';
export * from './cli-resolve.js';
export * from './cli-version.js';
export * from './config-documents.js';
export { projectTranscript, contextTranscriptRows, type Projection, type ProjectedRow, type ContextScanBudget } from './context-transcript.js';
export * from './deferred-steer.js';
export * from './discussion.js';
export * from './environment.js';
export * from './errors.js';
export * from './exec.js';
export * from './gateway.js';
export * from './hook-server.js';
export * from './machine.js';
export * from './model-selection.js';
export * from './paths.js';
export * from './process-table.js';
export * from './query-directory.js';
// The title policy is the core's; a plugin reads a provider's title through these rules and no more.
export { PLACEHOLDER_TITLES, agentTitlePatch, firstHumanMessage, firstMessageTitlePatch, isPlaceholderTitle, nativeTitlePatch, providerTitlePatch } from './session-title.js';
export * from './share-read.js';
export * from './session-env.js';
export * from './skill-files.js';
export * from './slash-tokens.js';
export * from './stats.js';
export * from './surface-actuator.js';
export * from './surface-composer.js';
export * from './surface-draft.js';
export * from './surface-drift.js';
export * from './surface-grid.js';
export * from './surface-navigation.js';
export * from './surface-release.js';
export * from './surface-scene.js';
export * from './surface-session.js';
export * from './surface-trace.js';
export * from './surface-widgets.js';
export * from './surface.js';

export * from './terminal-appearance.js';
export * from './terminal-text.js';
export * from './tokens.js';
export * from './tool-images.js';
export * from './transcript-batch.js';
export * from './transcript-file.js';
export * from './turn-metrics.js';
export * from './turn-tracker.js';
export * from './wait-for.js';
export * from './warm-pool.js';
export * from './workspace.js';
