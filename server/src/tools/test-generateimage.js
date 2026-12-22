/**
 * Image Generation & Vision QC Test (MM-05)
 *
 * Covers:
 *   1. Cross-provider imageGen dispatcher (`server/src/providers/imageGen.js`):
 *      - Google Imagen (`imagen-*`) → `:predict`
 *      - Google Gemini native image (`gemini-*-image*`) → `:generateContent`
 *        with `responseModalities: ['IMAGE', 'TEXT']` and optional `referenceImage`
 *      - OpenAI `gpt-image-*` text-to-image → `/v1/images/generations`
 *      - OpenAI `gpt-image-*` with `referenceImage` → `/v1/images/edits` (multipart FormData)
 *   2. `executeGenerateImage` tool executor:
 *      - Saves to Drive + `conversation_files`, mutes from `<active_files>` text injection
 *      - Returns inline vision-QC `image` payload when ≤ 3.5 MB, omits when > 3.5 MB
 *      - Enforces `MAX_PER_TURN = 2` spend guardrail (3rd call returns `isError: true`)
 *      - Handles `reference_image` lookup from Drive & rejects on non-reference models (Imagen)
 *   3. Provider `buildToolResultMessage` vision-QC image block shapes (Anthropic, Gemini, OpenAI)
 *      + Gemini `buildRequestBody` adding `responseModalities: ['TEXT', 'IMAGE']` only for native image chat models.
 *   4. `resolveImageGenConfig` & `resolveAdvertisedTools` precedence (settings.imageModel + API key + persona/convo toggle).
 *
 * Run with: node src/tools/test-generateimage.js
 */

const assert = require('node:assert/strict');
const { getDb, closeDb } = require('../db/connection');
const dal = require('../db/dal');
const drive = require('../utils/drive');
const { encrypt } = require('../utils/encryption');
const { generateImage } = require('../providers/imageGen');
const { executeGenerateImage, MAX_PER_TURN, MAX_QC_IMAGE_BYTES } = require('./generateImage');
const anthropic = require('../providers/anthropic');
const gemini = require('../providers/gemini');
const openai = require('../providers/openai');
const { resolveImageGenConfig, resolveAdvertisedTools } = require('../routes/chat');
const { buildSessionState } = require('../prompts/sessionState');
const { collectRecentGeneratedMedia } = require('../utils/chatMedia');
const { executeReadFile } = require('./readFiles');

let failures = 0;
async function check(label, fn) {
  try {
    await fn();
    console.log(`   ✓ ${label}`);
  } catch (err) {
    console.log(`   ✗ ${label}\n     ${err.message}`);
    failures++;
  }
}

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
const PNG_B64 = PNG_BYTES.toString('base64');

async function withStubbedFetch(handler, fn) {
  const realFetch = global.fetch;
  global.fetch = handler;
  try {
    return await fn();
  } finally {
    global.fetch = realFetch;
  }
}

(async () => {
  console.log('='.repeat(60));
  console.log('Image Generation & Vision QC Test (MM-05)');
  console.log('='.repeat(60));

  const db = getDb();
  const realDrive = { ...drive };
  let userId = null;

  try {
    console.log('\n1. imageGen cross-provider transport shapes...');

    await check('Google Imagen uses :predict with instances + aspectRatio', async () => {
      let seenUrl, seenBody, seenHeaders;
      const out = await withStubbedFetch(async (url, opts) => {
        seenUrl = url;
        seenHeaders = opts.headers;
        seenBody = JSON.parse(opts.body);
        return {
          ok: true,
          status: 200,
          json: async () => ({ predictions: [{ bytesBase64Encoded: PNG_B64, mimeType: 'image/png' }] }),
        };
      }, () => generateImage({
        provider: 'google',
        model: 'imagen-4.0-generate-001',
        apiKey: 'g-key',
        prompt: 'A sunlit conservatory',
        aspectRatio: '16:9',
      }));

      assert.ok(seenUrl.endsWith('/imagen-4.0-generate-001:predict'));
      assert.equal(seenHeaders['x-goog-api-key'], 'g-key');
      assert.equal(seenBody.instances[0].prompt, 'A sunlit conservatory');
      assert.equal(seenBody.parameters.aspectRatio, '16:9');
      assert.deepEqual(out.bytes, PNG_BYTES);
      assert.equal(out.mimeType, 'image/png');
    });

    await check('Google Gemini native image sends responseModalities + referenceImage inline_data', async () => {
      let seenUrl, seenBody;
      const refBytes = Buffer.from('fake-ref-img');
      const out = await withStubbedFetch(async (url, opts) => {
        seenUrl = url;
        seenBody = JSON.parse(opts.body);
        return {
          ok: true,
          status: 200,
          json: async () => ({
            candidates: [{
              content: {
                parts: [
                  { text: 'Added warm lantern light.' },
                  { inlineData: { mimeType: 'image/jpeg', data: PNG_B64 } },
                ],
              },
            }],
          }),
        };
      }, () => generateImage({
        provider: 'google',
        model: 'gemini-3.1-flash-image-preview',
        apiKey: 'g-key',
        prompt: 'Make it twilight with warm lanterns',
        aspectRatio: '4:3',
        referenceImage: { bytes: refBytes, mimeType: 'image/jpeg', filename: 'room.jpg' },
      }));

      assert.ok(seenUrl.endsWith('/gemini-3.1-flash-image-preview:generateContent'));
      assert.deepEqual(seenBody.generationConfig.responseModalities, ['IMAGE', 'TEXT']);
      assert.equal(seenBody.generationConfig.imageConfig.aspectRatio, '4:3');
      assert.equal(seenBody.contents[0].parts.length, 2);
      assert.equal(seenBody.contents[0].parts[0].inline_data.mime_type, 'image/jpeg');
      assert.equal(seenBody.contents[0].parts[0].inline_data.data, refBytes.toString('base64'));
      assert.equal(seenBody.contents[0].parts[1].text, 'Make it twilight with warm lanterns');
      assert.equal(out.mimeType, 'image/jpeg');
      assert.equal(out.revisedPrompt, 'Added warm lantern light.');
    });

    await check('OpenAI gpt-image-* text-to-image posts JSON to /v1/images/generations', async () => {
      let seenUrl, seenBody;
      const out = await withStubbedFetch(async (url, opts) => {
        seenUrl = url;
        seenBody = JSON.parse(opts.body);
        return {
          ok: true,
          status: 200,
          json: async () => ({ data: [{ b64_json: PNG_B64 }] }),
        };
      }, () => generateImage({
        provider: 'openai',
        model: 'gpt-image-1.5',
        apiKey: 'sk-test',
        prompt: 'A botanical sketch',
        aspectRatio: '16:9',
      }));

      assert.equal(seenUrl, 'https://api.openai.com/v1/images/generations');
      assert.equal(seenBody.model, 'gpt-image-1.5');
      assert.equal(seenBody.size, '1536x1024');
      assert.equal(seenBody.output_format, 'png');
      assert.deepEqual(out.bytes, PNG_BYTES);
    });

    await check('OpenAI gpt-image-* with referenceImage posts multipart FormData to /v1/images/edits', async () => {
      let seenUrl, seenBody;
      const out = await withStubbedFetch(async (url, opts) => {
        seenUrl = url;
        seenBody = opts.body;
        return {
          ok: true,
          status: 200,
          json: async () => ({ data: [{ b64_json: PNG_B64 }] }),
        };
      }, () => generateImage({
        provider: 'openai',
        model: 'gpt-image-1.5',
        apiKey: 'sk-test',
        prompt: 'Turn into watercolor',
        aspectRatio: '1:1',
        referenceImage: { bytes: PNG_BYTES, mimeType: 'image/png', filename: 'sketch.png' },
      }));

      assert.equal(seenUrl, 'https://api.openai.com/v1/images/edits');
      assert.ok(seenBody instanceof FormData, 'body should be FormData');
      assert.equal(seenBody.get('model'), 'gpt-image-1.5');
      assert.equal(seenBody.get('prompt'), 'Turn into watercolor');
      assert.ok(seenBody.get('image'), 'image field present');
      assert.deepEqual(out.bytes, PNG_BYTES);
    });

    console.log('\n2. executeGenerateImage executor (Drive save, mute, QC, guardrail, reference)...');

    const user = dal.createUser({ googleId: `mm05-test-${Date.now()}`, email: 'mm05@test.local' });
    userId = user.id;
    const conv = dal.createConversation(userId, { title: 'Art Session' });

    let uploadSeq = 0;
    const driveMock = {
      ...drive,
      ensureConversationFolder: async () => 'folder_conv_mm05',
      uploadFile: async (_auth, { name }) => ({ id: `drive_img_${++uploadSeq}`, name }),
      downloadFileBytes: async () => PNG_BYTES,
    };
    drive.ensureConversationFolder = driveMock.ensureConversationFolder;

    await check('saves full-res image to Drive, mutes from active_files, and returns vision QC image', async () => {
      const ctx = {
        userId,
        conversationId: conv.id,
        imageModel: { provider: 'openai', model: 'gpt-image-1.5' },
        turnImageGenCount: 0,
        _deps: {
          generateImage: async () => ({ bytes: PNG_BYTES, mimeType: 'image/png' }),
          getDecryptedApiKey: () => 'sk-test',
          resolveToolDriveAuth: () => ({ auth: { mock: true }, unavailable: null }),
          drive: driveMock,
        },
      };
      const res = await executeGenerateImage({ prompt: 'A glass teacup', filename: 'teacup.png' }, ctx);
      assert.ok(!res.isError, res.content);
      assert.equal(ctx.turnImageGenCount, 1);
      assert.equal(res.display.kind, 'generated_image');
      assert.equal(res.display.filename, 'teacup.png');
      assert.ok(res.image && res.image.mimeType === 'image/png' && res.image.base64Data === PNG_B64);

      const files = dal.listConversationFiles(conv.id);
      assert.equal(files.length, 1);
      assert.equal(files[0].filename, 'teacup.png');
      assert.equal(files[0].inject_mode, 'mute');
    });

    await check('enforces MAX_PER_TURN = 2 guardrail and rejects 3rd call without calling upstream', async () => {
      let called = 0;
      const ctx = {
        userId,
        conversationId: conv.id,
        imageModel: { provider: 'openai', model: 'gpt-image-1.5' },
        turnImageGenCount: MAX_PER_TURN,
        _deps: {
          generateImage: async () => { called++; return { bytes: PNG_BYTES, mimeType: 'image/png' }; },
          getDecryptedApiKey: () => 'sk-test',
          resolveToolDriveAuth: () => ({ auth: { mock: true }, unavailable: null }),
          drive: driveMock,
        },
      };
      const res = await executeGenerateImage({ prompt: 'Third attempt' }, ctx);
      assert.equal(res.isError, true);
      assert.equal(called, 0);
      assert.match(res.content, /limit reached/i);
    });

    await check('loads reference_image from conversation Drive store and passes bytes upstream', async () => {
      let receivedRef = null;
      const ctx = {
        userId,
        conversationId: conv.id,
        imageModel: { provider: 'google', model: 'gemini-3.1-flash-image-preview' },
        turnImageGenCount: 0,
        _deps: {
          generateImage: async (opts) => { receivedRef = opts.referenceImage; return { bytes: PNG_BYTES, mimeType: 'image/png' }; },
          getDecryptedApiKey: () => 'g-key',
          resolveToolDriveAuth: () => ({ auth: { mock: true }, unavailable: null }),
          drive: driveMock,
        },
      };
      const res = await executeGenerateImage({
        prompt: 'Add steam rising from the teacup',
        reference_image: 'teacup.png',
        filename: 'teacup-steam.png',
      }, ctx);
      assert.ok(!res.isError, res.content);
      assert.ok(receivedRef && receivedRef.filename === 'teacup.png');
      assert.deepEqual(receivedRef.bytes, PNG_BYTES);
    });

    await check('rejects reference_image cleanly when configured model is Imagen (no reference support)', async () => {
      const ctx = {
        userId,
        conversationId: conv.id,
        imageModel: { provider: 'google', model: 'imagen-4.0-generate-001' },
        turnImageGenCount: 0,
        _deps: {
          generateImage: async () => { throw new Error('should not run'); },
          getDecryptedApiKey: () => 'g-key',
          resolveToolDriveAuth: () => ({ auth: { mock: true }, unavailable: null }),
          drive: driveMock,
        },
      };
      const res = await executeGenerateImage({
        prompt: 'Edit this',
        reference_image: 'teacup.png',
      }, ctx);
      assert.equal(res.isError, true);
      assert.match(res.content, /does not support reference_image/i);
    });

    await check('omits inline vision QC payload when image exceeds MAX_QC_IMAGE_BYTES', async () => {
      const huge = Buffer.alloc(MAX_QC_IMAGE_BYTES + 16, 0xab);
      const ctx = {
        userId,
        conversationId: conv.id,
        imageModel: { provider: 'openai', model: 'gpt-image-1.5' },
        turnImageGenCount: 0,
        _deps: {
          generateImage: async () => ({ bytes: huge, mimeType: 'image/png' }),
          getDecryptedApiKey: () => 'sk-test',
          resolveToolDriveAuth: () => ({ auth: { mock: true }, unavailable: null }),
          drive: driveMock,
        },
      };
      const res = await executeGenerateImage({ prompt: 'Huge render', filename: 'huge.png' }, ctx);
      assert.ok(!res.isError);
      assert.equal(res.image, undefined);
      assert.equal(res.display.sizeBytes, huge.length);
    });

    console.log('\n3. Vision QC tool results across Anthropic, Gemini, OpenAI + Gemini direct image config...');

    const sampleCall = [{ id: 'tc_1', name: 'generate_image', input: { prompt: 'x' } }];
    const sampleResult = [{
      content: 'Generated "teacup.png".',
      isError: false,
      image: { mimeType: 'image/png', base64Data: PNG_B64 },
    }];

    await check('Anthropic buildToolResultMessage embeds text + base64 image block inside tool_result content array', () => {
      const msg = anthropic.buildToolResultMessage(sampleCall, sampleResult);
      assert.equal(msg.role, 'user');
      assert.equal(msg.content[0].type, 'tool_result');
      assert.ok(Array.isArray(msg.content[0].content));
      assert.equal(msg.content[0].content[0].type, 'text');
      assert.equal(msg.content[0].content[1].type, 'image');
      assert.equal(msg.content[0].content[1].source.data, PNG_B64);
    });

    await check('Gemini buildToolResultMessage embeds functionResponse + inline_data part', () => {
      const msg = gemini.buildToolResultMessage(sampleCall, sampleResult);
      assert.equal(msg.role, 'user');
      assert.equal(msg.parts.length, 2);
      assert.ok(msg.parts[0].functionResponse);
      assert.equal(msg.parts[1].inline_data.mime_type, 'image/png');
      assert.equal(msg.parts[1].inline_data.data, PNG_B64);
    });

    await check('OpenAI buildToolResultMessage embeds input_text + input_image inside function_call_output', () => {
      const msg = openai.buildToolResultMessage(sampleCall, sampleResult);
      assert.equal(msg.role, 'user');
      assert.equal(msg._openaiItems.length, 1);
      assert.equal(msg._openaiItems[0].type, 'function_call_output');
      assert.ok(Array.isArray(msg._openaiItems[0].output));
      assert.equal(msg._openaiItems[0].output[0].type, 'input_text');
      assert.equal(msg._openaiItems[0].output[1].type, 'input_image');
      assert.equal(msg._openaiItems[0].output[1].image_url, `data:image/png;base64,${PNG_B64}`);
    });

    await check('Gemini buildRequestBody adds responseModalities only for native image chat models', () => {
      const imgBody = gemini.buildRequestBody({
        model: 'gemini-3.1-flash-image-preview',
        messages: [{ role: 'user', content: 'Draw a star' }],
      });
      assert.deepEqual(imgBody.generationConfig.responseModalities, ['TEXT', 'IMAGE']);

      const textBody = gemini.buildRequestBody({
        model: 'gemini-2.5-flash',
        messages: [{ role: 'user', content: 'Hi' }],
      });
      assert.equal(textBody.generationConfig.responseModalities, undefined);
    });

    console.log('\n4. resolveImageGenConfig & resolveAdvertisedTools precedence...');

    await check('requires both configured imageModel + provider key + persona/convo opt-in', () => {
      const persona = dal.createPersona(userId, {
        name: 'Illustrator',
        systemPrompt: 'Draws.',
        modelConfig: { imageGenEnabled: true },
      });
      const c = dal.createConversation(userId, { title: 'Draw', personaId: persona.id });

      // No imageModel configured yet → disabled
      let cfg = resolveImageGenConfig(userId, c);
      assert.equal(cfg.enabled, false);

      // Configure imageModel, but still no API key for openai → disabled
      dal.upsertSettings(userId, { imageModel: { provider: 'openai', model: 'gpt-image-1.5' } });
      cfg = resolveImageGenConfig(userId, c);
      assert.equal(cfg.enabled, false);

      // Add OpenAI API key → enabled via persona default
      dal.upsertApiKey(userId, 'openai', encrypt('sk-dummy-test-key'));
      cfg = resolveImageGenConfig(userId, c);
      assert.equal(cfg.enabled, true);
      assert.deepEqual(cfg.imageModel, { provider: 'openai', model: 'gpt-image-1.5' });

      // Conversation override OFF beats persona ON
      const cOff = dal.updateConversation(c.id, userId, { imageGenEnabled: false });
      cfg = resolveImageGenConfig(userId, cOff);
      assert.equal(cfg.enabled, false);

      // Advertised tools include generate_image only when enabled
      const offNames = resolveAdvertisedTools(false, false, false).map((t) => t.name);
      const onNames = resolveAdvertisedTools(false, false, true).map((t) => t.name);
      assert.ok(!offNames.includes('generate_image'));
      assert.ok(onNames.includes('generate_image'));
    });

    console.log('\n5. MM Pass 1: session_state media listing, activeMediaTurns & visual read_file...');

    await check('buildSessionState lists chat media filenames when conversation has images', () => {
      const ss = buildSessionState({ conversationId: conv.id });
      assert.match(ss, /Media in this chat:.*teacup\.png/);
      assert.match(ss, /teacup-steam\.png/);
    });

    await check('collectRecentGeneratedMedia respects activeMediaTurns window & 0 disables', () => {
      const files = dal.listConversationFiles(conv.id);
      const f1 = files.find((f) => f.filename === 'teacup.png');
      const f2 = files.find((f) => f.filename === 'teacup-steam.png');
      dal.createMessage(conv.id, { role: 'user', content: 'draw 1' });
      dal.createMessage(conv.id, {
        role: 'assistant',
        content: 'here is 1',
        attachments: [{ type: 'generated', fileId: f1.id, fileName: f1.filename, mimeType: 'image/png' }],
      });
      dal.createMessage(conv.id, { role: 'user', content: 'draw 2' });
      dal.createMessage(conv.id, {
        role: 'assistant',
        content: 'here is 2',
        attachments: [{ type: 'generated', fileId: f2.id, fileName: f2.filename, mimeType: 'image/png' }],
      });
      dal.createMessage(conv.id, { role: 'user', content: 'chat' });
      dal.createMessage(conv.id, { role: 'assistant', content: 'no image here' });

      assert.equal(collectRecentGeneratedMedia(userId, conv.id, 0).length, 0);
      assert.equal(collectRecentGeneratedMedia(userId, conv.id, 1).length, 0);
      const win2 = collectRecentGeneratedMedia(userId, conv.id, 2);
      assert.equal(win2.length, 1);
      assert.equal(win2[0].filename, 'teacup-steam.png');
      const win3 = collectRecentGeneratedMedia(userId, conv.id, 3);
      assert.equal(win3.length, 2);
      assert.deepEqual(win3.map((b) => b.filename), ['teacup.png', 'teacup-steam.png']);
    });

    await check('executeReadFile returns inline vision image block for image files', async () => {
      drive.getAuthForUser = () => ({ mock: true });
      drive.downloadFileBytes = async () => PNG_BYTES;
      const res = await executeReadFile({ filename: 'teacup.png' }, {
        userId,
        workspace: null,
        project: null,
        conversationId: conv.id,
      });
      assert.ok(!res.isError, res.content);
      assert.ok(res.image && res.image.mimeType === 'image/png' && res.image.base64Data === PNG_B64);
    });

    console.log('\n6. U-06 image generation usage capture across providers...');

    await check('generateImage normalises token & per-image usage across Imagen, Gemini native image, and OpenAI gpt-image-*', async () => {
      const imagenOut = await withStubbedFetch(async () => ({
        ok: true,
        status: 200,
        json: async () => ({ predictions: [{ bytesBase64Encoded: PNG_B64, mimeType: 'image/png' }] }),
      }), () => generateImage({
        provider: 'google',
        model: 'imagen-4.0-generate-001',
        apiKey: 'g-key',
        prompt: 'A quiet courtyard',
      }));
      assert.equal(imagenOut.usage.imagesGenerated, 1);
      assert.equal(imagenOut.usage.inputTokens, 0);

      const geminiImgOut = await withStubbedFetch(async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/png', data: PNG_B64 } }] } }],
          usageMetadata: {
            promptTokenCount: 140,
            cachedContentTokenCount: 40,
            candidatesTokenCount: 1120,
            candidatesTokensDetails: [{ modality: 'IMAGE', tokenCount: 1120 }],
          },
        }),
      }), () => generateImage({
        provider: 'google',
        model: 'gemini-3.1-flash-image-preview',
        apiKey: 'g-key',
        prompt: 'A sunlit room',
      }));
      assert.equal(geminiImgOut.usage.inputTokens, 100, 'uncached input tokens');
      assert.equal(geminiImgOut.usage.cacheRead, 40);
      assert.equal(geminiImgOut.usage.outputTokens, 1120);
      assert.equal(geminiImgOut.usage.imageOutputTokens, 1120);
      assert.equal(geminiImgOut.usage.imagesGenerated, 1);

      const openaiImgOut = await withStubbedFetch(async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          data: [{ b64_json: PNG_B64 }],
          usage: {
            input_tokens: 110,
            output_tokens: 4180,
            input_tokens_details: {
              text_tokens: 30,
              image_tokens: 80,
              cached_tokens: 10,
            },
            output_tokens_details: {
              text_tokens: 20,
              image_tokens: 4160,
            },
          },
        }),
      }), () => generateImage({
        provider: 'openai',
        model: 'gpt-image-1.5',
        apiKey: 'sk-test',
        prompt: 'Edit sketch',
      }));
      assert.equal(openaiImgOut.usage.inputTokens, 100, '110 - 10 cached');
      assert.equal(openaiImgOut.usage.cacheRead, 10);
      assert.equal(openaiImgOut.usage.imageInputTokens, 80);
      assert.equal(openaiImgOut.usage.outputTokens, 4180);
      assert.equal(openaiImgOut.usage.imageOutputTokens, 4160);
      assert.equal(openaiImgOut.usage.imagesGenerated, 1);
    });

    await check('executeGenerateImage records kind=image_gen usage_events row even if Drive upload fails later', async () => {
      const usageConv = dal.createConversation(userId, { title: 'Image Usage Conv' });
      const ctx = {
        userId,
        conversationId: usageConv.id,
        turnOrdinal: 3,
        round: 1,
        imageModel: { provider: 'google', model: 'gemini-3.1-flash-image-preview' },
        turnImageGenCount: 0,
        _deps: {
          generateImage: async () => ({
            bytes: PNG_BYTES,
            mimeType: 'image/png',
            usage: {
              inputTokens: 85,
              outputTokens: 1120,
              cacheRead: 0,
              cacheWrite: 0,
              thinkingTokens: 0,
              imageInputTokens: 0,
              imageOutputTokens: 1120,
              imagesGenerated: 1,
              raw: { promptTokenCount: 85, candidatesTokenCount: 1120 },
            },
          }),
          getDecryptedApiKey: () => 'g-key',
          resolveToolDriveAuth: () => ({ auth: { mock: true }, unavailable: null }),
          drive: driveMock,
        },
      };
      const okRes = await executeGenerateImage({ prompt: 'A brass compass', filename: 'compass.png' }, ctx);
      assert.ok(!okRes.isError, okRes.content);

      const rows = dal.listUsageEvents(usageConv.id);
      assert.equal(rows.length, 1);
      assert.equal(rows[0].kind, 'image_gen');
      assert.equal(rows[0].user_id, userId);
      assert.equal(rows[0].provider, 'google');
      assert.equal(rows[0].model, 'gemini-3.1-flash-image-preview');
      assert.equal(rows[0].turn, 3);
      assert.equal(rows[0].round, 1);
      assert.equal(rows[0].input_tokens, 85);
      assert.equal(rows[0].image_output_tokens, 1120);
      assert.equal(rows[0].images_generated, 1);

      // Even if Drive upload rejects AFTER the paid upstream generation ran, usage is still recorded
      await assert.rejects(
        () => executeGenerateImage({ prompt: 'Drive fails after paid gen' }, {
          ...ctx,
          turnImageGenCount: 1,
          _deps: {
            ...ctx._deps,
            drive: {
              ...driveMock,
              uploadFile: async () => { throw new Error('Drive quota exceeded'); },
            },
          },
        }),
        /Drive quota exceeded/
      );
      assert.equal(dal.listUsageEvents(usageConv.id).length, 2, 'billed upstream call recorded despite later Drive failure');
    });

  } finally {
    Object.assign(drive, realDrive);
    if (userId) {
      db.prepare('DELETE FROM users WHERE id = ?').run(userId);
    }
    closeDb();
  }

  console.log('\n' + '='.repeat(60));
  if (failures > 0) {
    console.log(`FAILED: ${failures} check(s) failed`);
    process.exit(1);
  }
  console.log('All MM-05 image generation tests passed!');
  console.log('='.repeat(60));
})();
