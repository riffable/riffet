import { randomUUID } from 'node:crypto';
import { mkdir, open, realpath, rename, rm, writeFile, type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import type { Attachment } from '@riffet/contracts';
import { FILE_BUDGET } from '../../../../packages/contracts/src/budgets.js';
import { AppError } from '../errors.js';
import { projectRoot, type ProjectRef } from './scope.js';

type Info = Pick<Attachment, 'name' | 'mimeType' | 'width' | 'height'>;
export type UploadChunk = Info & {
  key: string; offset: number; size: number; abort: boolean;
};

export function attachmentInfo(filename: string, type: string): Info {
  const name = path.basename(filename.replace(/\\/g, '/')).replace(/[\0\r\n]/g, '').slice(0, 240);
  const mimeType = type.trim().slice(0, 255);
  if (!name || name === '.' || name === '..' || !/^[A-Za-z0-9!#$&^_.+-]+\/[A-Za-z0-9!#$&^_.+-]+$/.test(mimeType)) {
    throw new AppError('INVALID_ATTACHMENT', 'Invalid attachment name or media type');
  }
  return { name, mimeType };
}

interface Pending {
  attachment: Attachment;
  temporary: string;
  handle?: FileHandle;
  offset: number;
  writing?: Promise<void>;
  idle?: NodeJS.Timeout;
  cancelled?: boolean;
}

const conflict = () => new AppError('INVALID_ATTACHMENT', 'Upload changed or expired. Retry the file.', 409);

/** One private staging file per upload. Only the final response discloses the attachment id. */
export class AttachmentUploads {
  private readonly pending = new Map<string, Pending>();
  private readonly folder: string;

  constructor(private readonly stateDir: string) {
    this.folder = path.join(stateDir, 'attachments');
  }

  private create(info: Info, size: number): Pending {
    const id = randomUUID();
    const target = path.join(this.folder, `${id}.bin`);
    return {
      attachment: { id, name: info.name, mimeType: info.mimeType, size, path: target,
        ...(info.width && info.height ? { width: info.width, height: info.height } : {}) },
      temporary: `${target}.${randomUUID()}.tmp`, offset: 0,
    };
  }

  /** Legacy JSON uploads and chunked files share the same private file and publication order. */
  async save(info: Info, data: Buffer): Promise<Attachment> {
    const file = this.create(info, data.length);
    await this.append(file, data);
    return file.attachment;
  }

  async chunk(project: ProjectRef | undefined, input: UploadChunk, data: Buffer): Promise<Attachment | { offset: number } | undefined> {
    const { key, offset, size } = input;
    if (input.abort) {
      if (data.length) throw new AppError('INVALID_ATTACHMENT', 'A cancellation must have an empty body');
      const file = this.pending.get(key);
      if (file) await this.cancel(key, file);
      return;
    }
    if (size > FILE_BUDGET.attachmentBytes) throw new AppError('ATTACHMENT_TOO_LARGE', 'Attachment exceeds 1 GiB', 413);
    if (/^image\//i.test(input.mimeType) || offset > size || (size > 0 && offset === size)
      || data.length !== Math.min(FILE_BUDGET.attachmentChunkBytes, size - offset)) {
      throw new AppError('INVALID_ATTACHMENT', 'Invalid attachment chunk');
    }
    if (project !== undefined) await projectRoot(project);
    let file = this.pending.get(key);
    if (!file) {
      if (offset !== 0) throw conflict();
      if (this.pending.size >= FILE_BUDGET.attachmentUploads) throw new AppError('TOO_MANY_ATTACHMENTS', 'Too many uploads in progress', 429);
      file = this.create(input, size);
      this.pending.set(key, file);
    }
    const original = file.attachment;
    if (file.writing || file.cancelled || file.offset !== offset || original.size !== size
      || original.name !== input.name || original.mimeType !== input.mimeType) throw conflict();
    clearTimeout(file.idle);
    try {
      file.writing = this.append(file, data);
      await file.writing;
      if (file.offset === size) {
        this.pending.delete(key);
        return original;
      }
      file.idle = setTimeout(() => { void this.cancel(key, file).catch(() => {}); }, FILE_BUDGET.attachmentIdleMs).unref();
      return { offset: file.offset };
    } catch (error) {
      this.pending.delete(key);
      throw error;
    } finally {
      file.writing = undefined;
    }
  }

  private async append(file: Pending, data: Buffer): Promise<void> {
    const { attachment, temporary } = file;
    try {
      if (!file.handle) {
        await mkdir(this.folder, { recursive: true, mode: 0o700 });
        const [root, folder] = await Promise.all([realpath(this.stateDir), realpath(this.folder)]);
        if (folder !== path.join(root, 'attachments')) throw new AppError('ATTACHMENT_STORAGE_UNSAFE', 'Attachment storage path must stay inside stateDir', 500);
        file.handle = await open(temporary, 'wx', 0o600);
      }
      await file.handle.writeFile(data);
      if (file.cancelled) throw conflict();
      file.offset += data.length;
      if (file.offset !== attachment.size) return;
      await file.handle.sync();
      await file.handle.close();
      file.handle = undefined;
      if (file.cancelled) throw conflict();
      await rename(temporary, attachment.path);
      const metadata = path.join(this.folder, `${attachment.id}.json`);
      try {
        await writeFile(metadata, JSON.stringify(attachment), { mode: 0o600, flag: 'wx' });
        if (file.cancelled) throw conflict();
      } catch (error) {
        await Promise.all([rm(attachment.path, { force: true }), rm(metadata, { force: true })]);
        throw error;
      }
    } catch (error) {
      await this.discard(file);
      throw error;
    }
  }

  private async discard(file: Pending) {
    try { await file.handle?.close(); }
    finally { await rm(file.temporary, { force: true }); }
  }

  private async cancel(key: string, file: Pending) {
    if (this.pending.get(key) !== file) return;
    file.cancelled = true;
    clearTimeout(file.idle);
    await file.writing?.catch(() => {});
    if (this.pending.get(key) !== file) return;
    this.pending.delete(key);
    await this.discard(file);
  }

  async close() {
    await Promise.all([...this.pending].map(([key, file]) => this.cancel(key, file)));
  }
}
