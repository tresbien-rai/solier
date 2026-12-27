/**
 * Memory Library & Container Notes Routes (MEM-02, docs/design/MEMORY_SYSTEM_DESIGN.md D1–D3)
 *
 * Endpoints:
 * - GET    /api/memories                         - List/search memory topics (`personaId`, `workspaceId`, `projectId`, `tier`, `author`, `q`, `sort`)
 * - GET    /api/memories/:id                     - Fetch a single topic + its revision history
 * - POST   /api/memories                         - Create a topic (`personaId`, `workspaceId`, or `projectId`)
 * - PUT    /api/memories/:id                     - Update a topic (appends revision snapshot + diff)
 * - DELETE /api/memories/:id                     - Delete a topic (records undoable delete revision)
 * - GET    /api/memories/:id/revisions           - List revision history for a topic
 * - POST   /api/memories/:id/restore             - Restore a topic to a chosen revision (`target: 'snapshot' | 'before'`)
 * - POST   /api/memories/revisions/:revId/undo   - 1-click Undo for a revision (`create` / `update` / `delete`)
 */

const express = require('express');
const dal = require('../db/dal');
const { authenticate } = require('../middleware/authenticate');
const { asyncHandler } = require('../middleware/errorHandler');
const AppError = require('../utils/AppError');
const { runMemoryTidy } = require('../utils/memoryMaintenance');

const router = express.Router();
router.use(authenticate);

const VALID_TIERS = new Set(['all', 'general', 'shared', 'personal']);
const VALID_SORTS = new Set(['recent', 'title', 'author', 'relevance']);

function validateOptionalEntityOwnership(userId, { personaId, workspaceId, projectId, subjectPersonaId }) {
  if (personaId) {
    const p = dal.getPersonaById(personaId, userId);
    if (!p) throw AppError.notFound('Persona');
  }
  if (workspaceId) {
    const ws = dal.getWorkspaceById(workspaceId, userId);
    if (!ws) throw AppError.notFound('Workspace');
  }
  if (projectId) {
    const pr = dal.getProjectById(projectId, userId);
    if (!pr) throw AppError.notFound('Project');
  }
  if (subjectPersonaId) {
    const sp = dal.getPersonaById(subjectPersonaId, userId);
    if (!sp) throw AppError.notFound('Persona');
  }
}

function validateTitleInput(rawTitle) {
  if (typeof rawTitle !== 'string' || !rawTitle.trim()) {
    throw AppError.validation('Topic title is required').withI18n('errors.server.memoryTitleRequired');
  }
  const trimmed = rawTitle.trim();
  if (trimmed.length > dal.MAX_MEMORY_TITLE_CHARS) {
    throw AppError.validation(`Topic title must be ${dal.MAX_MEMORY_TITLE_CHARS} characters or fewer`)
      .withI18n('errors.server.memoryTitleTooLong', { max: dal.MAX_MEMORY_TITLE_CHARS });
  }
  return trimmed;
}

function validateSummaryInput(rawSummary) {
  if (rawSummary === undefined || rawSummary === null) return '';
  if (typeof rawSummary !== 'string') {
    throw AppError.validation('Summary must be a string');
  }
  const singleLine = rawSummary.replace(/[\r\n\t]+/g, ' ').trim();
  if (singleLine.length > dal.MAX_MEMORY_SUMMARY_CHARS) {
    throw AppError.validation(`Index summary must be ${dal.MAX_MEMORY_SUMMARY_CHARS} characters or fewer`)
      .withI18n('errors.server.memorySummaryTooLong', { max: dal.MAX_MEMORY_SUMMARY_CHARS });
  }
  return singleLine;
}

function validateContentInput(rawContent) {
  if (rawContent === undefined || rawContent === null) return '';
  if (typeof rawContent !== 'string') {
    throw AppError.validation('Content must be a string');
  }
  const trimmed = rawContent.trim();
  if (trimmed.length > dal.MAX_MEMORY_CONTENT_CHARS) {
    throw AppError.validation(`Memory content must be ${dal.MAX_MEMORY_CONTENT_CHARS} characters or fewer`)
      .withI18n('errors.server.memoryContentTooLong', { max: dal.MAX_MEMORY_CONTENT_CHARS });
  }
  return trimmed;
}

function validateSlugInput(rawSlug) {
  if (rawSlug === undefined || rawSlug === null || rawSlug === '') return '';
  if (typeof rawSlug !== 'string') {
    throw AppError.validation('Slug must be a string');
  }
  if (rawSlug.trim().length > dal.MAX_MEMORY_SLUG_CHARS) {
    throw AppError.validation(`Slug must be ${dal.MAX_MEMORY_SLUG_CHARS} characters or fewer`);
  }
  return rawSlug.trim();
}

/**
 * GET /api/memories
 */
router.get('/', asyncHandler(async (req, res) => {
  const userId = req.user.userId;
  const personaId = typeof req.query.personaId === 'string' && req.query.personaId.trim()
    ? req.query.personaId.trim()
    : null;
  const workspaceId = typeof req.query.workspaceId === 'string' && req.query.workspaceId.trim()
    ? req.query.workspaceId.trim()
    : null;
  const projectId = typeof req.query.projectId === 'string' && req.query.projectId.trim()
    ? req.query.projectId.trim()
    : null;

  validateOptionalEntityOwnership(userId, { personaId, workspaceId, projectId });

  const tier = typeof req.query.tier === 'string' && VALID_TIERS.has(req.query.tier)
    ? req.query.tier
    : 'all';
  const author = typeof req.query.author === 'string' && req.query.author.trim()
    ? req.query.author.trim()
    : 'all';
  const q = typeof req.query.q === 'string' ? req.query.q : '';
  const sort = typeof req.query.sort === 'string' && VALID_SORTS.has(req.query.sort)
    ? req.query.sort
    : (q.trim() ? 'relevance' : 'recent');

  const topics = dal.listMemoryTopics(userId, {
    personaId,
    workspaceId,
    projectId,
    tier,
    author,
    q,
    sort,
  });

  // Also compute unfiltered scope totals so UI filter pills (`All`, `General`/`Shared`, `Personal`)
  // and `<memory_index>` token footprint stay accurate while searching/filtering.
  const baseTopics = (tier === 'all' && author === 'all' && !q.trim())
    ? topics
    : dal.listMemoryTopics(userId, {
      personaId,
      workspaceId,
      projectId,
      tier: 'all',
      author: 'all',
      q: '',
      sort: 'recent',
    });

  // `<memory_index>` at chat start includes General memories for a Persona (or Shared + active Persona notes in a container).
  const indexTopics = personaId && !workspaceId && !projectId
    ? baseTopics.filter((t) => t.tier === 'general')
    : baseTopics;

  const counts = {
    all: baseTopics.length,
    general: baseTopics.filter((t) => t.tier === 'general').length,
    shared: baseTopics.filter((t) => t.tier === 'shared').length,
    personal: baseTopics.filter((t) => t.tier === 'personal').length,
  };

  res.json({
    topics,
    meta: {
      counts,
      indexTokensEstimate: dal.estimateMemoryIndexTokens(indexTopics),
    },
  });
}));

/**
 * GET /api/memories/revisions/:revisionId
 * Fetch a single memory revision (diff + snapshots) by ID, user-scoped (MEM-03 inline chat diff inspection).
 */
router.get('/revisions/:revisionId', asyncHandler(async (req, res) => {
  const revision = dal.getMemoryRevisionById(req.params.revisionId, req.user.userId);
  if (!revision) {
    throw AppError.notFound('Memory revision');
  }
  res.json({ revision });
}));

/**
 * POST /api/memories/revisions/:revisionId/undo
 * (Declared ahead of `/:id` routes for explicit clarity.)
 */
router.post('/revisions/:revisionId/undo', asyncHandler(async (req, res) => {
  const userId = req.user.userId;
  const result = dal.undoMemoryRevision(userId, req.params.revisionId);
  if (result === null) {
    throw AppError.notFound('Memory revision');
  }
  if (result === undefined) {
    throw AppError.validation('Cannot undo this revision because its parent persona or container was deleted')
      .withI18n('errors.server.memoryUndoUnavailable');
  }
  res.json(result);
}));

/**
 * POST /api/memories/tidy
 * Consolidate duplicate/stale topics and sharpen 1-line `<memory_index>` summaries
 * for a Persona's General memories or a Workspace / Project's notes (`MEM-04` D3).
 * Body: { kind: 'persona' | 'workspace' | 'project', personaId?, workspaceId?, projectId? }
 */
router.post('/tidy', asyncHandler(async (req, res) => {
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const result = await runMemoryTidy(req.user.userId, {
    kind: body.kind,
    personaId: typeof body.personaId === 'string' ? body.personaId.trim() : undefined,
    workspaceId: typeof body.workspaceId === 'string' ? body.workspaceId.trim() : undefined,
    projectId: typeof body.projectId === 'string' ? body.projectId.trim() : undefined,
  });
  res.json(result);
}));

/**
 * GET /api/memories/:id
 */
router.get('/:id', asyncHandler(async (req, res) => {
  const userId = req.user.userId;
  const topic = dal.getMemoryTopicById(req.params.id, userId);
  if (!topic) {
    throw AppError.notFound('Memory topic');
  }
  const revisions = dal.listMemoryRevisions(topic.id, userId);
  res.json({ topic, revisions });
}));

/**
 * POST /api/memories
 */
router.post('/', asyncHandler(async (req, res) => {
  const userId = req.user.userId;
  const body = req.body && typeof req.body === 'object' ? req.body : {};

  const personaId = typeof body.personaId === 'string' && body.personaId.trim() ? body.personaId.trim() : null;
  const workspaceId = typeof body.workspaceId === 'string' && body.workspaceId.trim() ? body.workspaceId.trim() : null;
  const projectId = typeof body.projectId === 'string' && body.projectId.trim() ? body.projectId.trim() : null;
  const subjectPersonaId = typeof body.subjectPersonaId === 'string' && body.subjectPersonaId.trim()
    ? body.subjectPersonaId.trim()
    : null;

  if (!personaId && !workspaceId && !projectId) {
    throw AppError.validation('A memory topic must belong to a persona, workspace, or project')
      .withI18n('errors.server.memoryScopeRequired');
  }
  if (workspaceId && projectId) {
    throw AppError.validation('Specify either workspaceId or projectId, not both');
  }

  validateOptionalEntityOwnership(userId, { personaId, workspaceId, projectId, subjectPersonaId });

  const title = validateTitleInput(body.title);
  const summary = validateSummaryInput(body.summary);
  const content = validateContentInput(body.content);
  const slug = validateSlugInput(body.slug);

  const topic = dal.createMemoryTopic(userId, {
    personaId,
    workspaceId,
    projectId,
    subjectPersonaId,
    slug,
    title,
    summary,
    content,
    authorType: 'user',
  });

  res.status(201).json({ topic });
}));

/**
 * PUT /api/memories/:id
 */
router.put('/:id', asyncHandler(async (req, res) => {
  const userId = req.user.userId;
  const existing = dal.getMemoryTopicById(req.params.id, userId);
  if (!existing) {
    throw AppError.notFound('Memory topic');
  }

  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const patch = { authorType: 'user' };

  if (body.title !== undefined) {
    patch.title = validateTitleInput(body.title);
  }
  if (body.summary !== undefined) {
    patch.summary = validateSummaryInput(body.summary);
  }
  if (body.content !== undefined) {
    patch.content = validateContentInput(body.content);
  }
  if (body.slug !== undefined) {
    patch.slug = validateSlugInput(body.slug);
  }
  if (body.personaId !== undefined) {
    if (!existing.workspaceId && !existing.projectId) {
      if (body.personaId !== existing.personaId) {
        throw AppError.validation('Cannot remove or reassign the owning persona of a general memory');
      }
    } else if (body.personaId === null || body.personaId === '') {
      patch.personaId = null;
    } else if (typeof body.personaId === 'string') {
      const targetPid = body.personaId.trim();
      validateOptionalEntityOwnership(userId, { personaId: targetPid });
      patch.personaId = targetPid;
    } else {
      throw AppError.validation('personaId must be a string or null');
    }
  }

  const topic = dal.updateMemoryTopic(existing.id, userId, patch);
  res.json({ topic });
}));

/**
 * DELETE /api/memories/:id
 */
router.delete('/:id', asyncHandler(async (req, res) => {
  const userId = req.user.userId;
  const result = dal.deleteMemoryTopic(req.params.id, userId, { authorType: 'user' });
  if (!result.deleted) {
    throw AppError.notFound('Memory topic');
  }
  res.json({
    deleted: true,
    id: req.params.id,
    revisionId: result.revisionId,
  });
}));

/**
 * GET /api/memories/:id/revisions
 */
router.get('/:id/revisions', asyncHandler(async (req, res) => {
  const userId = req.user.userId;
  const topic = dal.getMemoryTopicById(req.params.id, userId);
  if (!topic) {
    throw AppError.notFound('Memory topic');
  }
  const revisions = dal.listMemoryRevisions(topic.id, userId);
  res.json({ revisions });
}));

/**
 * POST /api/memories/:id/restore
 */
router.post('/:id/restore', asyncHandler(async (req, res) => {
  const userId = req.user.userId;
  const topic = dal.getMemoryTopicById(req.params.id, userId);
  if (!topic) {
    throw AppError.notFound('Memory topic');
  }
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const revisionId = typeof body.revisionId === 'string' ? body.revisionId.trim() : '';
  if (!revisionId) {
    throw AppError.validation('revisionId is required');
  }
  const target = body.target === 'before' ? 'before' : 'snapshot';
  const restored = dal.restoreMemoryRevision(userId, topic.id, revisionId, {
    target,
    authorType: 'user',
  });
  if (restored === null) {
    throw AppError.notFound('Memory revision');
  }
  if (restored === undefined) {
    throw AppError.validation('That revision does not have a restorable snapshot for the requested target')
      .withI18n('errors.server.memoryRestoreUnavailable');
  }
  const revisions = dal.listMemoryRevisions(topic.id, userId);
  res.json({ topic: restored, revisions });
}));

module.exports = router;
