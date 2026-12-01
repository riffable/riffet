import type { FastifyInstance, FastifyReply } from 'fastify';
import { IMAGE_OCR_BUDGET, type ImageOcrDraftInput } from '@riffet/contracts';
import { AppError } from '../errors.js';
import { imageOcrCapabilities, isOcrRasterMime, recognizeImage } from '../previews/image-ocr.js';

type OcrImage = { mimeType: string; data: Buffer };
const encodedLimit = 4 * Math.ceil(IMAGE_OCR_BUDGET.inputBytes / 3);
const draftBodyLimit = encodedLimit + 1024; // JSON braces and MIME type
const maxAdmitted = IMAGE_OCR_BUDGET.concurrent + IMAGE_OCR_BUDGET.waiting;
let admitted = 0;

export async function recognizeOcrReply(reply: FastifyReply, image: () => OcrImage | Promise<OcrImage>) {
  if (admitted >= maxAdmitted) throw new AppError('OCR_BUSY', 'Text recognition is busy', 503);
  admitted += 1;
  const controller = new AbortController();
  const abort = () => controller.abort();
  reply.raw.once('close', abort);
  if (reply.raw.destroyed) abort();
  try {
    controller.signal.throwIfAborted();
    const { data, mimeType } = await image();
    return await recognizeImage(data, mimeType.toLowerCase(), controller.signal);
  } catch (error) {
    if (!controller.signal.aborted) throw error;
    reply.hijack(); // The client disconnected before the response.
  } finally {
    reply.raw.off('close', abort);
    admitted -= 1;
  }
}

function readDraft(input: ImageOcrDraftInput | undefined): OcrImage {
  const mimeType = typeof input?.mimeType === 'string' ? input.mimeType : '';
  if (!mimeType) throw new AppError('INVALID_INPUT', 'An image MIME type is required');
  if (!isOcrRasterMime(mimeType)) throw new AppError('OCR_UNSUPPORTED_IMAGE', 'Image format cannot be recognized', 415);
  const encoded = input?.dataBase64;
  const invalid = () => new AppError('INVALID_INPUT', 'Image data must be valid base64');
  const tooLarge = () => new AppError('OCR_IMAGE_TOO_LARGE', 'Image exceeds the text recognition size limit', 413);
  if (typeof encoded !== 'string' || !encoded) throw invalid();
  if (encoded.length > encodedLimit) throw tooLarge();
  if (encoded.length % 4 || /[^A-Za-z0-9+/=]/.test(encoded)) throw invalid();
  const data = Buffer.from(encoded, 'base64');
  if (data.length > IMAGE_OCR_BUDGET.inputBytes) throw tooLarge();
  // Buffer.from is permissive about padding. Check that the decoded bytes round-trip.
  if (data.toString('base64') !== encoded) throw invalid();
  return { mimeType, data };
}

export function registerOcrRoutes(app: FastifyInstance): void {
  app.get('/api/ocr/capabilities', () => imageOcrCapabilities());
  app.post<{ Body: ImageOcrDraftInput }>('/api/ocr/image', { bodyLimit: draftBodyLimit }, (request, reply) =>
    recognizeOcrReply(reply, () => readDraft(request.body)));
}
