import type { NativeCliVersion, NativeCliVersionStatus } from '@riffet/contracts';
/** A version as an upstream CLI prints it, reduced to what orders it. */
export interface CliVersion {
    major: number;
    minor: number;
    patch: number;
    /** Semver prerelease identifiers (`rc.2` → `['rc', '2']`); empty for a release. */
    prerelease: readonly string[];
    /** The matched version as printed, without a leading `v`. */
    text: string;
}
/**
 * The CLI versions a backend adapter is known to work with. Both ends are optional: only a
 * version proven to break the adapter sets `minimum`, and only one actually exercised end to end
 * sets `testedThrough`.
 */
export interface CliVersionRange {
    /** Below this the adapter is known to be broken. */
    readonly minimum?: string;
    /** The newest version actually verified; anything newer is untested, not refused. */
    readonly testedThrough?: string;
}
/**
 * The first `major.minor.patch[-prerelease][+build]` in a CLI's output, which may carry a product
 * name before it (`codex-cli 0.160.0`) and more after it (`2.1.302 (Claude Code)`, TRAE's
 * `installation: internal` line).
 */
export declare function parseVersion(output: string | undefined): CliVersion | undefined;
/** Semver precedence: negative when `left` is older, zero when equal; build ids never count. */
export declare function compareVersions(left: CliVersion, right: CliVersion): number;
/** Whether a version (parsed, or a CLI's raw output) is at least `minimum`; unreadable is not. */
export declare function versionAtLeast(found: CliVersion | string | undefined, minimum: string): boolean;
/** Where a CLI's reported version falls against the range its adapter declares. */
export declare function cliVersionStatus(range: CliVersionRange | undefined, found: CliVersion | string | undefined): NativeCliVersionStatus;
/**
 * How much of a backend adapter's automation is safe to run against a CLI version:
 * - `blocked`: below `minimum`; the adapter refuses to start.
 * - `full`: within `[minimum, testedThrough]`; all L1 and L2 automation is enabled.
 * - `conservative`: above `testedThrough` or unreadable; L1 basic messaging stays enabled while
 *   L2 fragile automation (multi-step TUI walking, screen layout inference) degrades safely.
 */
export type CliCapabilityMode = 'full' | 'conservative' | 'blocked';
/**
 * Set by `pnpm cli:compat` in its own process. The compatibility suite verifies a candidate newer than
 * `testedThrough` precisely to find out whether full automation works on it, so there an untested or
 * unreadable version runs `full`; a version below `minimum` stays `blocked`.
 */
export declare const CLI_COMPAT_VERIFYING_ENV = "RIFFET_CLI_COMPAT_VERIFYING";
/** Runtime capability gate for a CLI's reported version against its adapter's declared range. */
export declare function cliCapabilityMode(range: CliVersionRange | undefined, found: CliVersion | string | undefined): CliCapabilityMode;
/** Whether a CLI version falls within the adapter's verified `[minimum, testedThrough]` range. */
export declare function isVerifiedCliVersion(range: CliVersionRange | undefined, found: CliVersion | string | undefined): boolean;
/** The public report for a CLI's raw `--version` output, or for none when it could not be read. */
export declare function cliVersionReport(range: CliVersionRange | undefined, output: string | undefined): NativeCliVersion;
