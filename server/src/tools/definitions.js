/**
 * Tool Definitions (Track A, P2-01)
 *
 * The file tools the model can call mid-conversation, defined ONCE in a
 * provider-neutral shape. The neutral shape is Anthropic's tools format
 * (name / description / input_schema, where input_schema is plain JSON
 * Schema); each provider translates it via its formatTools() —
 * Anthropic: pass-through; Gemini: functionDeclarations with proto-enum
 * types. See "Decisions" in docs/design/PHASE2_TASKS.md.
 *
 * No execution lives here — executors land in P2-03/P2-04, and the chat
 * loop (P2-02) advertises these only when the tools toggle is on.
 *
 * Description notes the model relies on:
 * - create_file OVERWRITES an existing file with the same name in the
 *   destination scope (decision 6), so the model can iterate on a file.
 * - Only text-based content is supported in v1 (content is a JSON string).
 * - Destination (project / workspace / Downloads) is implicit from the
 *   conversation — the model never chooses a path.
 *
 * SCOPE-NEUTRAL WORDING (SS-04, docs/design/SESSION_STATE_DESIGN.md D4). These
 * descriptions used to assert a container — "the current project or workspace"
 * — on every read and write. The tool list is deliberately STABLE (advertised
 * whether or not the chat has a container, so it cannot churn mid-conversation
 * or between turns), which meant a bare chat was told about project files that
 * could not exist, and invited to talk about them.
 *
 * A description now says what the tool DOES and leaves what EXISTS to the
 * `<session_state>` block, which reports the real containers, counts and
 * absences every turn. One consequence worth keeping: nothing here should
 * describe the state of the world, only the operation.
 */

const TOOL_DEFINITIONS = [
  {
    name: 'create_file',
    description:
      "Create or overwrite a durable text file (markdown, code, csv, json, and similar). Saved automatically in the scope this chat belongs to — you never choose a location. Overwrites any existing file of the same name in that scope; prefer edit_file for partial changes. Returns the saved name and a download link you can use in your reply.",
    input_schema: {
      type: 'object',
      properties: {
        filename: {
          type: 'string',
          description:
            'File name including a text-type extension, e.g. "notes.md", "report.txt", or "data.csv". No folders or path separators.',
        },
        content: {
          type: 'string',
          description: 'The complete text content of the file.',
        },
        mime_type: {
          type: 'string',
          description:
            'Optional MIME type, e.g. "text/markdown". Inferred from the file extension when omitted.',
        },
      },
      required: ['filename', 'content'],
    },
  },
  {
    name: 'edit_file',
    description:
      "Change part of an existing text file without resending it. old_text must match the current content exactly, including whitespace and line breaks, and must appear exactly once unless replace_all is true — include enough surrounding context to make it unique. Read the file first if you are unsure of its exact current content. Reports how many places changed and the size before and after, so you can confirm the edit landed without reading it back.",
    input_schema: {
      type: 'object',
      properties: {
        filename: {
          type: 'string',
          description: 'Exact file name as shown by list_files, e.g. "notes.md".',
        },
        old_text: {
          type: 'string',
          description: 'The exact text to replace, copied verbatim from the current file content.',
        },
        new_text: {
          type: 'string',
          description: 'The replacement text. May be empty to delete old_text.',
        },
        replace_all: {
          type: 'boolean',
          description: 'Replace every occurrence of old_text instead of requiring it to be unique. Default false.',
        },
      },
      required: ['filename', 'old_text', 'new_text'],
    },
  },
  {
    name: 'read_file',
    description:
      "Read a file's text content. Searches the scopes this chat can reach, so you only need the name. Works for text files and PDFs. A file whose content is already shown to you does not need reading again; use list_files if you are unsure of the exact name.",
    input_schema: {
      type: 'object',
      properties: {
        filename: {
          type: 'string',
          description: 'Exact file name as shown by list_files.',
        },
      },
      required: ['filename'],
    },
  },
  {
    name: 'list_files',
    description:
      "List the files this chat can reach, with each one's name, type and size. The session state already tells you how many there are and where they live, so call this when you need the actual names.",
    input_schema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'move_file',
    description:
      "Move a file to a different scope — mainly to PROMOTE a file made in this chat into the shared knowledge base, so it outlives the conversation. The content is unchanged; only where it lives (and its download link) changes, and a same-name file in the destination is overwritten. The session state lists the containers this chat actually has; a destination it does not have is rejected.",
    input_schema: {
      type: 'object',
      properties: {
        filename: {
          type: 'string',
          description: 'Exact file name as shown by list_files, e.g. "notes.md".',
        },
        destination: {
          type: 'string',
          enum: ['project', 'workspace', 'downloads'],
          description: 'Where to move the file: "project" or "workspace" to promote it into the shared files, or "downloads" for the user\'s Downloads folder.',
        },
      },
      required: ['filename', 'destination'],
    },
  },
];

/**
 * Scratchpad tools (docs/design/SCRATCHPAD_DESIGN.md). Defined SEPARATELY from the file
 * tools because they are gated independently: the scratchpad toggle advertises
 * these regardless of whether the file-tools toggle is on (Decision 3).
 *
 * The descriptions carry the CHURN principle (Decision 6 / the defining
 * principle) — replace/overwrite in place, do not append or let it grow. This is
 * the first line of the prompt-engineering that SP-05 tunes further.
 */
const SCRATCHPAD_TOOL_DEFINITIONS = [
  {
    name: 'write_scratchpad',
    description:
      "Replace the entire contents of the shared scratchpad. Use this to start an empty pad (an empty pad is a normal starting point), rewrite a short pad, or reorganize and trim superseded content in place so the pad holds the current state of your work rather than a log. Pass the complete new text (or an empty string to clear it); the user sees changes as a diff.",
    input_schema: {
      type: 'object',
      properties: {
        content: {
          type: 'string',
          description: 'The complete new contents of the scratchpad. Replaces everything currently in it. Empty string clears it.',
        },
      },
      required: ['content'],
    },
  },
  {
    name: 'edit_scratchpad',
    description:
      "Replace a specific passage in the shared scratchpad without rewriting the whole document. old_text must match the pad's <current_content> verbatim (including whitespace and line breaks) and appear exactly once unless replace_all is true; new_text may be empty to delete it. Use write_scratchpad when the pad is empty or when reworking most of it.",
    input_schema: {
      type: 'object',
      properties: {
        old_text: {
          type: 'string',
          description: 'The exact text to replace, copied verbatim from the current scratchpad content.',
        },
        new_text: {
          type: 'string',
          description: 'The replacement text. May be empty to delete old_text.',
        },
        replace_all: {
          type: 'boolean',
          description: 'Replace every occurrence of old_text instead of requiring it to be unique. Default false.',
        },
      },
      required: ['old_text', 'new_text'],
    },
  },
];

/**
 * Gemini Search Bridge tool (WS-03, docs/design/WEB_SEARCH_DESIGN.md D1).
 * Advertised ONLY when provider === 'google', Web Search is enabled, AND at
 * least one custom tool (file tools or scratchpad) is active — because Gemini
 * forbids combining `{ google_search: {} }` and `functionDeclarations` in the
 * same request. Executing this tool delegates to an inner Gemini call with
 * `{ google_search: {} }` using the user's same Google API key.
 */
const WEB_SEARCH_TOOL_DEFINITION = {
  name: 'web_search',
  description:
    'Search the web for current information, recent developments, documentation, or verifiable facts. Returns concise grounded findings and source URLs.',
  input_schema: {
    type: 'object',
    properties: {
      query: {
        type: 'string',
        description: 'A focused web search query.',
      },
    },
    required: ['query'],
  },
};

/**
 * URL fetch companion tool (WS-06a, docs/design/WEB_SEARCH_DESIGN.md).
 * Advertised automatically whenever Web Search is enabled so models can open
 * and read full web pages found via search or provided by the user.
 */
const FETCH_URL_TOOL_DEFINITION = {
  name: 'fetch_url',
  description:
    'Fetch and read the text content of a specific web page by URL (http:// or https://). Use this to inspect full details from a search result or a URL shared by the user.',
  input_schema: {
    type: 'object',
    properties: {
      url: {
        type: 'string',
        description: 'The full http:// or https:// URL to fetch.',
      },
    },
    required: ['url'],
  },
};

/**
 * Image generation tool (MM-05, docs/design/MULTIMODAL_DESIGN.md).
 * Advertised independently when image generation is active for this chat AND
 * the user has designated an Image model with a saved API key.
 */
const IMAGE_GEN_TOOL_DEFINITION = {
  name: 'generate_image',
  description:
    'Generate a new image (or edit an existing image using reference_image) via the configured image model. Saves the full-resolution image to Google Drive, displays it inline to the user, and returns a preview image so you can inspect the result before replying. Limited to at most 2 calls per turn (initial + 1 self-correction retry).',
  input_schema: {
    type: 'object',
    properties: {
      prompt: {
        type: 'string',
        description: 'Detailed visual description of the image to generate, or the exact edits to apply to reference_image.',
      },
      aspect_ratio: {
        type: 'string',
        enum: ['1:1', '16:9', '9:16', '4:3', '3:4', '3:2', '2:3'],
        description: 'Optional aspect ratio (default 1:1).',
      },
      filename: {
        type: 'string',
        description: 'Optional short descriptive filename (e.g. "cafe-sketch.png"). Auto-generated from the prompt if omitted.',
      },
      reference_image: {
        type: 'string',
        description: 'Optional exact filename of an image already in this chat, project, or workspace to use as a visual reference or edit target (when supported by the image model).',
      },
    },
    required: ['prompt'],
  },
};

/**
 * Memory Library tools (MEM-03, docs/design/MEMORY_SYSTEM_DESIGN.md D1–D3, D6).
 * Advertised when Memory is active for this session (`READ` + `SEARCH` in
 * Read-only mode; `READ` + `SEARCH` + `SAVE` when writes are enabled).
 */
const READ_MEMORIES_TOOL_DEFINITION = {
  name: 'read_memories',
  description:
    'Read the full content of one or more memory topic cards from the Memory Library. Pass either `ids` (an array of topic keys from `<memory_index>` or UUIDs from `search_memories` — open multiple topics in one batch call) or `scope` ("persona", "workspace", or "project") to open an entire active scope up to a 16 KB per-call budget.',
  input_schema: {
    type: 'object',
    properties: {
      ids: {
        type: 'array',
        items: { type: 'string' },
        description:
          'One or more topic keys (e.g. ["morning-coffee", "workspace:house-style"]) or topic UUIDs to read in a single batch call.',
      },
      scope: {
        type: 'string',
        enum: ['persona', 'workspace', 'project'],
        description:
          'Optional whole-scope read when `ids` is omitted: "persona" (your General memory), "workspace" (active Workspace notes), or "project" (active Project notes).',
      },
    },
  },
};

const SEARCH_MEMORIES_TOOL_DEFINITION = {
  name: 'search_memories',
  description:
    'Search across memory topics and container notes by keyword or phrase. Defaults to active scopes ("active"); pass `scope: "all"` (or a Workspace/Project name) to search across other unlocked Workspaces and Projects.',
  input_schema: {
    type: 'object',
    properties: {
      query: {
        type: 'string',
        description: 'Keyword or phrase to search for across topic titles, summaries, and markdown contents.',
      },
      scope: {
        type: 'string',
        description:
          'Optional search scope: "active" (default — your General memory plus active Workspace/Project), "persona", "workspace", "project", "all" (all unlocked containers plus your General memory), or an existing Workspace/Project name.',
      },
    },
    required: ['query'],
  },
};

const SAVE_MEMORY_TOOL_DEFINITION = {
  name: 'save_memory',
  description:
    'Create, update, or delete a durable memory topic card. Use "persona" for enduring user preferences, habits, and personal rapport; use "workspace" or "project" for shared decisions, conventions, and ongoing work inside the active container (or "workspace_personal" / "project_personal" for a private personal note inside that container). Prefer updating an existing topic in place over creating duplicates. Never copy or promote details from a locked or temporarily unlocked container into Persona General or another container\'s notes. `<memory_index>` stays frozen for the rest of this chat while your changes take effect immediately in the library.',
  input_schema: {
    type: 'object',
    properties: {
      action: {
        type: 'string',
        enum: ['create', 'update', 'delete'],
        description: 'Operation to perform: "create" a new topic, "update" an existing topic in place, or "delete" an obsolete topic.',
      },
      id: {
        type: 'string',
        description: 'Required for "update" and "delete": the topic key from `<memory_index>` (e.g. "morning-coffee") or exact topic UUID.',
      },
      scope: {
        type: 'string',
        enum: ['persona', 'workspace', 'project', 'workspace_personal', 'project_personal'],
        description:
          'Destination tier for "create" (defaults to "persona" when a persona is active), or disambiguator / visibility toggle for "update" & "delete".',
      },
      title: {
        type: 'string',
        description: 'Concise topic title (required for "create", optional for "update").',
      },
      summary: {
        type: 'string',
        description: 'Compact 1-line summary shown in future `<memory_index>` tables of contents.',
      },
      content: {
        type: 'string',
        description: 'Distilled markdown body holding current truth for this topic.',
      },
    },
    required: ['action'],
  },
};

const MEMORY_READ_TOOL_DEFINITIONS = [
  READ_MEMORIES_TOOL_DEFINITION,
  SEARCH_MEMORIES_TOOL_DEFINITION,
];

const MEMORY_TOOL_DEFINITIONS = [
  READ_MEMORIES_TOOL_DEFINITION,
  SEARCH_MEMORIES_TOOL_DEFINITION,
  SAVE_MEMORY_TOOL_DEFINITION,
];

/**
 * Chat Reference tools (MEM-05, docs/design/MEMORY_SYSTEM_DESIGN.md D4, D6).
 * Advertised independently when Chat Reference is active (`chat -> persona -> off`).
 */
const RECENT_CHATS_TOOL_DEFINITION = {
  name: 'recent_chats',
  description:
    'List recent past conversations chronologically (titles, chat IDs, dates, home Workspace/Project, host persona, and turn counts). Excludes the current chat, off-the-record Private chats, other personas\' unfiled chats, and Locked containers.',
  input_schema: {
    type: 'object',
    properties: {
      limit: {
        type: 'integer',
        description: 'Maximum number of recent chats to return (1–30, default 10).',
      },
      scope: {
        type: 'string',
        description:
          'Optional scope filter: "all" (default — your unfiled chats plus all unlocked Workspaces and Projects), "active" (current chat\'s container or unfiled), "unfiled", "workspace", "project", or an existing Workspace/Project name.',
      },
      after: {
        type: 'string',
        description:
          'Optional ISO-8601 date or timestamp lower bound (e.g. "2026-12-01" or "2026-12-01T09:00:00Z").',
      },
      before: {
        type: 'string',
        description:
          'Optional ISO-8601 date or timestamp upper bound (e.g. "2026-12-25" or "2026-12-25T18:00:00Z").',
      },
    },
  },
};

const SEARCH_CHATS_TOOL_DEFINITION = {
  name: 'search_chats',
  description:
    'Search across past conversation transcripts and chat titles by keyword or phrase. Returns matched turn snippets with `chat_id`, turn numbers, timestamps, home container, and speaker attribution so you can follow up with `read_chat` when verbatim context is needed.',
  input_schema: {
    type: 'object',
    properties: {
      query: {
        type: 'string',
        description: 'Keyword or phrase to search for across past chat messages and titles.',
      },
      scope: {
        type: 'string',
        description:
          'Optional search scope: "all" (default), "active", "unfiled", "workspace", "project", or an existing Workspace/Project name.',
      },
      limit: {
        type: 'integer',
        description: 'Maximum number of matched turn snippets to return (1–25, default 10).',
      },
    },
    required: ['query'],
  },
};

const READ_CHAT_TOOL_DEFINITION = {
  name: 'read_chat',
  description:
    'Read verbatim conversational turns from a past conversation by `chat_id` (from `recent_chats` or `search_chats`). Bounded to at most 15 turns and 16 KB per call; pass `start_turn` and `end_turn` to inspect a specific exchange window.',
  input_schema: {
    type: 'object',
    properties: {
      chat_id: {
        type: 'string',
        description: 'Exact `chat_id` UUID of the past conversation to read.',
      },
      start_turn: {
        type: 'integer',
        description: 'Optional 1-based starting turn number (defaults to 1, or `end_turn - 14` when only `end_turn` is given).',
      },
      end_turn: {
        type: 'integer',
        description: 'Optional 1-based ending turn number (inclusive; capped to at most 15 turns per call).',
      },
    },
    required: ['chat_id'],
  },
};

const CHAT_REFERENCE_TOOL_DEFINITIONS = [
  RECENT_CHATS_TOOL_DEFINITION,
  SEARCH_CHATS_TOOL_DEFINITION,
  READ_CHAT_TOOL_DEFINITION,
];

/**
 * Study Browsing tool (`browse_solier`, MEM-06, docs/design/MEMORY_SYSTEM_DESIGN.md D6).
 * Advertised independently when Study Browsing is active for this session (`chat -> persona -> off`).
 */
const BROWSE_SOLIER_TOOL_DEFINITION = {
  name: 'browse_solier',
  description:
    'Browse Solier\'s virtual study shelves for structural awareness of Workspaces, Projects, files, shared notes, non-private chat lists, and the Persona Roster ("who else is in the room" via Calling Cards). Pass `path` such as "/" (study overview), "/workspaces", "/workspaces/<id_or_name>", "/projects/<id_or_name>", "/unfiled", or "/personas" (or "/personas/<id_or_name>"). Locked containers are marked `[locked]` — ask the user for temporary permission before inspecting inside them.',
  input_schema: {
    type: 'object',
    properties: {
      path: {
        type: 'string',
        description:
          'Virtual shelf path to browse (defaults to "/"). Examples: "/", "/workspaces", "/workspaces/Travel Planning", "/projects/Kyoto Trip", "/unfiled", "/personas", "/personas/Clara".',
      },
    },
  },
};

module.exports = {
  TOOL_DEFINITIONS,
  SCRATCHPAD_TOOL_DEFINITIONS,
  WEB_SEARCH_TOOL_DEFINITION,
  FETCH_URL_TOOL_DEFINITION,
  IMAGE_GEN_TOOL_DEFINITION,
  READ_MEMORIES_TOOL_DEFINITION,
  SEARCH_MEMORIES_TOOL_DEFINITION,
  SAVE_MEMORY_TOOL_DEFINITION,
  MEMORY_READ_TOOL_DEFINITIONS,
  MEMORY_TOOL_DEFINITIONS,
  RECENT_CHATS_TOOL_DEFINITION,
  SEARCH_CHATS_TOOL_DEFINITION,
  READ_CHAT_TOOL_DEFINITION,
  CHAT_REFERENCE_TOOL_DEFINITIONS,
  BROWSE_SOLIER_TOOL_DEFINITION,
};
