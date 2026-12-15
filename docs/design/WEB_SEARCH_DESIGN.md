# Web Search — Design & Implementation Plan

> **Status (2026-12-14):** Stage 1 shipped (`WS-01`…`WS-04`, PRs #276–#280): core plumbing + migration `021_web_search`, Anthropic native `web_search`, OpenAI Responses API native `web_search`, Gemini native `google_search` + automatic Search Bridge, and frontend Persona/Composer C1 toggles + live `UIP-10` progress + persisted Variant S2 `Sources` strip + `<tool_trail>` + Usage count. `WS-06` (`WS-06a` `fetch_url` #304 + `WS-06b` auto-attached web links #305–#306) also shipped. Live real-key checks owed (see `docs/PROJECT.md` §8). Stage 2 (`WS-05`: external search key) remains planned for later.

Arising from: the 2026-12-01 / 2026-12-05 roadmap & design session.

---

## 1. Problem & Goals

Solier personas can read and edit Drive files, collaborate on a live scratchpad, and work inside curated Workspaces and Projects — but they have no way to check live information on the web. For research, current events, documentation lookups, travel planning, or fact-checking, users currently have to copy-paste results into chat by hand.

**Goals:**
1. **Zero-friction start for existing users (Stage 1):** Use the provider keys the user already entered (Anthropic, Google Gemini) — no extra third-party search key required to get started.
2. **Works seamlessly alongside File Tools & Scratchpad:** Enabling Web Search in a Workspace or Project chat must never force the user to turn off File Tools or Scratchpad, even on providers that restrict mixing native search with custom function calls.
3. **Customisable & provider-agnostic future (Stage 2):** Support an optional external search provider key (e.g., Brave Search or Tavily) for users who prefer it or for future providers / local LLMs without native search.
4. **Honest visibility, clean history, safe caching:** Show live search activity while streaming, persist clickable sources cleanly under the reply, record a compact `<tool_trail>` entry for later turns, track search request counts in usage (counts, never money), and keep prompt caching intact.

---

## 2. Provider Research Findings

Researching the current Anthropic Messages API and Google Gemini API surfaces one load-bearing asymmetry that shapes the architecture:

| Capability | Anthropic Messages API | OpenAI Responses API | Google Gemini API |
|---|---|---|---|
| Native search tool | Server-managed tool in `tools` (`web_search_20250305` / latest version, optional `max_uses`) | Native tool in `tools` (`{ type: "web_search" }`) | Grounding tool in `tools` (`{ google_search: {} }`) |
| Mixes with custom function tools in one call? | **Yes** — server tools and custom `tools` coexist in the same request | **Yes** — native `web_search` and custom `function` tools coexist in `tools` | **No** — `google_search` and `function_declarations` are mutually exclusive in a single request |
| Streaming signals | Streams `server_tool_use` + `web_search_tool_result` + `text` blocks with `citations` | Streams `response.web_search_call.*` progress events + `url_citation` annotations in output message | Streams text deltas; `groundingMetadata` (`webSearchQueries`, `groundingChunks`, `groundingSupports`, `searchEntryPoint`) arrives on candidate chunks |
| Usage reporting | `usage.server_tool_use.web_search_requests` (billed separately per search) | Count of completed `web_search_call` items on the response | Grounding query count via `groundingMetadata.webSearchQueries.length` |
| Display / ToS requirement | Standard citation attribution | Standard citation attribution | If `groundingMetadata.searchEntryPoint.renderedContent` is present, Google's ToS requires rendering it visibly in the UI |

---

## 3. Locked Decisions

### D1. Gemini + Custom Tools: Automatic "Search Bridge" Fallback
- **On Anthropic:** Pass Anthropic's native `web_search` server tool directly in `tools` alongside any active custom tools (File Tools / Scratchpad).
- **On Gemini with custom tools OFF** (no File Tools, no Scratchpad): Pass `{ google_search: {} }` directly to Gemini (1 call, fastest path, full `groundingMetadata` + `searchEntryPoint`).
- **On Gemini with custom tools ON** (File Tools and/or Scratchpad active): Automatically expose a custom `web_search(query)` function declaration to Gemini. When Gemini invokes it, Solier executes a fast, bounded inner Gemini call with `{ google_search: {} }` (reusing the user's existing Gemini API key — zero extra keys) and returns concise grounded findings + source URLs as the `tool_result`.
- *Why:* Keeps the user experience identical across Anthropic and Gemini in Workspace/Project chats without forcing mutual exclusion or requiring a third API key.

### D2. Toggle & Inheritance Scope (`chat → persona → off`)
- Mirrors `toolsEnabled` (`resolveToolsEnabled` in `server/src/routes/chat.js`):
  - **Default:** `false` (off), because native web search incurs a separate per-search provider cost and casual/creative chats do not need it.
  - **Persona default:** `persona.modelConfig.webSearchEnabled` (`true` / `false`), toggled in **Persona Editor → Defaults & Capabilities** right beside File Tools and Scratchpad.
  - **Per-chat override:** `conversations.web_search_enabled` (`NULL` = inherit persona, `1` = on, `0` = off), toggled from the chat top bar / composer menu for one-off use without editing the persona.
- Resolved **server-side** in `server/src/routes/chat.js` via `resolveWebSearchEnabled(userId, conversation)` — the single source of truth.

### D3. Sources, Live Activity & History (`<tool_trail>`)
- **While streaming:** Emit friendly activity chips (*"Searching the web: '…'"*) via SSE, matching File Tools / Scratchpad. *(Live activity chip polish is tracked separately as `UIP-10` in `docs/UI_POLISH.md`.)*
- **Under the finished reply:** Render a compact, collapsible **`Sources (N)`** strip listing clickable titles + hostnames (opened in a new tab with `rel="noopener noreferrer"`), plus Google's `searchEntryPoint` chip when native Gemini grounding returns it. Persist sources on the assistant message so they survive page reloads. Keep reply prose clean by default (no noisy inline `[1][2][3]` clutter unless opted into later).
- **In `<tool_trail>`:** Record a compact summary line (e.g., `searched web: "query" (4 sources)`) so later turns know the model actually searched and don't re-search or doubt its own results — without re-injecting raw web pages into conversation history.

### D4. Provider-Agnostic Architecture (Stage 2 Ready) & Usage Counts
- Stage 1's toggle, DB columns, `<capabilities>` section, SSE events, and `Sources` strip are **provider-agnostic**.
- Stage 2 adds an optional external search API key (e.g., Brave Search or Tavily, stored encrypted in `api_keys` alongside AI keys) and an account setting:
  - **`Auto (provider native)`** (default): uses native search (or Gemini bridge), falling back to the external key if the active provider/model doesn't support native search.
  - **`External search`**: always uses the user's configured search provider across every model (including future OpenAI or local LLMs), plus an optional `fetch_url` companion tool to read a specific page in full.
- **Usage measurement:** Record `web_search_requests` (integer count) on `usage_events` and surface it alongside token counts in the Usage Breakdown modal — sticking to Solier's *"counts, never money"* principle.

### D5. Prompt Assembly & Caching Guardrails
- Add a server-managed `## Web Search` sub-section inside protected `<capabilities>` (`server/src/prompts/tessera.js`), emitted **only** when `webSearchEnabled === true` (and supported by the active provider/mode). Keep it brief: tell the model it can search the web for current or verifiable facts and shouldn't invent URLs.
- **Prompt caching:** Toggling web search on or off changes the `tools` array and `<capabilities>` block, which invalidates the cache once on the turn it flips (identical to toggling File Tools). Never put volatile search results or timestamps in the system layer. Run `routes/test-cacheprefix.js` and `providers/test-cachecontrol.js` when wiring this up.

---

## 4. Data Model & Migrations

### Stage 1 (Migration `020_web_search.js` — number confirmed at build time)
1. **`conversations.web_search_enabled`** (`INTEGER DEFAULT NULL`): `NULL` = inherit persona, `1` = on, `0` = off.
2. **`messages.sources`** (`TEXT DEFAULT NULL`): JSON payload persisted on assistant messages when web search ran:
   ```json
   {
     "queries": ["solier medieval architecture"],
     "sources": [
       { "title": "Solar (room) - Wikipedia", "url": "https://en.wikipedia.org/wiki/Solar_(room)" }
     ],
     "searchEntryPointHtml": null
   }
   ```
   *(Sanitise `url` to `http:` / `https:` only before persisting and rendering; sanitise or sandbox `searchEntryPointHtml` per Google's grounding guidelines before mounting.)*
3. **`usage_events.web_search_requests`** (`INTEGER DEFAULT 0`): count of search queries billed/executed in that round.

### Stage 2 (External Search)
- **`settings.search_config`** (JSON, e.g. `{ "mode": "auto", "provider": "brave" }`) + encrypted key in existing `api_keys` table (e.g. `provider = 'brave_search'` or `'tavily'`).

---

## 5. Streaming & Tool-Loop Flow

1. **Resolution (`server/src/routes/chat.js`):**
   - `webSearchEnabled = resolveWebSearchEnabled(userId, conversation)`
   - Determine effective search mode for this request:
     - `anthropic_native`: Anthropic provider + `webSearchEnabled`
     - `gemini_native`: Gemini provider + `webSearchEnabled` + no custom tools active
     - `gemini_bridge`: Gemini provider + `webSearchEnabled` + custom tools active (adds custom `web_search` tool definition)
     - `external` *(Stage 2)*: external search provider configured & selected (adds custom `web_search` + optional `fetch_url` tool definitions)
     - `none`: disabled or unsupported provider without external fallback
2. **SSE Events to Client:**
   - Reuse/extend the existing tool-activity SSE events:
     - `{ type: 'tool_start', tool: 'web_search', label: 'Searching the web…', detail: query }`
     - `{ type: 'tool_end', tool: 'web_search', summary: '4 sources' }`
     - `{ type: 'sources', queries: [...], sources: [...], searchEntryPointHtml?: '...' }` (emitted before `done`, persisted on the saved assistant message)
3. **Tool Trail:**
   - Append a concise entry to the reply's stored tool trail (`web_search(query) -> N sources`) so `<tool_trail>` in subsequent turns reflects it automatically via existing TT-01…03 plumbing.

---

## 6. Implementation Slices

### Stage 1 — Provider-Native Web Search (zero extra keys)
| Slice | Scope | Key Files |
|---|---|---|
| **WS-01** | Schema, DAL, inheritance & `<capabilities>` wiring | Migration `021_web_search.js` (`conversations.web_search_enabled`, `messages.sources`, `usage_events.web_search_requests`), `utils/webSources.js`, `dal.js`, `routes/conversations.js`, `routes/chat.js` (`resolveWebSearchEnabled` / `resolveWebSearchMode`), `prompts/tessera.js` (`## Web Search`), cache & migration tests |
| **WS-02** | Anthropic native `web_search` streaming, citations & usage | `providers/anthropic.js` (server tool payload, SSE parsing for `server_tool_use` / `web_search_tool_result` / `citations`, `usage.server_tool_use.web_search_requests`), fixture tests from real wire bytes |
| **WS-02b** | OpenAI native `web_search` (Responses API) streaming, citations & usage | `providers/openai.js` (`{ type: 'web_search' }` in `tools`, `response.web_search_call.*` progress, `url_citation` extraction, completed search count), fixture tests from real wire bytes |
| **WS-03** | Gemini native `google_search` + Search Bridge fallback | `providers/gemini.js` (`google_search` grounding + `groundingMetadata` parsing), `tools/webSearchBridge.js` (inner Gemini `google_search` execution when File Tools/Scratchpad are active), fixture tests from real wire bytes |
| **WS-04** | Frontend toggles, live search steps & S2 collapsible `Sources` strip | `views/personas.js` (Defaults & Capabilities toggle), composer sibling pill toggle (`C1`, collapses to icon on phone), `js/chat/send.js` & `js/chat/thread.js` (live `UIP-10` search steps + persisted `S2` collapsible `N sources` list + safe `searchEntryPoint` rendering), `views/usage-panel.js` (search request count), `styles/chat.css` |

### Stage 2 — External Search Provider & `fetch_url` (`WS-06` shipped; `WS-05` optional, later)
| Slice | Scope | Key Files |
|---|---|---|
| **WS-05** | External search provider (`web_search` tool via Brave/Tavily key) | `routes/apiKeys.js`, `settings`, `tools/webSearch.js`, Settings UI (`Auto` vs `External` selector + key entry) |
| **WS-06** ✅ | `fetch_url` companion tool + auto-attached web link chips (#304–#306) | `tools/fetchUrl.js` (HTML-to-text/markdown extraction, SSRF & size guards, timeout), composer link chips |

---

## 7. Verification & Live-Check Plan

Per `CLAUDE.md` §4 and `docs/PROJECT.md` §9:
- **Wire-byte fixtures:** Capture real streaming SSE chunks from both Anthropic (`web_search`) and Gemini (`google_search`) before finalising `WS-02` and `WS-03` tests (never invent wire shapes from memory).
- **Prompt & cache guards:** Run `routes/test-cacheprefix.js` and `providers/test-cachecontrol.js`, and inspect `POST /api/chat/preview` with Web Search off vs. on.
- **Live checks (real keys):**
  1. Anthropic with Web Search ON + File Tools ON (verify native search + file tool in same chat, citations persisted, `web_search_requests` recorded).
  2. Gemini with Web Search ON + File Tools OFF (verify native `google_search`, `Sources` strip, `searchEntryPoint`).
  3. Gemini with Web Search ON + File Tools ON (verify Search Bridge executes cleanly alongside `create_file` / `edit_scratchpad`).
  4. Multi-turn follow-up verifying `<tool_trail>` prevents redundant re-searches.
