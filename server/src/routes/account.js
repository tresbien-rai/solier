/**
 * Account Danger Zone Routes (QoL Pass 3)
 *
 * Protected endpoints for destructive account-level actions, each gated behind
 * explicit typed confirmation phrases (`CLEAR CHATS`, `RESET`, `DELETE`):
 *   - POST   /api/account/clear-chats  - Clear conversations & Drive Chats folder
 *   - POST   /api/account/reset        - Factory reset (re-seeds Soli + defaults)
 *   - DELETE /api/account              - Delete account, Drive root, and sign out
 */

const express = require('express');
const config = require('../config');
const dal = require('../db/dal');
const drive = require('../utils/drive');
const { authenticate } = require('../middleware/authenticate');
const { asyncHandler } = require('../middleware/errorHandler');
const AppError = require('../utils/AppError');
const { logger } = require('../utils/logger');
const { deletePersonaImages, deleteUserAvatarImage } = require('./avatars');

const router = express.Router();
router.use(authenticate);

async function bestEffortDriveCleanup(userId, fn) {
  try {
    const auth = drive.getAuthForUser(userId);
    return await fn(auth);
  } catch (err) {
    logger.warn({ userId, msg: err.message }, 'Best-effort Drive cleanup skipped/failed during account action');
    return false;
  }
}

function cleanupAllPersonaImages(userId) {
  try {
    const personas = dal.getPersonasByUser(userId);
    for (const p of personas) {
      deletePersonaImages(p.id);
    }
  } catch (err) {
    logger.warn({ userId, msg: err.message }, 'Best-effort persona image cleanup failed');
  }
  try {
    deleteUserAvatarImage(userId);
  } catch (err) {
    logger.warn({ userId, msg: err.message }, 'Best-effort user profile avatar cleanup failed');
  }
}

router.post('/clear-chats', asyncHandler(async (req, res) => {
  const userId = req.user.userId;
  const confirm = String(req.body?.confirm || '').trim().toUpperCase();
  if (confirm !== 'CLEAR CHATS') {
    throw AppError.validation('Please type CLEAR CHATS to confirm.')
      .withI18n('errors.server.accountConfirmPhrase', { phrase: 'CLEAR CHATS' });
  }

  const driveCleaned = await bestEffortDriveCleanup(userId, (auth) => drive.trashChatsFolder(auth));
  dal.clearUserConversations(userId);
  logger.info({ userId, driveCleaned }, 'Cleared all conversations for user');
  res.json({ cleared: true, driveCleaned });
}));

router.post('/reset', asyncHandler(async (req, res) => {
  const userId = req.user.userId;
  const confirm = String(req.body?.confirm || '').trim().toUpperCase();
  if (confirm !== 'RESET') {
    throw AppError.validation('Please type RESET to confirm.')
      .withI18n('errors.server.accountConfirmPhrase', { phrase: 'RESET' });
  }

  const keepApiKeys = req.body?.keepApiKeys !== false;
  cleanupAllPersonaImages(userId);
  const driveCleaned = await bestEffortDriveCleanup(userId, (auth) => drive.trashAppRootFolder(auth));
  dal.resetUserAccount(userId, { keepApiKeys });
  logger.info({ userId, keepApiKeys, driveCleaned }, 'Factory-reset user account');
  res.json({ reset: true, keepApiKeys, driveCleaned });
}));

router.delete('/', asyncHandler(async (req, res) => {
  const userId = req.user.userId;
  const confirm = String(req.body?.confirm || '').trim().toUpperCase();
  if (confirm !== 'DELETE') {
    throw AppError.validation('Please type DELETE to confirm.')
      .withI18n('errors.server.accountConfirmPhrase', { phrase: 'DELETE' });
  }

  cleanupAllPersonaImages(userId);
  const driveCleaned = await bestEffortDriveCleanup(userId, (auth) => drive.trashAppRootFolder(auth));
  dal.deleteUser(userId);

  res.clearCookie('token', {
    httpOnly: true,
    secure: !config.isDev,
    sameSite: 'lax',
  });

  logger.info({ userId, driveCleaned }, 'Deleted user account');
  res.json({ deleted: true, driveCleaned });
}));

module.exports = router;
