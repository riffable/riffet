import type { TextParams } from '@riffet/contracts';
/**
 * A failure the API answers with `{ error: { code, message, params, details } }`. [message] is
 * English for developers and logs; clients show the text `code` names in `i18n/errors/*.json`,
 * filled from [params] (docs/guide/architecture.md, 界面语言).
 *
 * One class for the core and for plugins, so an `instanceof AppError` in the core holds for what a plugin throws.
 */
export declare class AppError extends Error {
    code: string;
    statusCode: number;
    details?: unknown | undefined;
    params?: TextParams | undefined;
    constructor(code: string, message: string, statusCode?: number, details?: unknown | undefined, params?: TextParams | undefined);
}
export declare function requireString(value: unknown, name: string, max?: number): string;
