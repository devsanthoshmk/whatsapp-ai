import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import sharp from 'sharp';
import {
  extractMediaAttachment,
  inspectMediaTarget,
  MEDIA_LIMITS,
  MediaError,
} from '../src/media.js';

function streamFromChunks(chunks) {
  return Readable.from(chunks);
}

test('inspectMediaTarget rejects cross-chat and view-once/ephemeral quoted media', () => {
  const crossChat = inspectMediaTarget({
    rawMsg: {
      key: { remoteJid: '12345@g.us', id: 'M1', fromMe: true },
      message: {
        extendedTextMessage: {
          text: '!ai explain',
          contextInfo: {
            stanzaId: 'Q1',
            remoteJid: '99999@g.us',
            quotedMessage: { imageMessage: { mimetype: 'image/jpeg', url: 'https://mmg.whatsapp.net/x' } },
          },
        },
      },
    },
    canonicalChatJid: '12345@g.us',
    chatAliases: ['12345@g.us'],
  });
  assert.equal(crossChat, null);

  const viewOnceQuoted = inspectMediaTarget({
    rawMsg: {
      key: { remoteJid: '9199999@s.whatsapp.net', id: 'M2', fromMe: true },
      message: {
        extendedTextMessage: {
          text: '!ai explain',
          contextInfo: {
            stanzaId: 'Q2',
            quotedMessage: {
              viewOnceMessageV2: {
                message: {
                  imageMessage: { mimetype: 'image/jpeg', url: 'https://mmg.whatsapp.net/x' },
                },
              },
            },
          },
        },
      },
    },
    canonicalChatJid: '9199999@s.whatsapp.net',
    chatAliases: ['9199999@s.whatsapp.net'],
  });
  assert.equal(viewOnceQuoted, null);
});

test('extractMediaAttachment processes transparent PNG via sharp into white-flattened JPEG <= 768px and <= 160 KiB data URL', async () => {
  // Synthetic 1200x900 PNG with transparent background and EXIF/ICC-like input
  const inputPng = await sharp({
    create: {
      width: 1200,
      height: 900,
      channels: 4,
      background: { r: 20, g: 120, b: 240, alpha: 0 },
    },
  })
    .png()
    .toBuffer();

  const target = inspectMediaTarget({
    rawMsg: {
      key: { remoteJid: '9199999@s.whatsapp.net', id: 'IMG1', fromMe: true },
      message: {
        imageMessage: {
          caption: '!ai describe this',
          mimetype: 'image/png',
          fileLength: inputPng.length,
          width: 1200,
          height: 900,
          url: 'https://mmg.whatsapp.net/img1',
          mediaKey: Buffer.alloc(32, 1),
        },
      },
    },
    canonicalChatJid: '9199999@s.whatsapp.net',
  });

  assert.ok(target);
  assert.equal(target.category, 'image');

  const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), 'media-test-base-'));
  try {
    const out = await extractMediaAttachment({
      target,
      tmpBaseDir: tmpBase,
      downloadMediaFn: async () => streamFromChunks([inputPng]),
    });

    assert.equal(out.kind, 'image');
    assert.equal(out.mimetype, 'image/jpeg');
    assert.ok(out.dataUrl.startsWith('data:image/jpeg;base64,'));
    assert.ok(out.width <= 768 && out.height <= 768);
    assert.equal(out.width, 768);
    assert.equal(out.height, 576);

    const outBuf = Buffer.from(out.dataUrl.replace('data:image/jpeg;base64,', ''), 'base64');
    assert.ok(outBuf.length <= MEDIA_LIMITS.IMAGE_MAX_OUTPUT_BYTES);

    const outMeta = await sharp(outBuf).metadata();
    assert.equal(outMeta.format, 'jpeg');
    assert.equal(outMeta.hasAlpha, false);
    assert.equal(outMeta.exif, undefined);

    // Flattened onto white background -> top-left corner pixel should be near white (255,255,255)
    const { data: rawPixel } = await sharp(outBuf)
      .extract({ left: 0, top: 0, width: 1, height: 1 })
      .raw()
      .toBuffer({ resolveWithObject: true });
    assert.ok(rawPixel[0] >= 250 && rawPixel[1] >= 250 && rawPixel[2] >= 250);

    // Private temp directory inside tmpBase must be cleaned up
    const remaining = await fs.readdir(tmpBase);
    assert.equal(remaining.length, 0);
  } finally {
    await fs.rm(tmpBase, { recursive: true, force: true });
  }
});

test('extractMediaAttachment handles static WebP sticker and rejects animated stickers', async () => {
  const webpBuf = await sharp({
    create: { width: 512, height: 512, channels: 4, background: { r: 255, g: 0, b: 0, alpha: 0.5 } },
  })
    .webp()
    .toBuffer();

  const staticTarget = inspectMediaTarget({
    rawMsg: {
      key: { remoteJid: '9199999@s.whatsapp.net', id: 'STK1', fromMe: false },
      message: {
        stickerMessage: {
          mimetype: 'image/webp',
          isAnimated: false,
          fileLength: webpBuf.length,
          url: 'https://mmg.whatsapp.net/stk1',
        },
      },
    },
    canonicalChatJid: '9199999@s.whatsapp.net',
  });
  assert.equal(staticTarget.category, 'sticker');

  const out = await extractMediaAttachment({
    target: staticTarget,
    downloadMediaFn: async () => streamFromChunks([webpBuf]),
  });
  assert.equal(out.kind, 'image');
  assert.equal(out.mimetype, 'image/jpeg');

  const animTarget = inspectMediaTarget({
    rawMsg: {
      key: { remoteJid: '9199999@s.whatsapp.net', id: 'STK2', fromMe: false },
      message: {
        stickerMessage: { mimetype: 'image/webp', isAnimated: true },
      },
    },
    canonicalChatJid: '9199999@s.whatsapp.net',
  });
  await assert.rejects(
    () => extractMediaAttachment({ target: animTarget, downloadMediaFn: async () => streamFromChunks([]) }),
    (err) => err instanceof MediaError && err.code === 'UNSUPPORTED_MEDIA',
  );
});

test('extractMediaAttachment validates UTF-8 text, rejects binary, and caps to 8 KiB', async () => {
  const bigText = Buffer.from('A'.repeat(10 * 1024), 'utf8');
  const txtTarget = inspectMediaTarget({
    rawMsg: {
      key: { remoteJid: '9199999@s.whatsapp.net', id: 'DOC1', fromMe: true },
      message: {
        documentMessage: {
          caption: '!ai summarize',
          fileName: 'notes.md',
          mimetype: 'text/markdown',
          fileLength: bigText.length,
          url: 'https://mmg.whatsapp.net/doc1',
        },
      },
    },
    canonicalChatJid: '9199999@s.whatsapp.net',
  });

  const out = await extractMediaAttachment({
    target: txtTarget,
    downloadMediaFn: async () => streamFromChunks([bigText]),
  });
  assert.equal(out.kind, 'text');
  assert.equal(out.truncated, true);
  assert.equal(Buffer.byteLength(out.text, 'utf8'), 8 * 1024);

  const binBuf = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x00, 0x01, 0x02, 0x00]);
  await assert.rejects(
    () =>
      extractMediaAttachment({
        target: txtTarget,
        downloadMediaFn: async () => streamFromChunks([binBuf]),
      }),
    (err) => err instanceof MediaError && err.code === 'BINARY_FILE',
  );
});

test('extractMediaAttachment enforces stream byte cap, cleans temp dir, and limits updateMediaMessage refresh to 1', async () => {
  const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), 'media-cap-'));
  try {
    const target = inspectMediaTarget({
      rawMsg: {
        key: { remoteJid: '9199999@s.whatsapp.net', id: 'DOC2', fromMe: true },
        message: {
          documentMessage: {
            caption: '!ai read',
            fileName: 'big.txt',
            mimetype: 'text/plain',
            url: 'https://mmg.whatsapp.net/doc2',
          },
        },
      },
      canonicalChatJid: '9199999@s.whatsapp.net',
    });

    // Exceeds 256 KiB text limit during streaming even without declared fileLength
    await assert.rejects(
      () =>
        extractMediaAttachment({
          target,
          tmpBaseDir: tmpBase,
          downloadMediaFn: async () =>
            streamFromChunks([Buffer.alloc(200 * 1024, 65), Buffer.alloc(100 * 1024, 65)]),
        }),
      (err) => err instanceof MediaError && err.code === 'TOO_LARGE',
    );
    assert.equal((await fs.readdir(tmpBase)).length, 0);

    // 410 triggers exactly 1 updateMediaMessage refresh then succeeds
    let refreshCalls = 0;
    let downloadAttempts = 0;
    const out = await extractMediaAttachment({
      target,
      tmpBaseDir: tmpBase,
      sock: {
        updateMediaMessage: async (msg) => {
          refreshCalls += 1;
          return { ...msg, refreshed: true };
        },
      },
      downloadMediaFn: async () => {
        downloadAttempts += 1;
        if (downloadAttempts === 1) {
          const err = new Error('Gone');
          err.output = { statusCode: 410 };
          throw err;
        }
        return streamFromChunks([Buffer.from('hello refreshed world', 'utf8')]);
      },
    });
    assert.equal(refreshCalls, 1);
    assert.equal(downloadAttempts, 2);
    assert.equal(out.text, 'hello refreshed world');

    // Persistent 410 must NOT call updateMediaMessage more than once
    let secondRefreshCalls = 0;
    await assert.rejects(
      () =>
        extractMediaAttachment({
          target,
          tmpBaseDir: tmpBase,
          sock: {
            updateMediaMessage: async (msg) => {
              secondRefreshCalls += 1;
              return msg;
            },
          },
          downloadMediaFn: async () => {
            const err = new Error('Gone');
            err.output = { statusCode: 410 };
            throw err;
          },
        }),
      (err) => err instanceof MediaError && err.code === 'MEDIA_EXPIRED',
    );
    assert.equal(secondRefreshCalls, 1);
  } finally {
    await fs.rm(tmpBase, { recursive: true, force: true });
  }
});

test('extractMediaAttachment handles audio duration check + ffmpeg transcode (mocked execFile) and rejects > 30s', async () => {
  const target = inspectMediaTarget({
    rawMsg: {
      key: { remoteJid: '9199999@s.whatsapp.net', id: 'AUD1', fromMe: false },
      message: {
        audioMessage: {
          mimetype: 'audio/ogg; codecs=opus',
          ptt: true,
          fileLength: 1024,
          seconds: 12,
          url: 'https://mmg.whatsapp.net/aud1',
        },
      },
    },
    canonicalChatJid: '9199999@s.whatsapp.net',
  });

  const calls = [];
  const fakeMp3 = Buffer.from('ID3_FAKE_MP3_BYTES');
  const out = await extractMediaAttachment({
    target,
    downloadMediaFn: async () => streamFromChunks([Buffer.from('OggS_fake')]),
    execFileFn: async (cmd, args, opts) => {
      calls.push({ cmd, args, opts });
      if (cmd === 'ffprobe') {
        return {
          stdout: JSON.stringify({ format: { duration: '12.4' }, streams: [{ codec_type: 'audio' }] }),
          stderr: '',
        };
      }
      if (cmd === 'ffmpeg') {
        const outPath = args[args.length - 1];
        await fs.writeFile(outPath, fakeMp3);
        return { stdout: '', stderr: '' };
      }
      throw new Error(`Unexpected cmd ${cmd}`);
    },
  });

  assert.equal(calls.length, 2);
  assert.equal(calls[0].cmd, 'ffprobe');
  assert.equal(calls[0].opts.timeout, MEDIA_LIMITS.SUBPROCESS_TIMEOUT_MS);
  assert.equal(calls[1].cmd, 'ffmpeg');
  assert.ok(calls[1].args.includes('-ac') && calls[1].args.includes('1'));
  assert.ok(calls[1].args.includes('32k'));
  assert.equal(out.kind, 'audio');
  assert.equal(out.mimetype, 'audio/mpeg');
  assert.equal(out.base64, fakeMp3.toString('base64'));

  // > 30s from ffprobe fails cleanly
  await assert.rejects(
    () =>
      extractMediaAttachment({
        target,
        downloadMediaFn: async () => streamFromChunks([Buffer.from('OggS_fake')]),
        execFileFn: async (cmd) => {
          if (cmd === 'ffprobe') {
            return {
              stdout: JSON.stringify({ format: { duration: '45.0' }, streams: [{ codec_type: 'audio' }] }),
              stderr: '',
            };
          }
          throw new Error('ffmpeg should not run');
        },
      }),
    (err) => err instanceof MediaError && err.code === 'AUDIO_TOO_LONG',
  );
});

test('extractMediaAttachment handles PDF page limit, encrypted/scanned errors, and 8 KiB text cap', async () => {
  const target = inspectMediaTarget({
    rawMsg: {
      key: { remoteJid: '9199999@s.whatsapp.net', id: 'PDF1', fromMe: true },
      message: {
        extendedTextMessage: {
          text: '!ai summarize',
          contextInfo: {
            stanzaId: 'QUOTED_PDF',
            quotedMessage: {
              documentMessage: {
                fileName: 'report.pdf',
                mimetype: 'application/pdf',
                fileLength: 2048,
                url: 'https://mmg.whatsapp.net/pdf1',
              },
            },
          },
        },
      },
    },
    canonicalChatJid: '9199999@s.whatsapp.net',
  });

  assert.equal(target.source, 'quoted');
  assert.equal(target.category, 'pdf');

  // Normal PDF > 8 KiB gets capped cleanly
  const out = await extractMediaAttachment({
    target,
    downloadMediaFn: async () => streamFromChunks([Buffer.from('%PDF-1.4 fake')]),
    execFileFn: async (cmd, args) => {
      if (cmd === 'pdfinfo') return { stdout: 'Pages:          4\nEncrypted:      no\n', stderr: '' };
      if (cmd === 'pdftotext') {
        assert.equal(args[0], '-layout');
        return { stdout: 'X'.repeat(12 * 1024), stderr: '' };
      }
      throw new Error(`Unexpected ${cmd}`);
    },
  });
  assert.equal(out.kind, 'pdf');
  assert.equal(out.pages, 4);
  assert.equal(out.truncated, true);
  assert.equal(Buffer.byteLength(out.text, 'utf8'), 8 * 1024);

  // Encrypted PDF error
  await assert.rejects(
    () =>
      extractMediaAttachment({
        target,
        downloadMediaFn: async () => streamFromChunks([Buffer.from('%PDF-1.4')]),
        execFileFn: async (cmd) => {
          if (cmd === 'pdfinfo') {
            const err = new Error('Command Line Error: Incorrect password');
            err.stderr = 'Command Line Error: Incorrect password';
            throw err;
          }
          throw new Error('pdftotext should not run');
        },
      }),
    (err) => err instanceof MediaError && err.code === 'PDF_ENCRYPTED',
  );

  // Scanned/empty PDF error
  await assert.rejects(
    () =>
      extractMediaAttachment({
        target,
        downloadMediaFn: async () => streamFromChunks([Buffer.from('%PDF-1.4')]),
        execFileFn: async (cmd) => {
          if (cmd === 'pdfinfo') return { stdout: 'Pages:          2\nEncrypted:      no\n', stderr: '' };
          if (cmd === 'pdftotext') return { stdout: '   \f\n  ', stderr: '' };
          throw new Error(`Unexpected ${cmd}`);
        },
      }),
    (err) => err instanceof MediaError && err.code === 'PDF_EMPTY',
  );

  // > 20 pages error
  await assert.rejects(
    () =>
      extractMediaAttachment({
        target,
        downloadMediaFn: async () => streamFromChunks([Buffer.from('%PDF-1.4')]),
        execFileFn: async (cmd) => {
          if (cmd === 'pdfinfo') return { stdout: 'Pages:          25\nEncrypted:      no\n', stderr: '' };
          throw new Error('pdftotext should not run');
        },
      }),
    (err) => err instanceof MediaError && err.code === 'PDF_TOO_MANY_PAGES',
  );
});

test('extractMediaAttachment enforces download timeout, applies EXIF rotation, and transcodes real audio via ffmpeg/ffprobe', async () => {
  // 1. Download timeout cleans private temp dir
  const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), 'media-timeout-'));
  try {
    const txtTarget = inspectMediaTarget({
      rawMsg: {
        key: { remoteJid: '9199999@s.whatsapp.net', id: 'TO_1', fromMe: true },
        message: {
          documentMessage: {
            caption: '!ai read',
            fileName: 'slow.txt',
            mimetype: 'text/plain',
            url: 'https://mmg.whatsapp.net/slow',
          },
        },
      },
      canonicalChatJid: '9199999@s.whatsapp.net',
    });

    await assert.rejects(
      () =>
        extractMediaAttachment({
          target: txtTarget,
          tmpBaseDir: tmpBase,
          timeoutMs: 25,
          downloadMediaFn: async (_msg, _type, opts) =>
            new Readable({
              read() {},
              destroy(err, cb) {
                cb(err);
              },
            }).on('error', () => {
              void opts?.options?.signal;
            }),
        }),
      (err) => err instanceof MediaError && err.code === 'DOWNLOAD_TIMEOUT',
    );
    assert.equal((await fs.readdir(tmpBase)).length, 0);
  } finally {
    await fs.rm(tmpBase, { recursive: true, force: true });
  }

  // 2. EXIF orientation 6 (90° CW) on 1000x400 JPEG rotates to portrait <= 768px tall
  const rotatedInput = await sharp({
    create: { width: 1000, height: 400, channels: 3, background: { r: 10, g: 20, b: 30 } },
  })
    .withMetadata({ orientation: 6 })
    .jpeg()
    .toBuffer();

  const imgTarget = inspectMediaTarget({
    rawMsg: {
      key: { remoteJid: '9199999@s.whatsapp.net', id: 'ROT_1', fromMe: true },
      message: {
        imageMessage: {
          caption: '!ai look',
          mimetype: 'image/jpeg',
          fileLength: rotatedInput.length,
          url: 'https://mmg.whatsapp.net/rot',
        },
      },
    },
    canonicalChatJid: '9199999@s.whatsapp.net',
  });
  const rotatedOut = await extractMediaAttachment({
    target: imgTarget,
    downloadMediaFn: async () => streamFromChunks([rotatedInput]),
  });
  assert.equal(rotatedOut.width, 307);
  assert.equal(rotatedOut.height, 768);

  // 3. Real ffprobe + ffmpeg transcode on a generated 1s WAV tone
  const sampleRate = 8000;
  const numSamples = sampleRate;
  const pcmData = Buffer.alloc(numSamples * 2);
  for (let i = 0; i < numSamples; i++) {
    pcmData.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 10000), i * 2);
  }
  const wavHeader = Buffer.alloc(44);
  wavHeader.write('RIFF', 0);
  wavHeader.writeUInt32LE(36 + pcmData.length, 4);
  wavHeader.write('WAVE', 8);
  wavHeader.write('fmt ', 12);
  wavHeader.writeUInt32LE(16, 16);
  wavHeader.writeUInt16LE(1, 20);
  wavHeader.writeUInt16LE(1, 22);
  wavHeader.writeUInt32LE(sampleRate, 24);
  wavHeader.writeUInt32LE(sampleRate * 2, 28);
  wavHeader.writeUInt16LE(2, 32);
  wavHeader.writeUInt16LE(16, 34);
  wavHeader.write('data', 36);
  wavHeader.writeUInt32LE(pcmData.length, 40);
  const wavBuf = Buffer.concat([wavHeader, pcmData]);

  const wavTarget = inspectMediaTarget({
    rawMsg: {
      key: { remoteJid: '9199999@s.whatsapp.net', id: 'WAV_1', fromMe: false },
      message: {
        audioMessage: {
          mimetype: 'audio/wav',
          fileLength: wavBuf.length,
          seconds: 1,
          url: 'https://mmg.whatsapp.net/wav',
        },
      },
    },
    canonicalChatJid: '9199999@s.whatsapp.net',
  });
  const audioOut = await extractMediaAttachment({
    target: wavTarget,
    downloadMediaFn: async () => streamFromChunks([wavBuf]),
  });
  assert.equal(audioOut.kind, 'audio');
  assert.equal(audioOut.mimetype, 'audio/mpeg');
  assert.ok(audioOut.durationSec >= 0.9 && audioOut.durationSec <= 1.2);
  assert.ok(audioOut.byteLength > 0 && audioOut.byteLength <= MEDIA_LIMITS.AUDIO_MAX_OUTPUT_BYTES);
  assert.ok(Buffer.from(audioOut.base64, 'base64').length === audioOut.byteLength);
});
