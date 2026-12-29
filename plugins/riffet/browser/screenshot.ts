import { BROWSER_PLUGIN_BUDGET as budget } from '@contracts';
import type { AgentToolContext, AgentToolResult, PluginHost } from '@riffet/plugin-api';
import type { Tab } from './browsers.js';
import { screenshotMarks, snapshotTarget, type Box, type ViewportMetrics } from './snapshot.js';

export const screenshotDescription = `JPEG screenshot of the viewport, a ref, or the full page, resized to ${budget.screenshotEdge}px max. clip captures a viewport region at CSS resolution (up to ${budget.screenshotRegionEdge}px). annotate overlays refs with viewport coordinates. diff compares the previous unmarked screenshot in the same tab and scope. Changed bounds are in output pixels.`;
const coordinate = { type: 'integer', minimum: 0 };
const size = { type: 'integer', minimum: 1, maximum: budget.screenshotRegionEdge };
export const screenshotProperties = {
  ref: { type: 'string' },
  fullPage: { type: 'boolean' },
  annotate: { type: 'boolean' },
  diff: { type: 'boolean' },
  clip: {
    type: 'object', properties: { x: coordinate, y: coordinate, width: size, height: size },
    required: ['x', 'y', 'width', 'height'], additionalProperties: false,
  },
};

// Draw in the encoded image, not the page. A scaled full-page shot still needs legible labels.
function overlay(marks: ReturnType<typeof screenshotMarks>, area: Box, width: number, height: number) {
  const sx = width / area.width;
  const sy = height / area.height;
  const svg = marks.map(mark => {
    const left = (mark.x - area.x) * sx;
    const top = (mark.y - area.y) * sy;
    const x = Math.max(0, left);
    const y = Math.max(0, top - 13);
    return `<rect x="${left}" y="${top}" width="${mark.width * sx}" height="${mark.height * sy}" fill="none" stroke="#e11d48"/>
      <rect x="${x}" y="${y}" width="${7 * mark.ref.length + 5}" height="13" fill="#e11d48"/>
      <text x="${x + 2}" y="${y + 10}" fill="white" font-family="monospace" font-size="11">${mark.ref}</text>`;
  });
  return Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">${svg.join('')}</svg>`);
}

async function compare(previous: Buffer, image: Buffer, width: number, height: number) {
  const { default: sharp } = await import('sharp');
  const [before, after] = await Promise.all([previous, image].map(buffer => sharp(buffer).removeAlpha().toColourspace('srgb').raw().toBuffer()));
  let changedPixels = 0;
  let left = width, right = 0, top = height, bottom = 0;
  for (let i = 0; i < after.length; i += 3) {
    // Discount small channel changes from JPEG compression.
    if (Math.abs(before[i] - after[i]) <= 16 && Math.abs(before[i + 1] - after[i + 1]) <= 16 && Math.abs(before[i + 2] - after[i + 2]) <= 16) continue;
    changedPixels++;
    const x = i / 3 % width;
    const y = Math.floor(i / 3 / width);
    left = Math.min(left, x);
    right = Math.max(right, x);
    top = Math.min(top, y);
    bottom = Math.max(bottom, y);
  }
  return {
    changedPixels, totalPixels: width * height,
    bounds: changedPixels ? { x: left, y: top, width: right - left + 1, height: bottom - top + 1 } : null,
  };
}

export async function screenshot(tab: Tab, args: Record<string, unknown>, context: AgentToolContext, host: PluginHost, metadata: Record<string, unknown>): Promise<AgentToolResult> {
  const { ref, fullPage = false, annotate = false, diff = false } = args;
  if (tab.pendingDialog) throw host.error('INVALID_ARGUMENT', 'Respond to the open dialog before taking a screenshot');
  if ([fullPage, annotate, diff].some(value => typeof value !== 'boolean')) throw host.error('INVALID_ARGUMENT', 'fullPage, annotate and diff must be booleans');
  if (ref !== undefined && (fullPage || annotate || args.clip !== undefined) || fullPage && args.clip !== undefined) {
    throw host.error('INVALID_ARGUMENT', 'Choose ref, fullPage, or clip. An element screenshot cannot be annotated.');
  }
  const { page } = tab;
  const viewport = metadata.viewport as ViewportMetrics | undefined;
  if (!viewport) throw host.error('BROWSER_FAILED', 'The viewport is unavailable. Take a fresh snapshot.');
  const clip = args.clip as Box | undefined;
  if (clip !== undefined && (!clip || ![clip.x, clip.y, clip.width, clip.height].every(Number.isInteger)
    || clip.x < 0 || clip.y < 0 || clip.width <= 0 || clip.height <= 0 || Math.max(clip.width, clip.height) > budget.screenshotRegionEdge
    || clip.x + clip.width > viewport.width || clip.y + clip.height > viewport.height)) {
    throw host.error('INVALID_ARGUMENT', 'clip must fit inside the viewport and within the maximum region size');
  }
  const area = clip ?? (fullPage
    ? { x: -viewport.scrollX, y: -viewport.scrollY, width: viewport.scrollWidth, height: viewport.scrollHeight }
    : { x: 0, y: 0, width: viewport.width, height: viewport.height });
  if (area.width * area.height > budget.screenshotInputPixels) throw host.error('INVALID_ARGUMENT', 'Screenshot exceeds the pixel limit. Capture a smaller region.');
  const marks = annotate ? screenshotMarks(await page.ariaSnapshotJSON({ mode: 'ai', boxes: true, signal: context.signal, timeout: 8_000 }), area) : undefined;
  const options = { type: 'jpeg', quality: 90, scale: 'css', timeout: 15_000, signal: context.signal } as const;
  const raw = ref !== undefined
    ? await (await snapshotTarget(tab, ref, host.error)).screenshot(options)
    : await page.screenshot({ ...options, fullPage: fullPage === true, clip });

  const { default: sharp } = await import('sharp');
  const edge = clip ? budget.screenshotRegionEdge : budget.screenshotEdge;
  const { data, info: { width, height } } = await sharp(raw, { limitInputPixels: budget.screenshotInputPixels })
    .resize({ width: edge, height: edge, fit: 'inside', withoutEnlargement: true }).jpeg({ quality: clip ? 90 : 80 }).toBuffer({ resolveWithObject: true });
  const key = JSON.stringify([ref, fullPage, clip?.x, clip?.y, clip?.width, clip?.height, width, height]);
  const baseline = tab.lastScreenshot;
  const changes = diff ? baseline?.key === key ? await compare(baseline.image, data, width, height) : { baseline: 'unavailable' } : undefined;
  const image = marks?.length ? await sharp(data).composite([{ input: overlay(marks, area, width, height) }]).jpeg({ quality: 90 }).toBuffer() : data;
  context.signal.throwIfAborted();
  tab.lastScreenshot = data.length <= budget.screenshotBaselineBytes ? { key, image: data } : undefined;
  const saved = metadata.remote ? undefined : await host.sessions?.saveImage?.(context.sessionId, { name: 'screenshot.jpg', mimeType: 'image/jpeg', data: image }).then(file => file.path, () => undefined);
  return {
    content: [
      { type: 'text', text: JSON.stringify({ untrusted: true, ...metadata, width, height, screenshot: saved, marks, diff: changes }) },
      { type: 'image', data: image.toString('base64'), mimeType: 'image/jpeg' },
    ],
  };
}
