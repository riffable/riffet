import { t } from '@lingui/core/macro';
import { FILE_BUDGET, type Attachment } from '@contracts';
import { HttpError } from '../errors';
import { json, request } from './transport';

export type Upload = { name: string; mimeType: string } & (
  | { dataBase64: string; width?: number; height?: number }
  | { file: File; onProgress: (bytes: number) => void; legacyData: () => Promise<string> }
);

// randomUUID is restricted to secure contexts. LAN pages can still use getRandomValues.
function uploadId(): string {
  if (crypto.randomUUID) return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}

/** A retry starts a fresh upload. Only an explicit rejection of the first chunk can select legacy JSON. */
export async function uploadChunks(path: string, body: Extract<Upload, { file: File }>, signal?: AbortSignal): Promise<Attachment> {
  signal?.throwIfAborted();
  const { name, mimeType, file } = body;
  const headers = {
    'Content-Type': 'application/octet-stream',
    'X-Riffet-Upload-Id': uploadId(),
    'X-Riffet-Upload-Size': String(file.size),
    'X-Riffet-File-Name': encodeURIComponent(name),
    'X-Riffet-File-Type': mimeType,
  };
  let offset = 0;
  try {
    // Even an empty file needs a final request. File.slice keeps the bytes off the JS heap.
    for (;;) {
      signal?.throwIfAborted();
      const end = Math.min(file.size, offset + FILE_BUDGET.attachmentChunkBytes);
      const result = await request<Attachment | { offset: number }>(path, {
        method: 'POST', body: file.slice(offset, end), signal,
        headers: { ...headers, 'X-Riffet-Upload-Offset': String(offset) },
      });
      signal?.throwIfAborted();
      if (end === file.size && result && 'id' in result && result.id && result.size === end) return result;
      if (end === file.size || !result || !('offset' in result) || result.offset !== end) {
        throw new Error(t`服务器返回的上传进度不正确`);
      }
      offset = end;
      body.onProgress(offset);
    }
  } catch (error) {
    if (!offset && error instanceof HttpError && error.status === 415 && !signal?.aborted) {
      if (file.size > FILE_BUDGET.inlineAttachmentBytes) throw new HttpError(415, t`请升级服务器后再上传大文件`);
      const dataBase64 = await body.legacyData();
      signal?.throwIfAborted();
      return request<Attachment>(path, { ...json('POST', { name, mimeType, dataBase64 }), signal });
    }
    // The data request may have been aborted, so cleanup deliberately uses its own request.
    void request<void>(path, {
      method: 'POST', body: '', keepalive: true,
      headers: { ...headers, 'X-Riffet-Upload-Offset': String(offset), 'X-Riffet-Upload-Abort': '1' },
    }).catch(() => undefined);
    throw error;
  }
}
