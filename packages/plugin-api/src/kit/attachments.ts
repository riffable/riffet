import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, mkdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import type { Attachment, NativeRunInput } from '@riffet/contracts';

interface AttachmentReader {
  readAttachmentMetadata?(id: string): Promise<Attachment>;
  readAttachment(id: string): Promise<{ attachment: Attachment; data: Uint8Array }>;
}

/** Only fetch bytes when the provider embeds them. Older hosts always supply bytes. */
export async function inputAttachment(host: AttachmentReader, id: string, inline?: (file: Attachment) => boolean) {
  if (host.readAttachmentMetadata) {
    const attachment = await host.readAttachmentMetadata(id);
    if (!inline?.(attachment)) return { attachment, data: undefined };
  }
  const { attachment, data } = await host.readAttachment(id);
  return { attachment, data: Buffer.from(data.buffer, data.byteOffset, data.byteLength) };
}

/** Preserve the upload's filename and extension without loading a file into the JS heap. */
export async function materializeAttachment(attachment: Attachment, data: Buffer | undefined, options: { durable?: boolean } = {}): Promise<string> {
  // Named copies of disk-backed uploads are removed with the original by attachment pruning.
  const root = options.durable || !data ? dirname(attachment.path) : tmpdir();
  const relative = join(options.durable || !data ? 'materialized' : 'riffet-attachments', attachment.id);
  const directory = join(root, relative);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  if (await realpath(directory) !== join(await realpath(root), relative)) throw new Error('Invalid attachment directory');
  const name = basename(attachment.name);
  const target = join(directory, name && name !== '.' && name !== '..' ? name : 'attachment');
  // A private copy prevents a tool editing the file from changing the original attachment.
  const temporary = join(directory, `${randomUUID()}.tmp`);
  try {
    if (data) await writeFile(temporary, data, { mode: 0o600, flag: 'wx' });
    else await copyFile(attachment.path, temporary, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
    await rename(temporary, target);
    return target;
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

/** Materialize the workbench's opaque attachment ids for CLI providers that consume file paths. */
export async function materializeNativeInput(host: AttachmentReader, input: NativeRunInput): Promise<{ text: string; attachmentPaths: string[] }> {
  const extras = input.context.map(item => `@${item.path}${item.line ? `:${item.line}` : ''}`);
  const attachmentPaths: string[] = [];
  for (const id of input.attachmentIds) {
    const { attachment, data } = await inputAttachment(host, id);
    const target = await materializeAttachment(attachment, data);
    attachmentPaths.push(target);
    extras.push(target);
  }
  return { text: [input.text, ...(extras.length ? ['', ...extras] : [])].join('\n'), attachmentPaths };
}
