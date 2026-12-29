import { SHARE_BUDGET } from '@contracts';

export type Format = 'png' | 'jpeg' | 'webp';
export function encode(canvas: HTMLCanvasElement, format: Format): Promise<Blob> {
  const mime = 'image/' + format;
  if (format === 'jpeg') {
    const opaque = document.createElement('canvas');
    opaque.width = canvas.width;
    opaque.height = canvas.height;
    const ctx = opaque.getContext('2d')!;
    ctx.fillStyle = 'white';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(canvas, 0, 0);
    canvas = opaque;
  }
  return new Promise((resolve, reject) => canvas.toBlob(blob => {
    if (blob?.type === mime) resolve(blob);
    else reject(new Error(mime));
  }, mime, 0.95));
}

export async function download(files: File[], name: string) {
  if (window.matchMedia('(pointer: coarse)').matches && navigator.canShare?.({ files })) {
    try { await navigator.share({ files }); return; }
    catch (error) { if (error instanceof DOMException && error.name === 'AbortError') return; }
  }
  let file = files[0];
  if (files.length > 1) {
    const { zipSync } = await import('fflate');
    const data: Record<string, Uint8Array> = {};
    for (const page of files) data[page.name] = new Uint8Array(await page.arrayBuffer());
    file = new File([zipSync(data, { level: 0 })], name + '.zip', { type: 'application/zip' });
  }
  const link = document.createElement('a');
  const url = URL.createObjectURL(file);
  link.href = url;
  link.download = file.name;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

export async function savePages(count: number, page: number, all: boolean, format: Format, getPage: (page: number) => Promise<HTMLCanvasElement>, progress: (page: number) => void) {
  const name = 'Riffet-' + new Date().toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-');
  const batch: File[] = [];
  let bytes = 0;
  for (let index = all ? 0 : page; index < (all ? count : page + 1); index++) {
    progress(index);
    const blob = await encode(await getPage(index), format);
    bytes += blob.size;
    if (bytes > SHARE_BUDGET.packageBytes) throw new RangeError();
    const suffix = count > 1 ? '-' + String(index + 1).padStart(String(count).length, '0') : '';
    batch.push(new File([blob], name + suffix + '.' + format, { type: blob.type }));
  }
  await download(batch, name);
}
