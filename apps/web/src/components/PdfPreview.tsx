import { useEffect, useState } from 'react';
import { Trans, useLingui } from '@lingui/react/macro';
import { FILE_BUDGET } from '@contracts';
import { requestResponse } from '@/lib/api';
import { MOBILE_LAYOUT_QUERY, useMediaQuery } from '@/lib/use-media-query';
import { IconDownload, IconExternalLink, IconFile } from './icons';
import { Button } from './ui/button';
import { EmptyState, Spinner } from './ui/controls';

async function readPdf(url: string, signal: AbortSignal): Promise<Blob> {
  const limit = FILE_BUDGET.previewReadBytes;
  const response = await requestResponse(url, { signal });
  if (Number(response.headers.get('content-length')) > limit) {
    await response.body?.cancel();
    throw new Error('PDF exceeds preview size');
  }
  const reader = response.body?.getReader();
  if (!reader) throw new Error('PDF body unavailable');
  const chunks: BlobPart[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) throw new Error('PDF exceeds preview size');
      chunks.push(value);
    }
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  const pdf = new Blob(chunks, { type: 'application/pdf' });
  // A user-provided name or MIME type is insufficient for an unsandboxed frame.
  if (await pdf.slice(0, 5).text() !== '%PDF-') throw new Error('Invalid PDF header');
  return pdf;
}

export function PdfPreview({ url, title, size, onDownload }: {
  url: string; title: string; size?: number | undefined; onDownload: () => void;
}) {
  const { t } = useLingui();
  const mobile = useMediaQuery(`${MOBILE_LAYOUT_QUERY}, (pointer: coarse)`);
  const canEmbed = !mobile && navigator.pdfViewerEnabled === true;
  const tooLarge = size !== undefined && size > FILE_BUDGET.previewReadBytes;
  const [result, setResult] = useState<{ source: string; blobUrl: string | null }>();
  useEffect(() => {
    if (!canEmbed || tooLarge) return;
    const controller = new AbortController();
    let blobUrl: string | undefined;
    void readPdf(url, controller.signal).then(blob => {
      if (controller.signal.aborted) return;
      blobUrl = URL.createObjectURL(blob);
      setResult({ source: url, blobUrl });
    }).catch(() => {
      if (!controller.signal.aborted) setResult({ source: url, blobUrl: null });
    });
    return () => {
      controller.abort();
      if (blobUrl) URL.revokeObjectURL(blobUrl);
    };
  }, [url, tooLarge]);

  const blobUrl = tooLarge ? null : result?.source === url ? result.blobUrl : undefined;
  if (canEmbed && blobUrl) {
    return <iframe src={blobUrl} title={title} className="min-h-0 w-full flex-1 border-0 bg-bg" onError={() => setResult({ source: url, blobUrl: null })} />;
  }
  if (canEmbed && blobUrl === undefined) {
    return <div className="flex min-h-0 flex-1 items-center justify-center"><Spinner /></div>;
  }
  const actions = (
    <div className="flex flex-wrap justify-center gap-2">
      <Button asChild variant="secondary">
        <a href={blobUrl ?? url} target="_blank" rel="noopener noreferrer"><IconExternalLink /><Trans>在新标签页打开</Trans></a>
      </Button>
      <Button onClick={onDownload}><IconDownload /><Trans>下载</Trans></Button>
    </div>
  );
  return canEmbed
    ? <EmptyState icon={<IconFile />} title={t`无法预览此文件`}>{actions}</EmptyState>
    : <div className="flex min-h-0 flex-1 items-center justify-center">{actions}</div>;
}
