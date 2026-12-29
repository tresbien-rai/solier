# Live Chat Context Gauge, Friendly Per-Chat Usage UX & Long-Chat Compaction — Design & Roadmap

> **Status (2026-12-28):** Designed, not built (planning record) — captures direction for the live composer context gauge & redesigned per-chat context/usage breakdown (`CTX-01`…`CTX-02`) alongside the long-chat compaction & target-retrieval design track (`CTX-03`) for dedicated future sessions. Current status of everything: `docs/PROJECT.md`.

Arising from: the 2026-12-28 post-`U-09` / `MEM-06` refinement review.
**Relates to:** `docs/design/USAGE_MEASUREMENT_DESIGN.md` (`U-01`…`U-05`), `docs/design/USAGE_DASHBOARD_DESIGN.md` (`U-06`…`U-10`), `docs/design/PROMPT_CACHING_DESIGN.md` (`PC-01`), `docs/design/CONTEXT_TOGGLES_DESIGN.md` (`CT-01`…`CT-06`), and `docs/design/MEMORY_SYSTEM_DESIGN.md` (`MEM-03`, `MEM-05`).

---

## 1. Problem & Goals

1. **Cumulative billed tokens ≠ current context fullness:**
   Today's composer readout (`Usage: <count>` in `js/status-bar.js`) displays **cumulative historical billed tokens** summed across all turns, tool-loop rounds, input, output, and cache reads.
   - *Before Turn 1*, it reads `~0` even if the active Persona, User Profile, Workspace/Project knowledge files, `<memory_index>`, and enabled tool schemas already occupy `12,000–25,000` tokens before the user types a single word.
   - *Mid-conversation*, a 12-turn tool-using chat may display `Usage: 180,000` cumulative tokens while the actual active context window sent on the next turn is only `16,000` tokens — giving the user no way to tell how close they are to a model's max context window (or a long-context pricing/quality cliff).
2. **No disclosure of *what* is occupying space in the active chat:**
   Solier assembles a rich, multi-layered harness (`<operating_environment>`, `<main_persona>`, `<capabilities>`, active tool JSON schemas, `<user_profile>`, Workspace & Project KB files, `<memory_index>`, conversation history + `<tool_trail>` + `activeMediaTurns`, `<session_state>`, `<active_files>`, `<scratchpad>`, and the composer's unsent draft/attachments). Today neither everyday users nor the developer tuning Solier's prompt architecture can see how much context each layer consumes before or after sending a message.
3. **Per-chat `Token usage` modal (`js/views/usage-panel.js`) is accurate but hard to parse:**
   While `U-04` and `U-09` made per-chat token and spend tracking honest, the modal renders a dense wall of inline text chips repeated per model and per turn, making quick visual scanning harder than it needs to be.
4. **Seeing context limits raises the next architectural need — Long-Chat Compaction & Target Retrieval:**
   Once users can see a thread approaching a model's context ceiling (or degradation/pricing threshold), Solier needs a cache-aware, non-destructive strategy for compacting or indexing older turns without losing important details.

---

## 2. Initial Direction & Design Guardrails

### D1. Put **Current Context** Front-and-Center on the Composer Bar

- Between current context size and cumulative historical usage, **Current Context is the primary everyday signal** beneath the composer (e.g., `Context: ~14.2k / 200k` or a subtle fill bar/percentage against the active model's max context window, with cumulative chat usage/spend accessible beside it or one click inside the modal).
- **Live pre-send & post-send updates:**
  - Updates dynamically *before* sending as the user types in `#messageInput`, attaches/removes files or media, switches models, toggles composer capabilities (`File Tools`, `Scratchpad`, `Memory`, `Chats`, `Study`, `Web Search`, `Image Gen`), toggles Workspace/Project KB files, or edits the Scratchpad.
  - Anchors against real provider-reported input token figures (`input_tokens + cache_read + cache_write` from the latest completed round) once turns have run, layered with fast client/preview delta estimation for unsent changes.
- **Model max-window metadata:**
  - Extend model metadata (alongside `capabilities.js` / `model-rules.js` / `pricingCatalog.js`) with known `maxContextTokens` (and optional long-context pricing tier thresholds such as `200k` where relevant), degrading gracefully to token-count + component-share mode for unknown custom model IDs.

### D2. Prototype-First Per-Chat Context & Usage Breakdown Modal

Per `CLAUDE.md` (*Prototype new UI before building it*), build **2–3 throwaway HTML prototypes** in a dedicated session before writing production UI, covering two complementary views/sections:

1. **Current context breakdown ("What's in context right now"):**
   - Proportional stacked bar + scannable itemized rows showing token estimate and `%` share per component:
     - **System & Persona:** `<operating_environment>`, `<main_persona>` (profile + traits + sections), `<capabilities>`
     - **Active tool schemas:** JSON tool definitions for enabled capabilities (making tool overhead transparent!)
     - **Profile & Memory index:** `<user_profile>` + frozen `<memory_index>`
     - **Workspace & Project KB:** container instructions + enabled knowledge files (noting muted/available-only files)
     - **Chat history:** prior user/assistant turns, `<tool_trail>`, and media still inside `activeMediaTurns`
     - **This turn (volatile tail & draft):** `<session_state>`, `<active_files>` in recency/pin window, `<scratchpad>`, and the composer's current unsent draft + pending attachments
   - Leverages/aligns with `POST /api/chat/preview` (`previewOnly: true`, zero provider cost, zero snapshot side effects) so reported shares match real prompt assembly rather than naive message-only `chars / 4`.
2. **Friendly per-chat Usage & Spend ("What this chat has billed"):**
   - Clean visual hierarchy replacing the flat chip wall: scannable headline summary (turns, provider calls, cache hit efficiency, estimated spend `~$X.XX`), clear per-model cards, and collapsible/progressive per-turn drill-down (`U-01` invariants preserved: never sum billed tokens across different models as a priceable figure, and preserve `≥` partial-turn floor markers).

### D3. Long-Chat Context Compaction & In-Thread Target Retrieval (`CTX-03` Design Track)

To be explored in its own design discussion before implementation. Key architectural options and Solier-specific constraints to weigh:

1. **Option A — Milestone / Chunked Compaction Summary:**
   - Summarize older turn spans (`Turns 1..N`) into an inspectable, user-visible checkpoint block (manual `/compact`-style trigger and/or optional threshold prompt near window capacity), keeping the most recent `K` turns verbatim.
   - **Critical `PC-01` caching constraint:** Never slide the compaction window by 1 turn on every message (which mutates the message prefix every turn and destroys ~92% prompt cache hits). Compact in **discrete step checkpoints** so the compacted prefix stays byte-frozen for dozens of subsequent turns.
2. **Option B — Turn Indexing & On-Demand In-Thread Retrieval:**
   - Drop older verbatim turns out of the active prompt window once past a threshold while keeping all turns indexed in SQLite FTS5 (`messages_fts` / `messages_trigram`, already built in `MEM-05`) and exposing a lightweight **current-chat turn lookup/search tool** so the Persona can pull exact verbatim quotes or earlier details on demand without paying to re-send 150k tokens every turn.
3. **Option C — Hybrid Checkpoint + Verbatim Turn Retrieval *(strong candidate)*:**
   - Pair a compact, frozen summary checkpoint of archived turns (`Turns 1..N`, noting key decisions, open threads, and turn-range pointers) with an on-demand verbatim turn-reader tool over the archived span — combining narrative/emotional continuity with lossless detail recovery when needed.
4. **Non-destructive history invariant:**
   - Compaction must never delete or overwrite the user's visible chat transcript in the UI (`messages` rows stay intact for reading, scrolling, and FTS search); compaction only governs *which slice/checkpoint is assembled into upstream provider requests* from that point forward.

---

## 3. Planned Slices

| Slice | Status | Scope |
|---|---|---|
| **CTX-01** | 📐 planned (prototype first) | Model `maxContextTokens` metadata + live pre-send/post-send Context assembly estimator (`POST /api/chat/preview` / lightweight breakdown endpoint + live client draft delta) + primary **Context** gauge in composer status bar |
| **CTX-02** | 📐 planned (prototype first) | Prototype (2–3 HTML mockups) and build the redesigned **Chat Context & Usage** modal: visual stacked Context breakdown by prompt layer/capability + friendlier, scannable per-chat Usage & Spend layout across 10 locales |
| **CTX-03** | ⏸ deferred (design session first) | Long-chat **Context Compaction & In-Thread Target Retrieval**: evaluate chunked summary checkpoints vs. FTS5 turn indexing/retrieval (or hybrid), cache-safe step boundaries (`PC-01`), manual vs. automatic triggers, and UI inspection controls |
