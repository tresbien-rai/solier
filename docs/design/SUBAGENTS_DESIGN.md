# Persona-Powered Sub-Agents — Design & Implementation Plan

> **Status (2026-12-06):** Designed, not built — v1 single-turn parallel consults with opt-in helper personas, inline guest cards, and `@mention` summoning (`SA-01`…`SA-05`). Longer-horizon multi-turn/write-access sub-agents and group rooms stay parked for v2.

Arising from: the 2026-12-01 / 2026-12-05–06 roadmap & design session. Sits later on the roadmap (after Persona Notes, Web Search, and early Multimodal).

---

## 1. Problem & Goals

Most AI agent harnesses treat sub-agents as faceless background workers (`subagent_1`). Solier already has something far more expressive: a **cast of personas** — each with its own prompt, traits, profile, avatar/expressions, and optionally its own **pinned model**.

Powering sub-agents through the user's own personas unlocks two things at once:
1. **Practical model & role specialisation:** Mix model strengths in a single conversation (e.g., a fast Gemini researcher or brainstormer alongside a flagship Claude editor), without manually switching models or personas mid-thread.
2. **A distinctly Solier experience ("calling a colleague into the room"):** Brainstorming, critique, and research feel lively and characterful — seeing your *Editor* and *Cynical Critic* pop in side-by-side to weigh in on an idea, while your active host persona stays in charge of the conversation.

**v1 Principle — Keep inception simple:** Start with bounded, read-only, single-turn consults (with parallel fan-out when the host calls 2–3 personas in one round), and reserve multi-turn sub-threads, write-access tools, and full group-chat rooms for later.

---

## 2. Locked Decisions

### D1. Opt-In Helper Roster & Capability Toggle
- **Per-persona opt-in:** Add an **"Available as helper"** toggle in **Persona Editor → Defaults & Capabilities** (`persona.modelConfig.subagentEnabled`), with an optional 1-line *"When to consult"* note (`persona.modelConfig.subagentHint`, falling back to `roleLabel` + `tagline` if blank).
- **Compact roster in `<capabilities>`:** When sub-agent consulting is enabled for a turn, emit a server-managed `## Consulting Other Personas` sub-section inside protected `<capabilities>` (`server/src/prompts/tessera.js`) listing only opted-in helper personas (excluding the active host itself):
  ```markdown
  ## Consulting Other Personas
  Associated command: `consult_persona`
  Available helpers:
  - Clara (Editor): Sharp red-pen edits and structural critique.
  - Ren (Critic): Pokes holes in assumptions and stress-tests plans.
  ```
  Five helpers add only ~60 tokens to the cached system prefix.
- **Capability toggle (`chat → persona → off`):** Mirrors `toolsEnabled` and `webSearchEnabled` via `resolveSubagentsEnabled(userId, conversation)` in `server/src/routes/chat.js`. Off by default so casual chats never invoke extra model calls unexpectedly.

### D2. v1 Scope: Single-Turn, Read-Only Consults + Parallel Fan-Out
- **Tool signature:** `consult_persona({ persona, brief, include_context? })`
  - `persona`: name or id from the available helper roster.
  - `brief`: focused task/question for the helper.
  - `include_context` *(optional boolean, default `false`)*: when `true`, includes read-only Workspace/Project KB and current `<scratchpad>` so the helper can review active drafts or reference docs without modifying them.
- **Parallel fan-out:** If the host emits multiple `consult_persona` calls in a single tool round (e.g., brainstorming with 2–3 personas at once), Solier runs them **in parallel** via `Promise.all`, capped at **max 4 consults per turn** to bound latency and spend.
- **Model routing:**
  - If the helper persona is in `fixed` mode (has a pinned provider/model and the user has a valid key for it), run the consult on **that pinned model**.
  - Otherwise (`shared` mode), inherit the active chat's `(provider, model)`.
- **Strict v1 safety guardrails:**
  - **No recursion:** Sub-agent calls never receive `consult_persona` in their own tools.
  - **Read-only in v1:** Sub-agents receive no file-write or scratchpad-write tools, guaranteeing parallel helpers can never collide or clobber files.
  - **Honest usage tracking:** Each sub-agent call records its own row in `usage_events` under its actual `(provider, model)` (tagged with e.g. `kind = 'subagent'` or round metadata) so the Usage Breakdown modal stays 100% accurate per model.

### D3. Presentation ("Calling a Colleague Into the Room")
- **While running (SSE):** Emit `subagent_start` / `subagent_done` (or extended tool-activity events) carrying `{ personaId, name, roleLabel, avatar, expression, brief }`. Render inline **Guest Cards** in the chat thread — side-by-side on desktop when running in parallel, stacked cleanly on phone — showing each helper's avatar, working state, name, role chip, and short task label (*"Clara is reviewing the intro…"*).
- **When finished:** Each card settles into a **collapsible Guest Note** (avatar + expression + short preview; click to expand and read the helper's full in-character response), while the host persona synthesises the input in the main reply.
- **Persistence & `<tool_trail>`:** Persist guest notes on the assistant message (`messages.consults` JSON) so they survive reloads. In later turns, history carries only a compact `<tool_trail>` summary (`consulted Clara (Editor), Ren (Critic)`) so conversation context doesn't bloat.
- **Prototype before building:** Per `CLAUDE.md`, prototype the inline Guest Card (single + parallel 2–3 card layout, desktop + 390px phone) before implementing `SA-03`.

### D4. User-Triggered `@mention` Summoning
- Included as the final slice of v1 (`SA-04`):
  - Typing `@` in the composer opens a lightweight autocomplete popover listing the user's personas.
  - Picking `@Clara` invites Clara directly into that turn (either running Clara as a direct one-off guest card or instructing the host to consult Clara) without switching the chat's active host persona.

---

## 3. Future / Horizon (Explicitly Out of v1)

Recorded for later once v1 has been lived with:
- **Helper tool access (v2):** Giving sub-agents read-only `read_file` / `list_files` or `web_search` (for a dedicated *Researcher* helper) — and eventually bounded write access as part of a deeper **Harness**.
- **Floating-avatar cameo:** Briefly showing a miniature guest avatar beside the floating host avatar while a consult is active.
- **Multi-turn sub-threads & group rooms:** Letting the user reply directly inside a guest card, or hosting a true multi-persona round-table room.

---

## 4. Implementation Slices

| Slice | Scope | Key Notes |
|---|---|---|
| **SA-01** | Data model, helper roster & `<capabilities>` wiring | Migration (`conversations.subagents_enabled`, `messages.consults`), `dal.js`, `resolveSubagentsEnabled` in `chat.js`, `## Consulting Other Personas` in `tessera.js`, Persona Editor *"Available as helper"* toggle + hint, cache & migration tests |
| **SA-02** | `consult_persona` tool execution & parallel fan-out | `tools/consultPersona.js` (assembles helper's `<main_persona>` + optional read-only context, routes to pinned or shared model, enforces no-recursion & max-4 cap, logs per-model `usage_events`, appends `<tool_trail>`), SSE events |
| **SA-03** | Inline Guest Card UI (prototype → build) | Prototype single + parallel cards on desktop/phone first; build live + collapsible persisted Guest Notes in `js/chat/thread.js` & `styles/chat.css` + chat toggle |
| **SA-04** | Composer `@mention` summoning | `@` autocomplete popover in `js/chat/composer.js` to summon a persona directly on a turn without switching the active host |
| **SA-05** | Live verification & polish | Real-key multi-provider parallel test (e.g., Claude host consulting a Gemini helper + a Claude helper in parallel), Usage Breakdown verification, phone check |

---

## 5. Verification Plan

Per `CLAUDE.md` §4 and `docs/PROJECT.md` §9:
- **Server unit tests:** Roster filtering (excludes host & non-opted-in personas), no-recursion guard, max-4 cap, pinned-vs-shared model routing, read-only context flag, `usage_events` attribution, and `<tool_trail>` formatting.
- **Prompt & cache guards:** Run `routes/test-cacheprefix.js` and `providers/test-cachecontrol.js` when adding `## Consulting Other Personas` to `<capabilities>`.
- **Live check (real keys):** One real turn where a host persona consults two helper personas in parallel (ideally across two different models/providers), confirming parallel execution, collapsible Guest Cards surviving reload, honest per-model usage logging, and clean `<tool_trail>` on the follow-up turn.
