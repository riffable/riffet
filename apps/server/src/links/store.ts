import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { LinkAuditEntry, LinkTransportId, ProtocolInfo, ServerPlatform } from '../../../../packages/contracts/src/index.js';
import { LINK_BUDGET } from '../../../../packages/contracts/src/index.js';
import { AppError } from '../errors.js';
import { sameFingerprint } from './identity.js';

export interface StoredLink {
  serverId: string;
  /** The name last reported by the peer itself. */
  name: string;
  /** Optional local display name set on this server; overrides `name` without being overwritten on reconnect. */
  customName?: string;
  /** Short local alias unique on this server (`^[a-z0-9][a-z0-9._-]{0,31}$`). */
  alias?: string;
  /** Optional local one-line note describing what this peer is used for. */
  note?: string;
  platform?: ServerPlatform;
  transport: LinkTransportId;
  /** `direct`: the acceptor's address. `ssh`: the destination. Empty on the accepting side. */
  address: string;
  remoteCommand?: string;
  dialer: boolean;
  peerFingerprint: string;
  inbound: boolean;
  /** Fresh on every grant. Only the granting server sees this value. */
  webLoginGrant?: string;
  outbound: boolean;
  createdAt: string;
  lastConnectedAt?: string;
  removedByPeer?: true;
  version?: string;
  protocol?: ProtocolInfo;
  /** The loopback port this side last relayed the peer's web app on, kept so the page's origin survives a restart. */
  webPort?: number;
}

interface StoredSelf { name?: string }

export const ALIAS_PATTERN = /^[a-z0-9][a-z0-9._-]{0,31}$/;

/** Normalises any server name into a valid short alias seed. */
export function slugifyAlias(seed: string): string {
  const cleaned = seed.trim().toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^[^a-z0-9]+|[-._]+$/g, '');
  return (cleaned || 'server').slice(0, LINK_BUDGET.aliasChars);
}

/** Whether the peer's own web app is relayed through a loopback port here (`web-ports.ts`). */
export function relaysWeb(record: StoredLink): boolean {
  return !record.removedByPeer && record.outbound && !!record.protocol?.features?.includes('link-web-v1');
}

/**
 * What this server keeps about its links in the state directory: the links (`links.json`), the name set on this
 * server (`link-self.json`) and what each peer did here (`link-audit.json`). Tunnels and invites live in `LinkService`.
 */
export class LinkStore {
  readonly records = new Map<string, StoredLink>();
  readonly audits = new Map<string, LinkAuditEntry[]>();
  private readonly path: string;
  private readonly selfPath: string;
  private readonly auditPath: string;
  private selfName?: string;
  private auditTimer?: NodeJS.Timeout;

  constructor(stateDir: string) {
    this.path = join(stateDir, 'links.json');
    this.selfPath = join(stateDir, 'link-self.json');
    this.auditPath = join(stateDir, 'link-audit.json');
    const savedSelf = readJson<StoredSelf>(this.selfPath, {});
    if (typeof savedSelf?.name === 'string' && savedSelf.name.trim()) {
      this.selfName = savedSelf.name.trim().slice(0, LINK_BUDGET.nameChars);
    }
    let needsSave = false;
    for (const record of readJson<StoredLink[]>(this.path, [])) {
      if (!record?.serverId) continue;
      if (!record.alias || !ALIAS_PATTERN.test(record.alias)) {
        record.alias = this.uniqueAlias(record.customName || record.name, record.serverId);
        needsSave = true;
      }
      this.records.set(record.serverId, record);
    }
    if (needsSave) this.save();
    for (const [serverId, entries] of Object.entries(readJson<Record<string, LinkAuditEntry[]>>(this.auditPath, {}))) {
      if (Array.isArray(entries)) this.audits.set(serverId, entries.slice(-LINK_BUDGET.auditEntries));
    }
  }

  /** The name set on this server, if any. */
  customSelfName(): string | undefined { return this.selfName; }

  /** Returns whether the name changed. */
  setCustomSelfName(next: string | undefined): boolean {
    if (next === this.selfName) return false;
    this.selfName = next;
    writeJson(this.selfPath, next ? { name: next } : {});
    return true;
  }

  /** Records one thing the peer did here; written out shortly after, in one go with whatever follows. */
  appendAudit(serverId: string, entry: LinkAuditEntry) {
    const entries = this.audits.get(serverId) ?? [];
    entries.push(entry);
    if (entries.length > LINK_BUDGET.auditEntries) entries.splice(0, entries.length - LINK_BUDGET.auditEntries);
    this.audits.set(serverId, entries);
    clearTimeout(this.auditTimer);
    this.auditTimer = setTimeout(() => this.saveAudit(), 2000);
    this.auditTimer.unref();
  }

  /** Writes out a pending audit at once. */
  flushAudit() {
    clearTimeout(this.auditTimer);
    this.saveAudit();
  }

  require(serverId: string): StoredLink {
    const record = this.records.get(serverId);
    if (!record) throw new AppError('LINK_NOT_FOUND', 'No such linked server', 404);
    return record;
  }

  /** The live link pinned to this certificate; one the peer ended does not count, so the two can link again. */
  byFingerprint(fingerprint: string): StoredLink | undefined {
    for (const record of this.records.values()) if (!record.removedByPeer && sameFingerprint(record.peerFingerprint, fingerprint)) return record;
    return undefined;
  }

  aliasTaken(alias: string, excludeServerId?: string): boolean {
    for (const record of this.records.values()) {
      if (record.removedByPeer || record.serverId === excludeServerId) continue;
      if (record.alias?.toLowerCase() === alias.toLowerCase()) return true;
    }
    return false;
  }

  uniqueAlias(seed: string, excludeServerId?: string): string {
    const base = slugifyAlias(seed);
    if (!this.aliasTaken(base, excludeServerId)) return base;
    for (let n = 2; n < 1000; n++) {
      const suffix = `-${n}`;
      const candidate = `${base.slice(0, LINK_BUDGET.aliasChars - suffix.length)}${suffix}`;
      if (!this.aliasTaken(candidate, excludeServerId)) return candidate;
    }
    return `${base.slice(0, LINK_BUDGET.aliasChars - 7)}-${(excludeServerId ?? 'x').slice(0, 6)}`;
  }

  save() { writeJson(this.path, [...this.records.values()]); }
  saveAudit() { writeJson(this.auditPath, Object.fromEntries(this.audits)); }
}

function readJson<T>(path: string, fallback: T): T {
  try { return JSON.parse(readFileSync(path, 'utf8')) as T; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return fallback; throw error; }
}

function writeJson(path: string, value: unknown) {
  writeFileSync(`${path}.tmp`, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  renameSync(`${path}.tmp`, path);
}
