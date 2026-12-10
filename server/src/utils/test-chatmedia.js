/**
 * Drive-backed chat media tests (MM-02)
 *
 * Covers `utils/mediaUploads.js` (classification, inline-MIME XSS guard,
 * filename sanitization & disambiguation) and `utils/chatMedia.js` (ownership
 * scoping, per-request download dedup, model capability degradation, newest-
 * turn-first byte budget, inline video cap, and preview summarization).
 *
 * Run: node src/utils/test-chatmedia.js (part of `npm test`).
 */

const assert = require('node:assert');
const {
  classifyMediaKind,
  isBinaryMediaFile,
  isSafeInlineMime,
  resolveMediaMime,
  sanitizeMediaFilename,
  uniqueConversationFilename,
} = require('./mediaUploads');
const {
  hasDriveMediaBlocks,
  summarizeDriveMediaForPreview,
  resolveDriveMediaInMessages,
} = require('./chatMedia');
const gemini = require('../providers/gemini');

let failures = 0;

async function check(label, fn) {
  try {
    await fn();
    console.log(`   ✓ ${label}`);
  } catch (err) {
    failures++;
    console.error(`   ✗ ${label}`);
    console.error(`     ${err.message}`);
  }
}

(async () => {
  console.log('='.repeat(60));
  console.log('Chat Media Tests (MM-02)');
  console.log('='.repeat(60));

  console.log('\n1. mediaUploads classification, safety & naming...');

  await check('classifies images, PDFs, video, audio, and excludes SVG from image', () => {
    assert.strictEqual(classifyMediaKind('photo.png', 'image/png'), 'image');
    assert.strictEqual(classifyMediaKind('doc.pdf', 'application/pdf'), 'pdf');
    assert.strictEqual(classifyMediaKind('clip.mp4', 'video/mp4'), 'video');
    assert.strictEqual(classifyMediaKind('voice.m4a', 'audio/mp4'), 'audio');
    assert.strictEqual(classifyMediaKind('vector.svg', 'image/svg+xml'), 'file');
    assert.strictEqual(classifyMediaKind('notes.md', 'text/markdown'), 'file');
  });

  await check('isBinaryMediaFile marks image/video/audio true and PDF/text false', () => {
    assert.strictEqual(isBinaryMediaFile('a.png', 'image/png'), true);
    assert.strictEqual(isBinaryMediaFile('a.mp4', 'video/mp4'), true);
    assert.strictEqual(isBinaryMediaFile('a.mp3', 'audio/mpeg'), true);
    assert.strictEqual(isBinaryMediaFile('a.pdf', 'application/pdf'), false);
    assert.strictEqual(isBinaryMediaFile('a.txt', 'text/plain'), false);
  });

  await check('isSafeInlineMime blocks active-script types (SVG, HTML, JS)', () => {
    assert.strictEqual(isSafeInlineMime('image/png'), true);
    assert.strictEqual(isSafeInlineMime('image/webp'), true);
    assert.strictEqual(isSafeInlineMime('video/mp4'), true);
    assert.strictEqual(isSafeInlineMime('audio/mpeg'), true);
    assert.strictEqual(isSafeInlineMime('application/pdf'), true);
    assert.strictEqual(isSafeInlineMime('image/svg+xml'), false);
    assert.strictEqual(isSafeInlineMime('text/html'), false);
    assert.strictEqual(isSafeInlineMime('application/javascript'), false);
  });

  await check('sanitizeMediaFilename & uniqueConversationFilename keep names safe and distinct', () => {
    assert.strictEqual(sanitizeMediaFilename('../../evil:name?.png', 'image/png'), 'evil_name_.png');
    assert.strictEqual(sanitizeMediaFilename('스크린샷.png', 'image/png'), '스크린샷.png');
    assert.strictEqual(sanitizeMediaFilename('pasted', 'image/webp'), 'pasted.webp');
    assert.strictEqual(resolveMediaMime('clip.mov', 'application/octet-stream'), 'video/quicktime');

    const taken = ['image.png', 'image-2.png'];
    assert.strictEqual(uniqueConversationFilename(taken, 'image.png'), 'image-3.png');
    assert.strictEqual(uniqueConversationFilename(taken, 'IMAGE.PNG'), 'IMAGE-3.PNG');
    assert.strictEqual(uniqueConversationFilename(taken, 'photo.jpg'), 'photo.jpg');
  });

  console.log('\n2. chatMedia Drive resolution, security, capability & budget...');

  // Fake DAL + Drive harness
  const filesByKey = {
    'conv-1:f-img': { id: 'f-img', filename: 'cat.png', mime_type: 'image/png', size_bytes: 4, drive_file_id: 'drv-img' },
    'conv-1:f-pdf': { id: 'f-pdf', filename: 'report.pdf', mime_type: 'application/pdf', size_bytes: 5, drive_file_id: 'drv-pdf' },
    'conv-1:f-aud': { id: 'f-aud', filename: 'memo.mp3', mime_type: 'audio/mpeg', size_bytes: 6, drive_file_id: 'drv-aud' },
    'conv-1:f-vid': { id: 'f-vid', filename: 'clip.mp4', mime_type: 'video/mp4', size_bytes: 8, drive_file_id: 'drv-vid' },
    'conv-1:f-bigvid': { id: 'f-bigvid', filename: 'movie.mp4', mime_type: 'video/mp4', size_bytes: 500, drive_file_id: 'drv-bigvid' },
    'conv-other:f-secret': { id: 'f-secret', filename: 'secret.png', mime_type: 'image/png', size_bytes: 4, drive_file_id: 'drv-secret' },
  };
  const bytesByDriveId = {
    'drv-img': Buffer.from('PNG!'),
    'drv-pdf': Buffer.from('%PDF!'),
    'drv-aud': Buffer.from('ID3MP3'),
    'drv-vid': Buffer.from('MP4VIDEO'),
    'drv-bigvid': Buffer.alloc(500, 1),
    'drv-secret': Buffer.from('NOPE'),
  };

  const fakeDal = {
    getConversationMeta(cid, uid) {
      if (cid === 'conv-1' && uid === 'user-1') return { id: 'conv-1', user_id: 'user-1' };
      return null;
    },
    getConversationFile(fid, cid) {
      return filesByKey[`${cid}:${fid}`] || null;
    },
  };

  let downloadCalls = 0;
  const fakeDrive = {
    getAuthForUser() { return { token: 'ok' }; },
    async downloadFileBytes(_auth, driveId) {
      downloadCalls++;
      return bytesByDriveId[driveId];
    },
  };

  await check('resolves image + PDF for Anthropic, degrades audio/video cleanly', async () => {
    downloadCalls = 0;
    const msgs = [
      {
        role: 'user',
        content: [
          { type: 'drive_media', fileId: 'f-img', filename: 'cat.png', mimeType: 'image/png', mediaKind: 'image' },
          { type: 'drive_media', fileId: 'f-pdf', filename: 'report.pdf', mimeType: 'application/pdf', mediaKind: 'pdf' },
          { type: 'drive_media', fileId: 'f-aud', filename: 'memo.mp3', mimeType: 'audio/mpeg', mediaKind: 'audio' },
          { type: 'text', text: 'Look at these' },
        ],
      },
    ];
    const { messages, warnings } = await resolveDriveMediaInMessages(msgs, {
      userId: 'user-1',
      conversationId: 'conv-1',
      provider: 'anthropic',
      model: 'claude-sonnet-5-5',
      dal: fakeDal,
      drive: fakeDrive,
    });
    assert.strictEqual(warnings.length, 0);
    assert.strictEqual(downloadCalls, 2); // audio skipped before downloading
    assert.deepStrictEqual(messages[0].content[0], {
      type: 'image',
      source: { type: 'base64', media_type: 'image/png', data: Buffer.from('PNG!').toString('base64') },
    });
    assert.deepStrictEqual(messages[0].content[1], {
      type: 'document',
      filename: 'report.pdf',
      source: { type: 'base64', media_type: 'application/pdf', data: Buffer.from('%PDF!').toString('base64') },
    });
    assert.strictEqual(messages[0].content[2].type, 'text');
    assert.ok(messages[0].content[2].text.includes('not supported'));
    assert.deepStrictEqual(messages[0].content[3], { type: 'text', text: 'Look at these' });
  });

  await check('resolves video + audio for Gemini and translates video block in buildRequestBody', async () => {
    downloadCalls = 0;
    const msgs = [
      {
        role: 'user',
        content: [
          { type: 'drive_media', fileId: 'f-vid', filename: 'clip.mp4', mimeType: 'video/mp4', mediaKind: 'video' },
          { type: 'drive_media', fileId: 'f-aud', filename: 'memo.mp3', mimeType: 'audio/mpeg', mediaKind: 'audio' },
          { type: 'text', text: 'Watch and listen' },
        ],
      },
    ];
    const { messages } = await resolveDriveMediaInMessages(msgs, {
      userId: 'user-1',
      conversationId: 'conv-1',
      provider: 'google',
      model: 'gemini-4-argon',
      dal: fakeDal,
      drive: fakeDrive,
    });
    assert.strictEqual(messages[0].content[0].type, 'video');
    assert.strictEqual(messages[0].content[1].type, 'audio');

    const body = gemini.buildRequestBody({ model: 'gemini-4-argon', messages, modelParams: {} });
    assert.deepStrictEqual(body.contents[0].parts[0], {
      inline_data: { mime_type: 'video/mp4', data: Buffer.from('MP4VIDEO').toString('base64') },
    });
    assert.deepStrictEqual(body.contents[0].parts[1], {
      inline_data: { mime_type: 'audio/mpeg', data: Buffer.from('ID3MP3').toString('base64') },
    });
  });

  await check('blocks cross-conversation and wrong-user fileId access', async () => {
    downloadCalls = 0;
    const msgs = [
      { role: 'user', content: [{ type: 'drive_media', fileId: 'f-secret', filename: 'secret.png', mimeType: 'image/png' }] },
    ];
    const r1 = await resolveDriveMediaInMessages(msgs, {
      userId: 'user-1', conversationId: 'conv-1', provider: 'openai', model: 'gpt-6.2-sol', dal: fakeDal, drive: fakeDrive,
    });
    assert.strictEqual(downloadCalls, 0);
    assert.strictEqual(r1.messages[0].content[0].type, 'text');
    assert.ok(r1.messages[0].content[0].text.includes('no longer exists'));

    const r2 = await resolveDriveMediaInMessages(msgs, {
      userId: 'attacker', conversationId: 'conv-1', provider: 'openai', model: 'gpt-6.2-sol', dal: fakeDal, drive: fakeDrive,
    });
    assert.strictEqual(downloadCalls, 0);
    assert.strictEqual(r2.messages[0].content[0].type, 'text');
  });

  await check('prioritizes newest turn within maxTotalBytes and enforces maxInlineVideoBytes', async () => {
    const msgs = [
      { role: 'user', content: [{ type: 'drive_media', fileId: 'f-pdf', filename: 'report.pdf', mimeType: 'application/pdf' }] },
      { role: 'assistant', content: 'ok' },
      { role: 'user', content: [{ type: 'drive_media', fileId: 'f-img', filename: 'cat.png', mimeType: 'image/png' }] },
    ];
    // Budget 6 bytes: newest turn's cat.png (4 bytes) fits; older report.pdf (5 bytes) exceeds remaining 2 bytes.
    const { messages, warnings } = await resolveDriveMediaInMessages(msgs, {
      userId: 'user-1', conversationId: 'conv-1', provider: 'anthropic', model: 'claude-sonnet-5-5',
      dal: fakeDal, drive: fakeDrive, maxTotalBytes: 6,
    });
    assert.strictEqual(messages[2].content[0].type, 'image');
    assert.strictEqual(messages[0].content[0].type, 'text');
    assert.ok(warnings.length === 1);

    const bigVid = await resolveDriveMediaInMessages(
      [{ role: 'user', content: [{ type: 'drive_media', fileId: 'f-bigvid', filename: 'movie.mp4', mimeType: 'video/mp4' }] }],
      { userId: 'user-1', conversationId: 'conv-1', provider: 'google', model: 'gemini-4-argon', dal: fakeDal, drive: fakeDrive, maxInlineVideoBytes: 100 }
    );
    assert.strictEqual(bigVid.messages[0].content[0].type, 'text');
    assert.ok(bigVid.warnings.length === 1);
  });

  await check('summarizeDriveMediaForPreview replaces drive_media without touching Drive', () => {
    const msgs = [
      { role: 'user', content: [{ type: 'drive_media', fileId: 'f-img', filename: 'cat.png', mimeType: 'image/png', mediaKind: 'image' }, { type: 'text', text: 'hi' }] },
    ];
    assert.strictEqual(hasDriveMediaBlocks(msgs), true);
    const summarized = summarizeDriveMediaForPreview(msgs);
    assert.strictEqual(hasDriveMediaBlocks(summarized), false);
    assert.strictEqual(summarized[0].content[0].type, 'text');
    assert.ok(summarized[0].content[0].text.includes('cat.png'));
  });

  console.log('');
  if (failures > 0) {
    console.error(`${failures} chat-media test(s) FAILED`);
    process.exit(1);
  }
  console.log('='.repeat(60));
  console.log('All chat-media tests passed!');
  console.log('='.repeat(60));
})();
