import type { z } from 'zod/v4';
import type { TextParams, TextRef } from '../../../packages/contracts/src/index.js';
import { AppError } from '../../../packages/plugin-api/src/kit/errors.js';
import { safeDiagnostic, safeErrorParams } from '../../../packages/plugin-api/src/kit/error-diagnostics.js';

export { AppError, requireString } from '../../../packages/plugin-api/src/kit/errors.js';

/** The in-process PluginHost and AgentHost use the same representation as an API error. */
export function pluginError(code: string, message: string, statusCode?: number, params?: TextParams): AppError {
  return new AppError(code, safeDiagnostic(message), statusCode, undefined, safeErrorParams(params));
}

/** Redact at a boundary that knows additional credentials, retaining the client text reference. */
export function redactError(error: unknown, redact: (text: string) => string): unknown {
  const message = error instanceof Error ? error.message : String(error);
  const safe = safeDiagnostic(redact(message));
  if (error instanceof AppError && (safe !== message || error.params)) {
    return new AppError(error.code, safe, error.statusCode, safe === message ? error.details : undefined, safeErrorParams(error.params, redact));
  }
  return safe === message ? error : new Error(safe);
}

/** The current provider or terminal boundary can change without a startup failure. */
export function isNativeOperationDeferred(code: string): boolean {
  return ['CLI_BUSY', 'CLI_INTERACTION_REQUIRED', 'TERMINAL_INTERACTION_BUSY', 'TERMINAL_INTERACTION_STALE',
    'TERMINAL_CONTROL_STALE', 'TERMINAL_DETACHED', 'DISPATCH_STOPPED', 'NATIVE_INTERRUPT_IN_PROGRESS', 'NATIVE_LAUNCH_ABORTED'].includes(code);
}

/** Stored on a failed Run when the provider reported only its status. */
export const UNSPECIFIED_NATIVE_RUN_FAILURE = 'Native backend reported that this run failed.';

/**
 * The failures a Run records in the host's own words. Clients show what the code names in
 * `i18n/errors/native.json`. The text here is `Run.error`, unchanged from before the codes existed:
 * the chat channel sends it as it is and words everything else in Chinese, and other Agents read it.
 */
const RUN_FAILURES = {
  RUN_DELIVERY_UNCONFIRMED: () => '暂时无法确认是否已发送',
  RUN_STEER_UNCONFIRMED: () => '任务已停止，补充消息是否收到仍无法确认。',
  RUN_OUTCOME_UNCONFIRMED: ({ reason }: { reason: 'idle' | 'continued' | 'superseded' }) => reason === 'idle' ? '会话已回到空闲，但未收到该任务的完成确认，结果未确认；消息已送达，不会重发。'
    : reason === 'continued' ? '消息已送达，CLI 换了请求继续处理，但未收到完成确认，结果未确认；不会重发。'
      : '会话已进入后续任务，但未收到原任务的完成确认；消息已送达，不会重发。',
  RUN_CLI_EXITED: (params: { phase: 'replying' | 'unconfirmed' } | { phase: 'startup'; detail: string }) => params.phase === 'replying' ? 'CLI 在回复过程中退出，这条回复可能不完整。'
    : params.phase === 'startup' ? `${params.detail} 尚未确认消息是否送达，系统不会自动重发。`
      : 'Native backend exited before delivery could be confirmed. The message will not be resent automatically.',
  RUN_CLI_EXITED_AT_START: ({ cli }: { cli: string }) => `${cli}启动后立即退出，请检查模型/上下文配置`,
  RUN_CONNECTION_LOST: () => 'Native backend connection was lost while its process may still be running. The message will not be resent automatically.',
  RUN_NOT_SENT: ({ reason }: { reason: 'input' | 'launch' | 'terminal' | 'steer' }) => reason === 'input' ? 'CLI 未完整收到消息，消息未发送'
    : reason === 'launch' ? 'CLI 无法启动，消息未发送'
      : reason === 'terminal' ? '终端未就绪，请检查后重试。' : '引导消息未发送',
  RUN_SERVER_RESTARTED: ({ phase }: { phase: 'delivering' | 'running' }) => phase === 'delivering'
    ? 'Local service restarted while native terminal delivery was in progress; the prompt was not resent.'
    : 'Local service restarted; prompt was not resubmitted.',
  RUN_FAILED_UNSPECIFIED: () => UNSPECIFIED_NATIVE_RUN_FAILURE,
};

/** `error` and `errorRef` for a Run that fails for [code]. */
export function runFailure<Code extends keyof typeof RUN_FAILURES>(code: Code, ...params: Parameters<(typeof RUN_FAILURES)[Code]>): { error: string; errorRef: TextRef } {
  const given = params[0];
  return { error: (RUN_FAILURES[code] as (given?: TextParams) => string)(given), errorRef: { code, ...(given ? { params: given } : {}) } };
}

/** The ref a thrown [error] stores beside its message: an `AppError` is worded by its code, as its API answer is. */
export function errorRefOf(error: unknown): TextRef | undefined {
  if (!(error instanceof AppError)) return;
  const params = safeErrorParams(error.params);
  return { code: error.code, ...(params ? { params } : {}) };
}

/**
 * Validates one input body against its contract schema. The caller
 * names the error code the route has always answered with, so schema validation does not rename an
 * existing failure; the zod issues ride along in `details`, leaving the error envelope unchanged.
 */
export function parseInput<Schema extends z.ZodType>(schema: Schema, value: unknown, code: string): z.output<Schema> {
  const result = schema.safeParse(value);
  if (!result.success) {
    const issues = result.error.issues.map(issue => ({ code: issue.code, path: issue.path.map(String), message: issue.message }));
    const first = issues[0];
    const where = first?.path.length ? first.path.join('.') : 'input';
    throw new AppError(code, `${where}: ${first?.message ?? 'Invalid input'}`, 400, { issues });
  }
  return result.data;
}

/** A conversation handed to a terminal (`riffet resume`) has that CLI as its only writer. */
export function sessionInTerminal(): AppError {
  return new AppError('SESSION_IN_TERMINAL', 'This conversation is open in a terminal; take it back to send from here', 409);
}
