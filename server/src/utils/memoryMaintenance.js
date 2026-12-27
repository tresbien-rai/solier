/**
 * Background Memory Extraction & Tidy Maintenance Engine
 * (`MEM-04`, docs/design/MEMORY_SYSTEM_DESIGN.md D3, D4, D6 & §4).
 *
 * Centralizes:
 *   - `resolveMemoryEnabled` & `resolveMemoryWriteMode` (3-mode writer precedence:
 *       persona `modelConfig.memoryWriteMode` -> account `settings.memoryWriteMode` -> `'hybrid'`)
 *   - `runPostChatMemoryExtraction` (`kind: 'memory_extract'`):
 *       * Skips `Private` chats (`is_private === 1`), memory-disabled chats, and non-`hybrid` modes
 *       * Hard-blocks outbound promotion from any `Locked` Workspace or Project to Persona General memory
 *       * Tracks `conversations.memory_extracted_msg_id` so idle + chat-leave triggers never double-extract
 *       * Triggers optional background Auto-Tidy (`settings.memoryAutoTidy`) once >= 8 new topics accumulate
 *   - `runMemoryTidy` (`kind: 'memory_tidy'`):
 *       * Consolidates topics strictly within isolated `(persona_id, workspace_id, project_id)` buckets
 *       * Records every update (`op: 'tidy'`) and retirement (`op: 'delete'`) in `memory_revisions` for 1-click Undo
 *       * Logs `usage_events` with exact `kind`, `userId`, `conversationId`, and `personaId`.
 */

const dal = require('../db/dal');
const AppError = require('./AppError');
const { logger } = require('./logger');
const { getProviderModule, buildAuxModelParams } = require('../providers/registry');
const { isPureImageModel } = require('../providers/capabilities');
const { getDecryptedApiKey } = require('../routes/apiKeys');
const {
  extractMessageText,
  buildMemoryExtractRequest,
  parseMemoryExtractReply,
  buildMemoryTidyRequest,
  parseMemoryTidyReply,
} = require('../prompts/memoryAux');

const AUTO_TIDY_TOPIC_THRESHOLD = 8;
const MAX_TIDY_TOPICS_PER_BUCKET = 40;

const inFlightExtractions = new Set();
const inFlightTidies = new Set();

/**
 * Whether Memory is enabled for `conversation` (or unsaved preview context).
 */
function resolveMemoryEnabled(userId, conversation, fallbackPersona = null) {
  if (conversation) {
    if (conversation.memory_enabled === 0) return false;
    if (conversation.memory_enabled === 1) return true;
    const persona = conversation.persona_id
      ? (fallbackPersona && fallbackPersona.id === conversation.persona_id
          ? fallbackPersona
          : dal.getPersonaById(conversation.persona_id, userId))
      : null;
    const base = persona?.modelConfig?.memoryEnabled;
    if (base === true || base === false) return base;
    return Boolean(conversation.persona_id || conversation.workspace_id || conversation.project_id);
  }
  if (fallbackPersona) {
    return fallbackPersona?.modelConfig?.memoryEnabled !== false;
  }
  return false;
}

/**
 * Resolve effective 3-mode writer setting (`'hybrid' | 'main_only' | 'readonly'`):
 *   persona `modelConfig.memoryWriteMode` -> account `settings.memoryWriteMode` -> `'hybrid'`.
 */
function resolveMemoryWriteMode({ userId, conversation = null, persona = null, settings = null } = {}) {
  const resolvedPersona = persona
    || (conversation?.persona_id && userId ? dal.getPersonaById(conversation.persona_id, userId) : null);
  const pMode = resolvedPersona?.modelConfig?.memoryWriteMode;
  if (typeof pMode === 'string' && dal.VALID_MEMORY_WRITE_MODES.includes(pMode)) {
    return pMode;
  }
  const resolvedSettings = settings || (userId ? dal.getSettingsByUser(userId) : null);
  const sMode = resolvedSettings?.memoryWriteMode;
  if (typeof sMode === 'string' && dal.VALID_MEMORY_WRITE_MODES.includes(sMode)) {
    return sMode;
  }
  return 'hybrid';
}

function lookupUserName(userId) {
  const profile = dal.getUserProfile(userId);
  if (profile?.preferredName && profile.preferredName.trim()) {
    return profile.preferredName.trim();
  }
  const user = dal.findUserById(userId);
  return (user?.display_name || '').trim();
}

/**
 * Resolve `{ provider, model, providerModule, apiKey }` for Aux tasks.
 * When `allowMainFallback` is true (manual `Tidy memory`), falls back to the user's
 * active chat model (`settings.currentModelConfig`) if no Aux model is configured.
 */
function resolveMaintenanceModel(userId, settings, { allowMainFallback = false } = {}) {
  const candidates = [];
  if (settings?.auxModel?.provider && settings?.auxModel?.model) {
    candidates.push({ provider: settings.auxModel.provider, model: settings.auxModel.model, source: 'aux' });
  }
  if (allowMainFallback && settings?.currentModelConfig?.provider && settings?.currentModelConfig?.model) {
    const { provider, model } = settings.currentModelConfig;
    if (!isPureImageModel(provider, model)) {
      candidates.push({ provider, model, source: 'main' });
    }
  }

  for (const cand of candidates) {
    const providerModule = getProviderModule(cand.provider);
    if (!providerModule) continue;
    let apiKey = null;
    try {
      apiKey = getDecryptedApiKey(userId, cand.provider);
    } catch {
      apiKey = null;
    }
    if (apiKey) {
      return { ...cand, providerModule, apiKey };
    }
  }
  return null;
}

/**
 * Invoke the resolved provider (or an injected `opts.callProvider` test double)
 * and record a `usage_events` row (`kind: 'memory_extract' | 'memory_tidy'`).
 */
async function invokeMaintenanceModel({
  userId,
  conversationId = null,
  personaId = null,
  kind,
  promptReq,
  maxTokens = 2048,
  resolvedModel = null,
  callProvider = null,
}) {
  if (typeof callProvider === 'function') {
    const mocked = await callProvider({ kind, promptReq, userId, conversationId, personaId });
    if (mocked?.usage) {
      dal.addUsageEvent({
        userId,
        conversationId,
        personaId,
        kind,
        turn: null,
        round: 0,
        provider: mocked.provider || 'anthropic',
        model: mocked.model || 'claude-haiku-4-5',
        ...mocked.usage,
      });
    }
    return typeof mocked === 'string' ? mocked : String(mocked?.text || '');
  }

  const { provider, model, providerModule, apiKey } = resolvedModel;
  const data = await providerModule.chatRaw(apiKey, {
    model,
    messages: promptReq.messages,
    systemPrompt: promptReq.system,
    modelParams: buildAuxModelParams(providerModule, model, { maxTokens }),
  });

  try {
    const usage = providerModule.extractUsage(data);
    if (usage) {
      dal.addUsageEvent({
        userId,
        conversationId,
        personaId,
        kind,
        turn: null,
        round: 0,
        provider,
        model,
        ...usage,
      });
    }
  } catch (err) {
    logger.warn({ userId, kind, msg: err.message }, 'memory maintenance usage capture failed');
  }

  return providerModule.formatChatResult(data, model).text || '';
}

/**
 * Run post-chat Aux memory extraction (`kind: 'memory_extract'`) for `conversationId`.
 * Non-fatal on skip conditions; enforces `Private` chat and `Locked` container isolation.
 */
async function runPostChatMemoryExtraction(userId, conversationId, opts = {}) {
  const conversation = dal.getConversationMeta(conversationId, userId);
  if (!conversation) {
    throw AppError.notFound('Conversation');
  }

  const skip = (reason) => ({
    status: 'skipped',
    reason,
    changes: [],
    revisionIds: [],
  });

  if (inFlightExtractions.has(conversationId)) return skip('in_flight');
  if (conversation.is_private === 1) return skip('private_chat');
  // MEM-06 (D6): if this session ever received a temporary unlock grant to an external
  // Locked Workspace or Project, skip background Aux promotion completely so secrets
  // read during a temporary grant can never bleed into Persona General or unlocked containers.
  if (dal.parseLockedContainerGrants(conversation.locked_container_grants).everGranted) {
    return skip('locked_grant_tainted');
  }

  const persona = conversation.persona_id
    ? dal.getPersonaById(conversation.persona_id, userId)
    : null;
  if (!resolveMemoryEnabled(userId, conversation, persona)) return skip('memory_disabled');

  const settings = dal.getSettingsByUser(userId);
  const writeMode = resolveMemoryWriteMode({ userId, conversation, persona, settings });
  if (writeMode !== 'hybrid') return skip(`mode_${writeMode}`);

  const resolvedModel = typeof opts.callProvider === 'function'
    ? { provider: 'mock', model: 'mock-aux', source: 'aux' }
    : resolveMaintenanceModel(userId, settings, { allowMainFallback: false });
  if (!resolvedModel) return skip('no_aux_model');

  const messages = dal.getMessagesByConversation(conversationId, userId);
  const hasUserMsg = messages.some((m) => m.role === 'user' && extractMessageText(m));
  if (!hasUserMsg) return skip('no_user_turn');

  const watermarkId = conversation.memory_extracted_msg_id || null;
  const watermarkIdx = watermarkId ? messages.findIndex((m) => m.id === watermarkId) : -1;
  const newMessages = watermarkIdx >= 0 ? messages.slice(watermarkIdx + 1) : messages;
  const priorMessages = watermarkIdx >= 0 ? messages.slice(Math.max(0, watermarkIdx - 3), watermarkIdx + 1) : [];

  const hasNewAssistant = newMessages.some((m) => m.role === 'assistant' && extractMessageText(m));
  if (newMessages.length === 0 || !hasNewAssistant) {
    return skip('already_extracted');
  }

  let project = conversation.project_id ? dal.getProjectById(conversation.project_id, userId) : null;
  let workspace = conversation.workspace_id ? dal.getWorkspaceById(conversation.workspace_id, userId) : null;
  if (project && !workspace && project.workspace_id) {
    workspace = dal.getWorkspaceById(project.workspace_id, userId);
  }

  // Outbound promotion from a Locked Workspace or Project to Persona General memory is strictly blocked (D3 & D6).
  const isContainerLocked = Boolean(
    (workspace && workspace.is_locked === 1)
    || (project && project.is_locked === 1)
  );

  const allowedScopes = [];
  if (persona && !isContainerLocked) {
    allowedScopes.push('persona');
  }
  if (workspace) {
    allowedScopes.push('workspace');
    if (persona) allowedScopes.push('workspace_personal');
  }
  if (project) {
    allowedScopes.push('project');
    if (persona) allowedScopes.push('project_personal');
  }
  if (allowedScopes.length === 0) return skip('no_writable_scope');

  const filterVisible = (list) => list.filter((t) => !t.personaId || (persona && t.personaId === persona.id));
  const existingTopics = {
    persona: allowedScopes.includes('persona')
      ? dal.listMemoryTopics(userId, { personaId: persona.id, tier: 'general', sort: 'recent' }).slice(0, 40)
      : [],
    workspace: workspace
      ? filterVisible(dal.listMemoryTopics(userId, { workspaceId: workspace.id, tier: 'all', sort: 'recent' })).slice(0, 40)
      : [],
    project: project
      ? filterVisible(dal.listMemoryTopics(userId, { projectId: project.id, tier: 'all', sort: 'recent' })).slice(0, 40)
      : [],
  };

  const promptReq = buildMemoryExtractRequest({
    persona,
    userName: lookupUserName(userId),
    workspace,
    project,
    isContainerLocked,
    allowedScopes,
    existingTopics,
    priorMessages,
    newMessages,
  });
  if (!promptReq) return skip('empty_prompt');

  inFlightExtractions.add(conversationId);
  try {
    let rawReply = '';
    try {
      rawReply = await invokeMaintenanceModel({
        userId,
        conversationId,
        personaId: persona?.id || null,
        kind: 'memory_extract',
        promptReq,
        maxTokens: 2048,
        resolvedModel,
        callProvider: opts.callProvider,
      });
    } catch (err) {
      logger.warn({ userId, conversationId, msg: err.message }, 'aux memory_extract call failed');
      return { status: 'error', reason: 'provider_error', changes: [], revisionIds: [] };
    }

    // Re-verify conversation & container state after the async Aux round-trip (TOCTOU guard):
    // if the user marked the chat Private, turned Memory off, switched to Read-only, re-homed
    // the chat, deleted its persona/container, or Locked its Workspace/Project mid-flight,
    // enforce the live post-await boundaries before writing a single row!
    const freshConvo = dal.getConversationMeta(conversationId, userId);
    if (!freshConvo || freshConvo.is_private === 1) return skip('private_chat');
    if (dal.parseLockedContainerGrants(freshConvo.locked_container_grants).everGranted) {
      return skip('locked_grant_tainted');
    }
    if (
      (freshConvo.persona_id || null) !== (conversation.persona_id || null)
      || (freshConvo.workspace_id || null) !== (conversation.workspace_id || null)
      || (freshConvo.project_id || null) !== (conversation.project_id || null)
    ) {
      return skip('context_changed');
    }
    const freshSettings = dal.getSettingsByUser(userId);
    const freshPersona = freshConvo.persona_id ? dal.getPersonaById(freshConvo.persona_id, userId) : null;
    if (persona && !freshPersona) return skip('persona_deleted');
    if (!resolveMemoryEnabled(userId, freshConvo, freshPersona)) return skip('memory_disabled');
    if (resolveMemoryWriteMode({ userId, conversation: freshConvo, persona: freshPersona, settings: freshSettings }) !== 'hybrid') {
      return skip('mode_changed');
    }

    let freshProject = freshConvo.project_id ? dal.getProjectById(freshConvo.project_id, userId) : null;
    let freshWorkspace = freshConvo.workspace_id ? dal.getWorkspaceById(freshConvo.workspace_id, userId) : null;
    if (freshProject && !freshWorkspace && freshProject.workspace_id) {
      freshWorkspace = dal.getWorkspaceById(freshProject.workspace_id, userId);
    }
    if ((project && !freshProject) || (workspace && !freshWorkspace)) {
      return skip('container_deleted');
    }

    const freshLocked = Boolean(
      (freshWorkspace && freshWorkspace.is_locked === 1)
      || (freshProject && freshProject.is_locked === 1)
    );
    const effectiveAllowedScopes = [];
    if (freshPersona && !freshLocked) effectiveAllowedScopes.push('persona');
    if (freshWorkspace) {
      effectiveAllowedScopes.push('workspace');
      if (freshPersona) effectiveAllowedScopes.push('workspace_personal');
    }
    if (freshProject) {
      effectiveAllowedScopes.push('project');
      if (freshPersona) effectiveAllowedScopes.push('project_personal');
    }
    if (effectiveAllowedScopes.length === 0) return skip('no_writable_scope');

    const parsed = parseMemoryExtractReply(rawReply);
    if (!parsed.ok) {
      logger.warn({ userId, conversationId }, 'aux memory_extract returned unparseable JSON; leaving watermark unadvanced');
      return { status: 'error', reason: 'parse_error', changes: [], revisionIds: [] };
    }

    const writablePool = [
      ...(effectiveAllowedScopes.includes('persona') ? existingTopics.persona : []),
      ...existingTopics.workspace,
      ...existingTopics.project,
    ];

    const changes = [];
    const revisionIds = [];

    for (const op of parsed.operations) {
      if (op.action === 'create') {
        const defaultScope = effectiveAllowedScopes.includes('project')
          ? 'project'
          : (effectiveAllowedScopes.includes('workspace') ? 'workspace' : 'persona');
        const targetScope = op.scope || defaultScope;
        // Hard server guardrail: drop any scope not permitted in this session (e.g. `'persona'` inside a Locked container).
        if (!effectiveAllowedScopes.includes(targetScope)) {
          logger.info({ userId, conversationId, blockedScope: targetScope }, 'Dropped disallowed Aux memory_extract scope');
          continue;
        }

        let targetPersonaId = null;
        let targetWorkspaceId = null;
        let targetProjectId = null;
        if (targetScope === 'persona') {
          targetPersonaId = freshPersona.id;
        } else if (targetScope === 'workspace') {
          targetWorkspaceId = freshWorkspace.id;
        } else if (targetScope === 'workspace_personal') {
          targetWorkspaceId = freshWorkspace.id;
          targetPersonaId = freshPersona.id;
        } else if (targetScope === 'project') {
          targetProjectId = freshProject.id;
        } else if (targetScope === 'project_personal') {
          targetProjectId = freshProject.id;
          targetPersonaId = freshPersona.id;
        }

        const cleanTitle = op.title.slice(0, dal.MAX_MEMORY_TITLE_CHARS).trim();
        const cleanSummary = (op.summary || '').slice(0, dal.MAX_MEMORY_SUMMARY_CHARS).trim();
        const cleanContent = (op.content || '').slice(0, dal.MAX_MEMORY_CONTENT_CHARS).trim();
        if (!cleanTitle) continue;

        // Deduplicate if an identical title already exists in the exact target bucket.
        const existingSameTitle = writablePool.find((t) =>
          (t.personaId || null) === (targetPersonaId || null)
          && (t.workspaceId || null) === (targetWorkspaceId || null)
          && (t.projectId || null) === (targetProjectId || null)
          && t.title.trim().toLowerCase() === cleanTitle.toLowerCase()
        );
        if (existingSameTitle) {
          const liveExisting = dal.getMemoryTopicById(existingSameTitle.id, userId);
          if (
            liveExisting
            && liveExisting.updatedAt === existingSameTitle.updatedAt
            && cleanContent
            && cleanContent !== liveExisting.content
          ) {
            const prevTopRevId = dal.listMemoryRevisions(liveExisting.id, userId)[0]?.id || null;
            const merged = dal.updateMemoryTopic(liveExisting.id, userId, {
              summary: cleanSummary || liveExisting.summary,
              content: cleanContent,
              authorType: 'persona',
              authorPersonaId: freshPersona?.id || null,
              conversationId,
            });
            const rev = merged ? (dal.listMemoryRevisions(merged.id, userId)[0] || null) : null;
            if (merged && rev?.id && rev.id !== prevTopRevId) {
              revisionIds.push(rev.id);
              changes.push({
                action: 'update',
                scope: targetScope,
                topicId: merged.id,
                title: merged.title,
                summary: merged.summary,
                revisionId: rev.id,
              });
            }
          }
          continue;
        }

        const created = dal.createMemoryTopic(userId, {
          personaId: targetPersonaId,
          workspaceId: targetWorkspaceId,
          projectId: targetProjectId,
          title: cleanTitle,
          summary: cleanSummary,
          content: cleanContent,
          authorType: 'persona',
          authorPersonaId: freshPersona?.id || null,
          conversationId,
        });
        if (created) {
          writablePool.push(created);
          const rev = dal.listMemoryRevisions(created.id, userId)[0] || null;
          if (rev?.id) revisionIds.push(rev.id);
          changes.push({
            action: 'create',
            scope: targetScope,
            topicId: created.id,
            title: created.title,
            summary: created.summary,
            revisionId: rev?.id || null,
          });
        }
        continue;
      }

      // `update` or `delete`: strictly resolve within `writablePool` (which excludes
      // Persona B's notes, external containers, and Persona General when container is Locked).
      const refClean = op.id.replace(/^\[|\]$/g, '').trim();
      const refKey = refClean.includes(':') ? refClean.slice(refClean.indexOf(':') + 1).trim() : refClean;
      let targetTopic = writablePool.find((t) => t.id === refClean || t.id === refKey) || null;
      if (!targetTopic) {
        const slugMatches = writablePool.filter((t) => t.slug.toLowerCase() === refKey.toLowerCase());
        if (op.scope === 'persona') {
          targetTopic = slugMatches.find((t) => !t.workspaceId && !t.projectId) || null;
        } else if (op.scope === 'workspace_personal') {
          targetTopic = slugMatches.find((t) => Boolean(t.workspaceId && freshPersona && t.personaId === freshPersona.id)) || null;
        } else if (op.scope === 'workspace') {
          targetTopic = slugMatches.find((t) => Boolean(t.workspaceId && !t.personaId)) || null;
        } else if (op.scope === 'project_personal') {
          targetTopic = slugMatches.find((t) => Boolean(t.projectId && freshPersona && t.personaId === freshPersona.id)) || null;
        } else if (op.scope === 'project') {
          targetTopic = slugMatches.find((t) => Boolean(t.projectId && !t.personaId)) || null;
        } else if (slugMatches.length === 1) {
          targetTopic = slugMatches[0];
        }
      }
      if (!targetTopic) continue;

      // Re-verify live topic wasn't modified or moved concurrently during the Aux call.
      const liveTarget = dal.getMemoryTopicById(targetTopic.id, userId);
      if (
        !liveTarget
        || (liveTarget.personaId || null) !== (targetTopic.personaId || null)
        || (liveTarget.workspaceId || null) !== (targetTopic.workspaceId || null)
        || (liveTarget.projectId || null) !== (targetTopic.projectId || null)
        || liveTarget.updatedAt !== targetTopic.updatedAt
      ) {
        continue;
      }

      const resolvedScope = liveTarget.projectId
        ? (liveTarget.personaId ? 'project_personal' : 'project')
        : (liveTarget.workspaceId
            ? (liveTarget.personaId ? 'workspace_personal' : 'workspace')
            : 'persona');
      if (!effectiveAllowedScopes.includes(resolvedScope)) continue;

      if (op.action === 'update') {
        const patch = {
          authorType: 'persona',
          authorPersonaId: freshPersona?.id || null,
          conversationId,
        };
        if (op.title) patch.title = op.title.slice(0, dal.MAX_MEMORY_TITLE_CHARS).trim();
        if (op.summary) patch.summary = op.summary.slice(0, dal.MAX_MEMORY_SUMMARY_CHARS).trim();
        if (op.content) patch.content = op.content.slice(0, dal.MAX_MEMORY_CONTENT_CHARS).trim();
        if (!patch.title && !patch.summary && !patch.content) continue;

        const prevTopRevId = dal.listMemoryRevisions(liveTarget.id, userId)[0]?.id || null;
        const updated = dal.updateMemoryTopic(liveTarget.id, userId, patch);
        const rev = updated ? (dal.listMemoryRevisions(updated.id, userId)[0] || null) : null;
        if (updated && rev?.id && rev.id !== prevTopRevId) {
          revisionIds.push(rev.id);
          changes.push({
            action: 'update',
            scope: resolvedScope,
            topicId: updated.id,
            title: updated.title,
            summary: updated.summary,
            revisionId: rev.id,
          });
        }
      } else if (op.action === 'delete') {
        const delRes = dal.deleteMemoryTopic(liveTarget.id, userId, {
          authorType: 'persona',
          authorPersonaId: freshPersona?.id || null,
          conversationId,
        });
        if (delRes.deleted) {
          const idx = writablePool.findIndex((t) => t.id === liveTarget.id);
          if (idx !== -1) writablePool.splice(idx, 1);
          if (delRes.revisionId) revisionIds.push(delRes.revisionId);
          changes.push({
            action: 'delete',
            scope: resolvedScope,
            topicId: liveTarget.id,
            title: liveTarget.title,
            summary: liveTarget.summary,
            revisionId: delRes.revisionId || null,
          });
        }
      }
    }

    const lastMsg = messages[messages.length - 1];
    if (lastMsg?.id) {
      dal.setConversationMemoryExtractedMsgId(conversationId, userId, lastMsg.id);
    }

    // Optional background Auto-Tidy (`settings.memoryAutoTidy === true`):
    // check active General/Shared buckets (covering both `save_memory` mid-chat and Aux creates)
    // once >= 8 new topics accumulate since the bucket's last tidy check.
    let autoTidy = null;
    if (freshSettings?.memoryAutoTidy) {
      const candidateAutoTidyTargets = new Map();
      if (effectiveAllowedScopes.includes('persona') && freshPersona) {
        candidateAutoTidyTargets.set(`persona:${freshPersona.id}`, { kind: 'persona', personaId: freshPersona.id });
      }
      if (effectiveAllowedScopes.includes('workspace') && freshWorkspace) {
        candidateAutoTidyTargets.set(`workspace:${freshWorkspace.id}`, { kind: 'workspace', workspaceId: freshWorkspace.id });
      }
      if (effectiveAllowedScopes.includes('project') && freshProject) {
        candidateAutoTidyTargets.set(`project:${freshProject.id}`, { kind: 'project', projectId: freshProject.id });
      }

      for (const [cursorKey, tidyTarget] of candidateAutoTidyTargets.entries()) {
        const bucketTopics = tidyTarget.kind === 'persona'
          ? dal.listMemoryTopics(userId, { personaId: tidyTarget.personaId, tier: 'general', sort: 'recent' })
          : (tidyTarget.kind === 'workspace'
              ? dal.listMemoryTopics(userId, { workspaceId: tidyTarget.workspaceId, tier: 'shared', sort: 'recent' })
              : dal.listMemoryTopics(userId, { projectId: tidyTarget.projectId, tier: 'shared', sort: 'recent' }));
        const lastCursor = dal.getMemoryTidyCursor(userId, cursorKey);
        const newSinceCursor = bucketTopics.filter((t) => Number(t.createdAt || 0) > lastCursor).length;
        if (bucketTopics.length >= AUTO_TIDY_TOPIC_THRESHOLD && newSinceCursor >= AUTO_TIDY_TOPIC_THRESHOLD) {
          try {
            const tidyRes = await runMemoryTidy(userId, tidyTarget, {
              isAuto: true,
              callProvider: opts.callProvider,
            });
            if (tidyRes && tidyRes.status === 'ok' && tidyRes.changes.length > 0) {
              autoTidy = tidyRes;
              revisionIds.push(...tidyRes.revisionIds);
            }
          } catch (err) {
            logger.warn({ userId, cursorKey, msg: err.message }, 'background auto-tidy failed');
          }
        }
      }
    }

    return {
      status: 'ok',
      changes,
      revisionIds,
      ...(autoTidy ? { autoTidy } : {}),
    };
  } finally {
    inFlightExtractions.delete(conversationId);
  }
}

/**
 * Run a `Tidy memory` consolidation pass (`kind: 'memory_tidy'`) on a Persona's
 * General memories or a Workspace / Project's notes.
 */
async function runMemoryTidy(userId, target = {}, opts = {}) {
  const kind = typeof target.kind === 'string' ? target.kind.trim().toLowerCase() : '';
  if (!['persona', 'workspace', 'project'].includes(kind)) {
    throw AppError.validation('Invalid tidy target `kind`. Must be "persona", "workspace", or "project".');
  }

  let ownerPersona = null;
  let ownerWorkspace = null;
  let ownerProject = null;
  let targetId = '';

  if (kind === 'persona') {
    ownerPersona = target.personaId ? dal.getPersonaById(target.personaId, userId) : null;
    if (!ownerPersona) throw AppError.notFound('Persona');
    targetId = ownerPersona.id;
  } else if (kind === 'workspace') {
    ownerWorkspace = target.workspaceId ? dal.getWorkspaceById(target.workspaceId, userId) : null;
    if (!ownerWorkspace) throw AppError.notFound('Workspace');
    targetId = ownerWorkspace.id;
  } else {
    ownerProject = target.projectId ? dal.getProjectById(target.projectId, userId) : null;
    if (!ownerProject) throw AppError.notFound('Project');
    targetId = ownerProject.id;
  }

  const lockKey = `${userId}:${kind}:${targetId}`;
  if (inFlightTidies.has(lockKey)) {
    if (opts.isAuto) {
      return { status: 'skipped', reason: 'in_flight', updatedCount: 0, deletedCount: 0, changes: [], revisionIds: [] };
    }
    throw AppError.validation('A tidy pass is already running for this memory library.')
      .withI18n('errors.server.memoryTidyInFlight');
  }

  const settings = dal.getSettingsByUser(userId);
  const resolvedModel = typeof opts.callProvider === 'function'
    ? { provider: 'mock', model: 'mock-aux', source: 'aux' }
    : resolveMaintenanceModel(userId, settings, { allowMainFallback: !opts.isAuto });

  if (!resolvedModel) {
    if (opts.isAuto) {
      return { status: 'skipped', reason: 'no_aux_model', updatedCount: 0, deletedCount: 0, changes: [], revisionIds: [] };
    }
    throw AppError.validation('Pick an aux model (or active chat model) with an API key in Models before tidying memories.')
      .withI18n('errors.server.memoryTidyNoModel');
  }

  // Assemble isolated buckets so consolidation NEVER blurs visibility tiers or personas.
  const buckets = [];
  if (kind === 'persona') {
    const generalTopics = dal.listMemoryTopics(userId, {
      personaId: ownerPersona.id,
      tier: 'general',
      sort: 'recent',
    }).slice(0, MAX_TIDY_TOPICS_PER_BUCKET);
    if (generalTopics.length > 0) {
      buckets.push({
        cursorKey: `persona:${ownerPersona.id}`,
        scopeLabel: `Persona General Memory ("${ownerPersona.name}")`,
        persona: ownerPersona,
        topics: generalTopics,
      });
    }
  } else {
    const containerParam = kind === 'workspace'
      ? { workspaceId: ownerWorkspace.id }
      : { projectId: ownerProject.id };
    const containerLabel = kind === 'workspace'
      ? `Workspace "${ownerWorkspace.name}"`
      : `Project "${ownerProject.name}"`;
    const sharedTopics = dal.listMemoryTopics(userId, {
      ...containerParam,
      tier: 'shared',
      sort: 'recent',
    }).slice(0, MAX_TIDY_TOPICS_PER_BUCKET);
    if (sharedTopics.length > 0) {
      buckets.push({
        cursorKey: `${kind}:${targetId}`,
        scopeLabel: `${containerLabel} — Shared Notes`,
        persona: null,
        topics: sharedTopics,
      });
    }

    if (!opts.isAuto) {
      const personalTopics = dal.listMemoryTopics(userId, {
        ...containerParam,
        tier: 'personal',
        sort: 'recent',
      });
      const byPersona = new Map();
      for (const t of personalTopics) {
        if (!t.personaId) continue;
        if (!byPersona.has(t.personaId)) byPersona.set(t.personaId, []);
        byPersona.get(t.personaId).push(t);
      }
      for (const [pid, pTopics] of byPersona.entries()) {
        const pRecord = dal.getPersonaById(pid, userId) || null;
        buckets.push({
          cursorKey: `${kind}:${targetId}:personal:${pid}`,
          scopeLabel: `${containerLabel} — Personal Notes for "${pRecord?.name || 'Persona'}"`,
          persona: pRecord,
          topics: pTopics.slice(0, MAX_TIDY_TOPICS_PER_BUCKET),
        });
      }
    }
  }

  if (buckets.length === 0) {
    dal.setMemoryTidyCursor(userId, `${kind}:${targetId}`, Date.now());
    return {
      status: 'noop',
      updatedCount: 0,
      deletedCount: 0,
      changes: [],
      revisionIds: [],
    };
  }

  inFlightTidies.add(lockKey);
  try {
    let updatedCount = 0;
    let deletedCount = 0;
    let bucketsSucceeded = 0;
    const changes = [];
    const revisionIds = [];

    for (const bucket of buckets) {
      const promptReq = buildMemoryTidyRequest({
        scopeLabel: bucket.scopeLabel,
        persona: bucket.persona,
        topics: bucket.topics,
      });
      if (!promptReq) continue;

      let rawReply = '';
      try {
        rawReply = await invokeMaintenanceModel({
          userId,
          conversationId: null,
          personaId: bucket.persona?.id || null,
          kind: 'memory_tidy',
          promptReq,
          maxTokens: 3072,
          resolvedModel,
          callProvider: opts.callProvider,
        });
      } catch (err) {
        logger.warn({ userId, kind, targetId, msg: err.message }, 'memory_tidy provider call failed');
        if (opts.isAuto) continue;
        if (err instanceof AppError) throw err;
        throw AppError.provider(err.message || 'Memory tidy model request failed');
      }

      // Re-verify owner entity still exists after the async model call (TOCTOU guard).
      const ownerStillExists = kind === 'persona'
        ? Boolean(dal.getPersonaById(targetId, userId))
        : (kind === 'workspace'
            ? Boolean(dal.getWorkspaceById(targetId, userId))
            : Boolean(dal.getProjectById(targetId, userId)));
      if (!ownerStillExists) break;
      const freshBucketPersona = bucket.persona ? dal.getPersonaById(bucket.persona.id, userId) : null;
      if (bucket.persona && !freshBucketPersona) continue;

      const parsed = parseMemoryTidyReply(rawReply);
      if (!parsed.ok) {
        logger.warn({ userId, kind, targetId, bucket: bucket.cursorKey }, 'memory_tidy returned unparseable JSON');
        if (opts.isAuto) continue;
        throw AppError.provider('Memory tidy model returned an invalid response. Please try again.');
      }

      const bucketById = new Map(bucket.topics.map((t) => [t.id, t]));
      const seenTopicOps = new Set();

      // Safety cap: never allow a single tidy pass to wipe out 100% of a multi-topic bucket.
      const maxDeletes = bucket.topics.length >= 2 ? bucket.topics.length - 1 : 0;
      let bucketDeletes = 0;

      // Apply updates first so merged survivor content is safely persisted before any duplicate is deleted!
      const orderedOps = [
        ...parsed.operations.filter((o) => o.action === 'update'),
        ...parsed.operations.filter((o) => o.action === 'delete'),
      ];

      for (const op of orderedOps) {
        const snapshot = bucketById.get(op.id);
        if (!snapshot || seenTopicOps.has(snapshot.id)) continue;
        seenTopicOps.add(snapshot.id);

        // Re-verify live topic wasn't deleted, moved, or concurrently edited during the model call.
        const existing = dal.getMemoryTopicById(snapshot.id, userId);
        if (
          !existing
          || (existing.personaId || null) !== (snapshot.personaId || null)
          || (existing.workspaceId || null) !== (snapshot.workspaceId || null)
          || (existing.projectId || null) !== (snapshot.projectId || null)
          || existing.updatedAt !== snapshot.updatedAt
        ) {
          continue;
        }

        const actorType = freshBucketPersona
          ? 'persona'
          : (existing.updatedByType === 'persona' ? 'persona' : 'user');
        const actorPersonaId = freshBucketPersona
          ? freshBucketPersona.id
          : (actorType === 'persona' ? (existing.updatedByPersonaId && dal.getPersonaById(existing.updatedByPersonaId, userId) ? existing.updatedByPersonaId : null) : null);

        if (op.action === 'update') {
          const patch = {
            op: 'tidy',
            authorType: actorType,
            authorPersonaId: actorPersonaId,
          };
          if (op.title) patch.title = op.title.slice(0, dal.MAX_MEMORY_TITLE_CHARS).trim();
          if (op.summary) patch.summary = op.summary.slice(0, dal.MAX_MEMORY_SUMMARY_CHARS).trim();
          if (op.content) patch.content = op.content.slice(0, dal.MAX_MEMORY_CONTENT_CHARS).trim();
          if (!patch.title && !patch.summary && !patch.content) continue;

          const prevTopRevId = dal.listMemoryRevisions(existing.id, userId)[0]?.id || null;
          const updated = dal.updateMemoryTopic(existing.id, userId, patch);
          const rev = updated ? (dal.listMemoryRevisions(updated.id, userId)[0] || null) : null;
          if (updated && rev?.id && rev.id !== prevTopRevId) {
            updatedCount++;
            revisionIds.push(rev.id);
            changes.push({
              action: 'tidy',
              topicId: updated.id,
              title: updated.title,
              summary: updated.summary,
              revisionId: rev.id,
            });
          }
        } else if (op.action === 'delete') {
          if (bucketDeletes >= maxDeletes) continue;
          const delRes = dal.deleteMemoryTopic(existing.id, userId, {
            authorType: actorType,
            authorPersonaId: actorPersonaId,
          });
          if (delRes.deleted) {
            bucketDeletes++;
            deletedCount++;
            if (delRes.revisionId) revisionIds.push(delRes.revisionId);
            changes.push({
              action: 'delete',
              topicId: existing.id,
              title: existing.title,
              summary: existing.summary,
              revisionId: delRes.revisionId || null,
            });
          }
        }
      }

      bucketsSucceeded++;
      dal.setMemoryTidyCursor(userId, bucket.cursorKey, Date.now());
    }

    if (bucketsSucceeded > 0) {
      dal.setMemoryTidyCursor(userId, `${kind}:${targetId}`, Date.now());
    }

    return {
      status: changes.length > 0 ? 'ok' : 'noop',
      updatedCount,
      deletedCount,
      changes,
      revisionIds,
    };
  } finally {
    inFlightTidies.delete(lockKey);
  }
}

module.exports = {
  AUTO_TIDY_TOPIC_THRESHOLD,
  resolveMemoryEnabled,
  resolveMemoryWriteMode,
  runPostChatMemoryExtraction,
  runMemoryTidy,
};
