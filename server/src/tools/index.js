/**
 * Tool Executors (Track A)
 *
 * executeToolCall() dispatches one dispatch-shaped call ({ id, name, input })
 * from a provider's extractToolCalls() to its executor and returns a
 * provider-neutral result { content: string, isError?: boolean } for
 * buildToolResultMessage().
 *
 * File tools: create_file (P2-03), read_file + list_files (P2-04), and
 * edit_file (edit-in-context slice 2). Reachable when the conversation's
 * file-tools toggle is on (persona base + per-conversation override).
 *
 * Executor errors must NEVER break the conversation: the loop converts a
 * thrown error into an isError result so the model can explain the failure.
 *
 * @typedef {Object} ToolContext
 * @property {string} userId
 * @property {Object|null} workspace - workspaces row (destination fallback)
 * @property {Object|null} project - projects row (primary destination)
 * @property {string|null} conversationId
 */

const { logger } = require('../utils/logger');
const { executeCreateFile } = require('./createFile');
const { executeEditFile } = require('./editFile');
const { executeReadFile, executeListFiles } = require('./readFiles');
const { executeMoveFile } = require('./moveFile');
const { executeWriteScratchpad, executeEditScratchpad } = require('./scratchpad');
const { executeWebSearchBridge } = require('./webSearchBridge');
const { executeFetchUrl } = require('./fetchUrl');
const { executeGenerateImage } = require('./generateImage');
const { executeReadMemories, executeSearchMemories, executeSaveMemory } = require('./memories');
const { executeRecentChats, executeSearchChats, executeReadChat } = require('./chatReference');
const { executeBrowseSolier } = require('./browseSolier');

/**
 * Executor dispatch table. Each entry runs one tool's real work and returns a
 * provider-neutral result { content, isError?, display?, image? }.
 */
const EXECUTORS = {
  create_file: (input, ctx) => executeCreateFile(input, ctx),
  edit_file: (input, ctx) => executeEditFile(input, ctx),
  read_file: (input, ctx) => executeReadFile(input, ctx),
  list_files: (input, ctx) => executeListFiles(input, ctx),
  move_file: (input, ctx) => executeMoveFile(input, ctx),
  write_scratchpad: (input, ctx) => executeWriteScratchpad(input, ctx),
  edit_scratchpad: (input, ctx) => executeEditScratchpad(input, ctx),
  web_search: (input, ctx) => executeWebSearchBridge(input, ctx),
  fetch_url: (input, ctx) => executeFetchUrl(input, ctx),
  generate_image: (input, ctx) => executeGenerateImage(input, ctx),
  read_memories: (input, ctx) => executeReadMemories(input, ctx),
  search_memories: (input, ctx) => executeSearchMemories(input, ctx),
  save_memory: (input, ctx) => executeSaveMemory(input, ctx),
  recent_chats: (input, ctx) => executeRecentChats(input, ctx),
  search_chats: (input, ctx) => executeSearchChats(input, ctx),
  read_chat: (input, ctx) => executeReadChat(input, ctx),
  browse_solier: (input, ctx) => executeBrowseSolier(input, ctx),
};

/**
 * Execute a single tool call.
 * @param {{id: string, name: string, input: Object}} call
 * @param {ToolContext} ctx
 * @returns {Promise<{content: string, isError?: boolean, display?: Object}>}
 */
async function executeToolCall(call, ctx) {
  const executor = EXECUTORS[call.name];
  if (!executor) {
    // A tool name the model hallucinated — tell it rather than crash the turn,
    // without advertising disabled capabilities.
    const availableTools = Array.isArray(ctx?.allowedToolNames) && ctx.allowedToolNames.length > 0
      ? ctx.allowedToolNames
      : Object.keys(EXECUTORS).filter((name) => {
          if (ctx?.chatReferenceEnabled === false && (name === 'recent_chats' || name === 'search_chats' || name === 'read_chat')) {
            return false;
          }
          if (ctx?.browseSolierEnabled === false && name === 'browse_solier') {
            return false;
          }
          if (ctx?.memoryWriteEnabled === false && name === 'save_memory') {
            return false;
          }
          return true;
        });
    return {
      content: `Unknown tool "${call.name}". Available tools: ${availableTools.join(', ')}.`,
      isError: true,
    };
  }

  logger.info(
    { userId: ctx.userId, tool: call.name, projectId: ctx.project?.id, workspaceId: ctx.workspace?.id },
    'Tool call'
  );

  return executor(call.input || {}, ctx);
}

module.exports = { executeToolCall };
