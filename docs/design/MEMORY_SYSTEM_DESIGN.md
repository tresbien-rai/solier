# Persona Memory System, Chat Reference & Study Browsing — Design & Implementation Plan

> **Status (2026-12-28):** In progress — core `MEM-01`…`MEM-06` shipped (`#337`–`#342`); post-launch live findings, Aux cadence & shared-note discoverability refinements (`MEM-07`), and broader memory philosophy / selectivity questions (`MEM-08`) recorded in §5 for a dedicated design session. Current status of everything: `docs/PROJECT.md`.

Arising from: the 2026-12-20 Persona Memory System design session.
**Relates to:** `docs/design/PROFILE_DESIGN.md` (supersedes Tier 2 `UP-05`/`UP-06`), `docs/design/USAGE_DASHBOARD_DESIGN.md` (`U-06`…`U-08`, prerequisite), `docs/design/DEFAULTS_V2_DESIGN.md` (`<capabilities>` & `DF-07` inactive disclosure), `docs/design/PROMPT_CACHING_DESIGN.md` (`PC-01`), `docs/design/SESSION_STATE_DESIGN.md` (§7 File Digests parallel), and `docs/design/SUBAGENTS_DESIGN.md` (`SA-01`…`SA-05`).

---

## 1. Problem & Goals

`docs/design/PROFILE_DESIGN.md` originally sketched Tier 2 memory (`UP-05`/`UP-06`) as a flat per-persona list of `persona_notes` written only between conversations by the Aux model. Since then, Solier's architecture has grown substantially: Workspaces and Projects form a nested collaboration surface (`Workspace ⊃ Project ⊃ Chat`), prompt prefix caching achieves ~92% hit rates (`PC-01`), Capabilities are explicitly disclosed per session (`DF-02`/`DF-07`), Persona-powered Sub-agents (`SA-*`) are planned, and a future Desktop/PC version of Solier is on the horizon.

Dumping a single growing memory blob into every prompt fails at scale — it bloats token spend, dilutes character voice, surfaces stale facts alongside current truth, and gives the model no clean boundary between personal rapport and shared project work.

This design replaces flat notes with an **indexed, browsable Memory Library** alongside **Chat Reference** and **Study Browsing (`browse_solier`)**:

1. **Topic-indexed progressive disclosure:** Models see a tiny, frozen Table of Contents (`<memory_index>`) at the start of a chat and open specific topic cards on demand (one, several, or a whole scope in a single batch round), keeping baseline prompts small and prompt caching intact.
2. **Hybrid compartmentalization with permeable reach:** Separate *Persona General* memories (strictly per-character), *Container Shared* notes (shared across Personas collaborating in a Workspace or Project, with subjective author attribution), and optional *Container Personal* notes — searchable across tiers on demand unless a container is **Locked** by the user.
3. **Flexible authorship & upkeep:** Support a 3-mode write setting (*Hybrid*, *Main model only*, *Read-only*) plus routine **Tidy memory** maintenance, with every background Aux call tracked in the upgraded Usage Dashboard (`U-06`…`U-08`).
4. **Clear separation of cognitive tools:** Distinguish *Memory* (distilled current truth), *Chat Reference* (searching/reading past conversation transcripts via SQLite FTS5), and *`browse_solier`* (meta-awareness of Workspaces, Projects, files, chat lists, and who else is in the room via **Persona Calling Cards**) — establishing a virtual shelf hierarchy that maps naturally onto real local folders in a future PC build.

---

## 2. Locked Decisions

### D1. Hybrid Tiered Topic Library (`memory_topics` + `memory_revisions` + SQLite FTS5)

Store memories in a single SQLite `memory_topics` table backed by an append-only `memory_revisions` log (for diff inspection and 1-click Undo, matching `file_revisions` and `scratchpad_revisions`) and a local **SQLite FTS5** virtual index. Because SQLite's default `unicode61` tokenizer does not segment unspaced CJK words (`ko`, `ja`, `zh-*`), FTS5 uses the built-in `unicode61` tokenizer paired with a `trigram` FTS5 index (or parameterized `LIKE` fallback for 1–2 character CJK queries like `솔리` / `ソリ`) so multilingual search works out of the box with zero native C extensions or embedding runtime overhead.

Each topic card holds a `slug` / short key, `title`, 1-line `summary` (for `<memory_index>`), markdown `content`, timestamps, and scope columns defining three tiers:

| Tier | Scope Columns | Ownership & Visibility |
|---|---|---|
| **1. Persona General** | `persona_id` set; `workspace_id = NULL`, `project_id = NULL` | Owned exclusively by that Persona — relationship dynamic, user habits, enduring preferences, running jokes. Never shared with other Personas ("separate acquaintances"). |
| **2. Container Shared** | `workspace_id` or `project_id` set; `persona_id = NULL` | Shared Workspace or Project notes — architectural decisions, lore/specs, conventions, ongoing tasks. Visible to any Persona working in that container. |
| **3. Container Personal** | `workspace_id`/`project_id` + `persona_id` both set | Optional personal lens for a specific Persona inside a shared Workspace or Project (e.g., role-specific reminders without cluttering shared team notes). |

**Subjective Author Attribution:**
Every topic stores `created_by_type` / `updated_by_type` (`'user' | 'persona'`) and `updated_by_persona_id` (`REFERENCES personas(id) ON DELETE SET NULL`).
- **In the UI (for the user):** Displayed as `"Added by you"` or `"Added by Soli"` (and sortable/filterable by author in Workspace/Project `Notes`).
- **In the prompt (for the viewing Persona):** Assembled subjectively so the active Persona never confuses its own notes with a colleague's or the user's:
  - User-authored → `"added by {{user}}"` (or `"added by the user"` when unnamed)
  - `updated_by_persona_id === activePersonaId` → `"added by you"`
  - Another Persona → `"added by Clara"` (or `"added by a former persona"` if deleted)

**v2 Colleague-Memory Hook:**
Include nullable `subject_persona_id TEXT REFERENCES personas(id) ON DELETE SET NULL` on `memory_topics` from the initial migration. In v1 it stays unused (`NULL`); once Sub-agents (`SA-*`) and multi-persona Workspace workflows mature, Personas can store memories *about other Personas* they work alongside without a schema redesign.

### D2. Frozen `<memory_index>` & Batch File-Browser Tools (Cache-Safe)

- **Frozen `<memory_index>` in the cached Message-layer prefix:**
  At conversation start, Solier assembles `<memory_index>` alongside `<user_profile>` and Workspace/Project KB (ahead of Conversation History, behind `CONTEXT_ACK`), listing compact 1-line entries (`[id] title — summary (added by …)`) for:
  1. Active Persona's General Memory
  2. Active Workspace (Shared + this Persona's Personal notes, if in a Workspace)
  3. Active Project (Shared + this Persona's Personal notes, if in a Project)
  4. Any **Locked** Workspaces/Projects listed by container name only at the foot (`[locked] Workspace: "…"`) so the Persona knows they exist without seeing inside them.
  Following Solier's absence rule (`SS-02`), when Memory is active for a session and a scope has zero topics yet, `<memory_index>` says `none yet` rather than disappearing silently.
- **Prefix cache preservation on mid-chat writes (`conversations.memory_index_snapshot`):**
  On the first turn of a conversation where Memory is active, Solier persists the rendered `<memory_index>` string on `conversations.memory_index_snapshot` (nullable `TEXT`) and reuses that exact snapshot for every subsequent turn of that conversation (even across server restarts or browser reloads). When `save_memory` runs mid-conversation, Solier updates `memory_topics` immediately without mutating `conversations.memory_index_snapshot` — preserving the byte-identical cached prefix for the entire chat history (`docs/PROJECT.md` §9). The model already sees its own `save_memory` call and result in the active turn history (and `<tool_trail>` on subsequent turns), while any new chat snapshots a fresh `<memory_index>` immediately.
- **Batch `read_memories` (File-Browser Ergonomics):**
  Unlike `read_file` (which reads one filename per call), `read_memories` accepts either an array of topic IDs (`ids: ["m_01", "m_02", ...]`) or a whole scope (`scope: "persona" | "workspace" | "project"`), allowing the model to open one topic, several topics, or every topic in a compact scope in **a single tool round-trip**. Output is bounded by a per-call character cap (~16 KB): if a `"scope"` read exceeds the budget, Solier returns the first batch in full plus the remaining topic IDs/titles so a single call can never blow up context size.
- **Companion Memory Tools:**
  - `search_memories({ query, scope? })` — runs SQLite FTS5 across active scopes by default, or across other unlocked Workspaces/Projects when `scope: "all"` or a specific container is queried (enabling permeable recall even from an unfiled chat!).
  - `save_memory({ action: 'create' | 'update' | 'delete', id?, scope, title?, summary?, content? })` — writes through a single chokepoint recording a `memory_revisions` diff row.

### D3. 3-Mode Write Setting, Routine Maintenance (`Tidy memory`) & UI Feedback

- **3-Mode Memory Write Setting** (account default in Settings, with optional per-persona override):
  1. **Hybrid *(recommended default when Aux model is configured)*:** Main model can call `save_memory` mid-chat for explicit user requests (*"remember that…"*) or clear turning points in-character; Aux model runs asynchronously after chat idle/close (`kind: 'memory_extract'`), receiving the Persona's character sheet so relational nuance isn't flattened, and promotes only container-agnostic facts to Persona General while keeping project specifics in the active Project/Workspace. (Never promotes anything out of a `Private` chat or a `Locked` container.)
  2. **Main model only:** Disables Aux background extraction; all memory updates happen through the main model's own tool calls (ideal when no Aux model is set or when the user prioritizes flagship-model judgment over token cost).
  3. **Read-only *(Paused)*:** Existing memories load in `<memory_index>` and remain searchable/readable, while `save_memory` and background extraction are disabled.
- **Routine Maintenance (`Tidy memory`):**
  - Available as an explicit **Tidy memory** button in the Persona `Memories` tab and Workspace/Project `Notes` tab, plus an optional background auto-tidy toggle (e.g., after N new topics accumulate).
  - Runs an Aux (or configured model) consolidation pass (`kind: 'memory_tidy'`) to merge duplicate topics, retire stale time-bound notes, and sharpen 1-line index summaries. Every change writes to `memory_revisions` so nothing is destructively lost.
- **UI Surfaces & Feedback:**
  - **In-chat tool chips:** Live `save_memory` calls render quiet inline chips (`UIP-10` pattern) with click-to-inspect diff and 1-click **Undo**.
  - **Subtle background-update indicator:** When post-chat Aux extraction or auto-tidying updates memories in the background, surface a quiet indicator badge/banner so background writes are never invisible.
  - **Persona Editor → `Memories` tab & Workspace / Project → `Notes` tab (Locked UI — Option C + 2A):**
    - Both surfaces use a **Compact Ledger + Focused Topic Inspector Modal** (`docs/design/prototypes/memory-library-mem02.html`).
    - Workspaces and Projects expose a 2-tab strip (`Overview` | `Notes <count>`) directly beneath the container header so `Instructions`, `Files`, `Projects`, and `Chats` stay uncluttered while `Notes` gets full room for search, `All` / `Shared` / `Personal` filter pills, author filter (`Added by you` / `Added by <Persona>`), and sorting.
    - **Scope-column overflow guard:** The narrow `Scope` column pill uses only short fixed-vocabulary tokens (`General`, `Workspace`, `Project`, `Shared`, `Personal`) — never arbitrary Workspace, Project, or Persona names. Container or target-persona context renders as a truncated inline crumb beside the title in the flexible main column and in full inside the inspector modal (with rich word-level diff history and 1-click version restore).

### D4. Locked Host Persona, `Private` Chats & Chat Reference Capability

- **Locked Host Persona per Thread:**
  A conversation's owning `persona_id` is locked once created (removing mid-thread persona swapping; multi-persona collaboration in a single thread belongs to Guest Cards / `@mention` in `SUBAGENTS_DESIGN.md`). Existing `ON DELETE SET NULL` behavior stays intact so historical workspace threads survive if a custom persona is later deleted.
- **`Private` Conversation Flag (`conversations.is_private`):**
  Toggleable when starting a chat or anytime via the chat options (`⋯` / right-click) menu, reflected by a subtle lock/private indicator in the chat header and list row. A `Private` chat is strictly off-the-record: excluded from all `Chat Reference` searches/listings and skipped by background Aux memory extraction.
- **Chat Reference Capability (`chat_reference`):**
  Independent capability toggle (`chat → persona → off`), documented in `<capabilities>` when active and listed in `## Inactive in This Session` (`DF-07`) when off. Powered by a local SQLite FTS5 index over `messages`:
  - `recent_chats({ limit?, scope?, before?, after? })` — chronological thread lookup (titles, dates, home container, host persona).
  - `search_chats({ query, scope? })` — substantive keyword/BM25 search returning matched turn snippets with chat IDs, titles, timestamps, and speaker attribution.
  - `read_chat({ chat_id, start_turn?, end_turn? })` — bounded turn-window reader for pulling verbatim context when a snippet isn't enough.
  - **Access rules:**
    - **Unfiled chats** are personal: a Persona can only search/read *its own* unfiled chats (`persona_id === activePersonaId`).
    - **Workspace & Project chats** are shared collaboration spaces: any Persona can search/read non-private threads inside an accessible Workspace or Project (seeing which Persona hosted each thread).
    - **`Private` chats** and **un-unlocked `Locked` containers** are never returned.

### D5. Persona Calling Cards (`personas.calling_card`)

- Add a **Calling card** section on the Persona Editor's `Profile` card directly beneath `Basic details` (`personas.calling_card TEXT DEFAULT ''`, included in `carte.<Name>.solier` bundle export/import).
- **Explicit generation only (no autosave spam):** Because the Persona Editor autosaves on a `1000ms` debounce (`UIP-15`), Calling cards **never** auto-fire Aux requests on keystrokes. Users can write or edit the text manually, or click an explicit **Generate** button that runs a single Aux pass (`kind: 'persona_card'`) distilling a concise *"who they are"* summary from the Persona's sections/traits while omitting meta-instructions. While generating, the textarea shade-locks with a visible working indicator.
- **Excluded from `<main_persona>`:** Never injected into the Persona's own system/message prompt. An info tooltip clarifies that this is how Solier and other Personas internally recognize them (used by `browse_solier` and reusable by future Sub-agents `SA-*`).
- **Rich zero-cost fallback:** Whenever `calling_card` is empty, Solier derives an automatic internal summary at zero token cost from filled `Basic details` (`Full name`, `Role / Occupation`, `Gender / Sex`, `Age`, `Identity`, `Language & culture`) + `Role` / `Tagline` + picked `Personality` trait chips (plus `Personality` free-text when present).

### D6. `browse_solier` Capability & Locked Containers (In-Chat Permission Prompt)

- **`browse_solier` Capability:**
  Independent capability toggle (`chat → persona → off`, disclosed in `<capabilities>` and `## Inactive in This Session`). Exposes `browse_solier({ path? })` presenting Solier's virtual study hierarchy like clean browsable shelves:
  - `/` — high-level overview: Workspaces & Projects list (marking any `[locked]`), unfiled chat count for this Persona, and the Persona Roster count.
  - `/workspaces` & `/workspaces/<id>` (or project subpaths) — container instructions summary, file names/sizes, non-private chat titles/dates/hosts, and shared memory topic titles.
  - `/personas` — the **"who else is in the room"** directory: each Persona's display name (and localized aliases), `Role` / `Tagline`, filled `Basic details`, and their **Calling card** (or zero-cost `Personality` fallback). Never exposes raw prompt text, private unfiled chats, or another Persona's General memories.
  - **Future PC horizon fit:** Virtual shelf paths (`/workspaces/...`, `/personas/...`) establish the exact navigation mental model that a future local/desktop Solier build can extend with mounted PC folders (`/local/...`).
- **Locked Containers (`workspaces.is_locked`, `projects.is_locked`) & In-Chat Unlock Prompt:**
  - Users can toggle **Lock** on any Workspace or Project.
  - Locked containers remain **indexed by name** as `[locked]` in `<memory_index>` and `browse_solier` so the Persona knows the container exists rather than claiming ignorance.
  - Attempting to inspect or search inside a Locked container from outside returns a structured `locked` tool result instructing the Persona to ask the user, and surfaces an in-chat permission prompt card offering **Allow once** · **Allow for this chat** · **Keep locked** (stored strictly in ephemeral session/chat grant state without permanently unlocking the container). Outbound background Aux promotion from a Locked container to Persona General memory is always blocked.

---

## 3. Implementation Slices

*(Built after `U-06`…`U-08` in `docs/design/USAGE_DASHBOARD_DESIGN.md`.)*

| Slice | Scope | Key Notes |
|---|---|---|
| **MEM-01** | Thread lock, `Private` chats, `Locked` containers & Persona Calling Cards | Lock `conversations.persona_id` after creation; add `conversations.is_private` + chat menu/header UI; add `workspaces.is_locked` & `projects.is_locked` toggles; add `personas.calling_card` below `Basic details` with manual edit, explicit Aux **Generate** button (shade-locked working state + `usage_events` `kind: 'persona_card'`), zero-cost Profile/Personality fallback builder, `.solier` bundle support, and 10-locale strings |
| **MEM-02** | Memory Library schema, FTS5 & Editor tabs | Migration for `memory_topics` (incl. v2 `subject_persona_id` column), `memory_revisions`, and SQLite FTS5 virtual table + triggers; DAL & `/api/memories` routes; prototype & build Persona Editor `Memories` tab and Workspace/Project `Notes` tab (with author filter/sort, manual create/edit/delete, and revision restore) |
| **MEM-03** | Frozen `<memory_index>` & hot-path batch tools | Assemble cache-safe `<memory_index>` (subjective author labels + `none yet` absence lines + `[locked]` container footer); implement batch `read_memories` (IDs array or whole scope with 16 KB cap), `search_memories`, and `save_memory`; `<capabilities>` + `## Inactive in This Session` disclosure; inline chat memory chips with Inspect diff / Undo; run `test-cacheprefix.js` & `test-cachecontrol.js` |
| **MEM-04** | 3-mode writer, post-chat Aux distillation & `Tidy memory` | *Hybrid / Main model only / Read-only* setting (global + per-persona); debounced/post-chat Aux extraction with Persona-sheet context, container-bleed guardrails, and `Private`/`Locked` exclusions (`kind: 'memory_extract'`); manual + optional auto **Tidy memory** consolidation pass (`kind: 'memory_tidy'`); subtle background-update indicator |
| **MEM-05** | Chat Reference capability | SQLite FTS5 index over `messages`; `recent_chats`, `search_chats`, and `read_chat` tools enforcing unfiled Persona isolation, shared Workspace/Project visibility, and `is_private` / `is_locked` boundaries; Persona + Composer capability toggles |
| **MEM-06** | `browse_solier` capability & Locked container permission prompt | `browse_solier` tool exposing virtual container shelves and Persona Calling Card directory; in-chat permission card (**Allow once** / **Allow for this chat** / **Keep locked**) for temporary session grants to Locked Workspaces/Projects |

---

## 4. Verification Plan

Per `CLAUDE.md` §4 and `docs/PROJECT.md` §9:
- **Prompt caching & assembly guards:** Run `server/src/routes/test-cacheprefix.js`, `server/src/providers/test-cachecontrol.js`, and inspect `POST /api/chat/preview` to confirm `<memory_index>` stays frozen mid-chat even after `save_memory` runs, and bare chats with Memory off stay completely clean.
- **Isolation & security unit tests:** Prove Persona A cannot read Persona B's General memories or Persona B's unfiled chats; prove `is_private` chats never appear in `search_chats`/`recent_chats` or trigger `memory_extract`; prove `is_locked` containers expose only their name until an explicit turn/chat unlock grant exists, and never promote facts to Persona General memory.
- **Batch & FTS5 tests:** Test `read_memories` with 1 ID, multiple IDs, and `scope` overflow truncation (>16 KB); test search across English keywords, ≥3-character CJK phrases, and 1–2 character CJK terms (`LIKE` fallback) in Korean, Japanese, and Chinese.
- **Usage attribution:** Confirm `persona_card`, `memory_extract`, and `memory_tidy` Aux calls record `usage_events` rows with their exact `kind`, `user_id`, and `persona_id`.
- **UI & i18n checks:** Prototype new surfaces before building, verify desktop (`1280×900`) and phone (`390×844`) layouts on `http://localhost:3457`, and pass `tests/i18n.test.js` + `tests/frontend-smoke.js`.

---

## 5. Post-Launch Findings & Deferred Design Track (`MEM-07`…`MEM-08`)

Recorded 2026-12-28 from real multi-turn usage in a Project chat:

### 5.1 What surfaced in live use

1. **Aux extraction fires far too eagerly mid-conversation (`js/chat/memory-bg.js`):**
   - `IDLE_EXTRACT_DELAY_MS` is currently `35_000` (35 seconds after *every* finished reply), and `document.addEventListener('visibilitychange', ...)` flushes pending extractions immediately whenever the tab becomes hidden (including brief Alt-Tabbing or browser tab switches, and page reloads where the browser aborts the in-flight `fetch()` mid-unload).
   - Humans routinely take several minutes — often up to **~30 minutes** — between turns while thinking or working alongside a chat. A 35-second timer causes `memory_extract` to run after nearly every single turn instead of waiting for a genuine pause.
   - Extracting automatically on every chat exit/switch is also unnecessary when a conversation has barely progressed.
2. **Main-model `save_memory` restraint is healthy:**
   - Across ~6 normal collaboration turns where nothing explicitly warranted an in-turn memory write, the main model made zero unnecessary `save_memory` calls. The over-eager churn comes specifically from the background Aux trigger rules.
3. **UX discoverability gap — Project/Workspace Shared Notes look "lost" from Persona Memories:**
   - Inside a Project or Workspace chat, `memoryMaintenance.js` defaults Aux `create` operations to `project` or `workspace` Shared Notes (`persona_id = NULL`, `updated_by_persona_id = <personaId>`).
   - Following the chat top-bar Persona menu to **Persona Editor → `Memories`** queries `personaId = <id>` (showing only Tier 1 General + Tier 3 Personal container notes, where `persona_id` is set). Shared Notes authored *by* that Persona in a Project/Workspace do not appear there at all — making it look as if the newly extracted memories vanished after reloading the page (especially once the in-memory `#memoryBgBanner` notice clears on reload, and while the active chat's `<memory_index>` remains frozen at its Turn-1 snapshot).
4. **Role overlap with Scratchpad & Chat Reference:**
   - In live Project work, post-chat Aux extraction summarized the ongoing back-and-forth in a way that largely mirrored ideas already evolving live on the **Scratchpad**, while verbatim historical lookup is now covered by **Chat Reference** (`recent_chats` / `search_chats` / `read_chat` in `MEM-05`).

### 5.2 Open questions for a dedicated Memory v2 design session (`MEM-07` / `MEM-08`)

Before building changes, revisit these together in a focused design session:

1. **What is Memory *for* — in Solier and across AI tools generally?**
   - Draw a sharper boundary between Solier's four persistence surfaces so Aux doesn't duplicate transient working state:
     - **Scratchpad:** evolving drafts, active brainstorming, and work-in-progress inside *this* chat.
     - **Working / Knowledge Files:** durable deliverables and curated reference documents.
     - **Chat Reference (`MEM-05`):** searchable episodic recall of *what was discussed* across past threads without pre-distilling every turn.
     - **Memory Library (`MEM-02`…`04`):** high-signal, durable facts, settled decisions, enduring preferences, and relational continuity that a Persona (or container team) should carry forward into *future* sessions' `<memory_index>`.
2. **Should every chat be committed to memory?**
   - Today's `hybrid` mode assumes every non-`Private` chat is eligible for automatic Aux extraction. Evaluate whether extraction should require stronger thresholds (e.g., ~30-minute true idle or meaningful turn/content progression, skipping scratchpad-heavy working drafts unless settled decisions emerged, or opt-in / explicit milestone triggers).
3. **Bridging Shared Container Notes & Persona Memories UX:**
   - When a user opens **Persona → `Memories`** from a Project/Workspace chat (or views a Persona's memory ledger generally), how should Shared Notes authored by (or visible to) that Persona in Workspaces/Projects be surfaced or linked so notes never feel "lost" inside a container tab?

| Slice | Status | Scope |
|---|---|---|
| **MEM-07** | ⏸ deferred (design first) | Aux firing cadence & lifecycle redesign (~30m realistic idle threshold, progression gate on exit/idle, reload-safe handling) + Persona `Memories` ↔ Container `Shared Notes` UX discoverability bridge |
| **MEM-08** | ⏸ deferred (design session) | Memory purpose & selectivity audit: role boundaries vs. Scratchpad & Chat Reference, whether every chat should auto-commit to memory, and Aux prompt/rubric refinement |
