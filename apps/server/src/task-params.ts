import type { TaskParamField, TaskParams } from '../../../packages/contracts/src/index.js';
import { AppError } from './errors.js';

export const PARAM_KEY = /^[A-Za-z0-9_.-]{1,64}$/;

export const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);

const bad = (message: string): AppError => new AppError('TASK_PARAMS_INVALID', message);

/** The values a request carries, as plain data; `fail` makes the error, since a task's parameters and a command's arguments answer with their own codes. */
export function readParams(value: unknown, fail: (message: string) => Error = bad, name = 'params'): TaskParams {
  if (value === undefined) return {};
  if (!isRecord(value) || Object.keys(value).length > 32) throw fail(`${name} must be an object of at most 32 values`);
  for (const [key, item] of Object.entries(value)) {
    if (!PARAM_KEY.test(key) || !(typeof item === 'boolean' || (typeof item === 'number' && Number.isFinite(item)) || (typeof item === 'string' && item.length <= 4096))) throw fail(`${name}.${key} is invalid`);
  }
  // `fromEntries` defines an own property even for a key such as `__proto__`.
  return Object.fromEntries(Object.entries(value)) as TaskParams;
}

/** The values the fields declare, with defaults filled in; anything else is refused before the provider plans (or the command runs). */
export function resolveParams(declared: readonly TaskParamField[] | undefined, given: TaskParams, fail: (message: string) => Error = bad): TaskParams {
  const fields = declared ?? [];
  for (const key of Object.keys(given)) if (!fields.some(field => field.key === key)) throw fail(`Unknown parameter ${key}`);
  const entries: Array<[string, string | number | boolean]> = [];
  for (const field of fields) {
    const value = Object.hasOwn(given, field.key) ? given[field.key] : field.default;
    if (value === undefined) { if (field.required) throw fail(`${field.key} is required`); continue; }
    const ok = field.kind === 'boolean' ? typeof value === 'boolean' : field.kind === 'choice' ? typeof value === 'string' && Boolean(field.options?.includes(value)) : typeof value === 'string';
    if (!ok) throw fail(`${field.key} has the wrong type or value`);
    entries.push([field.key, value]);
  }
  return Object.fromEntries(entries);
}
