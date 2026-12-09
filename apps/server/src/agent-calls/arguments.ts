import { AGENT_CALL_BUDGET } from '../../../../packages/contracts/src/index.js';
import { AppError } from '../errors.js';

export function stringArg(args: Record<string, unknown>, key: string, max: number, required: boolean): string | undefined {
  const value = args[key];
  if (value === undefined || value === null || value === '') {
    if (required) throw new AppError('INVALID_ARGUMENT', `${key} is required`);
    return undefined;
  }
  if (typeof value !== 'string' || value.length > max) throw new AppError('INVALID_ARGUMENT', `${key} must be a string of at most ${max} characters`);
  return value;
}

export function booleanArg(args: Record<string, unknown>, key: string): boolean {
  const value = args[key];
  if (value === undefined || value === null) return false;
  if (typeof value !== 'boolean') throw new AppError('INVALID_ARGUMENT', `${key} must be a boolean`);
  return value;
}

export function intArg(args: Record<string, unknown>, key: string, min: number, max: number): number | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new AppError('INVALID_ARGUMENT', `${key} must be an integer from ${min} to ${max}`);
  }
  return value;
}

/** `params`: a model's parameters by id (`{effort: "high", fast: "true"}`); scalars are read as their text. */
export function paramsArg(args: Record<string, unknown>): Record<string, string> {
  const value = args.params;
  if (value === undefined || value === null) return {};
  if (typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length > 12) throw new AppError('INVALID_ARGUMENT', 'params must be an object of a model\'s parameters, such as {"effort": "high"}');
  const params: Record<string, string> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (typeof item !== 'string' && typeof item !== 'number' && typeof item !== 'boolean') throw new AppError('INVALID_ARGUMENT', `params.${key} must be a string`);
    params[key] = String(item);
  }
  return params;
}

export function waitArg(args: Record<string, unknown>): number {
  const value = args.wait;
  if (value === undefined || value === null) return AGENT_CALL_BUDGET.waitDefaultSeconds;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > AGENT_CALL_BUDGET.waitMaxSeconds) {
    throw new AppError('INVALID_ARGUMENT', `wait must be a number of seconds from 0 to ${AGENT_CALL_BUDGET.waitMaxSeconds}`);
  }
  return value;
}
