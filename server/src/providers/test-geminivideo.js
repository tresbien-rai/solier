/**
 * Gemini Video & YouTube Input Tests (MM-04)
 *
 * Verifies YouTube URL normalization, Gemini native YouTube `file_data`,
 * degradation on non-video models, Gemini Files API resumable upload +
 * PROCESSING → ACTIVE polling + per-(userId, driveFileId) URI caching, and
 * large Drive video staging through `chatMedia.resolveDriveMediaInMessages`.
 *
 * Run: node src/providers/test-geminivideo.js (part of `npm test`).
 */

const assert = require('node:assert');
const { normalizeYouTubeUrl, uploadToGeminiFiles, _stagedUriCache } = require('./geminiFiles');
const { resolveDriveMediaInMessages, summarizeDriveMediaForPreview } = require('../utils/chatMedia');
const gemini = require('./gemini');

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
  console.log('Gemini Video & YouTube Tests (MM-04)');
  console.log('='.repeat(60));

  console.log('\n1. YouTube URL normalization...');

  await check('canonicalizes watch, youtu.be, shorts, and mobile URLs', () => {
    const id = 'dQw4w9WgXcQ';
    assert.deepStrictEqual(normalizeYouTubeUrl(`https://www.youtube.com/watch?v=${id}&t=42s`), {
      videoId: id, url: `https://www.youtube.com/watch?v=${id}`,
    });
    assert.deepStrictEqual(normalizeYouTubeUrl(`https://youtu.be/${id}?si=abc`), {
      videoId: id, url: `https://www.youtube.com/watch?v=${id}`,
    });
    assert.deepStrictEqual(normalizeYouTubeUrl(`https://www.youtube.com/shorts/${id}`), {
      videoId: id, url: `https://www.youtube.com/watch?v=${id}`,
    });
    assert.deepStrictEqual(normalizeYouTubeUrl(`https://m.youtube.com/watch?v=${id}`), {
      videoId: id, url: `https://www.youtube.com/watch?v=${id}`,
    });
  });

  await check('rejects non-YouTube URLs, malformed IDs, and dangerous schemes', () => {
    assert.strictEqual(normalizeYouTubeUrl('https://vimeo.com/123456'), null);
    assert.strictEqual(normalizeYouTubeUrl('javascript:alert(1)'), null);
    assert.strictEqual(normalizeYouTubeUrl('https://www.youtube.com/watch?v=short'), null);
    assert.strictEqual(normalizeYouTubeUrl('https://evil-youtube.com/watch?v=dQw4w9WgXcQ'), null);
    assert.strictEqual(normalizeYouTubeUrl(''), null);
  });

  console.log('\n2. YouTube resolution in chatMedia + Gemini wire body...');

  await check('resolves youtube_video to Gemini file_data.file_uri and degrades on Claude/OpenAI', async () => {
    const msgs = [
      {
        role: 'user',
        content: [
          { type: 'youtube_video', url: 'https://youtu.be/dQw4w9WgXcQ', videoId: 'dQw4w9WgXcQ' },
          { type: 'text', text: 'Summarize this video' },
        ],
      },
    ];

    // Gemini (video: true)
    const gRes = await resolveDriveMediaInMessages(msgs, {
      userId: 'u1', conversationId: null, provider: 'google', model: 'gemini-4-argon',
    });
    assert.deepStrictEqual(gRes.messages[0].content[0], {
      type: 'video',
      fileUri: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    });
    const body = gemini.buildRequestBody({ model: 'gemini-4-argon', messages: gRes.messages, modelParams: {} });
    assert.deepStrictEqual(body.contents[0].parts[0], {
      file_data: { file_uri: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' },
    });

    // Anthropic (video: false) degrades cleanly
    const aRes = await resolveDriveMediaInMessages(msgs, {
      userId: 'u1', conversationId: null, provider: 'anthropic', model: 'claude-sonnet-5-5',
    });
    assert.strictEqual(aRes.messages[0].content[0].type, 'text');
    assert.ok(aRes.messages[0].content[0].text.includes('not viewable'));

    // Preview summarizes cleanly
    const prev = summarizeDriveMediaForPreview(msgs);
    assert.strictEqual(prev[0].content[0].type, 'text');
    assert.ok(prev[0].content[0].text.includes('https://www.youtube.com/watch?v=dQw4w9WgXcQ'));
  });

  console.log('\n3. Gemini Files API resumable upload, polling & caching...');

  await check('uploads via resumable protocol, polls PROCESSING → ACTIVE, and caches fileUri', async () => {
    _stagedUriCache.clear();
    const origFetch = global.fetch;
    const calls = [];
    let pollCount = 0;

    global.fetch = async (url, init) => {
      calls.push({ url, method: init?.method, headers: init?.headers });
      if (String(url).includes('/upload/v1beta/files')) {
        return {
          ok: true,
          status: 200,
          headers: { get: (k) => (k.toLowerCase() === 'x-goog-upload-url' ? 'https://upload.example/session-1' : null) },
          text: async () => '',
        };
      }
      if (url === 'https://upload.example/session-1') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            file: {
              name: 'files/abc123',
              uri: 'https://generativelanguage.googleapis.com/v1beta/files/abc123',
              mimeType: 'video/mp4',
              state: 'PROCESSING',
              expirationTime: new Date(Date.now() + 48 * 3600 * 1000).toISOString(),
            },
          }),
        };
      }
      if (String(url).endsWith('/files/abc123')) {
        pollCount++;
        return {
          ok: true,
          status: 200,
          json: async () => ({
            name: 'files/abc123',
            uri: 'https://generativelanguage.googleapis.com/v1beta/files/abc123',
            mimeType: 'video/mp4',
            state: pollCount >= 2 ? 'ACTIVE' : 'PROCESSING',
            expirationTime: new Date(Date.now() + 48 * 3600 * 1000).toISOString(),
          }),
        };
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    };

    try {
      const first = await uploadToGeminiFiles({
        apiKey: 'fake-key',
        userId: 'u1',
        driveFileId: 'drv-clip-1',
        filename: 'demo.mp4',
        mimeType: 'video/mp4',
        bytes: Buffer.alloc(64, 7),
        pollIntervalMs: 1,
        maxPollAttempts: 5,
      });
      assert.strictEqual(first.fileUri, 'https://generativelanguage.googleapis.com/v1beta/files/abc123');
      assert.strictEqual(first.mimeType, 'video/mp4');
      assert.strictEqual(pollCount, 2);
      assert.strictEqual(calls.length, 4); // start + upload + 2 polls

      // Second call hits the cache — zero network requests.
      const second = await uploadToGeminiFiles({
        apiKey: 'fake-key',
        userId: 'u1',
        driveFileId: 'drv-clip-1',
        filename: 'demo.mp4',
        mimeType: 'video/mp4',
        bytes: Buffer.alloc(64, 7),
      });
      assert.strictEqual(second.fileUri, first.fileUri);
      assert.strictEqual(calls.length, 4);
    } finally {
      global.fetch = origFetch;
      _stagedUriCache.clear();
    }
  });

  await check('chatMedia stages >4MB Drive video clips via Gemini Files API into file_data', async () => {
    const bigBytes = Buffer.alloc(500, 9);
    let stagedCount = 0;
    const fakeDal = {
      getConversationMeta: () => ({ id: 'c1', user_id: 'u1' }),
      getConversationFile: () => ({
        id: 'f-vid', filename: 'tour.mp4', mime_type: 'video/mp4', size_bytes: 500, drive_file_id: 'drv-tour',
      }),
    };
    const fakeDrive = {
      getAuthForUser: () => ({ ok: true }),
      downloadFileBytes: async () => bigBytes,
    };
    const fakeStage = async ({ filename, mimeType }) => {
      stagedCount++;
      assert.strictEqual(filename, 'tour.mp4');
      return { fileUri: 'https://generativelanguage.googleapis.com/v1beta/files/tour1', mimeType };
    };

    const msgs = [
      { role: 'user', content: [{ type: 'drive_media', fileId: 'f-vid', filename: 'tour.mp4', mimeType: 'video/mp4', mediaKind: 'video' }] },
    ];
    const res = await resolveDriveMediaInMessages(msgs, {
      userId: 'u1',
      conversationId: 'c1',
      provider: 'google',
      model: 'gemini-4-argon',
      apiKey: 'fake-key',
      dal: fakeDal,
      drive: fakeDrive,
      stageGeminiFile: fakeStage,
      maxInlineVideoBytes: 100,
    });
    assert.strictEqual(stagedCount, 1);
    assert.strictEqual(res.warnings.length, 0);
    assert.deepStrictEqual(res.messages[0].content[0], {
      type: 'video',
      fileUri: 'https://generativelanguage.googleapis.com/v1beta/files/tour1',
      mimeType: 'video/mp4',
    });

    const body = gemini.buildRequestBody({ model: 'gemini-4-argon', messages: res.messages, modelParams: {} });
    assert.deepStrictEqual(body.contents[0].parts[0], {
      file_data: {
        file_uri: 'https://generativelanguage.googleapis.com/v1beta/files/tour1',
        mime_type: 'video/mp4',
      },
    });
  });

  console.log('');
  if (failures > 0) {
    console.error(`${failures} gemini-video test(s) FAILED`);
    process.exit(1);
  }
  console.log('='.repeat(60));
  console.log('All gemini-video tests passed!');
  console.log('='.repeat(60));
})();
