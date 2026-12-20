import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { CHANGES_BUDGET, WORKFLOW_BUDGET, type WorkflowDefinition, type WorkflowRun } from '../../../../packages/contracts/src/index.js';

interface Row { json: string }
const parse = <T>(row: Row | undefined): T | undefined => row && JSON.parse(row.json) as T;
export interface WorkflowDeliveryRef { workspaceId: string; versionId: string; requestId?: string }
export const pendingDeliveryRef = 'pending:';

export function* workflowDeliveryRefs(run: WorkflowRun): Iterable<WorkflowDeliveryRef> {
  for (const attempt of run.attempts) {
    const workspaceId = attempt.worktreeProjectId;
    if (workspaceId) {
      for (const delivery of [attempt.delivery, ...(attempt.deliveries ?? [])]) {
        if (delivery) yield { workspaceId, versionId: delivery.versionId, requestId: delivery.captureRequestId };
      }
    }
    for (const input of attempt.inputDeliveries ?? []) {
      yield { workspaceId: input.workspaceId, versionId: input.delivery.versionId, requestId: input.delivery.captureRequestId };
    }
  }
}

function* pendingDeliveries(run: WorkflowRun): Iterable<WorkflowDeliveryRef> {
  for (const a of run.attempts) {
    const requestId = a.deliveryCapture?.captureRequestId;
    if (requestId && a.worktreeProjectId && a.status === 'running' && !a.supersededAt) {
      yield { workspaceId: a.worktreeProjectId, versionId: pendingDeliveryRef + requestId, requestId };
    }
  }
}

/** Each run is a bounded snapshot. The engine owns transactions, including claiming a batch before any external action. */
export class WorkflowStore {
  private readonly statements = new Map<string, StatementSync>();

  constructor(private readonly db: DatabaseSync) {
    db.exec(`CREATE TABLE IF NOT EXISTS workflow_definitions (
        id TEXT NOT NULL, version INTEGER NOT NULL, project_id TEXT NOT NULL,
        updated_at TEXT NOT NULL, json TEXT NOT NULL, PRIMARY KEY (id, version));
      CREATE INDEX IF NOT EXISTS workflow_definitions_project ON workflow_definitions(project_id, id, version);
      CREATE TABLE IF NOT EXISTS workflow_runs (
        id TEXT PRIMARY KEY, project_id TEXT NOT NULL, updated_at TEXT NOT NULL, active INTEGER NOT NULL,
        request_id TEXT UNIQUE NOT NULL, fingerprint TEXT NOT NULL, json TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS workflow_runs_project ON workflow_runs(project_id, updated_at);
      CREATE INDEX IF NOT EXISTS workflow_runs_source ON workflow_runs(json_extract(json,'$.sessionId'),updated_at);
      CREATE INDEX IF NOT EXISTS workflow_runs_active ON workflow_runs(active) WHERE active=1;
      CREATE TABLE IF NOT EXISTS workflow_delivery_releases (
        workspace_id TEXT NOT NULL, version_id TEXT NOT NULL, request_id TEXT,
        PRIMARY KEY (workspace_id,version_id));`);
  }

  private sql(text: string): StatementSync {
    let statement = this.statements.get(text);
    if (!statement) this.statements.set(text, statement = this.db.prepare(text));
    return statement;
  }

  definition(id: string, version?: number): WorkflowDefinition | undefined {
    const row = version === undefined
      ? this.sql('SELECT json FROM workflow_definitions WHERE id=? ORDER BY version DESC LIMIT 1').get(id)
      : this.sql('SELECT json FROM workflow_definitions WHERE id=? AND version=?').get(id, version);
    return parse<WorkflowDefinition>(row as Row | undefined);
  }

  versions(id: string): WorkflowDefinition[] {
    return this.sql('SELECT json FROM workflow_definitions WHERE id=? ORDER BY version DESC')
      .all(id).map(row => JSON.parse(row.json as string) as WorkflowDefinition);
  }

  definitions(projectId: string): WorkflowDefinition[] {
    return this.sql(`SELECT d.json FROM workflow_definitions d WHERE project_id=? AND version=(
      SELECT MAX(version) FROM workflow_definitions WHERE id=d.id
    ) ORDER BY updated_at DESC, id DESC`).all(projectId).map(row => JSON.parse(row.json as string) as WorkflowDefinition);
  }

  availableDefinitions(projects: string[], projectId?: string) {
    return this.sql(`SELECT d.json FROM workflow_definitions d WHERE project_id IN (SELECT value FROM json_each(?))
      AND (? IS NULL OR project_id=? OR json_extract(d.json,'$.plan.scope')='global')
      AND version=(SELECT MAX(version) FROM workflow_definitions WHERE id=d.id) ORDER BY updated_at DESC`)
      .all(JSON.stringify(projects), projectId ?? null, projectId ?? null).map(row => JSON.parse(row.json as string) as WorkflowDefinition);
  }

  library(projects: string[]) {
    const scope = JSON.stringify(projects);
    const definitions = this.availableDefinitions(projects);
    const runs = this.sql(`SELECT json FROM workflow_runs WHERE project_id IN (SELECT value FROM json_each(?))
      ORDER BY active DESC, updated_at DESC LIMIT ?`).all(scope, WORKFLOW_BUDGET.keptRuns + WORKFLOW_BUDGET.active)
      .map(row => JSON.parse(row.json as string) as WorkflowRun);
    return { definitions, runs };
  }

  sessionRuns(id: string): WorkflowRun[] {
    return this.sql(`SELECT json FROM workflow_runs WHERE json_extract(json,'$.sessionId')=? ORDER BY updated_at DESC`)
      .all(id).map(row => JSON.parse(row.json as string) as WorkflowRun);
  }

  definitionCount(projectId: string): number {
    return Number(this.sql('SELECT COUNT(DISTINCT id) AS n FROM workflow_definitions WHERE project_id=?').get(projectId)?.n);
  }

  remove(id: string): boolean {
    return Number(this.sql('DELETE FROM workflow_definitions WHERE id=?').run(id).changes) > 0;
  }

  insertDefinition(item: WorkflowDefinition, pinned: number[]): void {
    this.sql('INSERT INTO workflow_definitions(id,version,project_id,updated_at,json) VALUES(?,?,?,?,?)')
      .run(item.id, item.version, item.projectId, item.createdAt, JSON.stringify(item));
    if (item.version > WORKFLOW_BUDGET.keptVersions) {
      this.sql(`DELETE FROM workflow_definitions WHERE id=? AND version<=?
        AND version NOT IN (SELECT value FROM json_each(?))`)
        .run(item.id, item.version - WORKFLOW_BUDGET.keptVersions, JSON.stringify(pinned));
    }
  }

  get(id: string): WorkflowRun | undefined {
    return parse<WorkflowRun>(this.sql('SELECT json FROM workflow_runs WHERE id=?').get(id) as Row | undefined);
  }

  byRequest(requestId: string): { run: WorkflowRun; fingerprint: string } | undefined {
    const row = this.sql('SELECT json, fingerprint FROM workflow_runs WHERE request_id=?').get(requestId);
    return row && { run: JSON.parse(row.json as string) as WorkflowRun, fingerprint: row.fingerprint as string };
  }

  list(projectId: string): WorkflowRun[] {
    return this.sql('SELECT json FROM workflow_runs WHERE project_id=? ORDER BY updated_at DESC, rowid DESC')
      .all(projectId).map(row => JSON.parse(row.json as string) as WorkflowRun);
  }

  usingSessions(ids: string[]): WorkflowRun[] {
    const encoded = JSON.stringify(ids);
    return this.sql(`SELECT json FROM workflow_runs w WHERE
      json_extract(w.json,'$.sessionId') IN (SELECT value FROM json_each(?)) OR EXISTS(
        SELECT 1 FROM json_each(w.json, '$.attempts') a
        WHERE coalesce(json_extract(a.value, '$.sourceSessionId'),json_extract(a.value,'$.sessionId')) IN (SELECT value FROM json_each(?))
          OR EXISTS (SELECT 1 FROM json_each(a.value,'$.inputDeliveries') i
            WHERE json_extract(i.value,'$.sessionId') IN (SELECT value FROM json_each(?)))
      )`).all(encoded, encoded, encoded).map(row => JSON.parse(row.json as string) as WorkflowRun);
  }

  queueDeliveryRelease(ref: WorkflowDeliveryRef): void {
    this.sql('INSERT OR IGNORE INTO workflow_delivery_releases VALUES (?,?,?)')
      .run(ref.workspaceId, ref.versionId, ref.requestId ?? null);
  }

  deliveryReleasePage(): WorkflowDeliveryRef[] {
    return this.sql('SELECT workspace_id AS workspaceId, version_id AS versionId, request_id AS requestId FROM workflow_delivery_releases LIMIT ?')
      .all(CHANGES_BUDGET.pageSize) as unknown as WorkflowDeliveryRef[];
  }

  finishDeliveryRelease(ref: WorkflowDeliveryRef): void {
    this.sql('DELETE FROM workflow_delivery_releases WHERE workspace_id=? AND version_id=?').run(ref.workspaceId, ref.versionId);
  }

  hasDeliveryReference(versionId: string): boolean {
    return Boolean(this.sql(`SELECT 1 FROM workflow_runs w, json_each(w.json,'$.attempts') a WHERE
        json_extract(a.value,'$.delivery.versionId')=? OR EXISTS (
          SELECT 1 FROM json_each(a.value, '$.deliveries') d WHERE json_extract(d.value,'$.versionId')=?
        ) OR EXISTS (
          SELECT 1 FROM json_each(a.value, '$.inputDeliveries') d WHERE json_extract(d.value,'$.delivery.versionId')=?
        ) LIMIT 1`).get(versionId, versionId, versionId));
  }

  *withDeliveries(): Iterable<WorkflowRun> {
    for (const row of this.sql(`SELECT w.json FROM workflow_runs w WHERE EXISTS (
      SELECT 1 FROM json_each(w.json,'$.attempts') a WHERE json_type(a.value,'$.delivery')='object'
        OR json_array_length(a.value,'$.inputDeliveries')>0
    )`).all()) yield JSON.parse(row.json as string) as WorkflowRun;
  }

  activeCount(): number {
    return Number(this.sql('SELECT COUNT(*) AS n FROM workflow_runs WHERE active=1').get()?.n);
  }

  active(projectId?: string): WorkflowRun[] {
    const rows = projectId === undefined
      ? this.sql('SELECT json FROM workflow_runs WHERE active=1').all()
      : this.sql('SELECT json FROM workflow_runs WHERE active=1 AND project_id=?').all(projectId);
    return rows.map(row => JSON.parse(row.json as string) as WorkflowRun);
  }

  insert(run: WorkflowRun, fingerprint: string): void {
    this.sql('INSERT INTO workflow_runs(id,project_id,updated_at,active,request_id,fingerprint,json) VALUES(?,?,?,1,?,?,?)')
      .run(run.id, run.projectId, run.updatedAt, run.requestId, fingerprint, JSON.stringify(run));
  }

  update(run: WorkflowRun, active: boolean): void {
    const previous = this.get(run.id);
    if (previous) {
      const live = new Set([...workflowDeliveryRefs(run)].map(ref => ref.versionId));
      for (const ref of workflowDeliveryRefs(previous)) if (!live.has(ref.versionId)) this.queueDeliveryRelease(ref);
      const pending = new Set([...pendingDeliveries(run)].map(ref => ref.requestId));
      for (const ref of pendingDeliveries(previous)) if (!pending.has(ref.requestId)) this.queueDeliveryRelease(ref);
    }
    this.sql('UPDATE workflow_runs SET updated_at=?,active=?,json=? WHERE id=?')
      .run(run.updatedAt, Number(active), JSON.stringify(run), run.id);
    if (!active) {
      const removed = this.sql(`DELETE FROM workflow_runs WHERE id IN (
        SELECT id FROM workflow_runs WHERE project_id=? AND active=0 ORDER BY updated_at DESC,rowid DESC LIMIT -1 OFFSET ?
      ) RETURNING json`).all(run.projectId, WORKFLOW_BUDGET.keptRuns);
      for (const row of removed) for (const ref of workflowDeliveryRefs(JSON.parse(row.json as string) as WorkflowRun)) this.queueDeliveryRelease(ref);
    }
  }
}
