import { execFile } from 'node:child_process';
import { once } from 'node:events';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { downloadMediaMessage } from '@whiskeysockets/baileys';
import sharp from 'sharp';
import {
  isViewOnceOrEphemeral,
  normalizeJid,
  truncateUtf8,
  unwrapSafeMessageContent,
} from './normalize.js';

const execFileAsync = promisify(execFile);

sharp.concurrency(1);
sharp.cache({ files: 0, memory: 20, items: 20 });

export const MEDIA_LIMITS = {
  IMAGE_MAX_BYTES: 5 * 1024 * 1024,
  STICKER_MAX_BYTES: 512 * 1024,
  IMAGE_MAX_PIXELS: 8_000_000,
  IMAGE_MAX_DIMENSION: 768,
  IMAGE_MAX_OUTPUT_BYTES: 160 * 1024,
  AUDIO_MAX_BYTES: 2 * 1024 * 1024,
  AUDIO_MAX_SECONDS: 30,
  AUDIO_MAX_OUTPUT_BYTES: 128 * 1024,
  PDF_MAX_BYTES: 5 * 1024 * 1024,
  PDF_MAX_PAGES: 20,
  TEXT_MAX_BYTES: 256 * 1024,
  TEXT_MAX_EXTRACT_BYTES: 8 * 1024,
  DOWNLOAD_TIMEOUT_MS: 12_000,
  SUBPROCESS_TIMEOUT_MS: 8_000,
};

const SUPPORTED_IMAGE_MIMES = new Set([
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
]);

const SUPPORTED_AUDIO_MIMES = new Set([
  'audio/ogg',
  'audio/opus',
  'audio/mpeg',
  'audio/mp3',
  'audio/mp4',
  'audio/m4a',
  'audio/x-m4a',
  'audio/aac',
  'audio/wav',
  'audio/x-wav',
  'audio/wave',
]);

const SUPPORTED_TEXT_MIMES = new Set([
  'application/json',
  'application/ld+json',
  'application/xml',
  'application/javascript',
  'application/x-javascript',
  'application/typescript',
  'application/x-typescript',
  'application/yaml',
  'application/x-yaml',
  'application/csv',
  'application/sql',
  'application/x-sh',
  'application/toml',
]);

const SUPPORTED_TEXT_EXTENSIONS = new Set([
  '.txt',
  '.md',
  '.markdown',
  '.csv',
  '.tsv',
  '.json',
  '.jsonl',
  '.yaml',
  '.yml',
  '.xml',
  '.html',
  '.htm',
  '.css',
  '.js',
  '.mjs',
  '.cjs',
  '.ts',
  '.tsx',
  '.jsx',
  '.py',
  '.rb',
  '.go',
  '.rs',
  '.java',
  '.c',
  '.h',
  '.cpp',
  '.hpp',
  '.cs',
  '.php',
  '.sh',
  '.bash',
  '.zsh',
  '.sql',
  '.log',
  '.ini',
  '.toml',
  '.conf',
  '.diff',
  '.patch',
]);

export class MediaError extends Error {
  constructor(code, message, options) {
    super(message, options);
    this.name = 'MediaError';
    this.code = code;
  }
}

export function normalizeMime(mimetype) {
  if (typeof mimetype !== 'string') return '';
  return mimetype.split(';')[0].trim().toLowerCase();
}

function getContextInfoFromContent(content) {
  if (!content || typeof content !== 'object') return null;
  return (
    content.extendedTextMessage?.contextInfo ??
    content.imageMessage?.contextInfo ??
    content.videoMessage?.contextInfo ??
    content.audioMessage?.contextInfo ??
    content.documentMessage?.contextInfo ??
    content.stickerMessage?.contextInfo ??
    null
  );
}

function isSelfParticipant(participant, selfJids) {
  if (!participant || !selfJids || selfJids.size === 0) return false;
  const normalized = normalizeJid(participant);
  return Boolean(normalized && selfJids.has(normalized));
}

function classifyMediaContent(content) {
  if (!content || typeof content !== 'object') return null;

  if (content.imageMessage) {
    const img = content.imageMessage;
    const mimetype = normalizeMime(img.mimetype) || 'image/jpeg';
    const supported = SUPPORTED_IMAGE_MIMES.has(mimetype);
    return {
      category: supported ? 'image' : 'unsupported',
      reason: supported ? null : `Unsupported image type: ${mimetype}`,
      maxBytes: MEDIA_LIMITS.IMAGE_MAX_BYTES,
      meta: {
        kind: 'image',
        mimetype,
        fileName: null,
        fileLength: Number(img.fileLength ?? 0) || null,
        seconds: null,
        isAnimated: false,
        width: img.width ?? null,
        height: img.height ?? null,
      },
    };
  }

  if (content.stickerMessage) {
    const sticker = content.stickerMessage;
    const mimetype = normalizeMime(sticker.mimetype) || 'image/webp';
    const isAnimated = Boolean(sticker.isAnimated);
    const supported = !isAnimated && (mimetype === 'image/webp' || mimetype === '');
    return {
      category: supported ? 'sticker' : 'unsupported',
      reason: isAnimated
        ? 'Animated stickers are not supported'
        : supported
          ? null
          : `Unsupported sticker type: ${mimetype}`,
      maxBytes: MEDIA_LIMITS.STICKER_MAX_BYTES,
      meta: {
        kind: 'sticker',
        mimetype,
        fileName: null,
        fileLength: Number(sticker.fileLength ?? 0) || null,
        seconds: null,
        isAnimated,
        width: sticker.width ?? null,
        height: sticker.height ?? null,
      },
    };
  }

  if (content.audioMessage) {
    const audio = content.audioMessage;
    const mimetype = normalizeMime(audio.mimetype) || 'audio/ogg';
    const supported = SUPPORTED_AUDIO_MIMES.has(mimetype);
    return {
      category: supported ? 'audio' : 'unsupported',
      reason: supported ? null : `Unsupported audio type: ${mimetype}`,
      maxBytes: MEDIA_LIMITS.AUDIO_MAX_BYTES,
      meta: {
        kind: 'audio',
        mimetype,
        fileName: null,
        fileLength: Number(audio.fileLength ?? 0) || null,
        seconds: Number(audio.seconds ?? 0) || null,
        isAnimated: false,
        width: null,
        height: null,
      },
    };
  }

  if (content.documentMessage) {
    const doc = content.documentMessage;
    const fileName = typeof doc.fileName === 'string' ? doc.fileName : null;
    const ext = fileName ? path.extname(fileName).toLowerCase() : '';
    const mimetype = normalizeMime(doc.mimetype);
    const fileLength = Number(doc.fileLength ?? 0) || null;

    if (
      mimetype === 'application/pdf' ||
      (ext === '.pdf' && (!mimetype || mimetype === 'application/octet-stream'))
    ) {
      return {
        category: 'pdf',
        reason: null,
        maxBytes: MEDIA_LIMITS.PDF_MAX_BYTES,
        meta: {
          kind: 'pdf',
          mimetype: 'application/pdf',
          fileName,
          fileLength,
          seconds: null,
          isAnimated: false,
          width: null,
          height: null,
        },
      };
    }

    if (
      mimetype.startsWith('text/') ||
      SUPPORTED_TEXT_MIMES.has(mimetype) ||
      (SUPPORTED_TEXT_EXTENSIONS.has(ext) && (!mimetype || mimetype === 'application/octet-stream'))
    ) {
      return {
        category: 'text',
        reason: null,
        maxBytes: MEDIA_LIMITS.TEXT_MAX_BYTES,
        meta: {
          kind: 'text',
          mimetype: mimetype || 'text/plain',
          fileName,
          fileLength,
          seconds: null,
          isAnimated: false,
          width: null,
          height: null,
        },
      };
    }

    if (SUPPORTED_AUDIO_MIMES.has(mimetype)) {
      return {
        category: 'audio',
        reason: null,
        maxBytes: MEDIA_LIMITS.AUDIO_MAX_BYTES,
        meta: {
          kind: 'audio',
          mimetype,
          fileName,
          fileLength,
          seconds: null,
          isAnimated: false,
          width: null,
          height: null,
        },
      };
    }

    if (SUPPORTED_IMAGE_MIMES.has(mimetype)) {
      return {
        category: 'image',
        reason: null,
        maxBytes: MEDIA_LIMITS.IMAGE_MAX_BYTES,
        meta: {
          kind: 'image',
          mimetype,
          fileName,
          fileLength,
          seconds: null,
          isAnimated: false,
          width: null,
          height: null,
        },
      };
    }

    return {
      category: 'unsupported',
      reason: `Unsupported document type: ${mimetype || ext || 'unknown'}`,
      maxBytes: 0,
      meta: {
        kind: 'document',
        mimetype: mimetype || null,
        fileName,
        fileLength,
        seconds: null,
        isAnimated: false,
        width: null,
        height: null,
      },
    };
  }

  if (content.videoMessage) {
    const video = content.videoMessage;
    return {
      category: 'unsupported',
      reason: 'Video attachments are not supported',
      maxBytes: 0,
      meta: {
        kind: 'video',
        mimetype: normalizeMime(video.mimetype) || null,
        fileName: null,
        fileLength: Number(video.fileLength ?? 0) || null,
        seconds: Number(video.seconds ?? 0) || null,
        isAnimated: false,
        width: null,
        height: null,
      },
    };
  }

  return null;
}

/**
 * Inspects a triggering message (and same-chat quoted message if present) without downloading media.
 */
export function inspectMediaTarget({
  rawMsg,
  canonicalChatJid,
  chatAliases = [],
  selfJids = new Set(),
}) {
  if (!rawMsg?.message || isViewOnceOrEphemeral(rawMsg.message)) {
    return null;
  }

  const content = unwrapSafeMessageContent(rawMsg.message);
  const direct = classifyMediaContent(content);
  if (direct) {
    return {
      source: 'message',
      quotedMessageId: null,
      targetMsg: rawMsg,
      ...direct,
      attachmentMeta: {
        source: 'message',
        quotedMessageId: null,
        ...direct.meta,
      },
    };
  }

  const contextInfo = getContextInfoFromContent(content);
  if (!contextInfo?.stanzaId || !contextInfo?.quotedMessage) {
    return null;
  }

  // Only permit same-chat quoted media
  if (contextInfo.remoteJid) {
    const quotedRemote = normalizeJid(contextInfo.remoteJid);
    const sameChat =
      quotedRemote &&
      (quotedRemote === canonicalChatJid || chatAliases.includes(quotedRemote));
    if (!sameChat) {
      return null;
    }
  }

  if (isViewOnceOrEphemeral(contextInfo.quotedMessage)) {
    return null;
  }

  const quotedContent = unwrapSafeMessageContent(contextInfo.quotedMessage);
  const quotedClassified = classifyMediaContent(quotedContent);
  if (!quotedClassified) {
    return null;
  }

  const targetMsg = {
    key: {
      remoteJid: rawMsg.key?.remoteJid,
      id: contextInfo.stanzaId,
      participant: contextInfo.participant ?? undefined,
      fromMe: isSelfParticipant(contextInfo.participant, selfJids),
    },
    message: contextInfo.quotedMessage,
  };

  return {
    source: 'quoted',
    quotedMessageId: contextInfo.stanzaId,
    targetMsg,
    ...quotedClassified,
    attachmentMeta: {
      source: 'quoted',
      quotedMessageId: contextInfo.stanzaId,
      ...quotedClassified.meta,
    },
  };
}

function validatePreDownload(target) {
  if (!target) {
    throw new MediaError('NO_MEDIA', 'No media attachment found');
  }
  if (target.category === 'unsupported') {
    throw new MediaError('UNSUPPORTED_MEDIA', target.reason ?? 'Unsupported media type');
  }
  const { meta, maxBytes } = target;
  if (meta.fileLength && maxBytes && meta.fileLength > maxBytes) {
    throw new MediaError(
      'TOO_LARGE',
      `Media size (${meta.fileLength} bytes) exceeds ${maxBytes}-byte limit`,
    );
  }
  if ((target.category === 'image' || target.category === 'sticker') && meta.width && meta.height) {
    if (meta.width * meta.height > MEDIA_LIMITS.IMAGE_MAX_PIXELS) {
      throw new MediaError('IMAGE_TOO_LARGE_PIXELS', 'Image exceeds 8 megapixel limit');
    }
  }
  if (target.category === 'audio' && meta.seconds && meta.seconds > MEDIA_LIMITS.AUDIO_MAX_SECONDS) {
    throw new MediaError('AUDIO_TOO_LONG', `Audio exceeds ${MEDIA_LIMITS.AUDIO_MAX_SECONDS}s limit`);
  }
}

function getHttpStatus(err) {
  return err?.output?.statusCode ?? err?.status ?? err?.statusCode ?? null;
}

async function streamMediaToFile({
  targetMsg,
  destPath,
  maxBytes,
  timeoutMs,
  sock,
  logger,
  downloadMediaFn,
}) {
  const downloader =
    downloadMediaFn ??
    (typeof sock?.downloadMediaMessage === 'function'
      ? sock.downloadMediaMessage.bind(sock)
      : downloadMediaMessage);

  let refreshCount = 0;
  let currentMsg = targetMsg;

  const refreshMedia = async (msg) => {
    if (refreshCount >= 1) {
      throw new MediaError('MEDIA_EXPIRED', 'Media download link expired after refresh');
    }
    refreshCount += 1;
    if (typeof sock?.updateMediaMessage !== 'function') {
      throw new MediaError('MEDIA_EXPIRED', 'Media link expired and refresh is unavailable');
    }
    currentMsg = await sock.updateMediaMessage(msg);
    return currentMsg;
  };

  for (let attempt = 0; attempt < 2; attempt++) {
    const controller = new AbortController();
    let writeStream = null;
    let stream = null;
    const onAbort = () => {
      const reason =
        controller.signal.reason instanceof Error
          ? controller.signal.reason
          : new MediaError('DOWNLOAD_TIMEOUT', `Media download timed out after ${timeoutMs}ms`);
      stream?.destroy?.(reason);
      writeStream?.destroy?.();
    };
    controller.signal.addEventListener('abort', onAbort, { once: true });

    const timer = setTimeout(() => {
      controller.abort(new MediaError('DOWNLOAD_TIMEOUT', `Media download timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    try {
      stream = await downloader(
        currentMsg,
        'stream',
        { options: { signal: controller.signal } },
        {
          reuploadRequest: refreshMedia,
          logger,
        },
      );
      if (controller.signal.aborted) {
        throw controller.signal.reason ?? new MediaError('DOWNLOAD_TIMEOUT', 'Media download timed out');
      }

      writeStream = fsSync.createWriteStream(destPath, { mode: 0o600 });
      let writeErr = null;
      writeStream.on('error', (err) => {
        writeErr = err;
      });
      let totalBytes = 0;

      for await (const chunk of stream) {
        if (writeErr) throw writeErr;
        if (controller.signal.aborted) {
          throw controller.signal.reason ?? new MediaError('DOWNLOAD_TIMEOUT', 'Media download aborted');
        }
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        totalBytes += buf.length;
        if (totalBytes > maxBytes) {
          throw new MediaError(
            'TOO_LARGE',
            `Downloaded media exceeds ${maxBytes}-byte limit`,
          );
        }
        if (!writeStream.write(buf)) {
          await once(writeStream, 'drain');
        }
      }

      if (writeErr) throw writeErr;
      await new Promise((resolve, reject) => {
        writeStream.once('error', reject);
        writeStream.end(resolve);
      });
      return totalBytes;
    } catch (err) {
      stream?.destroy?.();
      writeStream?.destroy?.();
      await fs.rm(destPath, { force: true }).catch(() => {});

      const status = getHttpStatus(err);
      if ((status === 404 || status === 410) && refreshCount === 0 && attempt === 0) {
        await refreshMedia(currentMsg);
        continue;
      }
      if (status === 404 || status === 410) {
        throw new MediaError('MEDIA_EXPIRED', 'Media download link expired after refresh', {
          cause: err,
        });
      }
      if (err instanceof MediaError) throw err;
      if (controller.signal.aborted) {
        throw controller.signal.reason instanceof Error
          ? controller.signal.reason
          : new MediaError('DOWNLOAD_TIMEOUT', 'Media download timed out');
      }
      throw new MediaError('DOWNLOAD_FAILED', err?.message ?? 'Failed to download media', {
        cause: err,
      });
    } finally {
      clearTimeout(timer);
      controller.signal.removeEventListener('abort', onAbort);
    }
  }

  throw new MediaError('MEDIA_EXPIRED', 'Media download link expired');
}

async function processImageFile(inputPath) {
  let meta;
  try {
    meta = await sharp(inputPath, { limitInputPixels: MEDIA_LIMITS.IMAGE_MAX_PIXELS }).metadata();
  } catch (err) {
    const msg = String(err?.message ?? '');
    if (msg.toLowerCase().includes('pixel limit')) {
      throw new MediaError('IMAGE_TOO_LARGE_PIXELS', 'Image exceeds 8 megapixel limit');
    }
    throw new MediaError('INVALID_IMAGE', `Invalid or unreadable image: ${msg}`);
  }

  if (!meta.format || !['jpeg', 'png', 'webp'].includes(meta.format)) {
    throw new MediaError('UNSUPPORTED_MEDIA', `Unsupported image format: ${meta.format ?? 'unknown'}`);
  }
  if (meta.pages && meta.pages > 1) {
    throw new MediaError('UNSUPPORTED_MEDIA', 'Animated images/stickers are not supported');
  }
  if (!meta.width || !meta.height || meta.width * meta.height > MEDIA_LIMITS.IMAGE_MAX_PIXELS) {
    throw new MediaError('IMAGE_TOO_LARGE_PIXELS', 'Image exceeds 8 megapixel limit');
  }

  const attempts = [
    { maxDim: MEDIA_LIMITS.IMAGE_MAX_DIMENSION, quality: 82 },
    { maxDim: MEDIA_LIMITS.IMAGE_MAX_DIMENSION, quality: 70 },
    { maxDim: MEDIA_LIMITS.IMAGE_MAX_DIMENSION, quality: 58 },
    { maxDim: MEDIA_LIMITS.IMAGE_MAX_DIMENSION, quality: 45 },
    { maxDim: MEDIA_LIMITS.IMAGE_MAX_DIMENSION, quality: 35 },
    { maxDim: 512, quality: 50 },
    { maxDim: 384, quality: 40 },
  ];

  for (const { maxDim, quality } of attempts) {
    const { data, info } = await sharp(inputPath, {
      limitInputPixels: MEDIA_LIMITS.IMAGE_MAX_PIXELS,
    })
      .rotate()
      .flatten({ background: '#ffffff' })
      .resize({
        width: maxDim,
        height: maxDim,
        fit: 'inside',
        withoutEnlargement: true,
      })
      .jpeg({ quality })
      .toBuffer({ resolveWithObject: true });

    if (data.length <= MEDIA_LIMITS.IMAGE_MAX_OUTPUT_BYTES) {
      return {
        kind: 'image',
        mimetype: 'image/jpeg',
        width: info.width,
        height: info.height,
        byteLength: data.length,
        dataUrl: `data:image/jpeg;base64,${data.toString('base64')}`,
      };
    }
  }

  throw new MediaError('IMAGE_COMPRESS_FAILED', 'Could not compress image under 160 KiB');
}

async function processAudioFile(inputPath, tmpDir, execFileFn, timeoutMs) {
  let probeOut;
  try {
    const { stdout } = await execFileFn(
      'ffprobe',
      ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', inputPath],
      { timeout: timeoutMs, maxBuffer: 256 * 1024 },
    );
    probeOut = JSON.parse(stdout || '{}');
  } catch (err) {
    throw new MediaError('AUDIO_PROBE_FAILED', `Failed to inspect audio stream: ${err?.message ?? err}`);
  }

  const audioStream = Array.isArray(probeOut?.streams)
    ? probeOut.streams.find((s) => s.codec_type === 'audio')
    : null;
  if (!audioStream) {
    throw new MediaError('INVALID_AUDIO', 'No audio stream found in attachment');
  }

  const rawDuration = probeOut?.format?.duration ?? audioStream.duration;
  const durationSec = Number(rawDuration);
  if (!Number.isFinite(durationSec) || durationSec <= 0) {
    throw new MediaError('INVALID_AUDIO', 'Could not determine audio duration');
  }
  if (durationSec > MEDIA_LIMITS.AUDIO_MAX_SECONDS) {
    throw new MediaError(
      'AUDIO_TOO_LONG',
      `Audio duration (${durationSec.toFixed(1)}s) exceeds ${MEDIA_LIMITS.AUDIO_MAX_SECONDS}s limit`,
    );
  }

  const outPath = path.join(tmpDir, 'audio.mp3');
  for (const bitrate of ['32k', '24k']) {
    try {
      await execFileFn(
        'ffmpeg',
        [
          '-y',
          '-i',
          inputPath,
          '-vn',
          '-sn',
          '-dn',
          '-map_metadata',
          '-1',
          '-ac',
          '1',
          '-ar',
          '16000',
          '-b:a',
          bitrate,
          '-f',
          'mp3',
          outPath,
        ],
        { timeout: timeoutMs, maxBuffer: 256 * 1024 },
      );
    } catch (err) {
      throw new MediaError('AUDIO_TRANSCODE_FAILED', `Failed to transcode audio: ${err?.message ?? err}`);
    }

    const outBuf = await fs.readFile(outPath);
    if (outBuf.length > 0 && outBuf.length <= MEDIA_LIMITS.AUDIO_MAX_OUTPUT_BYTES) {
      return {
        kind: 'audio',
        mimetype: 'audio/mpeg',
        durationSec: Number(durationSec.toFixed(2)),
        byteLength: outBuf.length,
        base64: outBuf.toString('base64'),
      };
    }
  }

  throw new MediaError('AUDIO_TOO_LARGE_OUTPUT', 'Transcoded audio exceeds 128 KiB limit');
}

async function processPdfFile(inputPath, fileName, execFileFn, timeoutMs) {
  let infoOut = '';
  try {
    const { stdout } = await execFileFn('pdfinfo', [inputPath], {
      timeout: timeoutMs,
      maxBuffer: 256 * 1024,
    });
    infoOut = stdout || '';
  } catch (err) {
    const combined = `${err?.stderr ?? ''} ${err?.message ?? ''}`.toLowerCase();
    if (combined.includes('password') || combined.includes('encrypted')) {
      throw new MediaError('PDF_ENCRYPTED', 'PDF is encrypted or password-protected');
    }
    throw new MediaError('INVALID_PDF', 'Failed to read PDF metadata');
  }

  const encryptedMatch = infoOut.match(/^Encrypted:\s*(.+)$/im);
  const encryptedVal = encryptedMatch?.[1]?.trim().toLowerCase() ?? '';
  if (encryptedVal.startsWith('yes') && encryptedVal.includes('copy:no')) {
    throw new MediaError('PDF_ENCRYPTED', 'PDF is encrypted or disallows text extraction');
  }

  const pagesMatch = infoOut.match(/^Pages:\s*(\d+)/im);
  const pages = pagesMatch ? Number(pagesMatch[1]) : NaN;
  if (!Number.isFinite(pages) || pages <= 0) {
    throw new MediaError('INVALID_PDF', 'Could not determine PDF page count');
  }
  if (pages > MEDIA_LIMITS.PDF_MAX_PAGES) {
    throw new MediaError(
      'PDF_TOO_MANY_PAGES',
      `PDF has ${pages} pages, exceeding ${MEDIA_LIMITS.PDF_MAX_PAGES}-page limit`,
    );
  }

  let rawText = '';
  try {
    const { stdout } = await execFileFn('pdftotext', ['-layout', inputPath, '-'], {
      timeout: timeoutMs,
      maxBuffer: 4 * 1024 * 1024,
    });
    rawText = stdout || '';
  } catch (err) {
    const combined = `${err?.stderr ?? ''} ${err?.message ?? ''}`.toLowerCase();
    if (
      combined.includes('password') ||
      combined.includes('encrypted') ||
      combined.includes('permission') ||
      err?.code === 3
    ) {
      throw new MediaError('PDF_ENCRYPTED', 'PDF is encrypted or password-protected');
    }
    throw new MediaError('PDF_EXTRACT_FAILED', 'Failed to extract text from PDF');
  }

  const cleaned = rawText.replace(/\r\n/g, '\n').trim();
  if (cleaned.replace(/[\s\f]+/g, '').length === 0) {
    throw new MediaError('PDF_EMPTY', 'PDF contains no extractable text (possibly scanned or image-only)');
  }

  const originalBytes = Buffer.byteLength(cleaned, 'utf8');
  const extractedText = truncateUtf8(cleaned, MEDIA_LIMITS.TEXT_MAX_EXTRACT_BYTES);

  return {
    kind: 'pdf',
    mimetype: 'application/pdf',
    fileName,
    pages,
    byteLength: Buffer.byteLength(extractedText, 'utf8'),
    truncated: originalBytes > MEDIA_LIMITS.TEXT_MAX_EXTRACT_BYTES,
    text: extractedText,
  };
}

function isLikelyBinary(buf) {
  if (buf.includes(0)) return true;
  let controlCount = 0;
  const sampleLen = Math.min(buf.length, 8192);
  for (let i = 0; i < sampleLen; i++) {
    const b = buf[i];
    if (b < 0x20 && b !== 0x09 && b !== 0x0a && b !== 0x0d && b !== 0x0c) {
      controlCount += 1;
    }
  }
  return sampleLen > 0 && controlCount / sampleLen > 0.02;
}

async function processTextFile(inputPath, mimetype, fileName) {
  const buf = await fs.readFile(inputPath);
  if (buf.length === 0) {
    throw new MediaError('TEXT_EMPTY', 'Text attachment is empty');
  }
  if (buf.length > MEDIA_LIMITS.TEXT_MAX_BYTES) {
    throw new MediaError(
      'TOO_LARGE',
      `Text attachment exceeds ${MEDIA_LIMITS.TEXT_MAX_BYTES}-byte limit`,
    );
  }
  if (isLikelyBinary(buf)) {
    throw new MediaError('BINARY_FILE', 'Attachment appears to be binary rather than text');
  }

  let decoded;
  try {
    decoded = new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {
    throw new MediaError('INVALID_UTF8', 'Attachment is not valid UTF-8 text');
  }

  const originalBytes = Buffer.byteLength(decoded, 'utf8');
  const text = truncateUtf8(decoded, MEDIA_LIMITS.TEXT_MAX_EXTRACT_BYTES);

  return {
    kind: 'text',
    mimetype: mimetype || 'text/plain',
    fileName,
    byteLength: Buffer.byteLength(text, 'utf8'),
    truncated: originalBytes > MEDIA_LIMITS.TEXT_MAX_EXTRACT_BYTES,
    text,
  };
}

/**
 * Downloads and preprocesses a validated media target inside a private per-job temp directory.
 */
export async function extractMediaAttachment({
  target,
  sock,
  logger,
  timeoutMs = MEDIA_LIMITS.DOWNLOAD_TIMEOUT_MS,
  execTimeoutMs = MEDIA_LIMITS.SUBPROCESS_TIMEOUT_MS,
  downloadMediaFn,
  execFileFn = execFileAsync,
  tmpBaseDir,
}) {
  validatePreDownload(target);

  const tmpDir = await fs.mkdtemp(path.join(tmpBaseDir ?? os.tmpdir(), 'wa-media-'));
  const inputPath = path.join(tmpDir, 'input.bin');

  try {
    await streamMediaToFile({
      targetMsg: target.targetMsg,
      destPath: inputPath,
      maxBytes: target.maxBytes,
      timeoutMs,
      sock,
      logger,
      downloadMediaFn,
    });

    switch (target.category) {
      case 'image':
      case 'sticker':
        return await processImageFile(inputPath);
      case 'audio':
        return await processAudioFile(inputPath, tmpDir, execFileFn, execTimeoutMs);
      case 'pdf':
        return await processPdfFile(
          inputPath,
          target.meta?.fileName ?? null,
          execFileFn,
          execTimeoutMs,
        );
      case 'text':
        return await processTextFile(
          inputPath,
          target.meta?.mimetype ?? 'text/plain',
          target.meta?.fileName ?? null,
        );
      default:
        throw new MediaError('UNSUPPORTED_MEDIA', 'Unsupported media category');
    }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}
