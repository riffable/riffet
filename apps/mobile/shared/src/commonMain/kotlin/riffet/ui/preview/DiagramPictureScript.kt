package riffet.ui.preview

import riffet.contracts.FILE_BUDGET_PREVIEW_TEXT_BYTES
import riffet.contracts.IMAGE_CACHE_PHONE_DECODED_BYTES
import riffet.contracts.IMAGE_DISPLAY_EDGE_PX_PHONE

/**
 * Only the local parent receives the single-use return port. The untrusted frame keeps its opaque
 * origin and reports the existing diagram-runtime result. SVG is an image, never parent markup.
 * Keep tall, animated and interactive documents live.
 */
internal const val diagramPictureScript = """<script>
(() => {
  let channel, result, binary, started = false;
  const picture = async () => {
    if (!channel || !result || started) return;
    started = true;
    try {
      const {status, svg, width, height} = result;
      if (status !== 'ready' || typeof svg !== 'string' || svg.length > $FILE_BUDGET_PREVIEW_TEXT_BYTES ||
          !Number.isFinite(width) || !Number.isFinite(height) || !(width > 0 && height > 0) ||
          width > innerWidth || height > innerHeight ||
          /<(?:a|animate\w*|set|foreignObject)\b|class="[^"]*edge-animation-/i.test(svg)) throw Error();
      const image = new Image();
      image.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
      await image.decode();
      const scale = Math.min(devicePixelRatio, $IMAGE_DISPLAY_EDGE_PX_PHONE / Math.max(width, height));
      const canvas = document.createElement('canvas');
      canvas.width = Math.ceil(width * scale);
      canvas.height = Math.ceil(height * scale);
      if (!canvas.width || !canvas.height || canvas.width * canvas.height * 4 > $IMAGE_CACHE_PHONE_DECODED_BYTES / 8) throw Error();
      canvas.getContext('2d', {willReadFrequently:true}).drawImage(image, 0, 0, canvas.width, canvas.height);
      const blob = await new Promise(resolve => canvas.toBlob(resolve));
      if (!blob || blob.size > $IMAGE_CACHE_PHONE_DECODED_BYTES / 8) throw Error();
      if (binary) {
        const bytes = await blob.arrayBuffer();
        channel.postMessage(bytes, [bytes]);
      } else {
        const text = await new Promise((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(reader.result);
          reader.onerror = reject;
          reader.readAsDataURL(blob);
        });
        channel.postMessage(text);
      }
    } catch { channel.postMessage('live'); }
    finally { channel.close(); result = null; }
  };
  addEventListener('message', e => {
    if (started || !e.isTrusted) return;
    const frame = document.querySelector('iframe');
    if (frame && e.source === frame.contentWindow && e.origin === 'null') {
      if (e.data?.type === 'riffet-mermaid' && !result) result = e.data;
    } else if (!channel && e.source !== frame?.contentWindow && (e.data === 'png' || e.data === 'data-url') && e.ports.length === 1) {
      binary = e.data === 'png';
      channel = e.ports[0];
    }
    picture();
  });
})();
</script>"""
