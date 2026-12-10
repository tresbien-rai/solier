/**
 * Native PDF working-file injection tests (MM-03, CF-02b)
 *
 * Verifies that enabled PDF knowledge files are injected natively as visual
 * `document` blocks for pdf-capable models (Anthropic, Gemini, OpenAI) inside
 * the cached leading context turn, bounded by per-file and per-request byte
 * caps, with automatic `pdf-parse` text fallback when oversized or disabled.
 *
 * Run: node src/utils/test-nativepdf.js (part of `npm test`).
 */

const assert = require('node:assert');
const drive = require('./drive');
const projectContext = require('./projectContext');
const { assembleProviderInput } = require('../routes/chat');
const anthropic = require('../providers/anthropic');
const gemini = require('../providers/gemini');
const openai = require('../providers/openai');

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
  console.log('Native PDF Working-File Tests (MM-03)');
  console.log('='.repeat(60));

  const origGetAuth = drive.getAuthForUser;
  const origDownload = drive.downloadFileBytes;

  const pdfBytes = Buffer.from('%PDF-1.4\nFAKE_VISUAL_PDF_BYTES');
  const bigPdfBytes = Buffer.alloc(1024, 0x25);
  const txtBytes = Buffer.from('Plain text notes');

  drive.getAuthForUser = () => ({ fake: true });
  drive.downloadFileBytes = async (_auth, driveId) => {
    if (driveId === 'drv-pdf-small') return pdfBytes;
    if (driveId === 'drv-pdf-big') return bigPdfBytes;
    if (driveId === 'drv-txt') return txtBytes;
    throw new Error(`Unexpected driveId ${driveId}`);
  };

  try {
    const container = { id: 'proj-1', name: 'Architecture' };
    const smallPdf = { id: 'f-1', filename: 'blueprint.pdf', mime_type: 'application/pdf', size_bytes: pdfBytes.length, drive_file_id: 'drv-pdf-small' };
    const bigPdf = { id: 'f-2', filename: 'manual.pdf', mime_type: 'application/pdf', size_bytes: bigPdfBytes.length, drive_file_id: 'drv-pdf-big' };
    const txtFile = { id: 'f-3', filename: 'notes.txt', mime_type: 'text/plain', size_bytes: txtBytes.length, drive_file_id: 'drv-txt' };

    await check('gatherFileTexts emits native document block for small PDF and keeps text files inline', async () => {
      projectContext._pdfBytesCache.clear();
      projectContext._textCache.clear();
      const nativePdf = { enabled: true, maxFileBytes: 500, remainingBytes: 500 };
      const res = await projectContext._gatherFileTexts('u1', container, [smallPdf, txtFile], 50000, new Map(), { nativePdf });

      assert.strictEqual(res.nativeDocuments.length, 1);
      assert.deepStrictEqual(res.nativeDocuments[0], {
        type: 'document',
        filename: 'blueprint.pdf',
        source: { type: 'base64', media_type: 'application/pdf', data: pdfBytes.toString('base64') },
      });
      assert.strictEqual(nativePdf.remainingBytes, 500 - pdfBytes.length);
      assert.ok(res.sections[0].includes('blueprint.pdf'));
      assert.ok(res.sections[0].includes('Attached natively as a PDF'));
      assert.ok(res.sections[1].includes('Plain text notes'));
    });

    await check('previewOnly emits lightweight descriptor without downloading bytes', async () => {
      let called = false;
      const prev = drive.downloadFileBytes;
      drive.downloadFileBytes = async () => { called = true; return pdfBytes; };
      try {
        const nativePdf = { enabled: true, previewOnly: true, maxFileBytes: 500, remainingBytes: 500 };
        const res = await projectContext._gatherFileTexts('u1', container, [smallPdf], 50000, new Map(), { nativePdf });
        assert.strictEqual(called, false);
        assert.strictEqual(res.nativeDocuments.length, 1);
        assert.strictEqual(res.nativeDocuments[0].type, 'text');
        assert.ok(res.nativeDocuments[0].text.includes('blueprint.pdf'));
      } finally {
        drive.downloadFileBytes = prev;
      }
    });

    await check('oversized PDF falls back to text extraction with clear note', async () => {
      // Seed textCache for the big PDF so we don't rely on pdf-parse parsing fake bytes.
      projectContext._textCache.set('drv-pdf-big', { text: 'Extracted fallback text', expires: Date.now() + 60000 });
      const nativePdf = { enabled: true, maxFileBytes: 200, remainingBytes: 10000 };
      const res = await projectContext._gatherFileTexts('u1', container, [bigPdf], 50000, new Map(), { nativePdf });

      assert.strictEqual(res.nativeDocuments.length, 0);
      assert.ok(res.sections[0].includes('exceeded the native visual size limit'));
      assert.ok(res.sections[0].includes('Extracted fallback text'));
    });

    await check('assembleProviderInput puts native PDFs inside the leading cached turn across all 3 providers', () => {
      const nativeDoc = {
        type: 'document',
        filename: 'blueprint.pdf',
        source: { type: 'base64', media_type: 'application/pdf', data: pdfBytes.toString('base64') },
      };
      const assembled = assembleProviderInput(
        { text: '<project_context>### File: blueprint.pdf</project_context>', nativeDocuments: [nativeDoc] },
        'You are helpful.',
        [{ role: 'user', content: 'Explain page 1' }],
        [],
        false,
        {}
      );
      // Leading cached user turn carries [document, text], followed by ack, then real user turn.
      assert.strictEqual(assembled.messages[0].role, 'user');
      assert.ok(Array.isArray(assembled.messages[0].content));
      assert.strictEqual(assembled.messages[0].content[0].type, 'document');
      assert.strictEqual(assembled.messages[0].content[1].type, 'text');
      assert.strictEqual(assembled.messages[1].role, 'assistant');
      assert.strictEqual(assembled.messages[2].role, 'user');

      // Anthropic wire shape + cache breakpoint on leading cached turn
      // (Anthropic uses `title`, and rejects `filename` with a 400!)
      const aBody = anthropic.buildRequestBody({ model: 'claude-sonnet-5-5', messages: assembled.messages, systemPrompt: assembled.system, modelParams: {} });
      assert.strictEqual(aBody.messages[0].content[0].type, 'document');
      assert.strictEqual(aBody.messages[0].content[0].title, 'blueprint.pdf');
      assert.ok(!('filename' in aBody.messages[0].content[0]), 'Anthropic document block must not carry raw filename');
      assert.strictEqual(aBody.messages[1].content[0].cache_control?.type, 'ephemeral');

      // Gemini wire shape
      const gBody = gemini.buildRequestBody({ model: 'gemini-4-argon', messages: assembled.messages, systemPrompt: assembled.system, modelParams: {} });
      assert.strictEqual(gBody.contents[0].parts[0].inline_data?.mime_type, 'application/pdf');

      // OpenAI Responses API wire shape
      const oBody = openai.buildRequestBody({ model: 'gpt-6.2-sol', messages: assembled.messages, systemPrompt: assembled.system, modelParams: {} });
      assert.strictEqual(oBody.input[0].content[0].type, 'input_file');
      assert.strictEqual(oBody.input[0].content[0].filename, 'blueprint.pdf');
    });

    await check('assembleProviderInput keeps plain string leading turn when no native PDFs exist', () => {
      const assembled = assembleProviderInput(
        { text: '<project_context>Notes</project_context>', nativeDocuments: [] },
        'You are helpful.',
        [{ role: 'user', content: 'Hi' }],
        [],
        false,
        {}
      );
      assert.strictEqual(typeof assembled.messages[0].content, 'string');
    });
  } finally {
    drive.getAuthForUser = origGetAuth;
    drive.downloadFileBytes = origDownload;
    projectContext._pdfBytesCache.clear();
    projectContext._textCache.clear();
  }

  console.log('');
  if (failures > 0) {
    console.error(`${failures} native-PDF test(s) FAILED`);
    process.exit(1);
  }
  console.log('='.repeat(60));
  console.log('All native-PDF tests passed!');
  console.log('='.repeat(60));
})();
