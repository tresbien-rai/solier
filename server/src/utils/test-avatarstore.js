/**
 * Unified Avatar Storage & sharp WebP Optimization Tests (OI-04)
 *
 * Covers:
 *   1. Reference parsing & path-traversal rejection (`builtin:*`, `drive:*`, `local`).
 *   2. `sharp` (`libwebp` / `cwebp`) optimization:
 *      - Downscales oversized >2048px PNGs to <=2048px WebP with alpha preserved.
 *      - Zero lossy double-compression passthrough on Soli's 2048x2048 WebP portrait.
 *      - Multi-frame animated GIF preservation (never flattened to 1 frame).
 *   3. Local/offline storage mode (`userHasDriveConfigured === false`):
 *      - Stores directly on local disk without touching Drive; detects stale missing files.
 *   4. Hybrid Google Drive (`Solier/Avatars/<Name> (<shortId>)/`) + Local Cache mode:
 *      - Uploads to Drive subfolder, caches locally, deletes replaced Drive file IDs,
 *        re-hydrates missing cache files on read (deduplicating concurrent downloads),
 *        distinguishes Drive 404 (`stale`) from transient 503 (`DRIVE_ERROR` preserved),
 *        and fails cleanly when Drive rejects an upload on a Drive-backed account.
 *
 * Run with: node src/utils/test-avatarstore.js
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const sharp = require('sharp');

const AppError = require('./AppError');
const { formatPersonaAvatarFolderName } = require('./drive');
const {
  AVATAR_MAX_EDGE,
  BUILTIN_AVATARS_DIR,
  parseAvatarRef,
  formatDriveAvatarRef,
  optimizeAvatarImage,
  saveStoredAvatar,
  resolveStoredAvatarFile,
  removeStoredAvatarRef,
  removePersonaAvatarAssets,
} = require('./avatarStore');

let failures = 0;
async function check(label, fn) {
  try {
    await fn();
    console.log(`   ✓ ${label}`);
  } catch (err) {
    failures++;
    console.error(`   ✗ ${label}\n      ${err.stack || err.message}`);
  }
}

/** Minimal valid 2-frame 2x2 animated GIF89a bytes. */
function makeTwoFrameAnimatedGif() {
  return Buffer.from([
    // Header: GIF89a
    0x47, 0x49, 0x46, 0x38, 0x39, 0x61,
    // Logical Screen Descriptor: 2x2, Global Color Table (2 colors)
    0x02, 0x00, 0x02, 0x00, 0x80, 0x00, 0x00,
    // Global Color Table: black, white
    0x00, 0x00, 0x00, 0xff, 0xff, 0xff,
    // Netscape 2.0 loop extension
    0x21, 0xff, 0x0b, 0x4e, 0x45, 0x54, 0x53, 0x43, 0x41, 0x50, 0x45, 0x32, 0x2e, 0x30,
    0x03, 0x01, 0x00, 0x00, 0x00,
    // Frame 1 Graphic Control Extension (100ms)
    0x21, 0xf9, 0x04, 0x00, 0x0a, 0x00, 0x00, 0x00,
    // Frame 1 Image Descriptor (0,0 2x2) + LZW data
    0x2c, 0x00, 0x00, 0x00, 0x00, 0x02, 0x00, 0x02, 0x00, 0x00,
    0x02, 0x02, 0x44, 0x01, 0x00,
    // Frame 2 Graphic Control Extension (100ms)
    0x21, 0xf9, 0x04, 0x00, 0x0a, 0x00, 0x00, 0x00,
    // Frame 2 Image Descriptor (0,0 2x2) + LZW data
    0x2c, 0x00, 0x00, 0x00, 0x00, 0x02, 0x00, 0x02, 0x00, 0x00,
    0x02, 0x02, 0x4c, 0x01, 0x00,
    // Trailer
    0x3b,
  ]);
}

function createMockDrive({ connected = true } = {}) {
  const files = new Map();
  const folders = new Map();
  const trashedFolders = new Set();
  let nextId = 1;
  let downloadCalls = 0;
  let failUploads = false;
  let failDownloadsWith = null;

  return {
    state: {
      files,
      folders,
      trashedFolders,
      get downloadCalls() { return downloadCalls; },
      set failUploads(v) { failUploads = v; },
      set failDownloadsWith(err) { failDownloadsWith = err; },
    },
    api: {
      userHasDriveConfigured: () => connected,
      getAuthForUser: () => ({ mockAuth: true }),
      ensureAvatarsRootFolder: async () => 'folder_avatars_root',
      ensurePersonaAvatarsFolder: async (_auth, personaId, personaName) => {
        const key = String(personaId).slice(0, 8);
        const folderId = `folder_p_${key}`;
        folders.set(folderId, { id: folderId, name: formatPersonaAvatarFolderName(personaId, personaName) });
        return folderId;
      },
      trashPersonaAvatarsFolder: async (_auth, personaId) => {
        const key = String(personaId).slice(0, 8);
        const folderId = `folder_p_${key}`;
        if (!folders.has(folderId)) return false;
        trashedFolders.add(folderId);
        folders.delete(folderId);
        return true;
      },
      uploadFile: async (_auth, { name, mimeType, parentId, data }) => {
        if (failUploads) {
          throw AppError.drive('Google Drive is temporarily unreachable. Try again in a moment.')
            .withI18n('errors.server.driveUnreachable');
        }
        const id = `drv_file_${nextId++}`;
        files.set(id, { id, name, mimeType, parentId, data: Buffer.from(data) });
        return { id, name, mimeType, size: String(data.length) };
      },
      downloadFileBytes: async (_auth, fileId) => {
        downloadCalls += 1;
        // Yield a tick so concurrent callers overlap and test inflight deduplication
        await new Promise((r) => setTimeout(r, 15));
        if (failDownloadsWith) throw failDownloadsWith;
        const entry = files.get(fileId);
        if (!entry) {
          throw AppError.drive('That file is no longer in Google Drive.')
            .withI18n('errors.server.driveFileMissing', { brand: 'Solier' });
        }
        return Buffer.from(entry.data);
      },
      deleteFile: async (_auth, fileId) => {
        return files.delete(fileId);
      },
    },
  };
}

(async () => {
  console.log('='.repeat(60));
  console.log('Unified Avatar Store & sharp WebP Tests (OI-04)');
  console.log('='.repeat(60));

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'solier-avatarstore-'));

  try {
    console.log('\n1. Reference parsing & guards...');
    await check('parses builtin, drive, and local refs and rejects traversal', () => {
      assert.deepEqual(parseAvatarRef('builtin:soli/neutral.webp'), {
        kind: 'builtin',
        ref: 'builtin:soli/neutral.webp',
        builtinRel: 'soli/neutral.webp',
      });
      assert.deepEqual(parseAvatarRef(formatDriveAvatarRef('1AbC_-99', 'p1_expr_happy.webp')), {
        kind: 'drive',
        ref: 'drive:1AbC_-99:p1_expr_happy.webp',
        driveFileId: '1AbC_-99',
        cacheFilename: 'p1_expr_happy.webp',
      });
      assert.deepEqual(parseAvatarRef('p1_avatar.webp'), {
        kind: 'local',
        ref: 'p1_avatar.webp',
        cacheFilename: 'p1_avatar.webp',
      });
      assert.equal(parseAvatarRef(''), null);
      assert.equal(parseAvatarRef('builtin:../../.env').kind, 'invalid');
      assert.equal(parseAvatarRef('drive:abc:../escape.webp').kind, 'invalid');
      assert.equal(parseAvatarRef('../escape.png').kind, 'invalid');
    });

    console.log('\n2. sharp (libwebp / cwebp) optimization...');
    await check('downscales oversized >2048px RGBA PNG to <=2048px WebP with alpha intact', async () => {
      const bigPng = await sharp({
        create: {
          width: 2600,
          height: 1950,
          channels: 4,
          background: { r: 215, g: 160, b: 120, alpha: 0.75 },
        },
      }).png().toBuffer();

      const opt = await optimizeAvatarImage(bigPng);
      assert.equal(opt.mimeType, 'image/webp');
      assert.equal(opt.ext, '.webp');
      assert.equal(opt.passthrough, false);

      const meta = await sharp(opt.buffer).metadata();
      assert.equal(meta.format, 'webp');
      assert.equal(meta.width, AVATAR_MAX_EDGE);
      assert.equal(meta.height, 1536);
      assert.equal(meta.hasAlpha, true);
    });

    await check('passes through Soli 2048x2048 WebP byte-for-byte without lossy re-encoding', async () => {
      const soliNeutral = fs.readFileSync(path.join(BUILTIN_AVATARS_DIR, 'soli/neutral.webp'));
      const opt = await optimizeAvatarImage(soliNeutral);
      assert.equal(opt.passthrough, true);
      assert.equal(opt.mimeType, 'image/webp');
      assert.equal(Buffer.compare(opt.buffer, soliNeutral), 0, 'exact original bytes preserved');
    });

    await check('preserves multi-frame animated GIF without flattening frames', async () => {
      const gif = makeTwoFrameAnimatedGif();
      const opt = await optimizeAvatarImage(gif);
      assert.equal(opt.animated, true);
      const meta = await sharp(opt.buffer, { animated: true }).metadata();
      assert.equal(meta.pages, 2, 'both animation frames preserved');
    });

    console.log('\n3. Local / offline PC mode (no Google Drive configured)...');
    await check('stores locally without Drive and marks deleted file as stale', async () => {
      const localDir = path.join(tmpDir, 'local-mode');
      const mock = createMockDrive({ connected: false });
      const png = await sharp({
        create: { width: 320, height: 320, channels: 3, background: { r: 80, g: 110, b: 160 } },
      }).png().toBuffer();

      const saved = await saveStoredAvatar({
        userId: 'dev-user',
        buffer: png,
        cacheBaseName: 'p_local_avatar',
        driveTarget: { scope: 'persona', personaId: 'p_local', personaName: 'Local', filenameBase: 'avatar' },
        driveApi: mock.api,
        avatarsDir: localDir,
      });

      assert.equal(saved.ref, 'p_local_avatar.webp');
      assert.equal(saved.driveFileId, null);
      assert.equal(mock.state.files.size, 0);

      const resolved = await resolveStoredAvatarFile({
        userId: 'dev-user',
        ref: saved.ref,
        driveApi: mock.api,
        avatarsDir: localDir,
      });
      assert.equal(resolved.status, 'ok');
      assert.ok(fs.existsSync(resolved.filePath));

      fs.unlinkSync(resolved.filePath);
      const afterDelete = await resolveStoredAvatarFile({
        userId: 'dev-user',
        ref: saved.ref,
        driveApi: mock.api,
        avatarsDir: localDir,
      });
      assert.equal(afterDelete.status, 'stale');
    });

    console.log('\n4. Hybrid Google Drive (Solier/Avatars/) + Local Cache...');
    await check('groups by persona subfolder, replaces old Drive file, deduplicates cache-miss re-hydration, and fails cleanly on Drive outage', async () => {
      const hybridDir = path.join(tmpDir, 'hybrid-mode');
      const mock = createMockDrive({ connected: true });
      const personaId = '9f8e7d6c-1111-2222-3333-444455556666';

      const png1 = await sharp({
        create: { width: 400, height: 400, channels: 3, background: { r: 200, g: 120, b: 90 } },
      }).png().toBuffer();

      const first = await saveStoredAvatar({
        userId: 'g-user',
        buffer: png1,
        cacheBaseName: `${personaId}_expr_happy`,
        driveTarget: { scope: 'persona', personaId, personaName: 'Vega', filenameBase: 'happy' },
        driveApi: mock.api,
        avatarsDir: hybridDir,
      });

      assert.match(first.ref, /^drive:drv_file_1:/);
      assert.equal(mock.state.folders.get('folder_p_9f8e7d6c').name, 'Vega (9f8e7d6c)');
      assert.equal(mock.state.files.get('drv_file_1').name, 'happy.webp');
      assert.ok(fs.existsSync(path.join(hybridDir, first.cacheFilename)));

      // Replace expression art after persona rename -> renames folder & deletes old Drive file
      const png2 = await sharp({
        create: { width: 420, height: 420, channels: 3, background: { r: 90, g: 160, b: 210 } },
      }).png().toBuffer();
      const second = await saveStoredAvatar({
        userId: 'g-user',
        buffer: png2,
        cacheBaseName: `${personaId}_expr_happy`,
        driveTarget: { scope: 'persona', personaId, personaName: 'Vega Prime', filenameBase: 'happy' },
        previousRef: first.ref,
        driveApi: mock.api,
        avatarsDir: hybridDir,
      });

      assert.equal(mock.state.files.has('drv_file_1'), false, 'replaced Drive file deleted');
      assert.equal(mock.state.files.has('drv_file_2'), true);
      assert.equal(mock.state.folders.get('folder_p_9f8e7d6c').name, 'Vega Prime (9f8e7d6c)');

      // Simulate container restart / LRU eviction by deleting local cache file,
      // then fire 3 concurrent reads -> exactly 1 Drive download re-hydrates all 3!
      fs.unlinkSync(path.join(hybridDir, second.cacheFilename));
      const [r1, r2, r3] = await Promise.all([
        resolveStoredAvatarFile({ userId: 'g-user', ref: second.ref, driveApi: mock.api, avatarsDir: hybridDir }),
        resolveStoredAvatarFile({ userId: 'g-user', ref: second.ref, driveApi: mock.api, avatarsDir: hybridDir }),
        resolveStoredAvatarFile({ userId: 'g-user', ref: second.ref, driveApi: mock.api, avatarsDir: hybridDir }),
      ]);
      assert.equal(r1.status, 'ok');
      assert.equal(r2.status, 'ok');
      assert.equal(r3.status, 'ok');
      assert.equal(mock.state.downloadCalls, 1, 'concurrent cache-miss downloads deduplicated');
      assert.ok(fs.existsSync(path.join(hybridDir, second.cacheFilename)), 'cache re-hydrated on disk');

      // Transient Drive 503 on cache miss throws DRIVE_ERROR (never reports stale!)
      fs.unlinkSync(path.join(hybridDir, second.cacheFilename));
      mock.state.failDownloadsWith = AppError.drive('Temporarily unreachable').withI18n('errors.server.driveUnreachable');
      await assert.rejects(
        () => resolveStoredAvatarFile({ userId: 'g-user', ref: second.ref, driveApi: mock.api, avatarsDir: hybridDir }),
        (err) => err.code === 'DRIVE_ERROR'
      );
      mock.state.failDownloadsWith = null;

      // Drive 404 (file deleted in Google Drive) reports `stale` so caller self-heals DB
      await removeStoredAvatarRef({ userId: 'g-user', ref: second.ref, driveApi: mock.api, avatarsDir: hybridDir });
      const missingRes = await resolveStoredAvatarFile({ userId: 'g-user', ref: second.ref, driveApi: mock.api, avatarsDir: hybridDir });
      assert.equal(missingRes.status, 'stale');

      // Drive upload outage fails cleanly instead of silently falling back to local disk
      mock.state.failUploads = true;
      await assert.rejects(
        () => saveStoredAvatar({
          userId: 'g-user',
          buffer: png2,
          cacheBaseName: `${personaId}_avatar`,
          driveTarget: { scope: 'persona', personaId, personaName: 'Vega Prime', filenameBase: 'avatar' },
          driveApi: mock.api,
          avatarsDir: hybridDir,
        }),
        (err) => err.code === 'DRIVE_ERROR'
      );
      assert.equal(fs.existsSync(path.join(hybridDir, `${personaId}_avatar.webp`)), false);

      // Persona deletion trashes the persona's Drive subfolder
      const removed = await removePersonaAvatarAssets({
        userId: 'g-user',
        personaId,
        driveApi: mock.api,
        avatarsDir: hybridDir,
      });
      assert.equal(removed.driveTrashed, true);
      assert.ok(mock.state.trashedFolders.has('folder_p_9f8e7d6c'));
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  console.log('\n' + '='.repeat(60));
  if (failures > 0) {
    console.error(`${failures} check(s) FAILED`);
    process.exit(1);
  }
  console.log('All Unified Avatar Store & sharp WebP tests passed!');
  console.log('='.repeat(60));
})();
