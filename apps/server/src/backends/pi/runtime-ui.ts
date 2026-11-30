import { mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import type { NativeRunInput } from '../../../../../packages/contracts/src/index.js';
import type { NativeBackendHost } from '../types.js';
import { IMAGE_MEDIA_TYPES, MAX_INLINE_IMAGE_BYTES } from './runtime-shared.js';

export async function materializePiInput(host: NativeBackendHost, input: NativeRunInput): Promise<{ text: string; images: Array<{ type: 'image'; data: string; mimeType: string }> }> {
  const extras = input.context.map(item => `@${item.path}${item.line ? `:${item.line}` : ''}`);
  const images: Array<{ type: 'image'; data: string; mimeType: string }> = [];
  for (const id of input.attachmentIds) {
    const { attachment, data } = await host.readAttachment(id);
    const mimeType = attachment.mimeType.toLowerCase();
    if (IMAGE_MEDIA_TYPES.has(mimeType) && data.length <= MAX_INLINE_IMAGE_BYTES) {
      images.push({ type: 'image', data: data.toString('base64'), mimeType });
      continue;
    }
    // pi reads files through its own tools; anything it cannot take as an image is handed over as a path.
    const directory = join(tmpdir(), 'riffet-attachments', attachment.id);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const target = join(directory, basename(attachment.name) || 'attachment');
    await writeFile(target, data, { mode: 0o600 });
    extras.push(target);
  }
  return { text: [input.text, ...(extras.length ? ['', ...extras] : [])].join('\n'), images };
}
