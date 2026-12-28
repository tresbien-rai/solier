/**
 * Chat Routes
 *
 * Proxies chat requests to AI providers (Anthropic, Google, OpenAI).
 * Uses the user's stored API keys for authentication with providers.
 *
 * Endpoints:
 * - POST /api/chat - Non-streaming chat completion
 * - POST /api/chat/stream - Streaming chat completion (SSE)
 * - GET /api/models/:provider - Fetch available models from provider
 */

const express = require('express');
const { authenticate } = require('../middleware/authenticate');
const { asyncHandler } = require('../middleware/errorHandler');
const { getDecryptedApiKey } = require('./apiKeys');
const dal = require('../db/dal');
const { assembleProjectContext, assembleWorkspaceContext } = require('../utils/projectContext');
const { resolveActiveFileBlock, prependToLastUserMessage, appendToLastUserMessage } = require('../utils/activeFiles');
const { resolveScratchpadBlock } = require('../utils/scratchpadContext');
const {
  TOOL_DEFINITIONS,
  SCRATCHPAD_TOOL_DEFINITIONS,
  WEB_SEARCH_TOOL_DEFINITION,
  FETCH_URL_TOOL_DEFINITION,
  IMAGE_GEN_TOOL_DEFINITION,
  MEMORY_READ_TOOL_DEFINITIONS,
  MEMORY_TOOL_DEFINITIONS,
  CHAT_REFERENCE_TOOL_DEFINITIONS,
  BROWSE_SOLIER_TOOL_DEFINITION,
} = require('../tools/definitions');
const config = require('../config');
const {
  buildSystemPrompt, buildContextAck, composeSystemPrompt, describeContextAck, describeMemoryIndex,
  sessionStateBlock, resolveStatePosition, describeSessionState,
  composeMessageLeadingBlocks, composeMessageTailBlocks,
} = require('../prompts/tessera');
const { resolveFrozenMemoryIndex } = require('../prompts/memoryIndex');
const { resolveMemoryEnabled, resolveMemoryWriteMode } = require('../utils/memoryMaintenance');
const { buildSessionState, hasSessionContext } = require('../prompts/sessionState');
const { renderProfile, resolveUserName, hasProfileData } = require('../prompts/profile');
const { PRESET_NONE } = require('../prompts/presets');
const { executeToolCall } = require('../tools');
const { mergeWebSources } = require('../utils/webSources');
const { normalizeTimeZone, buildCurrentTimeBlock, stampUserMessages } = require('../utils/timeAwareness');
const { buildCurrentLocationBlock } = require('../utils/locationAwareness');
const {
  resolveDriveMediaInMessages,
  summarizeDriveMediaForPreview,
  collectRecentGeneratedMedia,
  attachBlocksToLastUserMessage,
} = require('../utils/chatMedia');
const { resolveWebLinksInMessages } = require('../utils/webLinks');
const { formatNameWithAliases } = require('../utils/localizedNames');
const AppError = require('../utils/AppError');
const { logger } = require('../utils/logger');

// Tool-loop iteration cap (Track A): each iteration is one provider round
// trip; a healthy exchange needs 2-3, so 5 means something is looping.
const MAX_TOOL_ITERATIONS = 5;

const router = express.Router();
const modelsRouter = express.Router();

// Provider dispatch map — shared with the other dispatchers (AX-01).
const { providers } = require('../providers/registry');
const { isPureImageModel, getModelCapabilities, isImageCapableModel } = require('../providers/capabilities');

// Valid provider names
const VALID_PROVIDERS = ['anthropic', 'google', 'openai'];

/**
 * Validate provider name
 * @param {string} provider - Provider name to validate
 * @throws {AppError} If provider is invalid
 */
function validateProvider(provider) {
  if (!provider) {
    throw AppError.validation('Provider is required').withI18n('errors.server.providerRequired');
  }
  if (!VALID_PROVIDERS.includes(provider)) {
    throw AppError.validation(
      `Invalid provider: ${provider}. Must be one of: ${VALID_PROVIDERS.join(', ')}`
    );
  }
}

/**
 * Validate chat request body
 * @param {Object} body - Request body
 * @throws {AppError} If validation fails
 */
function validateChatRequest(body) {
  const { provider, model, messages } = body;

  validateProvider(provider);

  if (!model || typeof model !== 'string') {
    throw AppError.validation('Model is required').withI18n('errors.server.modelRequired');
  }

  if (isPureImageModel(provider, model)) {
    throw AppError.validation(
      `Model "${model}" is an image-generation model and cannot be used as a chat model.`
    ).withI18n('errors.server.imageModelNotForChat', { model });
  }

  if (!messages || !Array.isArray(messages)) {
    throw AppError.validation('Messages array is required');
  }

  if (messages.length === 0) {
    throw AppError.validation('Messages array cannot be empty');
  }

  // Validate each message has role and content
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (!msg.role || (msg.role !== 'user' && msg.role !== 'assistant')) {
      throw AppError.validation(`Message ${i} has invalid role. Must be 'user' or 'assistant'.`);
    }
    if (msg.content === undefined || msg.content === null) {
      throw AppError.validation(`Message ${i} is missing content.`);
    }
  }
}

/**
 * Get provider module
 * @param {string} provider - Provider name
 * @returns {Object} Provider module
 * @throws {AppError} If provider not implemented
 */
function getProvider(provider) {
  const providerModule = providers[provider];
  if (!providerModule) {
    throw AppError.validation(
      `Provider '${provider}' is not yet implemented. Available providers: ${Object.keys(providers).join(', ')}`
    );
  }
  return providerModule;
}

// Authentication is applied at the index.js mount level (along with rate limiters)
// so req.user is already available when requests reach this router.

/**
 * Resolve the conversation/workspace/project ROWS for a chat request.
 *
 * The chat route is otherwise stateless about conversations, so the client
 * passes either a `conversationId` (preferred — the container is resolved from
 * the conversation row) or explicit `workspaceId`/`projectId` (e.g. a new chat
 * not yet persisted). Both are always re-loaded user-scoped, so the client can
 * never inject another user's container or arbitrary file contents.
 *
 * Split from resolveRequestContext (P2-02) because the tool loop needs the
 * rows themselves: the conversation for the tools toggle, the workspace +
 * project as file destinations.
 *
 * @param {Object} req - Express request (req.user, req.body)
 * @returns {{ conversation: Object|null, workspace: Object|null, project: Object|null }}
 */
function resolveRequestContainers(req) {
  const userId = req.user.userId;
  // Guard the types: these come straight from the request body, and passing a
  // non-string to better-sqlite3 throws (TypeError) rather than simply missing.
  const conversationId = typeof req.body.conversationId === 'string' ? req.body.conversationId : null;
  const projectId = typeof req.body.projectId === 'string' ? req.body.projectId : null;
  const workspaceId = typeof req.body.workspaceId === 'string' ? req.body.workspaceId : null;

  let conversation = null;
  let workspace = null;
  let project = null;

  if (conversationId) {
    // Metadata-only lookup — we just need the container ids, not the messages.
    conversation = dal.getConversationMeta(conversationId, userId) || null;
    if (conversation) {
      if (conversation.project_id) project = dal.getProjectById(conversation.project_id, userId);
      if (conversation.workspace_id) workspace = dal.getWorkspaceById(conversation.workspace_id, userId);
    }
  } else {
    if (projectId) project = dal.getProjectById(projectId, userId);
    if (workspaceId) workspace = dal.getWorkspaceById(workspaceId, userId);
  }

  // Inheritance safety net: a project always carries its workspace context even
  // if the caller didn't name the workspace.
  if (project && !workspace && project.workspace_id) {
    workspace = dal.getWorkspaceById(project.workspace_id, userId);
  }

  return { conversation, workspace: workspace || null, project: project || null };
}

/**
 * Assemble the layered context block for a chat request (workspace first,
 * then project — see WORKSPACE_RESTRUCTURE.md). Layering: workspace context
 * frames everything, then project context. Since FC-03a this block is injected
 * as a synthetic user turn (not the system prompt) by assembleProviderInput.
 * A project-level chat inherits both; a workspace-level chat only the
 * workspace; an unfiled chat neither.
 *
 * Per-file context toggles (CT-02) are applied inside the assemblers: they need
 * the conversation (to resolve per-chat overrides) and whether file tools are
 * advertised (to decide whether naming a disabled file in `<available_files>`
 * is actionable or just noise).
 *
 * @param {Object} req - Express request (req.user, req.body)
 * @param {Object} [containers] - resolveRequestContainers(req) result, when
 *   the caller already resolved it (avoids double lookups)
 * @param {boolean} [toolsEnabled] - whether file tools are advertised this
 *   request; defaults to false, which suppresses the manifest
 * @returns {Promise<{ text: string, warning: string|null }|null>} null when
 *   there is nothing to inject
 */
async function resolveRequestContext(req, containers = null, toolsEnabled = false, opts = {}) {
  const userId = req.user.userId;
  const resolved = containers || resolveRequestContainers(req);
  const { workspace, project } = resolved;
  const provider = opts.provider || req.body?.provider || '';
  const model = opts.model || req.body?.model || '';
  const pdfSupported = Boolean(provider && model && getModelCapabilities(provider, model).pdf);
  const nativePdf = pdfSupported
    ? {
        enabled: true,
        previewOnly: opts.previewOnly === true,
        maxFileBytes: config.projectFiles.nativePdfMaxFileBytes,
        remainingBytes: config.projectFiles.nativePdfMaxTotalBytes,
      }
    : null;
  const toggleOpts = { conversationId: resolved.conversation?.id || null, toolsEnabled, nativePdf };

  const blocks = [];
  const nativeDocuments = [];
  const warnings = [];

  if (workspace) {
    const wc = await assembleWorkspaceContext(userId, workspace, toggleOpts);
    if (wc?.text) blocks.push(wc.text);
    if (Array.isArray(wc?.nativeDocuments)) nativeDocuments.push(...wc.nativeDocuments);
    if (wc?.warning) warnings.push(wc.warning);
  }
  if (project) {
    const pc = await assembleProjectContext(userId, project, toggleOpts);
    if (pc?.text) blocks.push(pc.text);
    if (Array.isArray(pc?.nativeDocuments)) nativeDocuments.push(...pc.nativeDocuments);
    if (pc?.warning) warnings.push(pc.warning);
  }

  if (blocks.length === 0 && nativeDocuments.length === 0) return null;
  return {
    text: blocks.join('\n\n'),
    nativeDocuments,
    warning: warnings.length > 0 ? warnings.join(' ') : null,
  };
}

// The synthetic assistant turn that follows the injected knowledge base (so the
// model treats the reference material as already-received context and replies to
// the real latest user message instead of to the KB block) now lives with the
// other prompt text in prompts/tessera.js, as the editable `context_ack` block.

/**
 * Assemble the final (system, messages) for a provider call (File Collaboration,
 * FC-03a). The workspace/project knowledge base no longer rides in the system
 * prompt; it becomes a synthetic **user** turn carrying the context blocks plus
 * a short **assistant** acknowledgement, prepended to the messages. This keeps
 * the persona system prompt stable and cacheable across conversations, and keeps
 * user-uploaded file *data* in the lower-authority user role rather than the
 * system role (better instruction-hierarchy hygiene). The synthetic turns are
 * assembled per request and are never persisted.
 *
 * @param {{text: string}|null} requestContext - resolveRequestContext result
 * @param {string} [systemPrompt] - the persona prompt (goes *after* the Tessera
 *   base layer, which carries the platform preamble + expression protocol)
 * @param {Array} [messages] - the raw conversation messages
 * @param {string[]} [expressionNames] - the persona's expression names, so the
 *   base layer can name the ones that actually exist
 * @returns {{ system: string|undefined, messages: Array }}
 */
function assembleProviderInput(requestContext, systemPrompt, messages = [], expressionNames = [], scratchpadEnabled = false, promptOptions = {}) {
  const leading = composeMessageLeadingBlocks(systemPrompt, { ...promptOptions, expressionNames });
  const leadingParts = [...leading.texts];
  if (requestContext?.text) leadingParts.push(requestContext.text);
  if (promptOptions.memoryIndex) leadingParts.push(promptOptions.memoryIndex);
  const nativeDocs = Array.isArray(requestContext?.nativeDocuments) ? requestContext.nativeDocuments : [];

  const ack = buildContextAck(promptOptions);
  const hasLeading = leadingParts.length > 0 || nativeDocs.length > 0;
  // MM-03: when native PDF documents are attached from workspace/project KB,
  // place them inside the leading cached user turn ahead of the text block so
  // prompt caching covers them across turns. Keep plain string when no docs.
  const leadingContent = nativeDocs.length > 0
    ? [
        ...nativeDocs,
        ...(leadingParts.length > 0 ? [{ type: 'text', text: leadingParts.join('\n\n') }] : []),
      ]
    : leadingParts.join('\n\n');

  const contextMessages = hasLeading
    ? [
        { role: 'user', content: leadingContent },
        // A preset can disable the ack block; then the leading context turn stands alone.
        ...(ack ? [{ role: 'assistant', content: ack }] : []),
      ]
    : [];
  return {
    system: buildSystemPrompt(systemPrompt, expressionNames, {
      scratchpad: scratchpadEnabled,
      ...promptOptions,
    }),
    messages: [...contextMessages, ...messages],
  };
}

/** The conversation turn of a request = its user-message count (FC-03b). */
function countUserTurns(messages) {
  return messages.filter((m) => m && m.role === 'user').length;
}

/**
 * Full request assembly shared by every endpoint (FC-03a + FC-03b): resolve the
 * KB context, append the recency-scoped active-file block to the last user
 * message, then fold the KB into synthetic leading turns. Returns everything the
 * callers need: the final `system`/`messages`, the KB `requestContext` (for the
 * warning header), and `currentTurn` (stamped onto tool writes this request).
 *
 * `toolsEnabled` is resolved HERE rather than by each endpoint (CT-02) because
 * the KB assembly needs it — the `<available_files>` manifest is only emitted
 * when the model actually has read_file to call. It is returned alongside
 * `scratchpadEnabled` so the endpoints use one resolution rather than repeating
 * it and risking drift.
 *
 * @returns {Promise<{ system: string|undefined, messages: Array, requestContext: object|null, currentTurn: number, toolsEnabled: boolean, scratchpadEnabled: boolean }>}
 */
async function assembleChatRequest(req, containers, { systemPrompt, messages, expressionNames, provider, model, presetOverride, nowMs, previewOnly = false }) {
  const userId = req.user.userId;
  const toolsEnabled = resolveToolsEnabled(userId, containers.conversation);
  const promptOptions = resolvePromptOptions(req, containers, model, presetOverride);
  const requestContext = await resolveRequestContext(req, containers, toolsEnabled, {
    provider: provider || req.body?.provider,
    model,
    previewOnly,
  });

  const currentTurn = countUserTurns(messages);
  const conversationId = containers.conversation?.id || null;
  let activeFileTurns = 2;
  let activeMediaTurns = 2;
  let userSettings = null;
  try {
    userSettings = dal.getSettingsByUser(userId);
    activeFileTurns = userSettings.activeFileTurns;
    if (userSettings.activeMediaTurns !== undefined) activeMediaTurns = userSettings.activeMediaTurns;
  } catch (err) {
    logger.warn({ userId, msg: err.message }, 'Could not load activeFileTurns/activeMediaTurns; using defaults');
  }

  const scratchpadEnabled = resolveScratchpadEnabled(userId, containers.conversation);
  const memoryEnabled = resolveMemoryEnabled(userId, containers.conversation);
  const memoryWriteMode = resolveMemoryWriteMode({
    userId,
    conversation: containers.conversation || null,
    settings: userSettings,
  });
  const memoryWriteEnabled = memoryEnabled && memoryWriteMode !== 'readonly';
  const memoryIndex = memoryEnabled
    ? resolveFrozenMemoryIndex({
        userId,
        conversation: containers.conversation || null,
        workspace: containers.workspace || null,
        project: containers.project || null,
        userName: promptOptions.macros?.userName || '',
        previewOnly,
      })
    : '';
  const webSearchEnabled = resolveWebSearchEnabled(userId, containers.conversation);
  const chatReferenceEnabled = resolveChatReferenceEnabled(userId, containers.conversation);
  const browseSolierEnabled = resolveBrowseSolierEnabled(userId, containers.conversation);
  const { enabled: imageGenEnabled, imageModel } = resolveImageGenConfig(userId, containers.conversation);
  const timeAwarenessEnabled = resolveTimeAwarenessEnabled(userId, containers.conversation);
  const locationAwarenessEnabled = resolveLocationAwarenessEnabled(userId, containers.conversation);
  const hasContainer = Boolean(containers.workspace || containers.project);
  const includeCurrentContext = hasSessionContext({
    workspace: containers.workspace || null,
    project: containers.project || null,
    conversationId,
    toolsEnabled,
    scratchpadEnabled,
  });

  // TL-01 / TL-02: when Time Awareness is enabled for the persona, freeze the
  // request clock once (cache-safe across multi-round tool loops), stamp each
  // user message from its persisted created_at + timezone (immutable across
  // turns and travel), and emit <current_time> inside the volatile tail.
  const requestNowMs = Number.isFinite(nowMs) ? nowMs : Date.now();
  let stampedMessages = messages;
  let currentTimeBlock = '';
  if (timeAwarenessEnabled) {
    const clientTimeZone = normalizeTimeZone(req.body?.clientTimeZone);
    const fallbackTimeZone = (promptOptions.profileEnabled && promptOptions.homeTimeZone)
      ? promptOptions.homeTimeZone
      : 'UTC';
    let savedRows = [];
    if (conversationId) {
      try {
        savedRows = dal.getMessagesByConversation(conversationId, userId);
      } catch (err) {
        logger.warn({ userId, conversationId, msg: err.message }, 'Could not load messages for timestamps');
      }
    }
    stampedMessages = stampUserMessages(messages, savedRows, {
      fallbackTimeZone,
      defaultNowMs: requestNowMs,
    });
    currentTimeBlock = buildCurrentTimeBlock({
      nowMs: requestNowMs,
      clientTimeZone,
      homeTimeZone: promptOptions.homeTimeZone,
      profileEnabled: promptOptions.profileEnabled,
    });
  }

  // TL-03: when Location Awareness is enabled for the persona, emit transient
  // `<current_location>` inside the volatile tail (never persisted in history).
  let currentLocationBlock = '';
  if (locationAwarenessEnabled) {
    currentLocationBlock = buildCurrentLocationBlock({
      clientLocation: req.body?.clientLocation,
      homeLocation: promptOptions.homeLocation,
      profileEnabled: promptOptions.profileEnabled,
    });
  }

  // DF-02: assemble volatile per-turn data (`<session_state>`, `<current_time>`,
  // `<current_location>`, `<active_files>`, `<scratchpad>`) inside a single
  // `<current_context>` XML envelope prepended ahead of the latest user message
  // so the user's words land last with peak recency while keeping the entire
  // history prefix 100% cache-identical. Bare chats without Time/Location
  // Awareness omit `<current_context>` completely; bare chats with them emit
  // ONLY the active `<current_time>` / `<current_location>` blocks.
  const stateText = includeCurrentContext
    ? buildSessionState({
        workspace: containers.workspace || null,
        project: containers.project || null,
        conversationId,
        scratchpadEnabled,
      })
    : '';

  const withState = {
    ...promptOptions,
    expressionNames,
    toolsEnabled,
    memoryEnabled,
    memoryWriteEnabled,
    memoryIndex,
    chatReferenceEnabled,
    browseSolierEnabled,
    webSearchEnabled,
    imageGenEnabled,
    timeAwarenessEnabled,
    locationAwarenessEnabled,
    hasContainer,
    bareChat: !includeCurrentContext && !currentTimeBlock && !currentLocationBlock,
    sessionState: stateText,
    currentTime: currentTimeBlock,
    currentLocation: currentLocationBlock,
  };

  let trailingMessages = stampedMessages;
  const tailSegments = [];
  if (includeCurrentContext || currentTimeBlock || currentLocationBlock) {
    const contextParts = [];
    if (includeCurrentContext) {
      const sBlock = sessionStateBlock(withState);
      if (sBlock) contextParts.push(sBlock);
    }
    if (currentTimeBlock) {
      contextParts.push(currentTimeBlock);
    }
    if (currentLocationBlock) {
      contextParts.push(currentLocationBlock);
    }
    if (includeCurrentContext) {
      // Collect conversation file ids already sent natively via drive_media so
      // activeFiles doesn't duplicate a chat PDF as extracted text (MM-03).
      const presentMediaIds = new Set();
      for (const m of messages) {
        if (!Array.isArray(m?.content)) continue;
        for (const b of m.content) {
          if (b && b.type === 'drive_media' && b.fileId) presentMediaIds.add(b.fileId);
        }
      }
      const activeBlock = await resolveActiveFileBlock(userId, conversationId, currentTurn, activeFileTurns, {
        excludeFileIds: presentMediaIds,
      });
      if (activeBlock) contextParts.push(activeBlock);

      if (scratchpadEnabled) {
        const scratchpadBlock = resolveScratchpadBlock(conversationId, currentTurn, config.scratchpad.injectDiffCount);
        if (scratchpadBlock) contextParts.push(scratchpadBlock);
      }
    }

    if (contextParts.length > 0) {
      tailSegments.push(`<current_context>\n${contextParts.join('\n\n')}\n</current_context>`);
    }
  }
  const customTail = composeMessageTailBlocks(withState);
  if (customTail.texts.length > 0) tailSegments.push(...customTail.texts);

  if (tailSegments.length > 0) {
    const tailPayload = tailSegments.join('\n\n');
    trailingMessages = resolveStatePosition(withState) === 'after'
      ? appendToLastUserMessage(stampedMessages, tailPayload)
      : prependToLastUserMessage(stampedMessages, tailPayload);
  }

  // MM Pass 1: re-attach recent generated images onto the trailing user turn
  // for `activeMediaTurns` turns so follow-up questions see the image visually
  // without altering earlier cached history turns.
  if (conversationId && activeMediaTurns > 0) {
    const existingIds = new Set();
    for (const m of trailingMessages) {
      if (!Array.isArray(m?.content)) continue;
      for (const b of m.content) {
        if (b && b.type === 'drive_media' && b.fileId) existingIds.add(b.fileId);
      }
    }
    const recentMedia = collectRecentGeneratedMedia(userId, conversationId, activeMediaTurns, existingIds);
    if (recentMedia.length > 0) {
      trailingMessages = attachBlocksToLastUserMessage(trailingMessages, recentMedia);
    }
  }

  const { system, messages: assembled } =
    assembleProviderInput(requestContext, systemPrompt, trailingMessages, expressionNames, scratchpadEnabled, withState);
  return {
    system, messages: assembled, requestContext, currentTurn, toolsEnabled, scratchpadEnabled, memoryEnabled, memoryWriteMode, memoryWriteEnabled, chatReferenceEnabled, browseSolierEnabled, webSearchEnabled, imageGenEnabled, imageModel, timeAwarenessEnabled, locationAwarenessEnabled,
    // AP-05: the inspector re-describes the SAME inputs rather than guessing.
    promptOptions: withState,
  };
}

/**
 * Resolve whether file tools are enabled for this request (Track A).
 * Precedence: conversation override (tools_enabled 1/0) → persona base
 * (model_config.toolsEnabled) → false. Resolved SERVER-SIDE only — the
 * client never passes a tools flag and the routes never forward one, so
 * tools cannot be injected via the request body.
 *
 * A request without a persisted conversation (e.g. a preview for a fresh
 * chat) has no override or persona to consult → tools off.
 *
 * @param {string} userId
 * @param {Object|null} conversation - conversations row (snake_case)
 * @returns {boolean}
 */
/**
 * Build the runToolLoop inputs shared by the JSON and SSE endpoints, so the
 * two branches can't drift (same params contract, same tool context).
 * @param {Object} req - Express request (req.user)
 * @param {Object} containers - resolveRequestContainers(req) result
 * @param {Object} chatParams - { model, messages, systemPrompt, modelParams, attachments }
 * @returns {{ params: Object, toolContext: Object }}
 */
function buildToolLoopInvocation(req, containers, chatParams, turnOrdinal = null, extras = {}) {
  return {
    params: chatParams,
    toolContext: {
      userId: req.user.userId,
      workspace: containers.workspace,
      project: containers.project,
      conversationId: containers.conversation?.id || null,
      personaId: containers.conversation?.persona_id || null,
      // Turn a tool write is stamped with (FC-03b) = the user-message count of
      // THIS request, so the file is live on the next turn. Computed from the
      // raw messages (before the KB synthetic turn is prepended).
      turnOrdinal,
      // MM-05: Dedicated Image Model & per-turn spend guardrail counter.
      imageModel: extras.imageModel || null,
      turnImageGenCount: 0,
      // MEM-03 / MEM-04: whether `save_memory` writes are permitted this session.
      memoryWriteEnabled: extras.memoryWriteEnabled !== false,
      // MEM-05: whether `recent_chats`, `search_chats`, and `read_chat` are permitted this session.
      chatReferenceEnabled: extras.chatReferenceEnabled !== false,
      // MEM-06: whether `browse_solier` is permitted this session, plus frozen turn-start grants.
      browseSolierEnabled: extras.browseSolierEnabled !== false,
      ...(extras.containerGrants !== undefined ? { containerGrants: extras.containerGrants } : {}),
    },
  };
}

function resolveToolsEnabled(userId, conversation) {
  if (!conversation) return false;
  if (conversation.tools_enabled === 0) return false;
  if (conversation.tools_enabled === 1) return true;
  if (!conversation.persona_id) return false;
  const persona = dal.getPersonaById(conversation.persona_id, userId);
  return persona?.modelConfig?.toolsEnabled === true;
}

/**
 * Resolve whether Web Search is enabled for this request (WS-01).
 * Precedence: conversation override (web_search_enabled 1/0) → persona default
 * (model_config.webSearchEnabled) → false (off by default).
 * Resolved server-side only so clients cannot inject web search via request body.
 *
 * @param {string} userId
 * @param {Object|null} conversation - conversations row (snake_case)
 * @returns {boolean}
 */
function resolveWebSearchEnabled(userId, conversation) {
  if (!conversation) return false;
  if (conversation.web_search_enabled === 0) return false;
  if (conversation.web_search_enabled === 1) return true;
  if (!conversation.persona_id) return false;
  const persona = dal.getPersonaById(conversation.persona_id, userId);
  return persona?.modelConfig?.webSearchEnabled === true;
}

/**
 * Resolve whether Chat Reference (`recent_chats`, `search_chats`, `read_chat`) is
 * enabled for this request (MEM-05, `docs/design/MEMORY_SYSTEM_DESIGN.md` D4).
 * Precedence: conversation override (`chat_reference_enabled` 1/0) -> persona default
 * (`model_config.chatReferenceEnabled`) -> false (`chat -> persona -> off`).
 *
 * @param {string} userId
 * @param {Object|null} conversation - conversations row (snake_case)
 * @returns {boolean}
 */
function resolveChatReferenceEnabled(userId, conversation) {
  if (!conversation) return false;
  if (conversation.chat_reference_enabled === 0) return false;
  if (conversation.chat_reference_enabled === 1) return true;
  if (!conversation.persona_id) return false;
  const persona = dal.getPersonaById(conversation.persona_id, userId);
  return persona?.modelConfig?.chatReferenceEnabled === true;
}

/**
 * Resolve whether Study Browsing (`browse_solier`) is enabled for this request (`MEM-06` D6).
 * Precedence: conversation override (`browse_solier_enabled` 1/0) -> persona default
 * (`model_config.browseSolierEnabled`) -> false (`chat -> persona -> off`).
 */
function resolveBrowseSolierEnabled(userId, conversation) {
  if (!conversation) return false;
  if (conversation.browse_solier_enabled === 0) return false;
  if (conversation.browse_solier_enabled === 1) return true;
  if (!conversation.persona_id) return false;
  const persona = dal.getPersonaById(conversation.persona_id, userId);
  return persona?.modelConfig?.browseSolierEnabled === true;
}

function hasAnyOnceGrant(grants) {
  if (!grants || typeof grants !== 'object') return false;
  const wsVals = Object.values(grants.workspaces || {});
  const projVals = Object.values(grants.projects || {});
  return wsVals.includes('once') || projVals.includes('once');
}

/**
 * Resolve whether tool-backed Image Generation (`generate_image`) is active for
 * this request (MM-05). Precedence mirrors Web Search:
 *   conversation override (image_gen_enabled 1/0) → persona default
 *   (model_config.imageGenEnabled) → false.
 * Additionally requires a configured Dedicated Image Model (`settings.imageModel`)
 * with an active API key so Solier never advertises a dead tool.
 *
 * @param {string} userId
 * @param {Object|null} conversation
 * @returns {{ enabled: boolean, imageModel: { provider: string, model: string } | null }}
 */
function resolveImageGenConfig(userId, conversation) {
  if (!conversation) return { enabled: false, imageModel: null };
  let optedIn = false;
  if (conversation.image_gen_enabled === 0) {
    optedIn = false;
  } else if (conversation.image_gen_enabled === 1) {
    optedIn = true;
  } else if (conversation.persona_id) {
    const persona = dal.getPersonaById(conversation.persona_id, userId);
    optedIn = persona?.modelConfig?.imageGenEnabled === true;
  }
  if (!optedIn) return { enabled: false, imageModel: null };

  try {
    const settings = dal.getSettingsByUser(userId);
    const img = settings?.imageModel;
    if (!img || !img.provider || !img.model) return { enabled: false, imageModel: null };
    if (!isImageCapableModel(img.provider, img.model)) return { enabled: false, imageModel: null };
    if (!dal.getApiKey(userId, img.provider)) return { enabled: false, imageModel: null };
    return { enabled: true, imageModel: img };
  } catch (err) {
    logger.warn({ userId, msg: err.message }, 'Could not resolve imageModel; disabling generate_image');
    return { enabled: false, imageModel: null };
  }
}

/**
 * Resolve whether Time Awareness is enabled for this request (TL-01).
 * Persona-only opt-in (default false). Resolved strictly server-side so
 * non-time-aware personas stay completely insulated from real-world clocks.
 *
 * @param {string} userId
 * @param {Object|null} conversation - conversations row (snake_case)
 * @returns {boolean}
 */
function resolveTimeAwarenessEnabled(userId, conversation) {
  if (!conversation?.persona_id) return false;
  const persona = dal.getPersonaById(conversation.persona_id, userId);
  return persona?.modelConfig?.timeAwarenessEnabled === true;
}

/**
 * Resolve whether Location Awareness is enabled for this request (TL-03).
 * Persona-only opt-in (default false), completely independent of Time Awareness
 * and Profile access. Resolved strictly server-side.
 *
 * @param {string} userId
 * @param {Object|null} conversation - conversations row (snake_case)
 * @returns {boolean}
 */
function resolveLocationAwarenessEnabled(userId, conversation) {
  if (!conversation?.persona_id) return false;
  const persona = dal.getPersonaById(conversation.persona_id, userId);
  return persona?.modelConfig?.locationAwarenessEnabled === true;
}

/**
 * Resolve the effective Stage 1 web search transport mode for a provider + tool mix.
 * - Anthropic & OpenAI Responses API mix native web search cleanly with custom tools.
 * - Current-gen Gemini (3.5+/4.x) also mixes native `{ google_search: {} }` with
 *   custom tools via `toolConfig.includeServerSideToolInvocations`.
 * - Legacy Gemini models (< 3.5) cannot mix them, so custom-tools-on chats
 *   fall back to the automatic Gemini Search Bridge (`gemini_bridge`).
 *
 * @param {string} provider
 * @param {boolean} webSearchEnabled
 * @param {boolean} hasCustomTools
 * @param {string} [model]
 * @returns {'anthropic_native'|'openai_native'|'gemini_native'|'gemini_bridge'|'none'}
 */
function resolveWebSearchMode(provider, webSearchEnabled, hasCustomTools, model = '') {
  if (!webSearchEnabled) return 'none';
  if (provider === 'anthropic') return 'anthropic_native';
  if (provider === 'openai') return 'openai_native';
  if (provider === 'google') {
    if (!hasCustomTools) return 'gemini_native';
    return providers.google?.isCurrentGenerationModel?.(model) ? 'gemini_native' : 'gemini_bridge';
  }
  return 'none';
}

/**
 * Resolve the prompt preset for this request (AP-01). Precedence, mirroring the
 * other two resolvers:
 *   conversation.preset_id → persona.modelConfig.presetId → settings.default_preset_id
 *   → none (the built-in prompt layer)
 *
 * Server-side only, and every lookup is scoped to the requesting user, so a
 * preset id the client made up resolves to nothing rather than to someone else's
 * prompt. A dangling id (preset deleted underneath a chat) resolves to the
 * built-in layer for the same reason — `getPromptPreset` simply returns nothing.
 *
 * @param {string} userId
 * @param {Object|null} conversation - conversations row (snake_case)
 * @returns {Object|null} the preset's `blocks` JSON, or null for the built-in
 */
function resolvePromptPreset(userId, conversation) {
  const tryPreset = (id) => (id ? dal.getPromptPreset(id, userId) : undefined);

  // PRESET_NONE stops the walk with the built-in layer (AP-04): it is how a
  // chat opts out of a preset its persona or the account default supplies. It
  // is checked at each level, not once, so the level that says "none" wins over
  // everything BELOW it while still being overridable from above.
  if (conversation?.preset_id === PRESET_NONE) return null;
  let preset = tryPreset(conversation?.preset_id);

  if (!preset && conversation?.persona_id) {
    const persona = dal.getPersonaById(conversation.persona_id, userId);
    if (persona?.modelConfig?.presetId === PRESET_NONE) return null;
    preset = tryPreset(persona?.modelConfig?.presetId);
  }
  if (!preset) {
    try {
      preset = tryPreset(dal.getSettingsByUser(userId).defaultPresetId);
    } catch (err) {
      logger.warn({ userId, msg: err.message }, 'Could not load the default prompt preset');
    }
  }
  return preset ? preset.blocks : null;
}

/**
 * Everything the prompt layer needs for one request: the resolved preset plus
 * the macro values. Kept together so a caller can't pass one without the other
 * and end up expanding `{{char}}` to an empty string by accident.
 *
 * @param {Object} req - Express request (req.user)
 * @param {Object} containers - resolveRequestContainers(req) result
 * @param {string} [model] - the model id for this request ({{model}})
 * @returns {{preset: Object|null, macros: Object}}
 */
function resolvePromptOptions(req, containers, model, presetOverride) {
  const userId = req.user.userId;
  const conversation = containers.conversation || null;
  const persona = conversation?.persona_id
    ? dal.getPersonaById(conversation.persona_id, userId)
    : null;
  // The user profile (UP-03). Read on every request because it is prompt
  // content and must be current; it is a single indexed row, and the block it
  // feeds is byte-stable between edits, so it neither costs much nor disturbs
  // the cached prefix (docs/design/PROFILE_DESIGN.md D2).
  let profile = null;
  try {
    profile = dal.getUserProfile(userId);
  } catch (err) {
    // A profile that cannot be read must not take the chat down with it. The
    // block simply skips, exactly as it does for a user who wrote none.
    logger.warn({ userId, msg: err.message }, 'Could not load user profile; omitting the profile block');
  }

  return {
    // `presetOverride` is the inspector previewing a specific preset (AP-05);
    // it is resolved user-scoped by the caller, and only the preview route
    // passes it. The real send paths always resolve from the conversation.
    preset: presetOverride !== undefined ? presetOverride : resolvePromptPreset(userId, conversation),
    profileEnabled: resolveProfileEnabled(persona),
    hasProfile: hasProfileData(profile),
    homeTimeZone: normalizeTimeZone(profile?.details?.timezone),
    homeLocation: typeof profile?.details?.location === 'string' ? profile.details.location.trim() : '',
    auxExpressions: resolveAuxExpressionsActive(userId),
    macros: {
      personaName: formatNameWithAliases(
        (typeof persona?.name === 'string' ? persona.name.trim() : '')
          || (typeof req.body?.personaName === 'string' ? req.body.personaName.trim() : ''),
        persona?.localizedMeta
      ),
      userName: resolveUserName(profile, dal.findUserById(userId)?.display_name),
      profileText: renderProfile(profile),
      workspaceName: containers.workspace?.name || '',
      projectName: containers.project?.name || '',
      model: model || '',
    },
  };
}

/**
 * Whether aux-model expression picking is actually active for this user:
 * requires the opt-in toggle ON, an aux model pointing at an implemented
 * provider, and a stored API key for that provider. Fails open (`false`) so
 * the main model keeps declaring `[expression: name]` tags rather than leaving
 * the avatar stuck.
 * @param {string} userId
 * @returns {boolean}
 */
function resolveAuxExpressionsActive(userId) {
  try {
    const settings = dal.getSettingsByUser(userId);
    if (!settings?.auxExpressions) return false;
    const aux = settings.auxModel;
    if (!aux || !aux.provider || !aux.model) return false;
    if (!providers[aux.provider]) return false;
    return Boolean(dal.getApiKey(userId, aux.provider));
  } catch (err) {
    logger.warn({ userId, msg: err.message }, 'Could not resolve auxExpressions state; falling back to inline tags');
    return false;
  }
}

/**
 * Whether this persona is shown the user profile (UP-03, D6).
 *
 * ON unless the persona explicitly opted out — the inverse of `toolsEnabled`,
 * which stores only `true`. The defaults differ because the features do: file
 * tools reach outside the chat and should be asked for, while the profile is
 * the whole point of writing one. Defaulting it off would mean a user fills in
 * the page, and then nothing happens until they also visit every persona.
 *
 * One switch for the whole profile, never per section (D6).
 *
 * @param {Object|null} persona - personas row, model_config already parsed
 * @returns {boolean}
 */
function resolveProfileEnabled(persona) {
  return persona?.modelConfig?.profileEnabled !== false;
}

/**
 * Resolve whether the scratchpad is active for this request (SP-02). Gated
 * independently of file tools (Decision 3). Precedence:
 *   conversation override (scratchpad_enabled 1/0)
 *   → persona base (model_config.scratchpadEnabled, either way)
 *   → ON, for any saved conversation.
 *
 * ON BY DEFAULT (SS-03). This used to AUTO-ARM instead: the pad counted as
 * active only once it already had content. That was written before the
 * scratchpad's role was settled, and it contradicts it — the pad is meant to be
 * the default place ideas get developed
 * (docs/design/SESSION_STATE_DESIGN.md §3), but auto-arm meant the tools were not
 * advertised at all until the USER seeded the pad first. The model could never
 * open the door itself: a fresh chat reported `tools: []`, so it could not
 * offer to put anything there, only wait to be invited.
 *
 * The cost of defaulting on is two extra tool definitions per request; the cost
 * of defaulting off was a headline feature the model could not reach.
 *
 * Server-side only, like resolveToolsEnabled. "Active" means the scratchpad
 * tools are advertised and the pad is injected when non-empty.
 * @param {string} userId
 * @param {Object|null} conversation - conversations row (snake_case)
 * @returns {boolean}
 */
function resolveScratchpadEnabled(userId, conversation) {
  // No pad without a saved conversation to hang it on.
  if (!conversation) return false;
  // Explicit per-chat opt-out / opt-in always wins.
  if (conversation.scratchpad_enabled === 0) return false;
  if (conversation.scratchpad_enabled === 1) return true;
  // Persona base, now meaningful in BOTH directions: a persona that has no use
  // for a scratchpad can turn it off for its chats, where before it could only
  // turn it on (which the default now does anyway).
  if (conversation.persona_id) {
    const persona = dal.getPersonaById(conversation.persona_id, userId);
    const base = persona?.modelConfig?.scratchpadEnabled;
    if (base === true || base === false) return base;
  }
  return true;
}

/**
 * Resolve whether the Memory Library (`<memory_index>` + `read_memories` /
 * `search_memories` / `save_memory`) is active for this request (MEM-03).
 * Precedence mirrors Scratchpad:
 *   conversation override (`memory_enabled` 1/0)
 *   -> persona base (`model_config.memoryEnabled` true/false)
 *   -> ON when the conversation belongs to a persona, workspace, or project.
 *
 * @param {string} userId
 * @param {Object|null} conversation - conversations row (snake_case)
 * @returns {boolean}
 */
/**
 * The tool set advertised to the model for this request: file tools when the
 * file-tools toggle is on, scratchpad tools when the scratchpad is active — each
 * independently. Empty array = no tool loop.
 * @param {boolean} toolsEnabled
 * @param {boolean} scratchpadEnabled
 * @returns {Array}
 */
function resolveAdvertisedTools(toolsEnabled, scratchpadEnabled, imageGenEnabled = false, fetchUrlEnabled = false, memoryEnabled = false, memoryWriteEnabled = true, chatReferenceEnabled = false, browseSolierEnabled = false) {
  return [
    ...(toolsEnabled ? TOOL_DEFINITIONS : []),
    ...(scratchpadEnabled ? SCRATCHPAD_TOOL_DEFINITIONS : []),
    ...(memoryEnabled ? (memoryWriteEnabled ? MEMORY_TOOL_DEFINITIONS : MEMORY_READ_TOOL_DEFINITIONS) : []),
    ...(chatReferenceEnabled ? CHAT_REFERENCE_TOOL_DEFINITIONS : []),
    ...(browseSolierEnabled ? [BROWSE_SOLIER_TOOL_DEFINITION] : []),
    ...(imageGenEnabled ? [IMAGE_GEN_TOOL_DEFINITION] : []),
    ...(fetchUrlEnabled ? [FETCH_URL_TOOL_DEFINITION] : []),
  ];
}

/**
 * Effective custom tool definitions for the request: appends the Gemini Search
 * Bridge `web_search` declaration ONLY when `webSearchMode === 'gemini_bridge'`.
 * @param {Array} advertisedTools
 * @param {string} webSearchMode
 * @returns {Array}
 */
function resolveLoopTools(advertisedTools, webSearchMode) {
  if (webSearchMode === 'gemini_bridge') {
    return [...advertisedTools, WEB_SEARCH_TOOL_DEFINITION];
  }
  return advertisedTools;
}

/**
 * The Track A tool loop (decision 3 in docs/design/PHASE2_TASKS.md): repeatedly call
 * the provider NON-streaming; when the model requests tools, execute them and
 * continue with the raw assistant message + a tool-result message appended
 * (raw-message discipline — decision 4); stop at the first response with no
 * tool calls, which is the final answer.
 *
 * Ordering invariant: results[i] must answer calls[i] — Gemini pairs
 * same-name parallel responses by order alone. Tools execute sequentially to
 * keep that trivially true.
 *
 * Abort: checked between the provider round trip and tool execution, and
 * between tools — a tool has side effects, so nothing executes after the
 * client disconnects. An abort mid-provider-fetch surfaces as AbortError and
 * is converted to `{ aborted: true }`.
 *
 * @param {Object} opts
 * @param {Object} opts.providerModule - Must implement chatRaw/formatChatResult
 *   + the tool contract (formatTools/extractToolCalls/buildToolResultMessage)
 * @param {string} opts.apiKey
 * @param {Object} opts.params - { model, messages, systemPrompt, modelParams, attachments }
 *   (NO prefill — skipped when tools are on, decision 5)
 * @param {Object} opts.toolContext - { userId, workspace, project, conversationId }
 * @param {AbortSignal} [opts.signal]
 * @param {(event: Object) => void} [opts.onToolStart] - Called right before each
 *   tool executes, with { callId, tool, filename?, destination?, query? } so the
 *   client can display live running progress (UIP-10).
 * @param {(event: Object) => void} [opts.onEvent] - Called after each tool
 *   executes, with { callId, tool, filename?, ok } (compact — no file contents)
 * @param {(payload: Object) => void} [opts.onDelta] - When given AND the
 *   provider implements `streamRaw`, every round streams: text deltas are
 *   forwarded in the provider's own SSE shape as the model produces them,
 *   including the narration it writes BEFORE calling a tool (which the
 *   non-streaming loop discarded — only the last round's text ever surfaced).
 * @returns {Promise<{ result?: Object, toolEvents: Array, aborted?: boolean,
 *   streamed?: boolean }>} `streamed` tells the caller the text has already
 *   gone to the client, so it must not be sent again as a final chunk.
 */
async function runToolLoop({ providerModule, provider, apiKey, params, toolContext, signal, onToolStart = () => {}, onEvent = () => {}, onDelta = null }) {
  const messages = [...params.messages];
  const toolEvents = [];
  const collectedSources = [];
  const streaming = Boolean(onDelta && typeof providerModule.streamRaw === 'function');
  // Providers without native call IDs (e.g. Gemini's synthetic `${name}_${i}`)
  // repeat IDs across rounds; keep every callId unique across the turn so the
  // client's live tool disclosure never overwrites earlier rounds in place.
  const seenCallIds = new Set();
  const uniqueCallId = (rawId, fallback, iter) => {
    const base = (typeof rawId === 'string' && rawId) ? rawId : fallback;
    if (!seenCallIds.has(base)) {
      seenCallIds.add(base);
      return base;
    }
    let candidate = `${base}_r${iter}`;
    let n = 1;
    while (seenCallIds.has(candidate)) {
      candidate = `${base}_r${iter}_${n++}`;
    }
    seenCallIds.add(candidate);
    return candidate;
  };

  // Rounds are separate provider calls, so their text arrives as separate runs
  // with no whitespace between them. Insert a blank line before a later round's
  // first delta — lazily, so a round that produces no text adds no gap.
  //
  // Built through formatFinalSseEvent, which is already part of the tool
  // contract and already emits the PROVIDER's own payload shape. Hardcoding
  // Anthropic's `content_block_delta` here worked for Anthropic and was
  // silently dropped by the Gemini client, which walks
  // candidates[0].content.parts and has no idea what a delta is — the rounds
  // just ran together. chat.js stays provider-agnostic by construction.
  // Usage capture (U-01, docs/design/USAGE_MEASUREMENT_DESIGN.md). ONE ROW PER CALL:
  // this loop is the choke point every round already passes through, which is
  // why the row count matches the provider-call count rather than the turn
  // count. Best-effort throughout — a usage write must never cost the user
  // their turn, so every failure here is logged and swallowed.
  const turnUsage = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheCreateTokens: 0,
    webSearchRequests: 0,
  };
  let hasTurnUsage = false;

  const recordUsage = (data, round, { aborted = false, partial } = {}) => {
    try {
      if (typeof providerModule.extractUsage !== 'function') return;
      // On an abort, `partial` is whatever the provider latched before the stop
      // — a normalised shape already, not a raw response.
      const usage = aborted ? (partial || null) : providerModule.extractUsage(data);
      if (usage) {
        hasTurnUsage = true;
        turnUsage.inputTokens += usage.inputTokens || 0;
        turnUsage.outputTokens += usage.outputTokens || 0;
        turnUsage.cacheReadTokens += usage.cacheRead || 0;
        turnUsage.cacheCreateTokens += usage.cacheWrite || 0;
        if (Number.isFinite(usage.webSearchRequests)) {
          turnUsage.webSearchRequests += usage.webSearchRequests;
        }
        if (toolContext.userId || toolContext.conversationId) {
          dal.addUsageEvent({
            userId: toolContext.userId || null,
            conversationId: toolContext.conversationId || null,
            personaId: toolContext.personaId || null,
            kind: 'chat',
            turn: toolContext.turnOrdinal,
            round,
            provider,
            model: params.model,
            ...usage,
            // The output side of an interrupted round is a floor: the count only
            // settles on the provider's final frame, which never arrived.
            outputPartial: aborted,
          });
        }
      }
      if (aborted) dal.markTurnAborted(toolContext.conversationId, toolContext.turnOrdinal);
    } catch (err) {
      logger.warn({ reason: err.message, round }, 'usage capture failed');
    }
  };

  // THE ONLY WAY OUT ON AN ABORT. The loop has three abort exits — a rejected
  // fetch, a stop noticed after the provider returned, and a stop noticed while
  // a tool executor was running — and a turn stopped through any of them must
  // be flagged the same way. Marking at one site and returning bare objects at
  // the others is exactly the bug this funnel prevents: rounds already written
  // keep aborted = 0, and a rollup then presents a stopped turn as a completed
  // one. The executor path is the LIKELIEST place a mid-turn stop lands, since
  // a round can sit in a tool for seconds with no in-flight request to reject.
  const abortHere = (round, rest = {}) => {
    recordUsage(null, round, { aborted: true });
    return { aborted: true, ...rest };
  };

  let streamedAnyText = false;
  let roundHasText = false;
  const emitDelta = (payload) => {
    if (!roundHasText && streamedAnyText) {
      onDelta(providerModule.formatFinalSseEvent({ text: '\n\n' }).data);
    }
    roundHasText = true;
    streamedAnyText = true;
    onDelta(payload);
  };

  try {
    for (let iteration = 0; iteration < MAX_TOOL_ITERATIONS; iteration++) {
    let data;
    roundHasText = false;
    let streamedServerToolEvents = false;
    const activeTools = params.tools !== undefined ? params.tools : TOOL_DEFINITIONS;
    const allowedToolNames = new Set(activeTools.map((t) => t.name));
    try {
      // `params.tools` is the resolved set (file tools and/or scratchpad tools,
      // gated independently by the caller). When native web search runs with
      // custom tools OFF, `params.tools` is `[]` (not omitted), so pass it as-is
      // rather than falling back to TOOL_DEFINITIONS. Prefill is always dropped.
      const callParams = {
        ...params,
        messages,
        prefill: undefined,
        tools: activeTools,
      };
      data = streaming
        ? await providerModule.streamRaw(apiKey, callParams, {
            onDelta: emitDelta,
            onToolStart,
            onServerToolEvent: (ev) => {
              streamedServerToolEvents = true;
              const idx = ev?.callId ? toolEvents.findIndex((e) => e.callId === ev.callId) : -1;
              if (idx !== -1) toolEvents[idx] = { ...toolEvents[idx], ...ev };
              else toolEvents.push(ev);
              onEvent(ev);
            },
          }, signal)
        : await providerModule.chatRaw(apiKey, callParams, signal);
    } catch (err) {
      if (err.name === 'AbortError') {
        // The interrupted round is not a blank: providers attach whatever they
        // had latched before the stop (`err.partialUsage`), so the input side —
        // which Anthropic reports up front on message_start — is exact even
        // here. Recorded as partial rather than dropped, because under-reporting
        // is the one failure this feature cannot afford.
        recordUsage(null, iteration, { aborted: true, partial: err.partialUsage });
        return { aborted: true, toolEvents, sources: mergeWebSources(collectedSources), streamed: streaming };
      }
      throw err;
    }

    recordUsage(data, iteration);

    // Collect provider-native web search sources & (for non-streaming or providers
    // that report grounding only at round end) completed server-tool events.
    if (typeof providerModule.extractWebSources === 'function') {
      const roundSources = providerModule.extractWebSources(data);
      if (roundSources) collectedSources.push(roundSources);
    }
    if (!streamedServerToolEvents && typeof providerModule.extractServerToolEvents === 'function') {
      for (const sev of providerModule.extractServerToolEvents(data)) {
        const entry = sev?.callId
          ? { ...sev, callId: uniqueCallId(sev.callId, `sev_${iteration}_${toolEvents.length}`, iteration) }
          : sev;
        toolEvents.push(entry);
        onEvent(entry);
      }
    }

    const extraction = providerModule.extractToolCalls(data);
    if (!extraction) {
      // Streamed rounds have already delivered their text to the client, so
      // there is no result to format — and formatChatResult would throw on a
      // final round that legitimately produced none.
      const mergedSources = mergeWebSources(collectedSources);
      const finalUsage = hasTurnUsage
        ? {
            inputTokens: turnUsage.inputTokens,
            outputTokens: turnUsage.outputTokens,
            cacheReadTokens: turnUsage.cacheReadTokens,
            cacheCreateTokens: turnUsage.cacheCreateTokens,
            ...(turnUsage.webSearchRequests > 0 ? { webSearchRequests: turnUsage.webSearchRequests } : {}),
          }
        : null;
      return streaming
        ? { toolEvents, sources: mergedSources, usage: finalUsage, streamed: true }
        : { result: providerModule.formatChatResult(data, params.model), toolEvents, sources: mergedSources, usage: finalUsage };
    }

    if (signal?.aborted) return abortHere(iteration, { toolEvents, sources: mergeWebSources(collectedSources), streamed: streaming });

    messages.push(extraction.rawAssistantMessage);

    const results = [];
    for (const call of extraction.calls) {
      const callId = uniqueCallId(call.id, `call_${iteration}_${results.length}`, iteration);
      const callMeta = {
        callId,
        tool: call.name,
        ...(typeof call.input?.filename === 'string' ? { filename: call.input.filename } : {}),
        // move_file's target scope, so the history trail can say where the
        // file went (TT-01, docs/design/TOOL_TRAIL_DESIGN.md).
        ...(typeof call.input?.destination === 'string' ? { destination: call.input.destination } : {}),
        ...(typeof call.input?.query === 'string' ? { query: call.input.query } : {}),
        ...(call.name === 'fetch_url' && typeof call.input?.url === 'string' ? { pageUrl: call.input.url } : {}),
        ...(call.name === 'read_memories'
          ? {
              memoryTarget: Array.isArray(call.input?.ids) && call.input.ids.length > 0
                ? call.input.ids.slice(0, 4).join(', ')
                : (typeof call.input?.scope === 'string' ? call.input.scope : ''),
            }
          : {}),
        ...(call.name === 'save_memory'
          ? {
              ...(typeof call.input?.action === 'string' ? { memoryAction: call.input.action } : {}),
              ...(typeof call.input?.scope === 'string' ? { memoryScope: call.input.scope } : {}),
              ...(typeof (call.input?.title || call.input?.id) === 'string'
                ? { topicTitle: String(call.input?.title || call.input?.id) }
                : {}),
            }
          : {}),
        ...((call.name === 'recent_chats' || call.name === 'search_chats') && typeof call.input?.scope === 'string'
          ? { chatScope: call.input.scope }
          : {}),
        ...(call.name === 'read_chat'
          ? {
              ...(typeof call.input?.chat_id === 'string' ? { chatId: call.input.chat_id } : {}),
              ...(Number.isInteger(call.input?.start_turn) || Number.isInteger(call.input?.end_turn)
                ? {
                    turnRange: `${call.input?.start_turn ?? 1}–${call.input?.end_turn ?? ''}`.replace(/–$/, '+'),
                  }
                : {}),
            }
          : {}),
        ...(call.name === 'browse_solier'
          ? {
              browsePath: typeof call.input?.path === 'string' && call.input.path.trim()
                ? call.input.path.trim()
                : '/',
            }
          : {}),
      };
      onToolStart(callMeta);

      let result;
      if (!allowedToolNames.has(call.name)) {
        const enabledSummary = allowedToolNames.size > 0
          ? ` Enabled tools in this session: ${[...allowedToolNames].join(', ')}.`
          : ' No custom tools are enabled in this session.';
        result = {
          content: `Tool "${call.name}" is not enabled in this session.${enabledSummary}`,
          isError: true,
        };
      } else {
        try {
          result = await executeToolCall(call, {
            ...toolContext,
            allowedToolNames: [...allowedToolNames],
            round: iteration,
            signal,
          });
        } catch (err) {
          // Executor failures feed back to the model as an error result — a
          // broken tool must never break the conversation.
          logger.error({ userId: toolContext.userId, tool: call.name, msg: err.message }, 'Tool executor threw');
          result = { content: `Tool ${call.name} failed: ${err.message}`, isError: true };
        }
      }
      results.push(result);

      const event = {
        ...callMeta,
        ok: !result.isError,
        // Executors may attach display extras (e.g. a download URL, P2-03).
        ...(result.display || {}),
      };
      toolEvents.push(event);
      onEvent(event);

      if (result.sources) collectedSources.push(result.sources);
      if (signal?.aborted) return abortHere(iteration, { toolEvents, sources: mergeWebSources(collectedSources), streamed: streaming });
    }

    messages.push(providerModule.buildToolResultMessage(extraction.calls, results));
  }

    throw AppError.provider(
      `The model kept calling tools without finishing (limit: ${MAX_TOOL_ITERATIONS} rounds). Try rephrasing the request.`
    ).withI18n('errors.server.toolLoopLimit', { limit: MAX_TOOL_ITERATIONS });
  } finally {
    // M4: If at least one tool ran during this turn, consume single-turn (`'once'`)
    // container grants even if the user clicked Stop mid-reply on a subsequent round.
    if (
      toolEvents.length > 0
      && toolContext?.conversationId
      && toolContext?.userId
      && hasAnyOnceGrant(toolContext.containerGrants)
    ) {
      try {
        dal.consumeOnceContainerGrants(toolContext.conversationId, toolContext.userId, toolContext.containerGrants);
      } catch (err) {
        logger.warn({ reason: err.message }, 'consumeOnceContainerGrants failed in runToolLoop');
      }
    }
  }
}

/**
 * POST /api/chat
 * Non-streaming chat completion
 *
 * Body: {
 *   provider: string ('anthropic', 'google', 'openai'),
 *   model: string (e.g., 'claude-3-5-sonnet-20241022'),
 *   messages: Array<{ role: 'user' | 'assistant', content: string | Array }>,
 *   systemPrompt?: string,
 *   modelParams?: {
 *     maxTokens?: number,
 *     temperature?: number,
 *     topP?: number,
 *     topK?: number,
 *     temperatureEnabled?: boolean,
 *     topPEnabled?: boolean,
 *     topKEnabled?: boolean,
 *     stopSequences?: string[],
 *     anthropic?: { thinkingEnabled?: boolean, thinkingBudget?: number }
 *   },
 *   prefill?: string,
 *   attachments?: Array
 * }
 *
 * Response: {
 *   text: string,
 *   model: string,
 *   usage?: object,
 *   stopReason?: string
 * }
 */
function assertConversationWritable(conversation, userId) {
  if (!conversation) return;
  const persona = conversation.persona_id ? dal.getPersonaById(conversation.persona_id, userId) : null;
  if (!persona) {
    throw AppError.validation('This chat is read-only because its persona was deleted.')
      .withI18n('errors.server.conversationArchivedNoPersona');
  }
  if (persona.retired_at) {
    throw AppError.validation('This chat is read-only while its persona is retired. Restore the persona to continue chatting.')
      .withI18n('errors.server.conversationReadOnlyPersonaRetired');
  }
}

router.post('/', asyncHandler(async (req, res) => {
  const { provider, model, messages, systemPrompt, modelParams, prefill, attachments, expressionNames } = req.body;

  validateChatRequest(req.body);

  // Get user's API key for this provider
  const apiKey = getDecryptedApiKey(req.user.userId, provider);

  // Get provider module
  const providerModule = getProvider(provider);

  // Assemble the request (FC-03a KB relocation + FC-03b active-file injection).
  const containers = resolveRequestContainers(req);
  assertConversationWritable(containers.conversation, req.user.userId);
  const assembled = await assembleChatRequest(req, containers, { systemPrompt, messages, expressionNames, model });
  const { system: effectiveSystemPrompt, requestContext, currentTurn, toolsEnabled, scratchpadEnabled, memoryEnabled, memoryWriteEnabled, chatReferenceEnabled, browseSolierEnabled, webSearchEnabled, imageGenEnabled, imageModel } = assembled;
  const turnContainerGrants = containers.conversation?.id
    ? dal.parseLockedContainerGrants(containers.conversation.locked_container_grants)
    : dal.parseLockedContainerGrants(null);
  // MM-02 / MM-04: resolve Drive-backed `drive_media` & `youtube_video` blocks
  // into provider-ready blocks (staging large Gemini video/audio via Files API).
  const mediaResolved = await resolveDriveMediaInMessages(assembled.messages, {
    userId: req.user.userId,
    conversationId: containers.conversation?.id || null,
    provider,
    model,
    apiKey,
  });
  const linksResolved = await resolveWebLinksInMessages(mediaResolved.messages);
  const effectiveMessages = linksResolved.messages;
  const combinedWarning = [requestContext?.warning, ...mediaResolved.warnings, ...linksResolved.warnings].filter(Boolean).join(' ') || null;
  const advertisedTools = resolveAdvertisedTools(toolsEnabled, scratchpadEnabled, imageGenEnabled, webSearchEnabled, memoryEnabled, memoryWriteEnabled, chatReferenceEnabled, browseSolierEnabled);
  const webSearchMode = resolveWebSearchMode(provider, webSearchEnabled, advertisedTools.length > 0, model);
  const loopTools = resolveLoopTools(advertisedTools, webSearchMode);
  const nativeWebSearch = webSearchMode === 'anthropic_native' || webSearchMode === 'openai_native' || webSearchMode === 'gemini_native';

  logger.info({
    userId: req.user.userId,
    provider,
    model,
    messageCount: messages.length,
    projectContext: Boolean(requestContext?.text),
    toolsEnabled,
    scratchpadEnabled,
    webSearchMode,
  }, 'Chat request');

  const turnStartedAt = Date.now();
  let result;
  if (loopTools.length > 0 || webSearchMode !== 'none') {
    // Tool loop (prefill intentionally dropped — decision 5). Runs whenever any
    // tools or web search are active. Abort on client disconnect so no tool
    // executes for an abandoned request.
    const abortController = new AbortController();
    req.on('close', () => abortController.abort());

    const { params: loopParams, toolContext } = buildToolLoopInvocation(req, containers, {
      model, messages: effectiveMessages, systemPrompt: effectiveSystemPrompt, modelParams, attachments,
      tools: loopTools,
      webSearch: nativeWebSearch,
    }, currentTurn, { imageModel, memoryWriteEnabled, chatReferenceEnabled, browseSolierEnabled, containerGrants: turnContainerGrants });
    if (webSearchMode === 'gemini_bridge') {
      toolContext.apiKey = apiKey;
      toolContext.bridgeModel = model;
    }
    const { result: loopResult, toolEvents, sources, usage, aborted } = await runToolLoop({
      providerModule,
      provider,
      apiKey,
      params: loopParams,
      toolContext,
      signal: abortController.signal,
    });
    if (aborted) {
      res.end();
      return;
    }
    const responseMeta = {
      provider,
      model,
      latencyMs: Date.now() - turnStartedAt,
      ...(usage ? { usage } : {}),
      ...(toolEvents?.length ? { toolCount: toolEvents.length } : {}),
    };
    result = { ...loopResult, toolEvents, ...(sources ? { sources } : {}), meta: responseMeta };
  } else {
    // Call provider's raw chat method when available so `extractUsage(rawData)`
    // receives the native upstream response (`usageMetadata` on Gemini, `usage`
    // on Anthropic/OpenAI) before `formatChatResult` reshapes `result.usage`.
    const chatParams = {
      model,
      messages: effectiveMessages,
      systemPrompt: effectiveSystemPrompt,
      modelParams,
      prefill,
      attachments,
    };
    let extracted = null;
    if (typeof providerModule.chatRaw === 'function' && typeof providerModule.formatChatResult === 'function') {
      const rawData = await providerModule.chatRaw(apiKey, chatParams);
      result = providerModule.formatChatResult(rawData, model);
      if (typeof providerModule.extractUsage === 'function') {
        extracted = providerModule.extractUsage(rawData);
      }
    } else {
      result = await providerModule.chat(apiKey, chatParams);
      extracted = typeof providerModule.extractUsage === 'function'
        ? providerModule.extractUsage(
            provider === 'google'
              ? {
                  usageMetadata: result?.usage,
                  imagesGenerated: Array.isArray(result?.generatedImages) ? result.generatedImages.length : 0,
                }
              : { usage: result?.usage }
          )
        : null;
    }
    if (extracted) {
      try {
        dal.addUsageEvent({
          userId: req.user.userId,
          conversationId: containers.conversation?.id || null,
          personaId: containers.conversation?.persona_id || null,
          kind: 'chat',
          turn: currentTurn,
          round: 0,
          provider,
          model,
          ...extracted,
        });
      } catch (err) {
        logger.warn({ reason: err.message }, 'non-stream chat usage capture failed');
      }
    }
    const chatUsage = extracted
      ? {
          inputTokens: extracted.inputTokens || 0,
          outputTokens: extracted.outputTokens || 0,
          cacheReadTokens: extracted.cacheRead || 0,
          cacheCreateTokens: extracted.cacheWrite || 0,
          ...(Number.isFinite(extracted.webSearchRequests) && extracted.webSearchRequests > 0
            ? { webSearchRequests: extracted.webSearchRequests }
            : {}),
        }
      : null;
    result.meta = {
      provider,
      model,
      latencyMs: Date.now() - turnStartedAt,
      ...(chatUsage ? { usage: chatUsage } : {}),
    };
  }

  if (combinedWarning) {
    result.contextWarning = combinedWarning;
    res.setHeader('X-Project-Context-Warning', encodeURIComponent(combinedWarning));
  }

  if (containers.conversation?.id && hasAnyOnceGrant(turnContainerGrants)) {
    dal.consumeOnceContainerGrants(containers.conversation.id, req.user.userId, turnContainerGrants);
  }
  if (containers.conversation?.id && result.meta) {
    result.meta.lockedContainerGrants = dal.getConversationContainerGrants(containers.conversation.id, req.user.userId);
  }

  res.json(result);
}));

/**
 * POST /api/chat/stream
 * Streaming chat completion via Server-Sent Events
 *
 * Same body as /api/chat
 * Response: SSE stream with provider's native event format
 */
router.post('/stream', asyncHandler(async (req, res) => {
  const { provider, model, messages, systemPrompt, modelParams, prefill, attachments, expressionNames } = req.body;

  validateChatRequest(req.body);

  // Get user's API key for this provider
  const apiKey = getDecryptedApiKey(req.user.userId, provider);

  // Get provider module
  const providerModule = getProvider(provider);

  if (!providerModule.stream) {
    throw AppError.validation(`Streaming not supported for provider: ${provider}`);
  }

  // Assemble the request (FC-03a KB relocation + FC-03b active-file injection).
  // Resolved before any SSE headers are sent so the warning header is valid.
  const containers = resolveRequestContainers(req);
  assertConversationWritable(containers.conversation, req.user.userId);
  const assembled = await assembleChatRequest(req, containers, { systemPrompt, messages, expressionNames, model });
  const { system: effectiveSystemPrompt, requestContext, currentTurn, toolsEnabled, scratchpadEnabled, memoryEnabled, memoryWriteEnabled, chatReferenceEnabled, browseSolierEnabled, webSearchEnabled, imageGenEnabled, imageModel } = assembled;
  const turnContainerGrants = containers.conversation?.id
    ? dal.parseLockedContainerGrants(containers.conversation.locked_container_grants)
    : dal.parseLockedContainerGrants(null);
  const mediaResolved = await resolveDriveMediaInMessages(assembled.messages, {
    userId: req.user.userId,
    conversationId: containers.conversation?.id || null,
    provider,
    model,
    apiKey,
  });
  const linksResolved = await resolveWebLinksInMessages(mediaResolved.messages);
  const effectiveMessages = linksResolved.messages;
  const combinedWarning = [requestContext?.warning, ...mediaResolved.warnings, ...linksResolved.warnings].filter(Boolean).join(' ') || null;
  const advertisedTools = resolveAdvertisedTools(toolsEnabled, scratchpadEnabled, imageGenEnabled, webSearchEnabled, memoryEnabled, memoryWriteEnabled, chatReferenceEnabled, browseSolierEnabled);
  const webSearchMode = resolveWebSearchMode(provider, webSearchEnabled, advertisedTools.length > 0, model);
  const loopTools = resolveLoopTools(advertisedTools, webSearchMode);
  const nativeWebSearch = webSearchMode === 'anthropic_native' || webSearchMode === 'openai_native' || webSearchMode === 'gemini_native';

  if (combinedWarning) {
    res.setHeader('X-Project-Context-Warning', encodeURIComponent(combinedWarning));
  }

  logger.info({
    userId: req.user.userId,
    provider,
    model,
    messageCount: messages.length,
    projectContext: Boolean(requestContext?.text),
    toolsEnabled,
    scratchpadEnabled,
    webSearchMode,
  }, 'Stream request');

  // Set up abort handling for client disconnect
  const abortController = new AbortController();

  req.on('close', () => {
    logger.debug({ userId: req.user.userId }, 'Client disconnected from stream');
    abortController.abort();
  });

  if (loopTools.length > 0 || webSearchMode !== 'none') {
    const turnStartedAt = Date.now();
    // Tools-on and/or web-search-on turns run the tool loop and deliver
    // everything over this same channel: tool-start / tool-activity events as
    // tools or searches run, sources before done, and text as it is produced.
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders();

    const writeEvent = (eventName, payload) => {
      if (res.writableEnded) return;
      if (eventName) res.write(`event: ${eventName}\n`);
      res.write(`data: ${JSON.stringify(payload)}\n\n`);
    };

    try {
      const { params: loopParams, toolContext } = buildToolLoopInvocation(req, containers, {
        model, messages: effectiveMessages, systemPrompt: effectiveSystemPrompt, modelParams, attachments,
        tools: loopTools,
        webSearch: nativeWebSearch,
      }, currentTurn, { imageModel, memoryWriteEnabled, chatReferenceEnabled, browseSolierEnabled, containerGrants: turnContainerGrants });
      if (webSearchMode === 'gemini_bridge') {
        toolContext.apiKey = apiKey;
        toolContext.bridgeModel = model;
      }
      const { result, toolEvents, sources, usage, aborted, streamed } = await runToolLoop({
        providerModule,
        provider,
        apiKey,
        params: loopParams,
        toolContext,
        signal: abortController.signal,
        onToolStart: (ev) => writeEvent('tool-start', { type: 'tool_start', ...ev }),
        onEvent: (ev) => writeEvent('tool-activity', { type: 'tool_activity', ...ev }),
        // Text deltas ride the same channel in the provider's own SSE shape,
        // so the client parses them exactly as it does a plain streamed turn.
        onDelta: (payload) => writeEvent(payload.type, payload),
      });

      if (!aborted) {
        // Only the non-streaming fallback still owes the client its text. The
        // shape lives in the provider module (tool contract) so chat.js stays
        // provider-agnostic — Phase 3's OpenAI just implements the same fn.
        if (!streamed) {
          const finalEvent = providerModule.formatFinalSseEvent(result);
          writeEvent(finalEvent.event, finalEvent.data);
        }
        if (sources) {
          writeEvent('sources', { type: 'sources', ...sources });
        }
        if (containers.conversation?.id && hasAnyOnceGrant(turnContainerGrants)) {
          dal.consumeOnceContainerGrants(containers.conversation.id, req.user.userId, turnContainerGrants);
        }
        const responseMeta = {
          provider,
          model,
          latencyMs: Date.now() - turnStartedAt,
          ...(usage ? { usage } : {}),
          ...(toolEvents?.length ? { toolCount: toolEvents.length } : {}),
          ...(containers.conversation?.id
            ? { lockedContainerGrants: dal.getConversationContainerGrants(containers.conversation.id, req.user.userId) }
            : {}),
        };
        writeEvent('done', { type: 'tool_loop_done', toolEvents, ...(sources ? { sources } : {}), meta: responseMeta });
      }
    } catch (err) {
      // SSE headers are already sent, so the HTTP error path can't run.
      // Emit the provider-style error payload the client's mid-stream error
      // handler (C7) already understands, then end.
      logger.error({ userId: req.user.userId, provider, msg: err.message }, 'Tool loop failed');
      writeEvent('error', {
        type: 'error',
        error: { type: err.code || 'TOOL_LOOP_ERROR', message: err.message },
      });
    }
    res.end();
    return;
  }

  // Call provider's stream method
  // U-02: the toolless path never touches runToolLoop, so without this a turn
  // here records nothing and silently vanishes from the user's totals — a
  // usage feature that is quietly incomplete is worse than one that is
  // obviously missing. Round 0 because there is exactly one call by
  // definition: no tools were advertised, so no round can follow.
  //
  // Wrapped in try/finally rather than written after the await, so the two
  // paths that do NOT return normally still record: a mid-stream stop, and a
  // mid-stream provider error (which rethrows). Both spent tokens.
  let passthroughUsage = null;
  let threw = false;
  try {
    passthroughUsage = await providerModule.stream(apiKey, {
      model,
      messages: effectiveMessages,
      systemPrompt: effectiveSystemPrompt,
      modelParams,
      prefill,
      attachments,
    }, res, abortController.signal);
  } catch (err) {
    threw = true;
    passthroughUsage = err?.partialUsage || null;
    throw err;
  } finally {
    // A stop leaves `stream()` returning whatever it had latched — for
    // Anthropic that is message_start alone, i.e. the exact input and an
    // output count of 1 that never settled. Recording that as a complete,
    // exact row is the failure design §8 forbids, and it would put this path
    // out of step with the loop, which flags the same case. The signal is the
    // authority: an abort swallowed inside the provider returns normally.
    const stopped = threw || abortController.signal.aborted;
    if (!stopped && containers.conversation?.id && hasAnyOnceGrant(turnContainerGrants)) {
      try {
        dal.consumeOnceContainerGrants(containers.conversation.id, req.user.userId, turnContainerGrants);
      } catch (err) {
        logger.warn({ reason: err.message }, 'consumeOnceContainerGrants failed on passthrough stream');
      }
    }
    if (passthroughUsage) {
      try {
        dal.addUsageEvent({
          userId: req.user.userId,
          conversationId: containers.conversation?.id || null,
          personaId: containers.conversation?.persona_id || null,
          kind: 'chat',
          turn: currentTurn,
          round: 0,
          provider,
          model,
          ...passthroughUsage,
          outputPartial: stopped,
        });
        if (stopped) dal.markTurnAborted(containers.conversation?.id || null, currentTurn);
      } catch (err) {
        // `msg` is pino's own message key — an object field of that name is
        // dropped, which left this warning with no detail at all.
        logger.warn({ reason: err.message }, 'passthrough usage capture failed');
      }
    }
  }
}));

/**
 * POST /api/chat/preview
 * Request inspector (P2-U4). Runs the SAME assembly as /api/chat — workspace
 * (project) context prepend + the provider-specific buildRequestBody — and
 * returns the EXACT provider request body WITHOUT calling the provider.
 *
 * The API key is sent as a request HEADER at call time, never in the body, so
 * this preview exposes nothing secret. The body does contain the assembled
 * system prompt + the user's own workspace file text, which is fine to show
 * the owner. No API key is fetched/decrypted here.
 *
 * Validation is intentionally lighter than the real chat path: an empty
 * messages array is allowed so the user can inspect the system prompt/params
 * of a fresh conversation.
 */
router.post('/preview', asyncHandler(async (req, res) => {
  const { provider, model, messages = [], systemPrompt, modelParams, prefill, attachments, expressionNames } = req.body;

  validateProvider(provider);
  if (!model || typeof model !== 'string') {
    throw AppError.validation('Model is required').withI18n('errors.server.modelRequired');
  }

  if (isPureImageModel(provider, model)) {
    throw AppError.validation(
      `Model "${model}" is an image-generation model and cannot be used as a chat model.`
    ).withI18n('errors.server.imageModelNotForChat', { model });
  }
  if (!Array.isArray(messages)) {
    throw AppError.validation('Messages must be an array');
  }

  const providerModule = getProvider(provider);
  if (typeof providerModule.buildRequestBody !== 'function') {
    throw AppError.validation(`Request preview not supported for provider: ${provider}`);
  }

  // Identical context assembly to the real chat path — including the tools
  // toggle, so the inspector shows the tool definitions (and the skipped
  // prefill) exactly as a real tools-on send would build them, plus the KB
  // relocation and active-file injection.
  const containers = resolveRequestContainers(req);

  // AP-05: the inspector may ask for a SPECIFIC preset ("preview the one I'm
  // editing") instead of whatever this chat resolves to. Ownership is checked
  // here, so a made-up id is a 404 rather than a silent fallback that would
  // read as "my preset did nothing".
  let presetOverride;
  if (req.body.presetId !== undefined && req.body.presetId !== null) {
    if (typeof req.body.presetId !== 'string') {
      throw AppError.validation('presetId must be a preset id, "none", or null');
    }
    if (req.body.presetId === PRESET_NONE) {
      presetOverride = null; // preview the built-in layer explicitly
    } else {
      const preset = dal.getPromptPreset(req.body.presetId, req.user.userId);
      if (!preset) throw AppError.notFound('Preset');
      presetOverride = preset.blocks;
    }
  }

  const {
    system: effectiveSystemPrompt, messages: effectiveMessages, requestContext,
    toolsEnabled, scratchpadEnabled, memoryEnabled, memoryWriteMode, memoryWriteEnabled, chatReferenceEnabled, browseSolierEnabled, webSearchEnabled, imageGenEnabled, timeAwarenessEnabled, locationAwarenessEnabled, promptOptions,
  } = await assembleChatRequest(req, containers, {
    systemPrompt, messages, expressionNames, provider, model, presetOverride, previewOnly: true,
  });
  const advertisedTools = resolveAdvertisedTools(toolsEnabled, scratchpadEnabled, imageGenEnabled, webSearchEnabled, memoryEnabled, memoryWriteEnabled, chatReferenceEnabled, browseSolierEnabled);
  const webSearchMode = resolveWebSearchMode(provider, webSearchEnabled, advertisedTools.length > 0, model);
  const loopTools = resolveLoopTools(advertisedTools, webSearchMode);
  const nativeWebSearch = webSearchMode === 'anthropic_native' || webSearchMode === 'openai_native' || webSearchMode === 'gemini_native';
  const anyTools = loopTools.length > 0 || webSearchMode !== 'none';

  const previewLinksResolved = await resolveWebLinksInMessages(
    summarizeDriveMediaForPreview(effectiveMessages),
    { previewOnly: true }
  );
  const body = providerModule.buildRequestBody({
    model,
    messages: previewLinksResolved.messages,
    systemPrompt: effectiveSystemPrompt,
    modelParams,
    prefill: anyTools ? undefined : prefill,
    attachments,
    ...(loopTools.length > 0 ? { tools: loopTools } : {}),
    ...(nativeWebSearch ? { webSearch: true } : {}),
    stream: false,
  });

  logger.info({ userId: req.user.userId, provider, model }, 'Chat request preview');

  // Provenance for the prompt inspector (AP-05). Re-describes the assembly that
  // just happened from the SAME inputs — composeSystemPrompt is what
  // buildSystemPrompt is built on, so the description cannot drift from the
  // prompt above it.
  const promptBlocks = composeSystemPrompt(systemPrompt, expressionNames, {
    ...promptOptions,
    scratchpad: scratchpadEnabled,
  }).blocks;
  const leadingMsg = composeMessageLeadingBlocks(systemPrompt, { ...promptOptions, expressionNames });
  promptBlocks.push(...leadingMsg.blocks);
  promptBlocks.push(describeMemoryIndex(promptOptions));
  const hasLeadingContext = Boolean(leadingMsg.texts.length > 0 || requestContext?.text || promptOptions.memoryIndex);
  promptBlocks.push(describeContextAck(promptOptions, hasLeadingContext));
  // Message-layer too since PC-01, so it is described alongside the ack rather
  // than appearing in the system-prompt list composeSystemPrompt returns.
  promptBlocks.push(describeSessionState(promptOptions));
  const tailMsg = composeMessageTailBlocks({ ...promptOptions, expressionNames });
  promptBlocks.push(...tailMsg.blocks);

  res.json({
    provider,
    model,
    // Exact JSON body that would be POSTed to the provider.
    body,
    // Surfaced so the UI can make clear the key isn't missing — it's just not
    // part of the body.
    apiKeyLocation: 'sent as a request header (never in the body)',
    toolsEnabled,
    scratchpadEnabled,
    memoryEnabled,
    memoryWriteMode,
    memoryWriteEnabled,
    chatReferenceEnabled,
    browseSolierEnabled,
    webSearchEnabled,
    imageGenEnabled,
    timeAwarenessEnabled,
    locationAwarenessEnabled,
    promptBlocks,
    // What the preset layer actually resolved to, so the inspector can say
    // whether a preset applied at all without re-deriving the precedence.
    presetApplied: !!promptOptions.preset,
    ...(requestContext?.warning ? { contextWarning: requestContext.warning } : {}),
  });
}));

// =============================================================================
// Models Router (mounted separately at /api/models)
// =============================================================================

// Models router also requires authentication
modelsRouter.use(authenticate);

/**
 * GET /api/models/:provider
 * Fetch available models from a provider
 *
 * Response: Array of model objects (format varies by provider)
 */
modelsRouter.get('/:provider', asyncHandler(async (req, res) => {
  const { provider } = req.params;

  validateProvider(provider);

  // Get user's API key for this provider
  const apiKey = getDecryptedApiKey(req.user.userId, provider);

  // Get provider module
  const providerModule = getProvider(provider);

  if (!providerModule.listModels) {
    throw AppError.validation(`Model listing not supported for provider: ${provider}`);
  }

  logger.info({ userId: req.user.userId, provider }, 'Models list request');

  const models = await providerModule.listModels(apiKey);

  res.json(models);
}));

module.exports = {
  chatRouter: router,
  modelsRouter,
  // Exported for headless context-layering tests.
  resolveRequestContext,
  assembleProviderInput,
  // Exported for the cache-prefix test (PC-01). The guarantee it checks is a
  // property of the WHOLE assembly, so the test has to drive the real thing —
  // a reimplementation would agree with itself while caching stayed broken.
  assembleChatRequest,
  // Exported for headless tool-loop tests (P2-02).
  resolveRequestContainers,
  resolveToolsEnabled,
  resolveWebSearchEnabled,
  resolveImageGenConfig,
  resolveWebSearchMode,
  resolveTimeAwarenessEnabled,
  resolveLocationAwarenessEnabled,
  // Exported for the usage-capture test (U-01): the capture path lives inside
  // the loop, so proving a write failure can't break a turn means driving the
  // real loop, not a reimplementation of it.
  _runToolLoop: runToolLoop,
  resolveScratchpadEnabled,
  resolveMemoryEnabled,
  resolveChatReferenceEnabled,
  resolveBrowseSolierEnabled,
  resolveAuxExpressionsActive,
  // AP-01: also used by the presets API (AP-02) to preview a resolution.
  resolvePromptPreset,
  resolveAdvertisedTools,
  resolveLoopTools,
  runToolLoop,
};
