/**
 * Google Drive Utility (Phase 1)
 *
 * Builds an authenticated google.auth.OAuth2 client from a user's stored
 * (encrypted) Drive tokens, transparently refreshing the access token when it
 * expires and persisting the new one. Exposes small helpers for the file/folder
 * operations the Projects feature needs.
 *
 * Scope note: the app uses the `drive.file` OAuth scope, which only grants
 * access to files/folders the app itself created or opened. That is exactly the
 * model here — the app owns a `Tessera/projects/...` folder tree. Do NOT
 * expect to browse the user's whole Drive.
 *
 * All Drive failures are wrapped in `AppError.drive()`. Tokens are never logged.
 */

const { Readable } = require('node:stream');
const { google } = require('googleapis');

const config = require('../config');
const dal = require('../db/dal');
const { encrypt, decrypt } = require('./encryption');
const AppError = require('./AppError');
const { logger } = require('./logger');

// App folder layout on the user's Drive (root name is configurable; see config).
const APP_ROOT_FOLDER = config.driveRootFolder;
const LEGACY_ROOT_FOLDER = 'Tessera';
const PROJECTS_FOLDER = 'projects';
const AVATARS_FOLDER = 'Avatars';
const FOLDER_MIME = 'application/vnd.google-apps.folder';

/**
 * Escape a value for use inside a Drive query string literal.
 * Drive query literals are single-quoted; backslashes and single quotes must
 * be escaped to avoid breaking the query (or query injection via filenames).
 * @param {string} value
 * @returns {string}
 */
function escapeQueryValue(value) {
  return String(value).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

/**
 * Build a bare OAuth2 client configured with this app's credentials.
 * @returns {import('google-auth-library').OAuth2Client}
 */
function buildOAuthClient() {
  return new google.auth.OAuth2(
    config.google.clientId,
    config.google.clientSecret,
    config.google.redirectUri
  );
}

/**
 * Build an authenticated OAuth2 client for a user from their stored, encrypted
 * Drive tokens. Wires automatic persistence of refreshed tokens via the
 * client's `tokens` event (fired by google-auth-library on refresh).
 *
 * @param {string} userId - The user's UUID
 * @returns {import('google-auth-library').OAuth2Client}
 * @throws {AppError} If the user is missing or Drive is not connected
 */
function getAuthForUser(userId) {
  const user = dal.findUserById(userId);
  if (!user) {
    throw AppError.auth('User not found').withI18n('errors.server.authUserNotFound');
  }
  if (!user.drive_token && !user.drive_refresh) {
    throw AppError.drive('Google Drive is not connected. Please reconnect your account.')
      .withI18n('errors.server.driveNotConnected');
  }

  let accessToken = '';
  let refreshToken = '';
  try {
    accessToken = user.drive_token ? decrypt(user.drive_token) : '';
    refreshToken = user.drive_refresh ? decrypt(user.drive_refresh) : '';
  } catch {
    logger.error({ userId }, 'Failed to decrypt stored Drive tokens');
    throw AppError.drive('Stored Google Drive credentials are invalid. Please reconnect your account.')
      .withI18n('errors.server.driveInvalidCredentials');
  }

  const auth = buildOAuthClient();
  auth.setCredentials({
    access_token: accessToken || undefined,
    refresh_token: refreshToken || undefined,
  });

  // Persist refreshed tokens (encrypted at rest). google-auth-library emits
  // `tokens` whenever it refreshes the access token. The refresh token is only
  // present on first authorization / rotation, so keep the existing one
  // otherwise.
  auth.on('tokens', (tokens) => {
    try {
      if (!tokens.access_token && !tokens.refresh_token) return;
      dal.updateUserDriveTokens(userId, {
        driveToken: tokens.access_token ? encrypt(tokens.access_token) : user.drive_token,
        driveRefresh: tokens.refresh_token ? encrypt(tokens.refresh_token) : user.drive_refresh,
      });
      logger.info({ userId }, 'Refreshed and persisted Drive access token');
    } catch (err) {
      logger.error({ userId, msg: err.message }, 'Failed to persist refreshed Drive tokens');
    }
  });

  return auth;
}

/**
 * Force a token refresh using the client's refresh token. Used after a 401.
 * Clearing the access token makes getAccessToken() refresh via the refresh
 * token (which also fires the `tokens` event → persistence).
 * @param {import('google-auth-library').OAuth2Client} auth
 * @throws {AppError} If there is no refresh token to refresh with
 */
async function forceRefresh(auth) {
  const refreshToken = auth.credentials?.refresh_token;
  if (!refreshToken) {
    throw AppError.drive('Google Drive session expired and cannot be refreshed. Please reconnect your account.')
      .withI18n('errors.server.driveSessionUnrefreshable');
  }
  auth.setCredentials({ refresh_token: refreshToken });
  await auth.getAccessToken();
}

/**
 * Extract the HTTP status code (if numeric) from a googleapis / gaxios error.
 * @param {any} err
 * @returns {number|undefined}
 */
function driveErrorStatus(err) {
  const status = err?.response?.status ?? err?.code;
  return typeof status === 'number' ? status : undefined;
}

/**
 * Extract the Google API error reason (e.g. 'storageQuotaExceeded',
 * 'rateLimitExceeded', 'invalid_grant') if present.
 * @param {any} err
 * @returns {string}
 */
function driveErrorReason(err) {
  const r =
    err?.errors?.[0]?.reason ||
    err?.response?.data?.error?.errors?.[0]?.reason ||
    (typeof err?.response?.data?.error === 'string' ? err.response.data.error : '');
  return typeof r === 'string' ? r : '';
}

/**
 * Determine whether an error from googleapis is an auth/expiry failure.
 * @param {any} err
 * @returns {boolean}
 */
function isAuthError(err) {
  return driveErrorStatus(err) === 401;
}

const TRANSIENT_NET_CODES = new Set([
  'ENOTFOUND',
  'ECONNRESET',
  'ETIMEDOUT',
  'EAI_AGAIN',
  'ECONNREFUSED',
]);

const RATE_LIMIT_REASONS = new Set([
  'rateLimitExceeded',
  'userRateLimitExceeded',
  'sharingRateLimitExceeded',
]);

/**
 * Wrap a non-AppError Drive failure as an AppError.drive() worded by cause,
 * logging context without leaking tokens.
 * @param {any} err
 * @param {string} label
 * @returns {AppError}
 */
function wrapDriveError(err, label) {
  if (err instanceof AppError) return err;
  const status = driveErrorStatus(err);
  const reason = driveErrorReason(err);
  const netCode = typeof err?.code === 'string' ? err.code : '';
  logger.error(
    { label, status: status ?? (netCode || undefined), reason: reason || undefined, msg: err?.message },
    'Google Drive operation failed'
  );

  if (status === 401 || reason === 'invalid_grant' || /invalid_grant/i.test(err?.message || '')) {
    return AppError.drive('Google Drive session expired. Please reconnect your account.')
      .withI18n('errors.server.driveSessionExpired');
  }
  if (status === 404) {
    return AppError.drive(
      `That file is no longer in Google Drive (it may have been deleted or moved outside ${config.brand}).`
    ).withI18n('errors.server.driveFileMissing', { brand: config.brand });
  }
  if (status === 403 && reason === 'storageQuotaExceeded') {
    return AppError.drive('Your Google Drive storage is full.')
      .withI18n('errors.server.driveQuotaFull');
  }
  if (status === 429 || (status === 403 && RATE_LIMIT_REASONS.has(reason))) {
    return AppError.drive('Google Drive is temporarily rate-limiting requests. Try again in a moment.')
      .withI18n('errors.server.driveRateLimited');
  }
  if (status === 403) {
    return AppError.drive('Google Drive denied access to that file. Please check permissions or reconnect your account.')
      .withI18n('errors.server.driveAccessDenied');
  }
  if ((status !== undefined && status >= 500 && status <= 599) || TRANSIENT_NET_CODES.has(netCode)) {
    return AppError.drive('Google Drive is temporarily unreachable. Try again in a moment.')
      .withI18n('errors.server.driveUnreachable');
  }
  return AppError.drive('Google Drive returned an unexpected error. Try again in a moment.')
    .withI18n('errors.server.driveUnexpected');
}

/**
 * Run a Drive operation with one automatic refresh-and-retry on a 401.
 * @template T
 * @param {import('google-auth-library').OAuth2Client} auth
 * @param {string} label - Operation name (for logging)
 * @param {(drive: import('googleapis').drive_v3.Drive) => Promise<T>} fn
 * @returns {Promise<T>}
 */
async function execute(auth, label, fn) {
  const drive = google.drive({ version: 'v3', auth });
  try {
    return await fn(drive);
  } catch (err) {
    if (isAuthError(err)) {
      logger.info({ label }, 'Drive access token rejected; refreshing and retrying once');
      try {
        // forceRefresh is inside the try so a failed refresh (e.g. the refresh
        // token was revoked → invalid_grant) is also wrapped as a DRIVE_ERROR,
        // surfacing the "reconnect your account" path instead of a generic 500.
        await forceRefresh(auth);
        return await fn(drive);
      } catch (retryErr) {
        throw wrapDriveError(retryErr, label);
      }
    }
    throw wrapDriveError(err, label);
  }
}

// =============================================================================
// Folder helpers
// =============================================================================

/**
 * Find a folder by name under a given parent (or My Drive root).
 * @param {import('google-auth-library').OAuth2Client} auth
 * @param {string} name
 * @param {string|null} parentId - Parent folder id, or null for root
 * @returns {Promise<{id: string, name: string}|null>}
 */
function findFolder(auth, name, parentId) {
  return execute(auth, 'findFolder', async (drive) => {
    let q = `name='${escapeQueryValue(name)}' and mimeType='${FOLDER_MIME}' and trashed=false`;
    q += parentId ? ` and '${escapeQueryValue(parentId)}' in parents` : " and 'root' in parents";
    const res = await drive.files.list({
      q,
      fields: 'files(id, name)',
      spaces: 'drive',
      pageSize: 1,
    });
    return res.data.files?.[0] || null;
  });
}

/**
 * Create a folder under a given parent (or My Drive root).
 * @param {import('google-auth-library').OAuth2Client} auth
 * @param {string} name
 * @param {string|null} [parentId] - Parent folder id, or null for root
 * @returns {Promise<string>} The new folder's id
 */
function createFolder(auth, name, parentId = null) {
  return execute(auth, 'createFolder', async (drive) => {
    const requestBody = { name, mimeType: FOLDER_MIME };
    if (parentId) requestBody.parents = [parentId];
    const res = await drive.files.create({ requestBody, fields: 'id' });
    return res.data.id;
  });
}

/**
 * Find a folder by name under a parent, creating it if absent (idempotent).
 * @param {import('google-auth-library').OAuth2Client} auth
 * @param {string} name
 * @param {string|null} parentId
 * @returns {Promise<string>} The folder's id
 */
async function ensureFolder(auth, name, parentId) {
  const existing = await findFolder(auth, name, parentId);
  return existing ? existing.id : createFolder(auth, name, parentId);
}

/**
 * Rename a Drive file or folder in place (preserving its fileId and all children).
 * @param {import('google-auth-library').OAuth2Client} auth
 * @param {string} fileId
 * @param {string} newName
 * @returns {Promise<{id: string, name: string}>}
 */
function renameFile(auth, fileId, newName) {
  return execute(auth, 'renameFile', async (drive) => {
    const res = await drive.files.update({
      fileId,
      requestBody: { name: newName },
      fields: 'id, name',
    });
    return { id: res.data.id || fileId, name: res.data.name || newName };
  });
}

/**
 * Find the app's root folder in My Drive. Looks up `APP_ROOT_FOLDER` ("Solier")
 * first; if absent and `APP_ROOT_FOLDER !== 'Tessera'`, falls back to the legacy
 * `'Tessera'` folder and (when `migrate: true`) renames it in place so all
 * existing project, workspace, download, and chat folder IDs keep working.
 * @param {import('google-auth-library').OAuth2Client} auth
 * @param {{ migrate?: boolean }} [opts]
 * @returns {Promise<{id: string, name: string}|null>}
 */
async function findAppRootFolder(auth, { migrate = false } = {}) {
  const current = await findFolder(auth, APP_ROOT_FOLDER, null);
  if (current) return current;
  if (APP_ROOT_FOLDER !== LEGACY_ROOT_FOLDER) {
    const legacy = await findFolder(auth, LEGACY_ROOT_FOLDER, null);
    if (legacy) {
      if (migrate) {
        await renameFile(auth, legacy.id, APP_ROOT_FOLDER);
        logger.info({ folderId: legacy.id, from: LEGACY_ROOT_FOLDER, to: APP_ROOT_FOLDER }, 'Migrated Drive root folder from legacy name to current brand');
        return { id: legacy.id, name: APP_ROOT_FOLDER };
      }
      return legacy;
    }
  }
  return null;
}

/**
 * Ensure the app's root Drive folder exists (`Solier`), seamlessly renaming any
 * legacy `Tessera` root folder in place instead of creating a duplicate.
 * @param {import('google-auth-library').OAuth2Client} auth
 * @returns {Promise<string>} The root folder id
 */
async function ensureAppRootFolder(auth) {
  const existing = await findAppRootFolder(auth, { migrate: true });
  return existing ? existing.id : createFolder(auth, APP_ROOT_FOLDER, null);
}

/**
 * Ensure the app's legacy folder tree exists: `{driveRootFolder}/projects/`.
 * Retained for back-compat with Phase-1 projects created before the Workspace
 * Restructure (and as a fallback parent for a project with no workspace).
 * Idempotent.
 * @param {import('google-auth-library').OAuth2Client} auth
 * @returns {Promise<{rootId: string, projectsId: string}>}
 */
async function ensureAppFolders(auth) {
  const rootId = await ensureAppRootFolder(auth);
  const projectsId = await ensureFolder(auth, PROJECTS_FOLDER, rootId);
  return { rootId, projectsId };
}

/**
 * Ensure a workspace's folder exists at `{driveRootFolder}/{name}/` and return
 * its id (Workspace Restructure layout: `Solier/<Workspace>/<Project>/`).
 * Idempotent — safe to call whenever a workspace's folder id is needed.
 * @param {import('google-auth-library').OAuth2Client} auth
 * @param {string} name - The workspace name
 * @returns {Promise<string>} The workspace folder's id
 */
async function ensureWorkspaceFolder(auth, name) {
  const rootId = await ensureAppRootFolder(auth);
  return ensureFolder(auth, name, rootId);
}

/**
 * Ensure the `{driveRootFolder}/Downloads/` folder exists and return its id
 * (Track A): the destination for tool-created files when the chat is unfiled
 * (no project, no workspace). Idempotent, like the other ensure* helpers.
 * @param {import('google-auth-library').OAuth2Client} auth
 * @returns {Promise<string>} The Downloads folder's id
 */
async function ensureDownloadsFolder(auth) {
  const rootId = await ensureAppRootFolder(auth);
  return ensureFolder(auth, 'Downloads', rootId);
}

/**
 * Ensure the per-conversation folder `{driveRootFolder}/Chats/<conversationId>/`
 * exists and return its id (File Collaboration, FC-01): the destination for
 * files a chat creates, kept apart from the curated project/workspace folders so
 * chat scratch output never clutters the knowledge base. Idempotent via
 * find-or-create, so no `drive_folder_id` column is needed on conversations —
 * the conversation id is a stable, unique folder name.
 * @param {import('google-auth-library').OAuth2Client} auth
 * @param {string} conversationId
 * @returns {Promise<string>} The conversation folder's id
 */
async function ensureConversationFolder(auth, conversationId) {
  if (!conversationId) {
    throw AppError.validation('A conversation is required to store chat files.');
  }
  const rootId = await ensureAppRootFolder(auth);
  const chatsId = await ensureFolder(auth, 'Chats', rootId);
  return ensureFolder(auth, String(conversationId), chatsId);
}

/**
 * Find (without creating) the per-conversation folder
 * `{driveRootFolder}/Chats/<conversationId>/` and return its id, or null if any
 * segment of the path is absent. The find-only counterpart to
 * `ensureConversationFolder`, used to trash a chat's Drive folder when the
 * conversation is deleted (File Collaboration cleanup) — deletion must never
 * create folders as a side effect.
 * @param {import('google-auth-library').OAuth2Client} auth
 * @param {string} conversationId
 * @returns {Promise<string|null>} The conversation folder's id, or null
 */
async function findConversationFolder(auth, conversationId) {
  if (!conversationId) return null;
  const root = await findAppRootFolder(auth, { migrate: false });
  if (!root) return null;
  const chats = await findFolder(auth, 'Chats', root.id);
  if (!chats) return null;
  const folder = await findFolder(auth, String(conversationId), chats.id);
  return folder ? folder.id : null;
}

/**
 * Find and move Drive's `Chats` folder to Trash without creating anything.
 * Used by Settings -> Danger Zone "Clear all chats".
 * @param {import('google-auth-library').OAuth2Client} auth
 * @returns {Promise<boolean>} true if a Chats folder was found and trashed
 */
async function trashChatsFolder(auth) {
  const root = await findAppRootFolder(auth, { migrate: false });
  if (!root) return false;
  const chats = await findFolder(auth, 'Chats', root.id);
  if (!chats) return false;
  return trashFile(auth, chats.id);
}

/**
 * Check synchronously whether a user account has stored Google Drive OAuth
 * credentials (distinguishing real Google-authenticated accounts from local
 * `ALLOW_DEV_LOGIN` or future offline desktop accounts).
 * @param {string} userId
 * @returns {boolean}
 */
function userHasDriveConfigured(userId) {
  if (!userId) return false;
  const user = dal.findUserById(userId);
  return Boolean(user && (user.drive_token || user.drive_refresh));
}

/**
 * Format a clean, human-readable Drive subfolder name for a persona inside
 * `Solier/Avatars/`, tagged with an 8-char ID suffix so renames never orphan it.
 * @param {string} personaId
 * @param {string} [personaName]
 * @returns {string}
 */
function formatPersonaAvatarFolderName(personaId, personaName = '') {
  const shortId = String(personaId || '').slice(0, 8);
  const clean = String(personaName || 'Persona')
    .replace(/[\r\n/\\]+/g, ' ')
    .trim()
    .slice(0, 48) || 'Persona';
  return `${clean} (${shortId})`;
}

/**
 * Ensure `{driveRootFolder}/Avatars/` exists and return its folder id.
 * @param {import('google-auth-library').OAuth2Client} auth
 * @returns {Promise<string>}
 */
async function ensureAvatarsRootFolder(auth) {
  const rootId = await ensureAppRootFolder(auth);
  return ensureFolder(auth, AVATARS_FOLDER, rootId);
}

/**
 * Find `{driveRootFolder}/Avatars/` without creating folders.
 * @param {import('google-auth-library').OAuth2Client} auth
 * @returns {Promise<string|null>}
 */
async function findAvatarsRootFolder(auth) {
  const root = await findAppRootFolder(auth, { migrate: false });
  if (!root) return null;
  const avatars = await findFolder(auth, AVATARS_FOLDER, root.id);
  return avatars ? avatars.id : null;
}

/**
 * Find a persona's subfolder inside `Solier/Avatars/` by its `(<shortId>)`
 * suffix (tolerant of persona display-name changes), without creating anything.
 * @param {import('google-auth-library').OAuth2Client} auth
 * @param {string} avatarsRootId
 * @param {string} personaId
 * @returns {Promise<{id: string, name: string}|null>}
 */
async function findPersonaAvatarSubfolder(auth, avatarsRootId, personaId) {
  const shortId = String(personaId || '').slice(0, 8);
  if (!shortId) return null;
  const suffix = `(${shortId})`;
  const entries = await listFiles(auth, avatarsRootId);
  const match = entries.find((f) => f.mimeType === FOLDER_MIME && typeof f.name === 'string' && f.name.endsWith(suffix));
  return match ? { id: match.id, name: match.name } : null;
}

/**
 * Ensure `Solier/Avatars/<PersonaName> (<shortId>)/` exists, renaming an
 * existing subfolder in place if the persona's display name changed.
 * @param {import('google-auth-library').OAuth2Client} auth
 * @param {string} personaId
 * @param {string} [personaName]
 * @returns {Promise<string>}
 */
async function ensurePersonaAvatarsFolder(auth, personaId, personaName = '') {
  const avatarsRootId = await ensureAvatarsRootFolder(auth);
  const desiredName = formatPersonaAvatarFolderName(personaId, personaName);
  const existing = await findPersonaAvatarSubfolder(auth, avatarsRootId, personaId);
  if (existing) {
    if (existing.name !== desiredName) {
      await renameFile(auth, existing.id, desiredName);
    }
    return existing.id;
  }
  return createFolder(auth, desiredName, avatarsRootId);
}

/**
 * Find and move a persona's `Solier/Avatars/<PersonaName> (<shortId>)/` folder
 * to Drive Trash without creating any folders.
 * @param {import('google-auth-library').OAuth2Client} auth
 * @param {string} personaId
 * @returns {Promise<boolean>}
 */
async function trashPersonaAvatarsFolder(auth, personaId) {
  const avatarsRootId = await findAvatarsRootFolder(auth);
  if (!avatarsRootId) return false;
  const existing = await findPersonaAvatarSubfolder(auth, avatarsRootId, personaId);
  if (!existing) return false;
  return trashFile(auth, existing.id);
}

/**
 * Find and move the app's root Drive folder(s) (`Solier` and/or legacy `Tessera`)
 * to Trash without creating anything. Used by Factory Reset and Delete Account.
 * @param {import('google-auth-library').OAuth2Client} auth
 * @returns {Promise<boolean>} true if at least one root folder was trashed
 */
async function trashAppRootFolder(auth) {
  let trashedAny = false;
  const names = APP_ROOT_FOLDER === LEGACY_ROOT_FOLDER
    ? [APP_ROOT_FOLDER]
    : [APP_ROOT_FOLDER, LEGACY_ROOT_FOLDER];
  for (const name of names) {
    const folder = await findFolder(auth, name, null);
    if (folder) {
      const ok = await trashFile(auth, folder.id);
      if (ok) trashedAny = true;
    }
  }
  return trashedAny;
}

// =============================================================================
// Row-aware folder helpers (shared by the project/workspace routes and the
// Track A tool executors — moved here from routes/projects.js in P2-01)
// =============================================================================

/**
 * Whether a stored folder id still names a usable folder: false if it was
 * deleted (404) or sits in the trash. A stored id goes stale when the user
 * removes the folder in Drive itself, and every upload into it then fails, so
 * the row-aware helpers below check before trusting it.
 * @param {import('google-auth-library').OAuth2Client} auth
 * @param {string} folderId
 * @returns {Promise<boolean>}
 */
function folderIsLive(auth, folderId) {
  return execute(auth, 'folderIsLive', async (drive) => {
    try {
      const res = await drive.files.get({ fileId: folderId, fields: 'id, trashed' });
      return !res.data.trashed;
    } catch (err) {
      // Only "gone" is an answer; anything else (a 401 to refresh on, an
      // outage) propagates to execute() as before.
      if ((err?.response?.status ?? err?.code) === 404) return false;
      throw err;
    }
  });
}

/**
 * Ensure a workspace row has a backing Drive folder, persisting its id if just
 * created (or re-created because the stored one was deleted or trashed).
 * Returns the folder id.
 * @param {import('google-auth-library').OAuth2Client} auth
 * @param {string} userId
 * @param {Object} workspace - workspaces row
 * @returns {Promise<string>} The workspace folder id
 */
async function ensureWorkspaceFolderId(auth, userId, workspace) {
  if (workspace.drive_folder_id) {
    if (await folderIsLive(auth, workspace.drive_folder_id)) return workspace.drive_folder_id;
    logger.warn({ userId, workspaceId: workspace.id }, 'Workspace Drive folder is gone; re-creating it');
  }
  const folderId = await ensureWorkspaceFolder(auth, workspace.name);
  dal.updateWorkspace(workspace.id, userId, { driveFolderId: folderId });
  workspace.drive_folder_id = folderId;
  return folderId;
}

/**
 * Ensure a project row has a backing Drive folder under its workspace
 * (`{root}/<Workspace>/<Project>/`), persisting its id if just created (or
 * re-created because the stored one was deleted or trashed). Falls back to the
 * legacy `{root}/projects/` folder for an orphan project that has no
 * workspace. Returns the folder id. Requires a working Drive auth.
 * @param {import('google-auth-library').OAuth2Client} auth
 * @param {string} userId
 * @param {Object} project - projects row
 * @returns {Promise<string>} The project folder id
 */
async function ensureProjectFolderId(auth, userId, project) {
  if (project.drive_folder_id) {
    if (await folderIsLive(auth, project.drive_folder_id)) return project.drive_folder_id;
    logger.warn({ userId, projectId: project.id }, 'Project Drive folder is gone; re-creating it');
  }

  let parentId = null;
  if (project.workspace_id) {
    const workspace = dal.getWorkspaceById(project.workspace_id, userId);
    if (workspace) {
      parentId = await ensureWorkspaceFolderId(auth, userId, workspace);
    }
  }
  if (!parentId) {
    const { projectsId } = await ensureAppFolders(auth);
    parentId = projectsId;
  }

  const folderId = await createFolder(auth, project.name, parentId);
  dal.updateProject(project.id, userId, { driveFolderId: folderId });
  project.drive_folder_id = folderId;
  return folderId;
}

// =============================================================================
// File helpers
// =============================================================================

/**
 * Upload a file into a Drive folder.
 * @param {import('google-auth-library').OAuth2Client} auth
 * @param {Object} params
 * @param {string} params.name - Filename
 * @param {string} [params.mimeType] - MIME type
 * @param {string} params.parentId - Destination folder id
 * @param {Buffer|import('stream').Readable} params.data - File contents
 * @returns {Promise<{id: string, name: string, size: string, mimeType: string}>}
 */
function uploadFile(auth, { name, mimeType, parentId, data }) {
  return execute(auth, 'uploadFile', async (drive) => {
    const media = {
      mimeType: mimeType || 'application/octet-stream',
      body: Buffer.isBuffer(data) ? Readable.from(data) : data,
    };
    const requestBody = { name };
    if (parentId) requestBody.parents = [parentId];
    const res = await drive.files.create({
      requestBody,
      media,
      fields: 'id, name, size, mimeType',
    });
    return res.data;
  });
}

/**
 * Download a file's raw bytes.
 * @param {import('google-auth-library').OAuth2Client} auth
 * @param {string} fileId
 * @returns {Promise<Buffer>}
 */
function downloadFileBytes(auth, fileId) {
  return execute(auth, 'downloadFileBytes', async (drive) => {
    const res = await drive.files.get(
      { fileId, alt: 'media' },
      { responseType: 'arraybuffer' }
    );
    return Buffer.from(res.data);
  });
}

/**
 * Download a file and decode it as UTF-8 text.
 * @param {import('google-auth-library').OAuth2Client} auth
 * @param {string} fileId
 * @returns {Promise<string>}
 */
async function downloadFileText(auth, fileId) {
  const buffer = await downloadFileBytes(auth, fileId);
  return buffer.toString('utf8');
}

/**
 * Permanently delete a file (skips the trash). Used when removing an individual
 * project file.
 * @param {import('google-auth-library').OAuth2Client} auth
 * @param {string} fileId
 * @returns {Promise<boolean>}
 */
function deleteFile(auth, fileId) {
  return execute(auth, 'deleteFile', async (drive) => {
    try {
      await drive.files.delete({ fileId });
    } catch (err) {
      // Already deleted outside the app — let callers clean up their DB row.
      if (driveErrorStatus(err) === 404) return false;
      throw err;
    }
    return true;
  });
}

/**
 * Move a file into a different folder (File Collaboration, FC-05): reparent it
 * onto `destFolderId`, detaching it from its current parent(s). Keeps the same
 * Drive file id. Used by move_file to relocate a file's bytes when it is
 * promoted between scopes, so e.g. deleting the source chat later can't trash a
 * file that now lives in a project.
 * @param {import('google-auth-library').OAuth2Client} auth
 * @param {string} fileId
 * @param {string} destFolderId
 * @returns {Promise<boolean>}
 */
function moveFileToFolder(auth, fileId, destFolderId) {
  return execute(auth, 'moveFileToFolder', async (drive) => {
    const cur = await drive.files.get({ fileId, fields: 'parents' });
    const removeParents = (cur.data.parents || []).join(',');
    await drive.files.update({
      fileId,
      addParents: destFolderId,
      removeParents: removeParents || undefined,
      fields: 'id, parents',
    });
    return true;
  });
}

/**
 * Move a file/folder to the trash (recoverable). Used when deleting a project,
 * so the user can recover its files from Drive's trash.
 * @param {import('google-auth-library').OAuth2Client} auth
 * @param {string} fileId
 * @returns {Promise<boolean>}
 */
function trashFile(auth, fileId) {
  return execute(auth, 'trashFile', async (drive) => {
    try {
      await drive.files.update({ fileId, requestBody: { trashed: true } });
    } catch (err) {
      // Already deleted outside the app — treat as already gone.
      if (driveErrorStatus(err) === 404) return false;
      throw err;
    }
    return true;
  });
}

/**
 * List non-trashed files directly inside a folder.
 * @param {import('google-auth-library').OAuth2Client} auth
 * @param {string} parentId - Folder id
 * @returns {Promise<Array<{id, name, mimeType, size, createdTime}>>}
 */
function listFiles(auth, parentId) {
  return execute(auth, 'listFiles', async (drive) => {
    const q = `'${escapeQueryValue(parentId)}' in parents and trashed=false`;
    const files = [];
    let pageToken;
    do {
      const res = await drive.files.list({
        q,
        fields: 'nextPageToken, files(id, name, mimeType, size, createdTime)',
        spaces: 'drive',
        pageToken,
        pageSize: 100,
      });
      files.push(...(res.data.files || []));
      pageToken = res.data.nextPageToken;
    } while (pageToken);
    return files;
  });
}

module.exports = {
  getAuthForUser,
  userHasDriveConfigured,
  formatPersonaAvatarFolderName,
  findAppRootFolder,
  ensureAppRootFolder,
  ensureAppFolders,
  ensureAvatarsRootFolder,
  findAvatarsRootFolder,
  ensurePersonaAvatarsFolder,
  trashPersonaAvatarsFolder,
  ensureWorkspaceFolder,
  ensureWorkspaceFolderId,
  ensureProjectFolderId,
  ensureDownloadsFolder,
  ensureConversationFolder,
  findConversationFolder,
  createFolder,
  renameFile,
  uploadFile,
  downloadFileText,
  downloadFileBytes,
  deleteFile,
  trashFile,
  trashChatsFolder,
  trashAppRootFolder,
  moveFileToFolder,
  listFiles,
  wrapDriveError,
};
