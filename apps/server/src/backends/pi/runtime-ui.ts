import { inputAttachment, materializeAttachment } from '../attachments.js';
import type { NativeRunInput } from '../../../../../packages/contracts/src/index.js';
import type { NativeBackendHost } from '../types.js';
import { IMAGE_MEDIA_TYPES, MAX_INLINE_IMAGE_BYTES } from './runtime-shared.js';

export async function materializePiInput(host: NativeBackendHost, input: NativeRunInput): Promise<{ text: string; images: Array<{ type: 'image'; data: string; mimeType: string }> }> {
  const extras = input.context.map(item => `@${item.path}${item.line ? `:${item.line}` : ''}`);
  const images: Array<{ type: 'image'; data: string; mimeType: string }> = [];
  for (const id of input.attachmentIds) {
    const { attachment, data } = await inputAttachment(host, id, file => IMAGE_MEDIA_TYPES.has(file.mimeType.toLowerCase()) && file.size <= MAX_INLINE_IMAGE_BYTES);
    const mimeType = attachment.mimeType.toLowerCase();
    if (data && IMAGE_MEDIA_TYPES.has(mimeType) && data.length <= MAX_INLINE_IMAGE_BYTES) {
      images.push({ type: 'image', data: data.toString('base64'), mimeType });
      continue;
    }
    // pi reads files through its own tools; anything it cannot take as an image is handed over as a path.
    extras.push(await materializeAttachment(attachment, data));
  }
  return { text: [input.text, ...(extras.length ? ['', ...extras] : [])].join('\n'), images };
}
