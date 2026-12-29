# Account Usage & Spend Dashboard — Design & Implementation Plan

> **Status (2026-12-28):** In progress — `U-06`…`U-09` shipped (`#333`–`#336`); `U-10` (current-gen built-in pricing coverage, catalog & Add-model rate tags, and repeatable live `/models` pricing-audit workflow) designed and queued in §5. Current status of everything: `docs/PROJECT.md`.

Arising from: the 2026-12-20 Persona Memory System & Usage design session.
**Relates to:** `docs/design/USAGE_MEASUREMENT_DESIGN.md` (`U-01`…`U-05`), `docs/design/MULTIMODAL_DESIGN.md` (`MM-05`), `docs/design/WEB_SEARCH_DESIGN.md` (`WS-01`…`WS-04`), and `docs/design/MEMORY_SYSTEM_DESIGN.md` (`MEM-01`…`MEM-06`).

> **Sequencing:** `U-06`…`U-08` land **before** `MEM-01`…`MEM-06` so every background Aux pass (`persona_card`, `memory_extract`, `memory_tidy`) is attributed and visible in the user's account-wide usage ledger from day one.

---

## 1. Problem & Goals

`U-01`…`U-05` (`docs/design/USAGE_MEASUREMENT_DESIGN.md`) gave Solier honest per-round token capture inside an active conversation. As Solier adds background Aux workflows (Memory extraction, Memory tidying, Persona calling cards) alongside `auto_title`, `aux_expressions`, `web_search`, and `generate_image`, four gaps in the v1 usage layer become blockers:

1. **Chatless background work cannot be recorded:** `usage_events` has no `user_id` column and no `kind` column. Every row reaches a user only through `conversation_id`. Today `auto_title` and `aux_expressions` both record `turn: null` on a conversation (making them indistinguishable), and chatless background jobs — such as generating a Persona's Calling card or running `Tidy memory` on a Persona or Workspace — have no `conversation_id` to attach to.
2. **Deleting old chats erases historical spend:** `usage_events.conversation_id` carries `ON DELETE CASCADE`. Cleaning up old threads deletes real billed usage rows from SQLite, causing any account-level rollup to under-report what the user actually spent.
3. **`generate_image` calls are unrecorded:** `server/src/providers/imageGen.js` and `server/src/tools/generateImage.js` currently discard the upstream JSON usage metadata returned by Google Gemini native image models (`gemini-*-image*` / Nano Banana) and OpenAI (`gpt-image-*`), as well as per-image counts for flat-rate models (`imagen-*`, `dall-e-3`).
4. **Cross-provider spend visibility (evolving `"Tokens, never money"`):** Users bring their own pay-as-you-go API keys across Anthropic, Google, and OpenAI, requiring visits to three separate provider billing consoles to check total spend. `USAGE_MEASUREMENT_DESIGN.md` §6 originally rejected dollar display because a *hardcoded, locked* price table goes stale when providers ship new models or change pricing. Making model rates **pre-filled from published provider pricing yet 100% user-editable per model** eliminates that failure mode while keeping exact per-bucket token counts as the ground truth.

---

## 2. Locked Decisions

### D1. Account-Wide Ledger Upgrade (`usage_events` v2)

Upgrade `usage_events` via a SQLite table-rebuild migration preserving all existing rows:

- **`user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE`** — backfilled from `conversations.user_id` for existing rows (dropping any pre-v2 orphan rows where `conversation_id IS NULL` or no matching conversation row exists so the `NOT NULL` constraint never trips); indexed on `(user_id, created_at)` and `(user_id, provider, model)`. Every provider call — chat or chatless — is now directly owned by the user.
- **`conversation_id TEXT REFERENCES conversations(id) ON DELETE SET NULL`** — changed from `ON DELETE CASCADE` to `ON DELETE SET NULL`. Deleting a chat removes its messages and files while preserving its historical billed token ledger. Account-level resets (`Settings → Account → Danger zone` `RESET` / `DELETE`) still wipe `usage_events` cleanly via `user_id` (`CLEAR CHATS` leaves historical usage intact).
- **`kind TEXT NOT NULL DEFAULT 'chat'`** — identifies what triggered the call:
  - `'chat'` — main conversation turns (including tool-loop rounds)
  - `'title'` — Aux auto-naming (`POST /api/conversations/:id/title`)
  - `'expression'` — Aux avatar expression picking (`POST /api/conversations/:id/expression`)
  - `'web_search_bridge'` — inner Gemini Search Bridge call (`tools/webSearchBridge.js`)
  - `'image_gen'` — Dedicated Image Model call (`tools/generateImage.js`)
  - `'persona_card'` — Aux Persona Calling card summary (`MEM-01`)
  - `'memory_extract'` — Aux post-chat memory distillation (`MEM-04`)
  - `'memory_tidy'` — Aux/model memory maintenance pass (`MEM-04`)
  - `'subagent'` — Persona-powered sub-agent consult (`SA-02`)
  - Existing historical rows with `turn IS NULL` backfill to `'background'` so prior untagged title/expression calls aren't mislabelled as `'chat'`.
- **`persona_id TEXT REFERENCES personas(id) ON DELETE SET NULL`** — nullable, populated on chat, background memory, calling-card, and sub-agent calls. Costs nothing to capture now and avoids a lossy backfill when *By Persona* analytics ship later.
- **Multimodal & image billing columns:**
  - `image_input_tokens INTEGER DEFAULT 0` — separated image-modality input tokens where priced apart from text input (e.g., OpenAI `gpt-image-*` `input_tokens_details.image_tokens`).
  - `image_output_tokens INTEGER DEFAULT 0` — separated image-modality output tokens (e.g., Gemini native image / Nano Banana `candidatesTokensDetails` `IMAGE` modality tokens, billed at `$30–$120 / 1M` vs. standard text output rates, and OpenAI `gpt-image-*` image output tokens). Also captured when chatting directly with a native `gemini-*-image*` model.
  - `images_generated INTEGER DEFAULT 0` — count of generated images (`1` per successful `generate_image` or direct native image output), used both for flat-rate models (`imagen-*`, `dall-e-3`) and activity reporting.

### D2. Pre-Filled, User-Editable Rate Cards ("Overrides, Not Copies")

- **Tokens stay the immutable ledger; dollars are computed dynamically:** `usage_events` never stores frozen dollar amounts. Spend is calculated dynamically from stored token/search/image counts × the effective rate card for `(provider, model)`. Entering or fixing a rate retroactively prices all past usage for that model immediately.
- **Built-in reference catalog (`server/src/providers/pricingCatalog.js`):** Gathered from published Anthropic, Google Gemini, and OpenAI API pricing pages, with prefix/snapshot matching (so dated snapshots like `claude-sonnet-4-6-20260514` inherit `claude-sonnet-4-6` rates automatically).
- **Rate card schema (USD, all fields nullable = N/A or unset):**
  | Field | Unit | Covers |
  |---|---|---|
  | `inputPer1M` | `$ / 1M tokens` | Fresh (uncached) text/standard input tokens |
  | `outputPer1M` | `$ / 1M tokens` | Text + thinking output tokens (`output_tokens` minus `image_output_tokens` when billed separately) |
  | `cacheReadPer1M` | `$ / 1M tokens` | Cached input tokens (`cache_read`) |
  | `cacheWritePer1M` | `$ / 1M tokens` | Cache-creation input tokens (`cache_write`, e.g., Anthropic) |
  | `imageInputPer1M` | `$ / 1M tokens` | Optional separate image-input token rate (e.g., `gpt-image-*`) |
  | `imageOutputPer1M` | `$ / 1M tokens` | Separate image-output token rate (e.g., Gemini Nano Banana `$30/1M`, `gpt-image-*` `$32–$40/1M`) |
  | `perImage` | `$ / image` | Flat per-image rate (e.g., `imagen-4` `$0.02–$0.06`, `dall-e-3` `$0.04–$0.12`, or user flat override) |
  | `searchPer1K` | `$ / 1,000 searches` | Web search tool fee (`$10/1k` Anthropic & OpenAI, `$14/1k` Gemini 3+ or `$0` if user stays inside Gemini's 5,000/month free quota) |

- **Critical provider math normalization (fresh vs. cached input):**
  Per `docs/PROJECT.md` §9, raw upstream `input_tokens` excludes `cache_read` on Anthropic while raw `promptTokenCount` / `input_tokens` includes `cache_read` on Google Gemini and OpenAI — and Solier's `extractUsage()` in `providers/anthropic.js`, `providers/gemini.js`, and `providers/openai.js` **already normalizes `usage_events.input_tokens` to uncached fresh input at ingestion time**. The pricing calculator must therefore **not** subtract `cache_read` a second time:
  - `freshTextInput = Math.max(0, input_tokens - image_input_tokens)` (when `input_tokens` includes `image_input_tokens` and a separate `imageInputPer1M` rate applies; otherwise `input_tokens` directly)
  - Any new capture path added in `U-06` (`providers/imageGen.js`) must uphold the same ingestion contract (`input_tokens` = uncached input).
- **Sparse user overrides:** User edits save to `settings.model_pricing` JSON (`{ [provider]: { [modelId]: { ...fields } } }`). Following Solier's *"Overrides, not copies"* rule:
  - Untouched models track the built-in catalog automatically.
  - Users can edit any model's rates (or enter rates for brand-new snapshots and future custom gateways `GW-*`) from **both** the Model detail view in **Models** and inline (`Set rates…` / `Edit rates…`) in **Usage**.
  - `Reset to default` deletes the override entry.
  - Unknown models with no built-in match and no user override display exact token/call counts + `"No rate set"` — never a misleading `$0.00`.

### D3. Top-Level `Usage` Section on the Main Navigation Rail

- Promote overall usage to a first-class rail destination in `.rail-nav` (`index.html`) directly beneath **Models** (`Chats · Workspaces · Personas · Models · Usage`), wired through `js/shell.js` and `js/router.js`.
- Keep the existing per-chat composer counter (`Usage: <count>`) and its per-turn modal (`js/views/usage-panel.js`) intact for live turn-by-turn inspection inside a conversation (adding subtle `~$X.XX` figures per model row when rates are available).

### D4. Dual Time Controls (Relative Windows + Calendar Period Picker)

Support both rolling checks and exact billing-cycle reconciliation (evaluated in the user's local timezone):
- **Relative quick-picks:** `Last 24 hours` · `Last 7 days` · `Last 30 days` · `All time`.
- **Fixed calendar periods:** `Day` · `Week` · `Month` mode with `‹` / `›` stepping and direct calendar date/month picking (defaulting `Month` to the current calendar month so totals line up directly against monthly provider API bills).

### D5. Breakdown Surfaces & Locked Hybrid v3 Layout

Prototyped in `docs/design/prototypes/usage-dashboard-u08.html` (comparing Study Folio, Billing Ledger, Split Workbench, and iterative Hybrid v2/v3 refinements) and locked on **Hybrid v3 (Harmonized Compact Workbench)**:

1. **Roomy `920px` workbench canvas (`#usageView`):** Uses a comfortable two-column-capable max-width while adapting cleanly down to `~720px` split-screen panes and `390px` mobile screens with zero horizontal scrolling.
2. **Dual time & share-basis bar:** Pairs **Rolling** (`24h` · `7d` · `30d` · `All`) and **Calendar** (`Day` · `Week` · `Month` with `‹ / ›` period stepping and native date/month picker) on the left with a **`% spend` / `% tokens`** percentage-basis toggle on the right.
3. **Top provider filter cards:** 4-card hero strip (`All providers` + `Anthropic`, `Google`, `OpenAI`) showing estimated spend, share `%` pill, key-configured dot, and proportional meter bar. Clicking a provider filters the daily graph, activity card, and bottom ledger instantaneously; raw token/call counts surface on hover/focus to keep narrow windows uncluttered.
4. **Harmonized middle split (`Daily pulse` | `By activity`):**
   - **`Daily pulse` (left):** Crisp `1px`-corner stacked activity bars across the window with hover/focus telemetry tooltips and a fixed single-line status footer (`Date · ~$X.XX | Chats % · Tools % · Aux % · Inspect`) so hovering across days never shifts card height. Clicking any bar or `Inspect` opens that day's full breakdown modal.
   - **`By activity` (right):** Equal-height `repeat(3, 1fr)` rows for **Chats** (`chat`, `subagent`), **Tools & media** (`image_gen`, `web_search_bridge`, plus native `web_search` tool fees shifted out of chat turns), and **Background tasks** (`title`, `expression`, `persona_card`, `memory_extract`, `memory_tidy`, `background`). Clicking an activity row opens its sub-kind breakdown modal.
5. **Compact single-line bottom ledger (`Models` | `Daily log` underline tabs):**
   - Uses `table-layout: fixed` with 4 single-line (`42px`) columns so rows never wrap into multi-line towers in split-view windows, collapsing via `@container (width < 520px)` into compact 2-line rows on phones:
     - **`Models` tab:** `Model` · `Rates (in / out)` (displaying actual effective rates up front, e.g., `$3 / $15 /M`, `●` custom override indicator, or dashed `Set rates…`) · `Share` (proportional bar + `%`) · `Spend`. Hovering peeks at calls/tokens; clicking opens a unified **Window token & cost breakdown + Pricing rates** modal.
     - **`Daily log` tab:** `Date` · `Models used` (provider icons + lead model + `+N` badge) · `Activity split` (3-color proportional bar + chat `%`) · `Spend`. Clicking opens that day's per-model & activity modal.

**Deferred to horizon:** *By Persona* and *By Workspace / Project* tabs in the bottom ledger (data is already captured via `persona_id` and `conversation_id` from `U-06`).

---

## 3. Implementation Slices

| Slice | Scope | Key Notes |
|---|---|---|
| **U-06** | Account-wide `usage_events` v2 ledger & capture gaps | Numbered migration rebuilding `usage_events` (`user_id`, `kind`, `persona_id`, `ON DELETE SET NULL`, `image_input_tokens`, `image_output_tokens`, `images_generated`); capture upstream image usage/counts in `providers/imageGen.js`, `tools/generateImage.js`, and direct native Gemini image replies; tag `title`, `expression`, and `webSearchBridge` with explicit `kind`; account-wide rollup & daily-bucket DAL queries + `GET /api/usage` route; Danger Zone `RESET` cleanup check |
| **U-07** | Pre-filled pricing catalog, math engine & Model rate editor | Gather & verify published Anthropic, Google Gemini/Nano Banana/Imagen, and OpenAI rates via subagent into `pricingCatalog.js`; provider-aware fresh-vs-cached input cost calculator + unit tests; `settings.model_pricing` migration/validation; editable **Pricing rates** card on the Model detail view in `js/views/models.js` with `Reset to default` |
| **U-08** | `Usage` rail view (prototype → build) | Build 2–3 throwaway UI prototypes for user selection; wire `Usage` in `.rail-nav` (`index.html`, `js/router.js`, `js/shell.js`) and `js/views/usage-dashboard.js` with Relative + Calendar time controls, Provider summary cards, Daily drill-down, By Model & By Activity breakdowns, inline `Set rates…` modal/popover, and 10-locale `locales/*.json` strings |
| **U-09** | Per-chat usage panel polish & live verification | Show optional estimated spend beside model rows in `js/views/usage-panel.js` when rates exist; verify end-to-end across chat, Aux title/expression, Web Search, and Image Generation |
| **U-10** | Current-gen pricing catalog sweep, Models rate tags & dev pricing-audit workflow | Populate built-in rates for all current-gen models returned by live provider `/models` endpoints; render subtle rate tags on **Models** catalog cards and **+ Add model** browser rows; add a repeatable dev/CLI audit workflow to diff live `/models` lists against `pricingCatalog.js` |

---

## 4. Verification Plan

Per `CLAUDE.md` §4 and `docs/PROJECT.md` §9:
- **Migration & DAL tests:** Verify existing `usage_events` rows survive migration with `user_id` backfilled, `turn IS NULL` tagged `'background'`, and deleting a conversation sets `conversation_id = NULL` while keeping the row in `GET /api/usage`.
- **Pricing math unit tests:** Explicitly test end-to-end `extractUsage()` → pricing calculation across Anthropic, Gemini, and OpenAI fixtures (proving `cache_read` is neither double-charged nor double-subtracted), Nano Banana / `gpt-image-*` separate `imageOutputPer1M` math, flat `perImage` math, `searchPer1K` math, snapshot prefix matching, user overrides, and `"No rate set"` null propagation.
- **UI & i18n checks:** Run `tests/i18n.test.js` across all 10 locales, browser smoke harness (`tests/frontend-smoke.js`), and desktop + 390px phone verification on `http://localhost:3457` (confirming content wraps cleanly with zero horizontal scroll and modals avoid `transition: all`).

---

## 5. Follow-Up Slice `U-10` — Current-Gen Pricing Coverage, Catalog Rate Tags & Live Audit Workflow

Recorded 2026-12-28 after reviewing live account model catalogs:

### 5.1 Problem

1. **Missing built-in rules for current-generation provider models:**
   `server/src/providers/pricingCatalog.js` and `js/util/model-pricing.js` currently top out at `claude-opus-4-7` / `claude-sonnet-4-6` / `claude-haiku-4-5`, `gemini-3.1-*` / `gemini-3-*`, and `gpt-5.4`. Newer families already supported in `js/util/model-rules.js` and returned by live provider `/models` endpoints — including **Claude 4.8 / 5 / 5.5 / Fable** (`claude-haiku-5-5`, `claude-sonnet-5*`, `claude-opus-5*`, `claude-fable-*`), **Gemini 3.5 / 3.6 / 3.8 / 4 Argon / Nano Banana 3** (`gemini-3.5-*`, `gemini-3.6-*`, `gemini-3.8-*`, `gemini-4-*`, `nano-banana-3`), and **OpenAI GPT-6+** (`gpt-6`, `gpt-6.2-sol`, `gpt-6-luna`) — match no prefix rule and fall back to `"No rates set"` on both already-added models and newly fetched ones.
2. **Rates are hidden while browsing or managing models:**
   Even when a model has a built-in or custom rate card, `renderModelsCatalog()` (`js/views/models.js`) and the **+ Add model** `Browse` list (`renderAvailableModelsGrid()`) display no pricing indicator — forcing users to add a model, open `⋯ → Edit settings`, and scroll to the bottom `Pricing rates` card (or spend tokens first and open `Usage`) to see what a model costs.
3. **No repeatable maintenance check as providers ship new models:**
   Because users add models via live `GET /api/models/:provider` discovery, new provider releases will periodically outrun static prefix tables unless there is a simple, repeatable audit flow to spot unpriced selectable models.

### 5.2 Locked Decisions for `U-10`

- **D6. Subtle at-a-glance rate tags on Models cards & Add-model rows:**
  - Show a quiet, compact rate pill on **Models** catalog cards and on rows in the **+ Add model** `Browse` list (e.g., `$1 / $5 /M` for text/chat models, `$0.04 / img` for flat-rate image models, custom-override marker when edited, or a muted `No rates set` indicator when unknown).
  - Because Solier computes spend dynamically via *"Overrides, not copies"* (`resolveEffectiveRateCard`), updating `pricingCatalog.js` + `js/util/model-pricing.js` will automatically populate rates across all models already saved on existing accounts with zero migration or re-adding required.
- **D7. Full coverage of live-fetchable provider models + repeatable dev audit workflow:**
  - Every selectable model currently returned by Anthropic, Google Gemini/Imagen, and OpenAI's live model-list endpoints should carry a verified built-in rate rule (keeping `test-pricing.js` 100% client/server parity checks intact).
  - Provide a **dev-only / CLI audit workflow** (runnable locally against stored DB keys or manually supplied provider API keys without persisting secrets to disk/logs) that calls each implemented provider's `listModels()` adapter, checks every returned model ID against `getBuiltinRateCard()` (and capability/generation rules), and outputs a crisp diff report of any newly released or unpriced model IDs so catalog updates stay effortless.
