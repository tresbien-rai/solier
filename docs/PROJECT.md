# Solier — Project Master Document

**This is the one document to read before starting work.** It says what Solier
is, how it is put together, what state every feature is in, what is owed, and
what bit us before. Everything in `docs/design/` is a *decision record* for one
feature — read it when you touch that feature, not before.

How we work (branches, verification, merging, wrap-up) lives in
[`CLAUDE.md`](../CLAUDE.md). This document is *what*; that one is *how*.

> **Keeping this current is part of every session's wrap-up.** If a feature
> ships, a debt is paid, or a new trap is found, it is recorded here before the
> session ends. A stale line here is worse than a missing one.
>
> **Last updated:** 2026-09-25: created from memory + design docs (DOC-01), docs reorganised (DOC-02),
> `/start` + `/wrap` + auto-fetch added (DOC-03). 2026-10-14: deleted project Drive folders
> self-heal (#208); working rules moved from memory to `CLAUDE.md`; new-machine setup and test-account notes (§9).
> 2026-10-15: test-account Google sign-in working locally; #208 confirmed against real Drive;
> repo private, Railway deploy confirmed; failed API-key saves no longer show as saved;
> Claude 4.7+ requests fixed (#212); five owed live checks passed, two findings recorded (§8);
> tool trail designed (`TOOL_TRAIL_DESIGN.md`).
> 2026-11-07: persona traits designed (`PERSONA_TRAITS_DESIGN.md`, #220) and made the next target;
> harness idea noted under §7 *Later*.
> 2026-11-09: persona traits shipped (PT-01…05, #222–#226): Background rename, the
> 153-trait library, the picker design, storage + assembly, and the editor picker; one
> live check owed (§8); cloud-session gotchas added (§9).
> 2026-11-10: renamed app from Tessera to **Solier** (BR-02), fixed hardcoded brand
> strings in `prompts/tessera.js` and `utils/personaBundle.js`, and recorded the
> Editorial Serif wordmark note in `docs/UI_POLISH.md`.
> 2026-11-12: shipped UI polish slices UIP-01 (#230), UIP-02 (#231), UIP-03 (#233,
> enriched navigation rail with Recent chats, drag-resize 200–360px, and locked
> custom icons), and UIP-04 (#234, contextual chat-only top bar, composer Usage
> counter, clean section headers, and unified Desktop/Phone alignment).
> 2026-11-13: shipped UIP-05 (#235, Persona Editor 3-tab layout, separate desktop live
> card / Phone Strip A preview, and inline Fixed-model picker) and UIP-06 (#237,
> Workspace/Project auto-save, Persona card Chat/Edit actions, onboarding Go to Models
> button, button primitives & dead CSS cleanup, var(--border-color) & transition:all fixes,
> and keyboard accessibility).
> 2026-11-16: shipped UIP-07 (#238, curated 4 Light / 4 Dark themes with Parchment default,
> subtle tactile shadows, and custom OKLCH palette shelved) and UIP-08 (#239, Chats page holds
> every chat across Workspaces, Projects, and Unfiled with inline Persona identity, live
> search/persona filters, stepped top-4/+10/`Show less` expansion, `In: <Home>` strip picker,
> and per-group `+ New` actions). Completed UI polish pass (UIP-01…08) wrapped and §7–§9 updated.
> 2026-11-24: shipped prompt & expression polish (#243): separated Persona vs Workspace/tools
> framing, reordered `<session_state>` ahead of `<active_files>`/`<scratchpad>`, summarised
> initial scratchpad creation diffs, hardened inline expression streaming across tool rounds
> with hyphenated/last-tag-wins support and friendly scratchpad/move tool chips, and added
> opt-in aux-model expression picking (migration 017, Settings → Advanced toggle,
> `POST /api/conversations/:id/expression`).
> 2026-11-26: shipped Settings redesign & font-switching stability (UIP-09, #245) and the
> Defaults v2 series (DF-01…04, #246–#249): starter persona **Soli** (`Companion`) with true
> unset model default (`provider: null, model: null`) and auto-activating first model; lean
> XML-delimited v2 prompt & context architecture (`<operating_environment>`, `<main_persona>`,
> protected `<capabilities>`, Message-layer `<user_profile>`, voice-neutral `Reference context
> noted.`, `<current_context>` prepended ahead of the latest user message and omitted on bare
> chats); expanded Workbench-style Prompt Preset Editor UI with System/Message layers, cache
> boundary divider, pre-filled auto-sizing textareas, read-only `<capabilities>` inspection,
> `Before`/`After` toggle, `+ Add block` / `Remove block` custom blocks in both layers,
> cross-layer `Persona prompt`, fixed file-drop overlay conflict during drag-and-drop, and
> simplified Automation settings copy (`Auto-name chats`, `Avatar expression system`).
> 2026-12-01: shipped persona trait library v2 & character-sheet list assembly (#251, all 171
> traits rewritten in clipped third-person neutral `"the user"`, 20 new traits added, Voice
> seeds removed, `uses_nicknames` in Behaviour, `- Label: Text` assembly & editor preview),
> optional Persona Profile section (#252, migration 018 `personas.profile`, collapsible editor
> disclosure for Full name/Age/Gender/Identity/Language & culture/Appearance/Custom notes,
> `## Profile` ahead of Personality, `.tessera` bundle support), cause-specific Google Drive
> error wording & 404-tolerant file delete/trash (#253), and dropped unused
> `conversation_files.last_touched_turn` column (#254, migration 019).
> 2026-12-05: designed Web Search (`docs/design/WEB_SEARCH_DESIGN.md`, `WS-01`…`WS-06`:
> Stage 1 provider-native Anthropic + Gemini with automatic Search Bridge alongside custom
> tools, Stage 2 optional external search key + `fetch_url`), designed Multimodal
> Capabilities (`docs/design/MULTIMODAL_DESIGN.md`, `MM-01`…`MM-06`: capability metadata,
> native PDFs, Gemini video/YouTube input, tool-backed image generation with vision QC &
> Drive storage, audio/TTS, and horizon outputs), and logged `UIP-10` (live activity chips
> & tool-run progress polish) in `docs/UI_POLISH.md`.
> 2026-12-06: designed Persona-Powered Sub-Agents (`docs/design/SUBAGENTS_DESIGN.md`,
> `SA-01`…`SA-05`: opt-in helper roster, single-turn read-only parallel consults with
> pinned-model routing, inline collapsible Guest Cards, and composer `@mention` summoning).
> 2026-12-07: Google Auth Platform publish prep — bumped session JWT/cookie to 30 days with
> 24h sliding refresh on active cookie sessions, added public `/privacy` and `/terms` pages
> (`SUPPORT_EMAIL` env var, Google Limited Use & `drive.file` disclosures, linked from login
> and Settings → Account), and added the Sienna **Colophon Book** SVG/PNG favicons & 120/512px
> logos alongside saved `colophon-sun.svg`, `sunlit-monogram.svg`, and `PALETTES.md` in `assets/brand/`.
> 2026-12-07 (evening): shipped full-parity **OpenAI provider** (`OA-01`…`OA-04`, `#261–#265`)
> on the Responses API (`/v1/responses`, `store: false`, stateless `reasoning.encrypted_content`
> tool-loop replay, `openaiUsageWatcher`, image + PDF attachments, filtered `/v1/models` with
> human-readable display names `#267`, and live Models tab with Responses API controls + GPT-6+
> effort tiers). Live-verified on `gpt-6.2-sol` (streaming 2-round tool loop, `list_files` +
> `<session_state>`, round-1 cache hit of 1,040 tokens). Fixed upstream 401 → `PROVIDER_ERROR`
> (no session logout on bad provider keys) and hidden floating-avatar ghost grab-box (`#267`).
> Shipped **`UIP-11`** (`#268`: Setting Cards Model detail view + Anthropic `effort`/`speed`/`service_tier`
> & Gemini `mediaResolution`/`seed`/`presencePenalty`/`frequencyPenalty`), **`UIP-12`** (`#269`:
> Family-Grouped 2-Tab Add model modal with auto-fetch, live search, and snapshot filtering),
> designed **OpenAI-Compatible Gateways** (`#270`, `docs/design/OPENAI_COMPAT_GATEWAY_DESIGN.md`, `GW-01`…`GW-04`),
> and shipped **`UIP-13`** (Profile Prompt Section Cards polish + collapsible `Basic details`
> backed by migration `020_user_profile_details` + `Preview as sent` + retired per-chat composer
> preset pill).
> 2026-12-08: shipped Models UI polish (`#272`: Add model toolbar alignment, Model detail
> `Reset defaults` / `Use this model` pill consistency, and accessible `popover="hint"` +
> `interestfor` toggletips on `Main`/`Aux` role chips), Profile `Basic details` follow-up
> (`#273`: optional `Full name`, split `Location` + IANA `Time zone` dropdown with `Use device`
> and server-side IANA validation, and privacy-first copy), designed **Time & Location
> Awareness** (`docs/design/TIME_LOCATION_AWARENESS_DESIGN.md`, `TL-01`…`TL-04`) alongside
> expanded **Multilingual UI (i18n)** horizon notes (`#274`), shipped **`UIP-10`** (`#275`:
> A+C Hybrid Quiet Disclosure Thread live tool-run progress + `tool-start` SSE streaming),
> and shipped **Web Search Stage 1** (`WS-01`…`WS-04`, `#276–#280`: migration `021_web_search`,
> Anthropic native `web_search`, OpenAI Responses API native `web_search`, Gemini native
> `google_search` + automatic Search Bridge alongside custom tools, Persona + Composer C1
> sibling pill toggles, Variant S2 collapsible `Sources` strip + sandboxed Gemini
> `searchEntryPoint`, `<tool_trail>` web search entries, and Usage Breakdown search counts).
> 2026-12-09: shipped **Time & Location Awareness** (`TL-01`…`TL-03`, `#281–#284`):
> Stage 1 Time Awareness (migration `022_message_timezone`, opt-in Persona Editor toggle,
> automatic `clientTimeZone` + per-message `messages.timezone`, `## Time Awareness`,
> frozen `<current_time>` with bare-chat support & Profile privacy boundary, immutable
> `[Day YYYY-MM-DD HH:MM TZ]` user-turn timestamps, assistant echo strip guard, and subtle
> message-header timestamps) and Stage 2 Opt-in Location Awareness (offline nearest-city
> lookup via `city-timezones` + `POST /api/location/resolve`, Persona Editor toggle,
> contextual chat top-bar `📍` popover with device GPS TTL cache, manual city override,
> and session pause, `## Location Awareness`, and transient `<current_location>`; future
> `TL-03b` external geocoding & Google Maps / Gemini Maps grounding noted on the horizon).
> 2026-12-10: shipped **Multimodal Capabilities (`MM-01`…`MM-05`, `#286`–`#291`)**:
> `MM-01` (`#287`, client/server model capability metadata + pure image model discovery for `imagen-*`/`gpt-image-*`/`dall-e-*` + chat/aux guards + composer attachment guards),
> `MM-02` (`#288`, cross-device Google Drive chat media upload & server-side Drive byte resolution + safe `?inline=1` serving + click-to-zoom lightbox + IndexedDB fallback),
> `MM-03` (`#289`, native visual PDFs across Anthropic/Gemini/OpenAI with bounded cache + `pdf-parse` fallback, subsuming `CF-02b`, plus inline PDF/image/video/audio File Panel preview),
> `MM-04` (`#290`, Gemini native YouTube URL chip & Gemini Files API staging for >4 MB Drive video/audio clips), and
> `MM-05` (`#291`, migration `023_image_generation`, Dedicated Image Model role, cross-provider `imageGen` dispatcher for Imagen/Gemini Image/GPT Image, `generate_image` tool with optional `reference_image` Drive editing, 2/turn spend guardrail, Drive save, and native vision-QC tool results across Anthropic/Gemini/OpenAI, plus direct Gemini multimodal image persistence to Drive). Live localhost checks owed (§8); `MM-06` Audio/TTS parked for dedicated design.
> 2026-12-10 (late evening): shipped post-Multimodal polish and QoL passes (`#292`–`#297`): streaming `finishedIn` TDZ hotfix (`#293`), `MM-Pass1` (`#294` + `#295` hotfix: catalog capability pills, New Chat usage reset + 0-state breakdown, composer-width attachment tray & auto-attached YouTube link chips, snug chat image framing, upload progress pill, click/wheel lightbox zoom & pan, migration `024_active_media_turns`, `<session_state>` media listing + visual `read_file`), `QoL-Pass2` (`#296`: migration `025_pinned_conversations`, sidebar Recent Chats `⋯`/right-click pin/rename/delete menu, Pinned rail section, quiet top-right save/sync indicator), and `QoL-Pass3` (`#297`: migration `026_starter_persona_flag`, Soli Option 2 always-present starter + `Reset to defaults`, seamless in-place Google Drive `Tessera` → `Solier` folder rename, Settings → Account Danger Zone). Live localhost checks updated in §8.
> 2026-12-11: built **`CF-03`** (user-created text files in chat & Save scratchpad as file): `+ New file` button in the Files panel browser header, themed filename modal with right-edge `.txt` default badge + live preview/validation + collapsible supported-types list, draft-first editing (uploads to Drive only on Save with `overwrite: false` duplicate guard), unsaved-draft navigation/close warnings, and a non-destructive `Save scratchpad as file` header button; pinned Workspace/Project text-file creation in §8.
> 2026-12-11 (evening): designed **Multilingual UI (i18n) & Pre-i18n Copy Audit** (`docs/design/I18N_DESIGN.md`, `I18N-01`…`I18N-05`): view-by-view English label/tooltip/copy audit first (`I18N-01`), then zero-build `js/i18n.js` + synced/cached locale preference (`migration 028`) + `Intl` formatting + CJK typography (`I18N-02`), English string extraction (`I18N-03`), Wave 1 `ko`/`ja` (`I18N-04`), and Wave 2 7 additional LTR locales (`zh-Hans`, `zh-Hant`, `es`, `fr`, `de`, `pt-BR`, `it` in `I18N-05`); RTL deferred.
> 2026-12-13: shipped **`I18N-01`** (7-batch pre-i18n English copy, label, and tooltip audit across `index.html`, `styles/chat.css`, and frontend modules: standardized US English, sentence case, natural contractions, straight punctuation & spaced byte units, fixed status-bar/preset/danger-zone copy, and moved CSS `AI generated` badge text to `data-badge`); recorded standing **UI Copy Conventions** in `CLAUDE.md`.
> 2026-12-13: shipped **`I18N-02`** (core `js/i18n.js` engine with `t`/`tp`/`Intl` formatters, `locales/en.json` starter keys, `migration 028_ui_language.js` + `PUT /api/settings` validation + `localStorage` fast-boot cache, Language pickers on Login & Settings → Appearance, OS CJK font fallbacks + lazy Google Fonts CJK loader `#solierCjkFont`, localized `formatTimeAgo`/`formatMessageTimeDisplay`/`formatNumber`, and `tests/i18n.test.js`).
> 2026-12-13: shipped **`I18N-03a`** (English string extraction into `locales/en.json` — 609 keys — across `index.html` via `[data-i18n*]`, global chrome `shell`/`router`/`rail-recent`/`status-bar`/`location-store`/`ui-prefs`/`main`, `js/components/*`, `js/chat/*`, `js/file-panel/index.js`, and `js/util/*`, adding pure-DOM `renderInlineTemplate()`, `tp()` inline fallbacks, safe inline-tag attributes, `model-rules.js` dependency-free `reasonKey` plumbing, and static key-integrity validation in `tests/i18n.test.js`).
> 2026-12-13: shipped **`I18N-03b`** (English string extraction into `locales/en.json` — 1,281 total keys — across `js/views/chats.js`, `js/views/workspaces.js`, `js/views/usage-panel.js`, `js/model-layer.js`, `js/views/models.js`, `js/views/profile.js`, `js/views/settings.js` + live `refreshSettingsLocale()`, and `js/main.js` `syncAutoTitleSource`/`syncAuxExpressionsSource`, plus server `AppError.withI18n()` / validation `i18nKey` mappings across `server/src/**`, client `resolveErrorMessage()` translation in `js/components/errors.js`, and expanded static/unit tests in `tests/i18n.test.js` and `server/src/utils/test-driveerror.js`).
> 2026-12-13: shipped **`WS-06a`** / **`WS-06b`** (`#304`–`#306`: `fetch_url` companion tool + SSRF guards + auto-attached editable web link chips).
> 2026-12-14: shipped **`I18N-03c`**, **`I18N-04`**, **`I18N-05`**, and multilingual polish (`#317`–`#321`: remaining dynamic UI string sweeps, Wave 1 `ko`/`ja` + Wave 2 `zh-Hans`/`zh-Hant`/`es`/`fr`/`de`/`pt-BR`/`it` locale catalogs, localized speaker labels/titles/aux params, and user-localized Soli names).
> 2026-12-14: shipped **`UIP-14`** (migration `030_avatar_modes_and_user_avatar`: four mutually exclusive avatar modes `Stage` [default `M`/`128px` clean name-only + scroll-sync expression + `@container` fallback] / `Inline` [non-sticky Option A default `L`/`64px` + phone tuck] / `Floating` [desktop right-edge bounds fix] / `Off`, custom User Profile Picture upload/removal replacing the rail `Profile` icon [`UIP-03` D11], and `messages.meta.expression` persistence + conversation-reopen expression restore).
> 2026-12-15: built **`UIP-15`** (Persona & User Profile editor unification: 1000ms autosave debounce + flicker-free avatar caching, 10-language inside-input switcher [`js/components/locale-switcher.js`] with automatic `_base -> en -> firstFilled` canonical derivation + localized `Full name` aliases [migration `031_localized_full_names`], 1:1 Persona `Profile` card & aligned `Basic details` [adding Persona `Role / Occupation`, pairing User `Gender / Sex` + `Identity` + `Language & culture`, and dropping unused `Custom notes`/`Quick notes`], elevated `--bg-secondary` Persona `.prompt-card` sections, Tab 2 renamed `Expressions`, WYSIWYG Stage & light-dismiss `<dialog>` Persona Card, and shared centered sticky bottom dock with `Preview as sent` + `Prompt size breakdown`).
> 2026-12-20: shipped **`DF-05`** (`#325`: renamed UI-driven reserved `generating` expression slot to `working` via migration `032_working_expression`, refreshed new-persona `CONFIG.defaultExpressions` to an 8-emotion starter palette + `working`, and included `working` art in persona bundle export/import), **`DF-06`** (`#326`: bundled Soli's 16 `.webp` portraits under `assets/personas/soli/` with zero-copy `builtin:soli/*` serving, per-slot user overrides & reset, completed Soli's `Soline Lumière` character-sheet defaults + `timeAwarenessEnabled: true`, and backfilled existing starter Soli rows via migration `033_soli_avatar_and_defaults`), **`DF-07`** (`#327`: `<operating_environment>` capability-harness preamble, `## Inactive in This Session` disclosure inside `<capabilities>`, and Persona Editor **Enable scratchpad by default** switch across 10 locales), **`BR-03`** (`#328`: harmonised persona & preset exports/imports to `carte.<Name>.solier` and `folio.<Name>.solier` on `"format": "solier.bundle"`), **`UIP-16`** (`#329`: 2-tab **Add expressions** modal with a 65-item searchable emotion & pose vocabulary library in `js/expression-library.js` + `Custom` tab across 10 locales, raising `MAX_EXPRESSIONS` to 48), and **`OI-04`** (`#330`: server-side `sharp` `libwebp` `2048px` WebP optimization with `20 MB` upload cap, animated GIF/WebP & passthrough WebP preservation, and `utils/avatarStore.js` Hybrid Google Drive `Solier/Avatars/<Persona> (<shortId>)/` storage + `250 MB` LRU local disk cache with pure-local fallback for dev-login & future desktop PC mode).
> 2026-12-20 (late evening): designed **Account Usage & Spend Dashboard** (`docs/design/USAGE_DASHBOARD_DESIGN.md`, `U-06`…`U-09`: account-wide `usage_events` v2 ledger with `user_id`/`kind`/`persona_id`/`ON DELETE SET NULL` + image-modality token capture, pre-filled user-editable model rate cards, and top-level `Usage` rail view with Relative + Calendar periods, Provider summary cards, Daily drill-down, and Model/Activity breakdowns) and **Persona Memory System, Chat Reference & Study Browsing** (`docs/design/MEMORY_SYSTEM_DESIGN.md`, `MEM-01`…`MEM-06`, superseding `UP-05/06`: hybrid tiered topic-indexed Memory Library with subjective author tags & batch `read_memories`, Persona Calling Cards, 3-mode writer + `Tidy memory`, SQLite FTS5 Chat Reference with locked host persona & `Private` chats, and `browse_solier` + `Locked` container permission prompts).
> 2026-12-21: shipped **Account Usage & Spend Dashboard** (`U-06`…`U-09`, `#333`–`#336`): `U-06` (`#333`: migration `034_usage_ledger_v2` adding `user_id`, `persona_id`, `kind`, `ON DELETE SET NULL`, and `image_input_tokens`/`image_output_tokens`/`images_generated`, multimodal/Aux capture across `imageGen`, `generateImage`, `webSearchBridge`, `title`, and `expression`, plus `GET /api/usage`), `U-07` (`#334`: migration `035_model_pricing`, published Anthropic/Google/OpenAI rate catalog `pricingCatalog.js` + 100%-parity `js/util/model-pricing.js` cost engine, and editable **Pricing rates** card in Models), `U-08` (`#335`: Hybrid v3 Harmonized Compact Workbench top-level **Usage** rail view with Rolling + Calendar local-TZ windows, `% spend` / `% tokens` share toggle, provider hero filter cards, `Daily pulse` stacked chart + `By activity` split, compact single-line `Models` & `Daily log` ledgers, drill-down & rate-edit modals across 10 locales, and quote-hardened `escapeHtml()`), and `U-09` (`#336`: per-chat `Token usage` modal spend estimates `~$X.XX`, generated-image counts, friendly Aux background labels, and quick `Open Usage →` jump).
> 2026-12-25: shipped **`MEM-01`** (`#337`, migration `036_mem01_locks_and_calling_card`): locked conversation host personas (`PUT /api/conversations/:id` immutable `persona_id`, in-chat Persona popover `"Start new chat with"` + `"Current host"`, and `deletePersona` preserving shared Workspace/Project threads while deleting unfiled personal chats), `Private` conversation toggles & indicators (`conversations.is_private` on top bar, Chats `"Next chat starts with"` strip, and `⋯`/right-click menus), `Locked` Workspaces & Projects (`workspaces.is_locked` & `projects.is_locked` with inherited parent-lock disclosure and badges across lists/breadcrumbs), and Persona **Calling cards** (`personas.calling_card` below `Basic details` — excluded from `<main_persona>`, zero-cost auto-derived fallback, shade-locked Aux **Generate** via `POST /api/personas/:id/calling-card` logging `kind: 'persona_card'`, and `.solier` bundle round-trip across 10 locales).
> 2026-12-26: shipped **`MEM-02`** (`#338`, migration `037_memory_library`): 3-tier `memory_topics` (`general`, `shared`, `personal`, plus v2 `subject_persona_id` hook & subjective author columns) + append-only `memory_revisions` snapshot/unified-diff log + trigger-synced multilingual SQLite FTS5 (`memory_topics_fts` `unicode61` + `memory_topics_trigram` `trigram` + 1–2 char CJK parameterized `LIKE` fallback), `memoryDal.js` & `/api/memories` CRUD/history/restore/undo routes, Persona Editor 4th **`Memories`** tab, and Workspace/Project **`Overview` | `Notes`** tabs using the Compact Ledger + native `<dialog>` inspector (with fixed-vocabulary `Scope` pills preventing long-name column overflow, sanitized Markdown reader, IME-safe search, and word-level diff restore across 10 locales).
> 2026-12-26 (evening): shipped **`MEM-03`** (`#339`, migration `038_memory_index_and_toggle`: cache-safe frozen `<memory_index>` snapshot per conversation, batch `read_memories` [16 KB cap], `search_memories`, and `save_memory` tools, Persona/Composer Memory toggles, and inline chat diff/undo memory chips), **`MEM-04`** (`#340`, migration `039_mem04_writer_and_tidy`: 3-mode writer `hybrid` / `main_only` / `readonly` globally + per-persona, post-chat Aux extraction `kind: 'memory_extract'` with character-sheet context, watermark idempotency & step-back, and `Private`/`Locked` anti-bleed guards, manual + optional auto **Tidy memory** `kind: 'memory_tidy'`, and quiet background-update banner with 1-click Undo across 10 locales), **`MEM-05`** (`#341`, migration `040_mem05_chat_reference`: trigger-synced multilingual `messages_fts` + `messages_trigram` SQLite FTS5 index, `recent_chats` / `search_chats` / `read_chat` enforcing unfiled Persona isolation, shared Workspace/Project host attribution, and `Private`/`Locked` boundaries, plus Persona/Composer **Chat reference** toggles across 10 locales), and **`MEM-06`** (`#342`, migration `041_mem06_study_browsing`: `browse_solier` virtual study shelves `/`, `/workspaces`, `/projects`, `/unfiled`, and `/personas` Calling Card directory, Persona/Composer **Study** toggles, `POST /api/conversations/:id/container-grant` + cache-safe in-chat `Locked` container permission card offering `Allow once` / `Allow for this chat` / `Keep locked` / `Revoke` across all cognitive tools, and `everGranted` Aux anti-bleed guard across 10 locales — completing `MEM-01`…`MEM-06`).
> 2026-12-28: shipped locked Fixed-model pins, open-chat host binding, and soft-delete **Retired** personas (`#343`, migration `042_retired_personas`); recorded post-launch refinement & roadmap slices across four tracks: **`U-10`** (current-gen pricing catalog sweep, **Models** / **+ Add model** rate tags, and repeatable live `/models` pricing-audit workflow in `USAGE_DASHBOARD_DESIGN.md`), **`EX-01`** (historical `[expression: <name>]` replay + Aux recent-expression history, prompt variety, and conditional sampling in `EXPRESSION_VARIETY_DESIGN.md`), **`CTX-01`…`03`** (live composer **Current Context** window gauge, prototype-first per-chat Context & Usage breakdown, and long-chat **Context Compaction & Target Retrieval** in `CONTEXT_AND_COMPACTION_DESIGN.md`), and **`MEM-07`…`08`** (post-launch Aux cadence ~30m idle findings, Shared Notes ↔ Persona Memories discoverability, and memory-vs-Scratchpad/Chat-Reference philosophy in `MEMORY_SYSTEM_DESIGN.md`).
> 2026-12-28 (later): shipped **`EX-01`** (Avatar Expression Variety & History Continuity: Main-model cache-safe historical `[expression: <name>]` replay in `buildChatRequest()` gated off when Aux Expressions is active + `EXPRESSION_SECTION` variety nudge, and Aux `/expression` recent-expression sequence + variety rules + conditional `temperature: 0.35` via `buildAuxModelParams`).

---

## Contents

1. [What Solier is](#1-what-solier-is)
2. [Where knowledge lives](#2-where-knowledge-lives)
3. [Architecture at a glance](#3-architecture-at-a-glance)
4. [Design principles](#4-design-principles)
5. [How a prompt is assembled](#5-how-a-prompt-is-assembled)
6. [Feature index](#6-feature-index)
7. [Current focus and next targets](#7-current-focus-and-next-targets)
8. [Owed, deferred and open](#8-owed-deferred-and-open)
9. [Gotchas](#9-gotchas)
10. [Slice ID registry](#10-slice-id-registry)

---

## 1. What Solier is

A personal, server-backed AI chat app. Users sign in with Google (which also
connects their Google Drive), store their own provider API keys server-side
(encrypted), and chat through customisable **personas** — each with a
segmented prompt, an avatar and a set of expressions the model can declare.

Beyond chat it is a **collaboration surface**: conversations can live inside a
workspace or project with knowledge files; the model can create, read, edit and
move files; a per-conversation **scratchpad** holds work-in-progress that both
sides edit; every file keeps a revision history.

- **Providers built:** Anthropic, Google Gemini, OpenAI (Responses API).
- **Deployed on:** Railway (Hobby), one Express service serving API + frontend.
  See [`docs/DEPLOY_RAILWAY.md`](DEPLOY_RAILWAY.md).
- **Where it lives (all named Solier since 2026-11-18):** GitHub
  `tresbien-rai/solier`; Railway project *Solier*, service *Solier*, in the
  *Web Projects* workspace; live at **https://solier.app** (domain registered at
  Cloudflare, DNS only) with `solier.up.railway.app` as Railway's own address.
  The live `GOOGLE_REDIRECT_URI` points at `solier.app`, so sign-in always
  finishes there; a new redirect URI can take a few minutes to start working at
  Google (`redirect_uri_mismatch` until then).
- **Name:** "**Solier**" (`솔리에` / `ソリエ`, formerly *Tessera*) — Old French for
  a *solar*, the private sunlit upper room of a medieval house used for quiet
  reading, writing, and conversation (also echoing *atelier* and *sommelier*).
  The display name lives behind the `BRAND` constant in `server/src/config.js`
  (BR-01, BR-02). Persona cartes and prompt preset folios export as
  `carte.<Name>.solier` and `folio.<Name>.solier` (`"format": "solier.bundle"`,
  BR-03); `window.__tessera` remains the internal browser smoke-test seam.
- **Collaboration model:** the user is a novice developer who sets vision and
  direction; Claude is the architect and implementer. Explain trade-offs in
  plain language. Working rules: `CLAUDE.md`, *Working with the user*.
- **Audience:** private and single-user until the user chooses to release it.
  The GitHub repo is private (since 2026-10-15); Railway deploys from it fine.

---

## 2. Where knowledge lives

Each store has one job. If you are about to write something down, put it in the
store whose job it is.

| Store | Job | Loaded |
|---|---|---|
| `CLAUDE.md` | **How we work**: workflow, conventions, file map, code style | Automatically, every session |
| `docs/PROJECT.md` (this) | **What exists and where it stands**: architecture, principles, feature status, owed items, gotchas | Read at session start |
| `docs/design/` | **Why a feature is the way it is**: one decision record per feature, with its slices | When touching that feature |
| `docs/UI_POLISH.md` | Backlog of cosmetic and copy fixes noticed in passing | When doing a polish pass |
| `docs/DEPLOY_RAILWAY.md` | How to deploy (and redeploy) to Railway | When deploying |
| `docs/archive/` | Session handoffs, the original plan, retired scripts. History only | Never, unless digging | Never, unless digging |
| Claude's memory (local, per machine) | A pointer here. Nothing a session needs: the working rules moved to `CLAUDE.md`, because each machine has its own memory | Automatically |

Memory is **not** the place for project status: it lives only on one machine,
cloud sessions can't see it, and it drifted badly when used that way. Status
goes here, where it is versioned and reviewed.

---

## 3. Architecture at a glance

### Stack
- **Frontend:** vanilla HTML/CSS/JS as ES modules, no build step. Entry
  `js/main.js`; everything else imported. `marked` + `highlight.js` are CDN
  globals. File map: see `CLAUDE.md`.
- **Backend:** Express (`server/src/index.js`), SQLite via better-sqlite3
  behind a DAL (`server/src/db/dal.js`) that scopes every query by `user_id`.
- **Auth:** Google OAuth 2.0 → JWT cookie. A dev-only login bypass exists for
  local testing (see §9, *Local testing*).
- **Files:** built-in mascot portraits in `assets/personas/`; user-uploaded avatars/expression images stored in `Solier/Avatars/` on Google Drive + cached locally in `server/data/avatars/` (250 MB LRU cap, `sharp` `2048px` WebP optimization, with local-only fallback when Drive isn't configured); project/workspace/chat files on the user's Google Drive, with revisions tracked in SQLite.

### Data model (26 tables, incl. 4 FTS5 virtual tables)
The schema is `server/src/db/schema.sql` plus numbered migrations in
`server/src/db/migrations/`. Groups:

| Area | Tables |
|---|---|
| Identity & settings | `users`, `settings`, `api_keys`, `user_profile`, `schema_migrations` |
| Personas & prompts | `personas`, `prompt_presets` |
| Conversations | `conversations`, `messages`, `messages_fts`, `messages_trigram`, `usage_events` |
| Containers | `workspaces`, `projects` (a workspace contains projects) |
| Memory & notes | `memory_topics`, `memory_revisions`, `memory_topics_fts`, `memory_topics_trigram` |
| Files | `workspace_files`, `project_files`, `conversation_files`, `user_files`, `file_revisions`, `conversation_context_overrides` |
| Scratchpad | `scratchpads`, `scratchpad_revisions` |

### Server layout
| Directory | What's there |
|---|---|
| `routes/` | One file per resource: `auth`, `personas`, `conversations`, `chat`, `files`, `projects`, `workspaces`, `presets`, `profile`, `settings`, `apiKeys`, `avatars`, `usage`, `location`, `memories` |
| `providers/` | `anthropic.js`, `gemini.js`, `openai.js`, and `registry.js` — **the one provider dispatch map**. `IMPLEMENTED_PROVIDER_IDS` is narrower than the valid-id list whenever a future provider has key storage before its module lands; anything that makes a call must check it |
| `prompts/` | `tessera.js` (base layer), `presets.js` (block composition), `profile.js`, `sessionState.js`, `title.js`, `callingCard.js`, `memoryIndex.js`, `memoryAux.js` |
| `tools/` | Model tools (`create/read/edit/move` file, scratchpad, `memories.js`, `chatReference.js`, `browseSolier.js`, `fetchUrl.js`, `generateImage.js`) and their shared write path `storeWriter.js` |
| `utils/` | Context gathering (`projectContext.js`, `activeFiles.js`, `scratchpadContext.js`, `contextState.js`), `provenance.js`, `drive.js`, `encryption.js`, `AppError.js` |

### Tests
- **Server:** `cd server && npm test` runs the whole suite (about 28 files, each
  `node src/.../test-*.js`). Known exception: `routes/test-apiKeys-http.js`
  needs a live server on `:3000` and fails on clean `main` — not in `npm test`,
  don't chase it.
- **Frontend unit:** `node tests/persona-sections.test.js` (sections, traits and the trait library).
- **Frontend smoke:** `tests/frontend-smoke.js` **must be run inside the live
  app** — `node tests/frontend-smoke.js` exits 0 without running anything. After
  dev-login, in the browser console:
  `await (await import('/tests/frontend-smoke.js')).run()`.

---

## 4. Design principles

These are the decisions that shape everything else. They were each argued out
with the user; don't re-litigate them without a new reason.

**Who is what — the organising rule.**
*Persona = who the model is · Profile = who the user is · Workspace/Project =
what the work is · Scratchpad = what we're doing now.* A new piece of context
belongs to exactly one of these. (Model = the *engine* under the persona's
*skin*; the two mix and match freely.)

**Prompt formatting convention.** XML tags wrap **data to consult**
(`<available_files>`, `<session_state>`); Markdown headings mark
**instructions to follow** (persona sections). Keep new blocks on the right
side of that line.

**Tell the model about absence, not just presence.** A block with stable keys
that says "none" beats silence — silence can't be told apart from "I wasn't
told". (SS-02.) Tool descriptions say what a tool *does*; `<session_state>`
says what *exists*.

**Nothing volatile in the system prompt.** Prompt caching depends on the prefix
being byte-identical turn to turn. Per-turn content goes in the message layer.
(See §9 for the two traps.)

**Tokens stay the ground truth; user-editable rates price them.** Usage is
captured in exact per-bucket tokens (plus search and image counts) grouped by
`(provider, model)` and never collapsed across models. Dollar spend is computed
dynamically from pre-filled, user-editable rate overrides rather than locked
hardcoded prices (`USAGE_DASHBOARD_DESIGN.md`).

**Fail open, never silently drop.** Unknown `inject_mode` → `auto`; `enabled`
NULL → on; a file the model can't see in full is still *listed* so it can be
read. Missing optional things (no aux model, no profile) degrade gracefully —
NULL is a first-class state.

**Overrides, not copies.** Presets and per-chat settings store only what
differs, so an untouched value keeps tracking the improving built-in, and
"reset" is a delete.

**Three states, not two, where knowledge is uncertain.** File provenance is
`model` / `user` / `unknown`; `unknown` renders as nothing.

**One writer per invariant.** `js/active-conversation.js` is the only writer of
`state.activeConversationId`; `registry.js` the only provider map;
`storeWriter.js` the only file write path. Fix at the chokepoint, not at a call
site (the refactor lost three bugs to that lesson).

**UI placement.** The top bar's right side is home for chat-scoped
affordances; the composer holds composition actions only. Content wraps; no
horizontal scroll. No native dialogs.

**Features the architecture doesn't need don't get built.** UP-04 (global
answer preferences) was built and then reverted on purpose: it competed with
the persona prompt instead of complementing it. Don't rebuild it.

---

## 5. How a prompt is assembled

**System layer** (server-side, `prompts/presets.js` + `prompts/tessera.js`, cached prefix), default order (DF-02 / DF-04):

1. `orientation` — `<operating_environment>`: what Solier is, that capabilities can be toggled per persona or conversation (`<capabilities>` states what is active and inactive), and `<tool_trail>` mechanics, without imposing generic-assistant rules onto quirky/RP personas.
2. `persona` — `<main_persona>` auto-wrapping `# Persona: {{char}}` (formatted as `Name (Alias1, Alias2)` when localized display names exist) + optional `## Profile` character-sheet fields (`Full name` [with localized aliases], `Gender / Sex`, `Age`, `Role / Occupation`, `Identity`, `Language & culture`, `Appearance`) + the persona's assembled prompt from six sections (`js/persona-sections.js`: Personality, Voice, Expertise, Relationship, Background, General guidance; picked traits from `js/persona-traits.js` as `- Label: Text` bullets ahead of free-text). Switchable to the Message Layer via presets.
3. `capabilities` — protected `<capabilities>` sub-layer wrapping whichever capabilities apply to this request (`## Workspace & Project`, `## File Tools` only when `toolsEnabled === true`, `## Scratchpad` when active, `## Memory` when `memoryEnabled === true`, `## Chat Reference` when `chatReferenceEnabled === true`, `## Study Browsing` when `browseSolierEnabled === true`, `## Web Search` / `## Image Generation` / `## Time Awareness` / `## Location Awareness` when active, `## Avatar Expressions` when persona has expressions and aux expressions is off, plus `## Inactive in This Session` listing whichever of `File Tools`, `Scratchpad`, `Memory`, `Chat Reference`, `Study Browsing`, `Web Search`, and `Image Generation` are currently turned off so models don't make false claims about Solier's capabilities; `DF-07`). Movable in order, server-managed wording.

**Message layer** (assembled per request, never persisted):

- **Cached prefix** (ahead of Conversation history, paired with Workspace/Project KB behind voice-neutral `context_ack` = `"Reference context noted."`):
  - `profile` (`<user_profile>` with `# User: {{user}}` [and localized aliases], optional `Basic details` [including localized `Full name` aliases], and enabled profile sections; movable to System Layer via presets).
  - `persona` (if moved to Message Layer by a preset) and any user-added custom blocks with `placement: 'cached'`.
  - Workspace & Project instructions and knowledge files (respecting per-file toggles and `<available_files>` provenance).
  - `memory_index` (`<memory_index>` table of contents listing Persona General memories, active Workspace/Project notes with subjective author attribution + `none yet` absence lines, and `[locked]` containers by name only; snapshotted once on `conversations.memory_index_snapshot` at chat start so mid-chat `save_memory` writes preserve prompt prefix caching).
- **Conversation history** — native `user` / `assistant` API turns (earlier replies carry a one-line `<tool_trail>` when tools ran).
- **Volatile tail** (below the cache boundary, on the latest user turn only):
  - `state` (`<current_context>` wrapping `<session_state>`, `<active_files>`, and `<scratchpad>`, omitted completely on bare chats). Prepended before the latest user message by default (`state.position: 'before'`), or appended after (`'after'`) via preset; protected/server-generated.
  - Any user-added custom blocks with `placement: 'tail'`.

A **preset** can reword editable blocks, reorder blocks, move `persona` / `profile` / custom blocks across System and Message layers, add up to 16 custom blocks (`custom_*`) in either layer, and choose `Before` / `After` for `<current_context>`, but can never enable a capability or disable/edit protected blocks (`capabilities`, `state`). Preset resolution: chat → persona → account default → built-in (`PRESET_NONE` opts out of an inherited one).

**Inspect it:** `POST /api/chat/preview`, or the assembled-prompt inspector in
Advanced settings (shows which layer and block every span came from).

---

## 6. Feature index

Status: ✅ shipped · 🟡 shipped, live check owed · 📐 designed, not built ·
⏸ deferred. Design records are in `docs/design/` unless noted.

| Feature | Status | Slices / PRs | Design record |
|---|---|---|---|
| Phase 0 — backend, auth, deploy | ✅ | P0-01…18, #1–#24 | `../archive/PHASE0_TASKS.txt` |
| Phase 1 — Projects + Drive context | ✅ | P1-01…12 | `PHASE1_TASKS.md` |
| Phase 2 UX — top bar, persona grouping | ✅ | P2-U1…U4, #37–#43 | `PHASE2_UX_DESIGN.md` (partly superseded) |
| Workspace restructure (Workspace ⊃ Project) | ✅ | WR-01…09, #45–#55 | `WORKSPACE_RESTRUCTURE.md` |
| Persona/model de-sync, Models section | ✅ | WR-10…14, #56–#61 | `MODEL_DESYNC_DESIGN.md` |
| File tools: create/read/list | 🟡 | P2-01…05, #63–#70 | `PHASE2_TASKS.md` |
| Model parameter profiles | ✅ | #73 | `MODEL_PROFILES_DESIGN.md` |
| File panel + `edit_file` + user editing | 🟡 | #76–#78 | (in `FILE_COLLAB_DESIGN.md`) |
| Colour themes (4/4 Light & Dark; custom OKLCH shelved) | ✅ | #80, #81, UIP-07 (#238) | `../UI_POLISH.md` |
| File collaboration (chat files, revisions, live injection, move, re-roll, version viewer) | 🟡 | FC-01…06b, #82–#92 | `FILE_COLLAB_DESIGN.md` |
| Personas UI, expressions, `.solier` (`carte.*` / `folio.*`) bundles | ✅ | #94, BR-03 (#328), UIP-16 (#329) | — |
| Orphaned avatar images cleanup + Hybrid Drive `Solier/Avatars/` & `sharp` WebP LRU cache | 🟡 (OI-01…04 shipped; live Drive upload check owed) | OI-01…04, #95, #330 | `ORPHANED_IMAGES_DESIGN.md` |
| In-app dialogs (no native dialogs) | ✅ | CD-01…04, #96–#98 | `CONFIRM_DIALOG_PLAN.md` |
| Models tab redesign | ✅ | slices 1–8, #99–#108 | `MODELS_TAB_REDESIGN.md` |
| Chat files explorer + uploads as working files | ✅ | CF-01, CF-01b, CF-02, #109–#111 | — |
| Scratchpad | 🟡 | SP-01…05, #112–#116, #243 | `SCRATCHPAD_DESIGN.md` |
| Context toggles (KB on/off, auto/pin/mute) | 🟡 | CT-01…06, #117–#123 | `CONTEXT_TOGGLES_DESIGN.md` |
| Frontend refactor (`app.js` → modules) | ✅ | F-, R-, S-01, #124–#147 | `REFACTOR_PLAN.md` |
| Advanced prompt presets + Workbench editor & inspector | ✅ (phone check owed) | AP-01…06, DF-03, DF-04, #151–#156, #248, #249 | `ADVANCED_PROMPTS_PLAN.md`, `DEFAULTS_V2_DESIGN.md` |
| Shared form controls | ✅ | #157, #158 | — |
| Streaming tool loop | ✅ live-verified | TS-01…06, #159–#161, #167–#171 | (in `../archive/HANDOFF_2026-07-31.md`) |
| Session state + tool feedback | ✅ | SS-01…04, #162–#166 | `SESSION_STATE_DESIGN.md` |
| File provenance | ✅ live-verified | FP-01…04 (were "P-"), #173, #174 | `FILE_PROVENANCE_DESIGN.md` |
| Usage measurement | ✅ | U-01…05, #175–#179 | `USAGE_MEASUREMENT_DESIGN.md` |
| Account usage & spend dashboard (rail view, background Aux & image capture, pre-filled editable rate cards, per-chat spend; `U-10` current-gen pricing sweep, catalog rate tags & dev audit flow next) | ✅ (`U-06…09`); `U-10` 📐 | U-06…09, #333–#336; U-10 planned | `USAGE_DASHBOARD_DESIGN.md` |
| Live chat context gauge, per-chat context/usage UX & long-chat compaction / target retrieval | 📐 (`CTX-01…02` planned; `CTX-03` ⏸ design first) | CTX-01…03 | `CONTEXT_AND_COMPACTION_DESIGN.md` |
| Prompt caching | ✅ live-verified (92% hit) | PC-01, PC-02, #180–#182 | `PROMPT_CACHING_DESIGN.md` |
| Aux model + auto chat titles | ✅ | AX-01, AX-02, #185, #186, #190 | — |
| Prompt skeleton & expression delivery (Option A + opt-in aux Option B; `EX-01` expression variety & history continuity) | 🟡 (#243 & `EX-01` shipped; live check owed) | #243, EX-01 | `EXPRESSION_VARIETY_DESIGN.md` |
| Brand constant + rename to Solier + `.solier` bundles | ✅ | BR-01, BR-02, BR-03 (#194, #228, #328) | `PROFILE_DESIGN.md` §8 |
| User profile (tier 1) | ✅ live-confirmed | UP-01…03, UIP-13, UIP-15, #195–#198 (migrations 020 `Basic details`, 029 `localizedNames`, 030 avatar, 031 `localizedFullNames`) | `PROFILE_DESIGN.md` |
| Answer preferences | ❌ reverted on purpose | UP-04, #199 → #200 | `PROFILE_DESIGN.md` (D3 withdrawn) |
| Persona sections + six-field editor | ✅ | PS-01, PS-02, UIP-15, #201–#203 | `PROFILE_DESIGN.md` §9 |
| Persona notes (tier 2, aux-written) | ↪ superseded by `MEM-*` | ~~UP-05, UP-06~~ | `PROFILE_DESIGN.md` → `MEMORY_SYSTEM_DESIGN.md` |
| Persona memory system, chat reference & `browse_solier` (tiered topic library, calling cards, 3-mode writer & tidy, FTS5 chat search, locked containers & grants; `MEM-07…08` cadence, shared-note UX & selectivity design deferred) | 🟡 (`MEM-01`…`06` shipped, live check owed; `MEM-07…08` ⏸) | MEM-01…06 (#337–#342); MEM-07…08 deferred | `MEMORY_SYSTEM_DESIGN.md` |
| File digests | 📐 | — | `SESSION_STATE_DESIGN.md` §7 |
| Tool trail in history | ✅ live-verified | TT-01…03, #214–#216, #218 | `TOOL_TRAIL_DESIGN.md` |
| UI polish backlog | ✅ (UIP-01…16) | UIP-01…13 (#230–#245, #268–#275); UIP-14 (#322–#323); UIP-15 (#324); UIP-16 (#329) | `../UI_POLISH.md` |
| Defaults v2 (Soli starter + built-in `.webp` avatar set & `Soline Lumière` sheet, `working` expression, inactive capability disclosure & scratchpad toggle, unset model, v2 prompt & Workbench editor) | 🟡 (live send check owed) | DF-01…07, #246–#249, #325–#327 | `DEFAULTS_V2_DESIGN.md` |
| Persona traits (ready-made, combinable, customisable) | ✅ (PT-06/07 later) | PT-01…05, #222–#226, #251 | `PERSONA_TRAITS_DESIGN.md`, `PERSONA_TRAITS_LIBRARY.md` |
| Persona Profile section (optional appearance/age/gender/role/language + localized full name) | ✅ | migration 018, #252, UIP-15 | `../UI_POLISH.md` (UIP-15) |
| Web search (Stage 1 native + WS-06 `fetch_url`/link chips shipped; WS-05 external key planned) | 🟡 (Stage 1 + WS-06 shipped, live checks owed; WS-05 📐) | WS-01…04 (#276–#280), WS-06 (#304–#306); WS-05 later | `WEB_SEARCH_DESIGN.md` |
| Multimodal capabilities (capabilities + Drive chat media, native PDFs, video/YT, image gen + vision QC, Pass 1 UX & `activeMediaTurns`; Audio/TTS later) | 🟡 (MM-01…05 + Pass 1 shipped, live checks owed; MM-06 Audio/TTS 📐) | MM-01…05 (#286–#295) + Pass 1; MM-06 Audio/TTS later | `MULTIMODAL_DESIGN.md` |
| Post-Multimodal QoL (chat pinning & Recent menu, quiet save/sync pill, Soli Option 2 starter protection, Drive `Tessera` → `Solier` rename, Account Danger Zone) | 🟡 (Pass 2–3 shipped, live checks owed) | QoL-Pass2/Pass3 (#296–#297) | — |
| Solier Studio (dedicated image/video/creative workspace alongside study) | ⏸ horizon | ST-* | (in `MULTIMODAL_DESIGN.md` D6) |
| Persona-powered sub-agents (opt-in helpers, parallel consults, `@mention`) | 📐 | SA-01…05 | `SUBAGENTS_DESIGN.md` |
| OpenAI provider (Responses API, full parity + model controls) | ✅ live-verified | OA-01…04, #261–#265 | `OPENAI_PROVIDER_DESIGN.md` |
| OpenAI-compatible gateways (OpenRouter, Ollama, LM Studio, custom URL) | 📐 | GW-01…04 | `OPENAI_COMPAT_GATEWAY_DESIGN.md` |
| Time & location awareness (Stage 1 opt-in persona clock + immutable user timestamps + subtle UI timestamps; Stage 2 opt-in coarse offline location + manual override; future Maps grounding & triggers) | 🟡 (TL-01…03 shipped, live checks owed; TL-03b/04 📐) | TL-01…03 (#281–#284); TL-03b/04 later | `TIME_LOCATION_AWARENESS_DESIGN.md` |
| App UI localisation / multilingual UI (i18n) & pre-i18n copy audit | ✅ (`I18N-01`–`05`; all 10 LTR locales shipped) | `I18N-01`…05 | `I18N_DESIGN.md` |
| Docs consolidation + session workflow | ✅ | DOC-01…03, #204–#206 | `PROJECT.md`, `CLAUDE.md` |

---

## 7. Current focus and next targets

**Next up (unless the user redirects):**
1. **Current-Gen Model Pricing Sweep, Catalog Rate Tags & Live Pricing Audit Workflow (`U-10`)** (`docs/design/USAGE_DASHBOARD_DESIGN.md` §5):
   Populate built-in rates for all current-generation models returned by live provider `/models` endpoints (Claude 4.8 / 5 / 5.5 / Fable, Gemini 3.5 / 3.6 / 3.8 / 4 Argon / Nano Banana 3, OpenAI GPT-6 / 6.2), surface subtle at-a-glance rate tags directly on **Models** catalog cards and **+ Add model** browser rows, and add a repeatable dev/CLI audit workflow to diff live `/models` lists against `pricingCatalog.js`.
2. **Live Chat Context Gauge, Friendly Per-Chat Usage UX & Long-Chat Compaction (`CTX-01`…`CTX-03`)** (`docs/design/CONTEXT_AND_COMPACTION_DESIGN.md`):
   - `CTX-01` & `CTX-02` *(dedicated prototype-first session)*: Make **Current Context** (against the active model's max context window) the primary live readout on the composer bar before & after sending, and prototype 2–3 HTML designs for a friendlier per-chat **Context & Usage** modal disclosing exact space taken by System/Persona, Tool Schemas, Profile/`<memory_index>`, Workspace/Project KB, History, and Scratchpad/Active Files/Draft.
   - `CTX-03` *(dedicated design session)*: **Context Compaction & In-Thread Target Retrieval** — design cache-safe step compaction checkpoints and/or FTS5 in-thread turn indexing & target retrieval so long chats approaching context limits stay coherent without losing details or breaking prompt caching.
3. **Persona Memory System Refinements & Purpose/Selectivity Design (`MEM-07`…`MEM-08`)** (`docs/design/MEMORY_SYSTEM_DESIGN.md` §5; core `MEM-01`…`06` shipped `#337`–`#342`, real-key live check in §8):
   Dedicated design discussion before modifying memory triggers: rethink Aux extraction cadence (~30m realistic idle threshold, meaningful progression gate rather than firing on every 35s pause / tab hide / exit), bridge the UX gap where Project/Workspace Shared Notes authored by a Persona appear "missing" from **Persona → `Memories`**, and clarify Memory's role vs. **Scratchpad** and **Chat Reference** (including whether every chat should auto-commit to memory).
4. **Agentic Skill System & built-in `how-to-solier` skill on Soli** *(flagged by the user on 2026-12-20 for its own dedicated design/build session)*:
   Design an on-demand skill system so personas can load specialized knowledge/workflows without bloating their everyday system prompt, and ship Soli with a default `how-to-solier` skill so users can ask her how Workspaces, Presets, Expressions, Memory, and Tools work inside Solier (also laying groundwork for future Soli-led tutorials).
5. **Multimodal capabilities (`MM-01`…`MM-05` + Pass 1–3 QoL shipped `#287`–`#297`; live localhost checks owed)** (`docs/design/MULTIMODAL_DESIGN.md`):
   Core multimodal slices (`#287`–`#291`), Pass 1 composer/media UX (`#293`–`#295`), QoL Pass 2 (`#296` pinning & save indicator), and QoL Pass 3 (`#297` Soli Option 2, Drive `Tessera` → `Solier` rename, Danger Zone) are merged to `main` and ready for live verification + follow-up polish (checklist in §8):
   - `MM-01` (`#287`, `#294`): Model capability metadata + catalog pills, pure image model discovery (`imagen-*`, `gpt-image-*`, `dall-e-*`) & composer guards.
   - `MM-02` (`#288`, `#294`): Cross-device **Drive-backed chat media** (multipart upload, server-side resolution, `?inline=1` caching, snug framing, upload progress pill, click/wheel zoom lightbox, `activeMediaTurns` window & visual `read_file`).
   - `MM-03` (`#289`): Native **PDFs** across Anthropic, Gemini & OpenAI (`CF-02b` subsumed) + File Panel inline media/PDF preview.
   - `MM-04` (`#290`, `#295`): **Video & YouTube input** on Gemini (`fileUri` auto-attached YouTube chip in composer-width tray + Gemini Files API staging for >4 MB Drive clips).
   - `MM-05` (`#291`, `#293`): **Image generation** via Dedicated Image Model + `generate_image` tool (optional `reference_image`, Drive save, vision QC across Anthropic/Gemini/OpenAI, 2/turn cap, `<tool_trail>`) + direct native Gemini multimodal image Drive persistence.
   - `QoL-Pass2/Pass3` (`#296`–`#297`): Sidebar Recent Chats `⋯` + right-click Pin/Rename/Delete menu, Pinned rail section, quiet top-right save/sync indicator, Soli Option 2 always-present starter + `Reset to defaults`, in-place `Tessera` → `Solier` Drive folder rename, and Settings → Account Danger Zone.
   - `MM-06` *(parked for its own planning pass)*: **Audio input & on-demand TTS**.
6. **Live verification pass** — test the completed UI polish (`UIP-03…09`),
   persona traits (`PT-05` + `#251` list assembly), Persona Profile (`#252`),
   and Defaults v2 / expression streaming (`#243`, `#246–#249`) on a real phone
   and with real provider keys (checklist in §8). PT-06 (bundles) and PT-07
   (user-saved traits) stay parked unless living with traits asks for them.
7. **Web search — Stage 2 remaining (`WS-05`)** (`docs/design/WEB_SEARCH_DESIGN.md`):
   Stage 1 (`WS-01`…`WS-04`, provider-native Anthropic + OpenAI + Gemini/Search Bridge,
   C1 composer pill, S2 collapsible sources strip, `<tool_trail>`, and Usage search counts)
   and `WS-06` (`#304`–`#306`, `fetch_url` companion tool + auto-attached editable web link
   chips) are shipped. `WS-05` adds an optional external search key (Brave/Tavily) for
   users who prefer it or for providers/local LLMs without native search.

**Later:**
9. **Solier Studio (`ST-*`)** *(horizon)* — a dedicated creative Studio view alongside
   the *solar* study for direct prompting of pure image models, video generation models,
   specialized creative providers (e.g. NovelAI native controls, Nano Banana 3 advanced
   editing controls after developer-doc research), reference-image workflows, Drive-backed
   gallery, and future 3D/rigging/MCP creative tools.
10. **File digests** (`docs/design/SESSION_STATE_DESIGN.md` §7) — deterministic first line,
    then model-written summaries, then aux model; store provenance from day one.
11. **More providers — OpenAI-compatible gateways** (`docs/design/OPENAI_COMPAT_GATEWAY_DESIGN.md`,
    `GW-01`…`GW-04`): First-class OpenAI (Responses API) is shipped (`OA-01`…`OA-04`);
    next is a Chat Completions (`/v1/chat/completions`) adapter with user-configured base URL
    + optional key for third-party & local gateways (OpenRouter, Ollama, LM Studio, DeepSeek, etc.).
12. **Persona-powered sub-agents & Harness** (`docs/design/SUBAGENTS_DESIGN.md`,
    `SA-01`…`SA-05` — sits later, after Memory System, Web Search, and early Multimodal):
    v1 starts lean with opt-in helper personas (`chat → persona → off`), single-turn
    read-only `consult_persona` calls with parallel fan-out (max 4 per turn, pinned-model
    routing, no recursion), inline collapsible Guest Cards (prototyped before build), and
    composer `@mention` summoning. Longer-horizon v2 expands into helper tool use,
    multi-turn sub-threads, and deeper Harness autonomy.
13. **Time & location awareness — Horizon (`TL-03b` & `TL-04`)** (`docs/design/TIME_LOCATION_AWARENESS_DESIGN.md`):
    Stage 1 (`TL-01`…`TL-02`, opt-in persona clock + immutable user timestamps + subtle UI
    timestamps) and Stage 2 (`TL-03`, opt-in coarse offline location + manual override +
    contextual top-bar popover) are shipped (`#281–#284`). Next on this track: `TL-03b`
    (external reverse geocoding & Google Maps API / Gemini Maps grounding for routes and
    nearby recommendations) and `TL-04` (time- & location-based triggers/scheduled tasks).
14. ~~**Inline (messaging-style) avatar mode (`UIP-14`)**~~ *(shipped 2026-12-14 in `docs/UI_POLISH.md`)*:
    4-way mutually exclusive avatar modes (`Stage` default `M`/`128px` + `Inline` default
    `L`/`64px` + `Floating` w/ bounds fix + `Off`), user profile photo upload/rail icon
    replacement, and `messages.meta.expression` persistence + restore.

---

## 8. Owed, deferred and open

### Live checks owed (need real Drive + provider keys)
The user believes some of these were done informally; none was confirmed
in a session. Treat each as open until checked and recorded here. Since
2026-10-15 Claude can run the Drive half itself through the test account
(§9, *Local testing*); checks that need a model reply also need an AI key on
that account, which the user enters.

**Run 2026-10-15** with the test account on `claude-haiku-5-5` and
`gemini-3.8-flash`, through the real composer; each result confirmed in the
server log and against Drive, not just from the model's reply:
- [x] **File tools end-to-end** (P2-06): both models created a file, listed, and the content round-tripped on Drive.
- [x] **File panel user editing** (slice 3): a panel save reached Drive with a `user:edit` revision, and both models quoted the edited text via a real `read_file`.
- [x] **`move_file`** (FC-05): both models promoted their chat file into the project; content intact.
- [x] **Scratchpad adoption**: unprompted, both models wrote a plan to the pad, then made a targeted `edit_scratchpad` on a follow-up.
- [x] **Context toggles**: auto and pin inject a chat file, mute keeps it out (still in `list_files`, readable); a knowledge file switched off for the chat leaves the content and stays named in `<available_files>`, and Haiku read it from there.
- [x] **Tool trail** (TT-03), 2026-10-15, test account, four turns each on `claude-haiku-5-5` and `gemini-3.8-flash` (create + move, recall, edit, title): no "results I hadn't seen" apology, no tool re-runs, no `<tool_trail>` copied; both edits confirmed on Drive. It also showed a successful move saving no destination (a move is a file card), fixed in #218. One new doubt on Haiku, below.
- [x] **Advanced presets visual pass (desktop + 390px mobile)**: verified the Workbench-style Prompt Preset Editor (DF-03/DF-04, #248–#249) and Prompt Inspector in headless Chromium at `1280×900` and `390×844` (still worth a real-phone touch check alongside UIP-03…09).
- [ ] **Persona traits on a real phone** (PT-05, #226): build a persona with the
  trait picker on the phone (bottom-sheet picker, editing a sentence, Reset)
  and chat with it once; check the reply reflects the picks. Verified only in
  automated desktop/phone-width runs so far.
- [ ] **Gemini 3.5+ trimmed body** (#217): one real send on `gemini-3.8-flash` (and `gemini-4-argon` if keyed) with tools off and thinking on Model default, then on Level; expect a normal reply. The body only lost fields, so low risk.
- [ ] **UI polish visual pass on a real phone** (UIP-03…09, #233–#235, #237–#239, #245): rail drawer & `Recent` chats list, contextual chat top bar + composer `Usage:` footer, Persona Editor 3-tab strip + Phone Strip A + Fixed-model picker, Persona card `Chat`/`Edit` actions + Workspace/Project auto-save, the 8 colour themes (`Parchment` default + tactile shadows), the all-chats home-grouped Chats page, and the redesigned Settings menu + font-switching stability. Verified in headless Chromium at `1280×900` and `390×844` so far.
- [ ] **Defaults v2, Soli built-in `.webp` expressions & inactive-capability disclosure live send check** (`DF-01…07`, `UIP-16`, `BR-03`, `#243`, `#246–#249`, `#325–#329`): real-key multi-round tool turn with Soli exercising her 16 built-in `.webp` portraits (`working` during generation + mood switch on reply), `Soline Lumière` character sheet, `## Inactive in This Session` disclosure + Persona Scratchpad default toggle, 2-tab Expression Vocabulary Picker (`Browse library` + `Custom`), `carte.Soli.solier` / `folio.*.solier` export/import round-trip, and opt-in aux-model expressions (Option B).
- [ ] **Web Search Stage 1 real-key live checks** (`WS-01`…`WS-04`, #276–#280):
  1. Anthropic with Web Search ON + File Tools ON (live `UIP-10` search step + file tool in same turn, S2 `Sources` persisted across reload, `webSearchRequests` in Usage modal).
  2. OpenAI Responses API with Web Search ON (live `web_search_call` progress, `action.sources` + `url_citation` in S2 `Sources`, `webSearchRequests` count).
  3. Gemini with Web Search ON + File Tools OFF (native `google_search`, S2 `Sources` + sandboxed Google `searchEntryPoint` chip) and with File Tools ON (automatic Search Bridge alongside custom tools).
  4. Multi-turn follow-up verifying `<tool_trail>` prevents redundant re-searches.
- [ ] **Time Awareness Stage 1 real-key live check** (`TL-01` + `TL-02`, #281–#282): enable `Time awareness` on a persona, send a multi-turn conversation (checking View Request / Prompt Preview for `## Time Awareness`, `<current_time>`, and immutable `[Day YYYY-MM-DD HH:MM TZ]` user-turn prefixes), confirm the persona uses time naturally without echoing timestamps, and confirm a non-time-aware persona receives zero timestamps or `<current_time>`.
- [ ] **Location Awareness Stage 2 real-key & real-browser GPS check** (`TL-03`, #283–#284): enable `Location awareness` on a persona, test both `Use device location` (real browser geolocation → offline `/api/location/resolve`) and manual city override via the top-bar `📍` popover, confirm `<current_location>` appears in View Request / live replies (and pairs cleanly with Web Search for local queries), and confirm pausing or switching to a non-location-aware persona hides the pin and sends zero location context.
- [ ] **Multimodal Capabilities (`MM-01`…`MM-05` + `MM-Pass1`, #287–#295) real Drive + real API-key live checks** (test account on localhost `port 3457`; initial image attach, 2 YouTube audio/visual tests, and initial image gen ran before `#293`–`#297`, remaining + regression checks below):
  1. **`MM-01` Models & catalog badges:** Fetch Google & OpenAI models in Add Model modal; confirm `imagen-*` / `gpt-image-*` show `Image only` badge, capability tags render below model IDs in the Models catalog with `Use as image model`, and pure-image models stay excluded from the chat switcher / Aux / fixed-persona pickers while `gemini-*-image*` remains selectable; confirm attaching a video on Claude/OpenAI shows the unsupported-media guard.
  2. **`MM-02` + `MM-Pass1` Cross-device Drive chat media, lightbox & image turns:** Upload an image in chat and verify the `"Uploading image…"` pill, clean stream completion (no `finishedIn` error after `#293`), snug portrait/square/landscape image framing, click/wheel/button lightbox zoom & pan, cross-device reload via `Solier/Chats/<conversationId>/`, and follow-up turns honoring `activeMediaTurns` + visual `read_file` for older generated images (`Settings → Context` two separate steppers).
  3. **`MM-03` Native visual PDFs:** Upload a visual/chart PDF to a project or chat, confirm Claude, Gemini, and OpenAI describe visual elements (not just extracted text), and confirm clicking the PDF opens the inline File Panel preview.
  4. **`MM-04` + `MM-Pass1` Gemini video & YouTube composer flow:** On a Gemini chat model, paste a YouTube URL -> confirm it auto-strips from the textarea and adds an attachment chip inside the composer-width tray (with text remaining clean on chat switch); verify YouTube Q&A (video + audio) and upload a short video clip (incl. >4 MB if handy) to confirm Gemini Files API staging + inline `<video controls>` playback.
  5. **`MM-05` Image generation & vision QC:** Designate a Dedicated Image Model (e.g., `gpt-image-1.5`, `gemini-3.1-flash-image-preview`, or `imagen-4.0-generate-001`), enable `Image gen` on a Claude/OpenAI/Gemini chat, generate an image -> confirm live progress, inline image card, Drive persistence, and vision QC critique; test follow-up edits via `reference_image` (`activeMediaTurns` + `read_file`); and test chatting directly with a native `gemini-*-image*` model for direct Drive persistence.
- [ ] **Post-Multimodal QoL Pass 1–3 (`#294`–`#297`) live checks** (test account on `localhost:3457`):
  1. **`MM-Pass1` Usage counter reset:** Send a message in an active chat, click **New Chat** -> confirm the composer Usage footer resets immediately to `0` and clicking it opens the clean `0` token breakdown view.
  2. **`QoL-Pass2` Recent Chats menu, Pinning & Save indicator:** Hover a chat in the sidebar `Recent` list -> test both `⋯` and right-click context menu (`Pin to top` / `Unpin`, `Rename…`, `Delete`), confirm pinned chats appear in a dedicated `Pinned` section across reloads; save an API key and toggle a setting -> confirm subtle top-right `Saving…` / `Saved` sync indicator fades cleanly without intrusive popups.
  3. **`QoL-Pass3` Soli Option 2, Drive `Tessera` → `Solier` rename & Danger Zone:** On an older account without Soli, verify `Soli` auto-seeds (migration `026`) alongside existing personas; verify Delete is hidden/blocked for Soli in popover and card `⋯` menu, replaced by `Reset to defaults…` (keeps existing chats while restoring defaults); trigger any Drive-backed upload/folder action on an account that still has a legacy `Tessera` Drive folder and confirm it renames in place to `Solier` preserving all nested file IDs; test Settings → Account **Danger zone** (`CLEAR CHATS`, `RESET` with/without *Keep saved provider API keys*, and `DELETE` on the disposable test account).
- [ ] **User-created chat text files & Save scratchpad as file (`CF-03`) live Drive check:** With Google Drive connected, create a new `.txt` (bare name) and `.md` file from `+ New file`, confirm Save writes to `Solier/Chats/<id>/` and injects into `<active_files>` on the next turn; test `Save scratchpad as file` and confirm duplicate-name rejection (`overwrite: false`).
- [ ] **Hybrid Google Drive avatars & `sharp` WebP optimization (`OI-04`) live Drive check:** With Google Drive connected on localhost `3457`, upload a >5 MB PNG to a custom persona's portrait and expression slot (plus a User Profile picture) -> confirm `Solier/Avatars/<PersonaName> (<shortId>)/avatar.webp` & `<expr>.webp` and `Solier/Avatars/profile.webp` appear on Google Drive at `<= 2048px` WebP (~150–250 KB), delete the local cache file in `server/data/avatars/` and reload to confirm seamless Drive cache-miss re-hydration, and delete the test persona to confirm its subfolder moves to Drive Trash.
- [ ] **Persona Memory System, Chat Reference & Study Browsing (`MEM-01`…`MEM-06`) real-key live check:** With real provider + Aux model keys on `localhost:3457`, exercise Aux **Calling card** generation (`persona_card`), multi-turn `<memory_index>` cache hits across mid-chat `save_memory` + 1-click Undo, post-chat Aux `memory_extract` + **Tidy memory** (`memory_tidy`) + Usage Dashboard activity totals, `search_chats` / `read_chat` recall with **Chats** pill ON, and `browse_solier` (`/`, `/personas`, and a `Locked` Workspace triggering the in-chat **Allow once** / **Allow for this chat** / **Keep locked** permission card).
- [ ] **Avatar Expression Variety (`EX-01`) live usage check:** In normal multi-turn chats with Soli (16 portraits), observe expression variety across both Main-model inline tags (Option A) and Aux-model picking (Option B), confirming prompt-cache hits remain intact.

### Deferred on purpose
- **Pre-release legacy migration & compatibility cleanup** (noted by the user during `BR-03`, 2026-12-20): consolidate or prune older early-development migration/upgrade code once schema & formats settle ahead of public release.
- **Persona Editor `Expressions` tab layout pass** (noted during `UIP-15` & `UIP-16`, 2026-12-20): the 2-tab Expression Vocabulary Picker (`Browse library` + `Custom`) shipped in `UIP-16`; a broader visual layout pass over Tab 2 (`Expressions`) remains optional for later.
- ~~**Client WebP auto-optimisation & Hybrid Google Drive + local-cache storage for custom avatars**~~ *(shipped 2026-12-20 in `OI-04` using server-side `sharp` `libwebp` `2048px` WebP optimization + `Solier/Avatars/` Drive subfolders + `250 MB` LRU cache)*.
- ~~**Bundle extension & format harmonisation (`.carte` / `.folio` / `.solier`)**~~ *(shipped 2026-12-20 in `BR-03`, `#328`: `carte.<Name>.solier` & `folio.<Name>.solier` on `"format": "solier.bundle"`)*.
- ~~**Inactive-capability disclosure in `<capabilities>` & Persona Scratchpad toggle**~~ *(shipped 2026-12-20 in `DF-07`, `#327`)*.
- **Agentic Skill System & built-in `how-to-solier` skill on Soli** (noted during `DF-06`, 2026-12-20): on-demand skill system so Soli can ship with an official `how-to-solier` guide for in-app help and future interactive tutorials without bloating her base prompt.
- **App-wide ghost helper / placeholder copy pass** (noted during `UIP-15`, 2026-12-15): revisit placeholder examples across form editors in a dedicated copy pass now that field structures have settled.
- **Create text file directly in a Workspace / Project** (pinned from `CF-03`): quick modal editor to author a text-based reference file directly on a Workspace or Project page without uploading a local file.
- ~~**CF-02b** — PDFs as working files~~ *(subsumed & shipped in `MM-03`, #289)*.
- **Depth-positioned injections** (Author's Note / post-history) and **output
  regex rules** for presets. The block schema leaves room for both.
- **Search tools** for files.
- **Per-module event wiring**: `setupEventListeners` in `js/main.js` is still
  ~500 lines. Move a feature's listeners with it *when already touching that
  feature*; not a phase of its own.
- **Lost-update guard for file saves** — cross-tab saves are last-write-wins;
  the upgrade path is If-Match on `drive_file_id` → 409.
- ~~**Custom Profile avatar upload** — allow users to upload their own profile
  icon and replace the single-person `Profile` icon in the rail footer when
  present; deferred until after the UI polish pass (`UIP-03` D11).~~ *(Shipped 2026-12-14 in `UIP-14`.)*
- **Custom OKLCH palette builder** — shelved in UIP-07 (#238) in favour of
  8 curated Light/Dark themes (`Parchment` default); revisit only if custom
  user palettes are wanted later.

### Dropped
- **FC-06c** two-version compare — the user's call.
- **UP-04** answer preferences — built and reverted; see §4.
- **Persona `Custom notes` & User Profile `Quick notes` (`notes`)** — dropped in `UIP-15` (2026-12-15, the user's call: redundant alongside `General guidance` / `Context sections` and unused).

### Found in the 2026-10-15 live run — needs a decision
- **Current models think they made up their own tool results.** History stores
  only each reply's final text, so `claude-haiku-5-5` saw its earlier
  "Created… moved…" with no record behind it and apologised on every turn
  after tool use (not seen on Flash). **Decided 2026-10-15:** a compact
  per-reply tool trail, not full replay (≈50× cheaper, no stale file copies).
  Design: `docs/design/TOOL_TRAIL_DESIGN.md`. **Shipped and live-verified**
  (TT-01…03).
- **Reference files read as "already there".** Found in the TT-03 run.
  Project and workspace files are injected as reference material at the
  *start* of the conversation, but with their *current* content. After Haiku
  added a line to a project file, it saw that line in the reference block,
  placed before its own edit, and wondered whether the line had been there
  all along. The header says "(you created this)" but not that the block shows
  the latest version, including edits made later in this chat. Not seen on
  Flash. **Fixed 2026-10-15** (user chose the prompt-level fix over moving
  edited files to the end): both reference headers now say each file shows its
  current saved version, including later changes in this chat. Re-run on
  Haiku 5.5 (create + move, edit, title): no doubt. If it comes back, the
  next step is showing edited project files in `<active_files>` at the end.
- **Editing a project file breaks the cache for the whole chat.** Noticed while
  looking at the above, not measured. The reference block is the first message
  and carries current content, so any project or workspace file change alters
  the start of every later request, and the next message re-processes the
  whole history uncached. Already true before TT; worth measuring with the
  usage panel before deciding anything.
- **A muted chat file can be overlooked.** `<session_state>` says "1 in this
  conversation", but asked about "my working file", Haiku read the project
  files and never called `list_files`. Asked to list, it found and read it. A
  prompt nudge, not a bug.
- ~~**The model view still offers temperature / top-p / top-k for Claude 4.7+**~~
  and ~~**prefill on Claude 4.6+**~~ — resolved: the detail view hides them
  (and the thinking budget on 4.7+) with a note in their place, and neither
  the client nor the server sends a prefill to 4.6+. **Gemini 3.5+ got the
  same treatment** (sampling ignored, prefill a 400, budget deprecated): no
  sampling, prefill or budget sent; the thinking control offers "Model default"
  and "Level". Help text follows the model (`modelParamRules` in
  `js/model-layer.js`). The client's rules (`js/util/model-rules.js`) mirror
  `providers/anthropic.js` and `gemini.js`; `test-modelparams.js` fails if
  they disagree. Left alone by choice: the `minimal` thinking level, which
  Gemini 3.8 Flash and 4 Argon reject with a clear 400.

### Small open items
- Intermittent: about 1 turn in 12 on Gemini once returned tool-call syntax as
  text with no tool run. Not reproducible; looks model-side.

---

## 9. Gotchas

Things that cost real time. Most were silent — nothing errored.

### Editing files & repo assets
- **Railway's persistent volume mounts at `server/data`, shadowing anything committed in Git under `server/data/`.** Built-in static assets that ship with the repo (such as Soli's portraits in `assets/personas/soli/*.webp`) must live outside `server/data/`.
- **Don't rewrite whole files with scripts.** A Python rewrite normalised line
  endings and put 2,700 lines of noise into a 3-line commit. Use the Edit tool.
  The repo is LF-normalised via `.gitattributes` (#197).
- **Never use PowerShell `Get-Content | Set-Content` on source.** It
  double-encodes non-ASCII (em-dashes became `â€”` and reached a commit). For
  scripted edits use Node with explicit `utf8`, cut by anchor not line number,
  and assert the match count.
- **`Measure-Object -Line` skips blank lines** — use Node for line counts.
- **Never filter a checker's output through `grep -v`**; it hides the result
  you needed.

### Testing
- **A test that accepts two shapes can't detect a shape error**, and **a fixture
  built on the wrong wire shape can't either**. Both happened: the Gemini CRLF
  bug (#170) and the thinking + `top_k` 400 (#171) were total failures with
  green tests. For provider transports, build fixtures from the provider's
  *actual* bytes and run at least one real request before calling it done.
- **Re-introduce the bug to prove a new test catches it.** One test passed with
  the bug present on first write.
- **Race tests need a delayed stub** — localhost resolves before the race.
- **Independent review per slice pays off.** Review agents found 3–4 real
  defects per usage slice, including ones argued to be fine.

### Prompt caching (fails silently — the bill just goes up)
- Nothing volatile in the system prompt; `{{time}}` in a preset re-breaks it every minute.
- Never put a cache marker on the last user turn (and never enable Anthropic's
  automatic top-level caching, which does exactly that).
- Guards: `routes/test-cacheprefix.js` and `providers/test-cachecontrol.js`. Run
  both before touching anything that builds `system`, `tools` or message content.

### Providers
- Anthropic `output_tokens` includes thinking; Gemini's excludes it. Anthropic
  `input_tokens` excludes cached; Gemini's includes it. `thinkingTokens` is
  `null` on Anthropic, which is not the same as 0.
- Anthropic rejects `top_k`/`top_p` with extended thinking; the guard drops them.
- **Claude 4.7 and later take no sampling parameters and no `budget_tokens`**
  (400 on any of them). `isCurrentGenerationModel` in `providers/anthropic.js`
  routes those models to a body with neither, and maps the thinking toggle to
  `{type: "adaptive"}` (#212). New model ids parse automatically; ids that
  don't parse are sent the old way.
- **Gemini 3.5 and later ignore `temperature`/`topP`/`topK`** (Google says a
  future generation will 400), **400 on prefill**, and deprecate
  `thinkingBudget` for `thinkingLevel`. `isCurrentGenerationModel` in
  `providers/gemini.js` sends them none of the three. Ignored params return
  200, so nothing would have shown the difference.
- Google terminates SSE lines with CRLF.
- **Never return `AppError.auth` (HTTP 401) for an upstream provider API-key error.**
  HTTP 401 from Solier's own API is reserved exclusively for Solier session expiry —
  `js/api-client.js`'s `on401Handler` immediately bounces the user back to the login
  screen. Every provider module (`anthropic.js`, `gemini.js`, `openai.js`, and any
  future provider) MUST map upstream 401/invalid-key responses to `AppError.provider`
  (HTTP 502) so the UI shows a clear key error without dropping the user's session.
- **OpenAI GPT-6+ (`gpt-6.2-sol`, `gpt-6-luna`, etc.) rejects `reasoning.effort: "none"`
  and `"minimal"`** — supported effort levels are `low`, `medium`, `high`, `xhigh`, and
  `max`, and sampling (`temperature`/`top_p`) is not accepted. `providers/openai.js`
  (mirrored in `js/util/model-rules.js`) drops stale incompatible effort values
  server-side so switching between GPT-5.1 and GPT-6+ never trips a 400.

### Frontend
- **The `styles/` link order in `index.html` is the cascade** — don't reorder.
- **Nothing inside `.modal-overlay` may use `transition: all`** — it delays the
  `visibility` flip and makes the modal unfocusable on open.
- `express.static` has no cache-busting: hard-refresh after CSS changes or you
  will "find" bugs that are already fixed.
- Re-rendering a focused textarea eats the caret — build once, mutate.
- Expression-name charset must stay in sync in five places:
  `prompts/tessera.js`, `prompts/expression.js`, `validateExpressionName` in
  `routes/avatars.js`, `js/util/expression-tags.js`, and the client guard in
  `saveExpression`.
- Don't rename element ids for a label change — it orphans stored data
  (persona "Speech" was relabelled "Voice", id stays `speech`).
- `normalizeBlocks` *appends* missing preset blocks on purpose; the user's order wins.
- `IMPLEMENTED_PROVIDER_IDS` ≠ valid provider ids.
- **Fixed persona model pins are edited only in Persona Editor, open chats bind strictly to `convo.personaId`, and custom personas soft-delete via `retired_at`.**
  `updateFixedPersonaPin()` was removed: switching models in chat, on the Chats
  page, or in `Models` never overwrites a Persona's `modelConfig`. When the
  governing persona is in `fixed` mode with a valid pinned model, the model
  pills (`#composerModelButton` and `#chatsModelBtn`) lock with `.is-pinned`;
  when a `fixed` pin is unset or deleted from `customModels`, the pill shows
  `.is-unset` and blocks sending until fixed. Inside a chat, read the host
  persona via `getConversationPersona()` (`js/state.js`), never `getActivePersona()`.
  Soft-retiring a custom persona (`POST /api/personas/:id/retire`, `retired_at`)
  keeps its permanent UUID, memories, and chats intact as read-only until
  restored (`POST /api/personas/:id/restore`); permanently retiring (`DELETE /api/personas/:id`)
  deletes personal unfiled chats and detaches shared Workspace/Project chats
  (`persona_id = NULL`, rendered as `"Former persona"` read-only archives).
- **`.context-menu-item.active::after` (`styles/models.css`) floats a `'✓'` on
  every active menu button.** Flex menu rows that render their own indicator
  (`.model-menu-row`, `.context-menu-check-item`) must reset
  `.context-menu-item.active::after { content: none; }` or they get duplicate
  checkmarks or layout gaps.
- **Author `display: flex` overrides the HTML `hidden` attribute.** Any flex
  container toggled with `.hidden = true` (such as `.editor-docked-panel`,
  `.editor-bottom-drawer`, or `.editor-bottom-drawer-wrap`) must pair with an
  explicit `[hidden] { display: none; }` rule so collapsed drawers/views actually hide.
- **Top-layer modal `<dialog>` (`showModal()`) makes outside DOM `inert`.** Any
  `popover="auto"` menu opened by a trigger inside a modal `<dialog>` (e.g.
  `#personaDialogLocalePopover` inside `#personaCardDialog`) must be mounted
  *inside* that `<dialog>` element so clicks reach its options.

### New machine
Setting up another computer (e.g. the laptop) to work exactly like the PC:
1. Install Git, Node.js (LTS) and the Claude desktop app; sign in to GitHub
   (`gh auth login`) so the private repo can be cloned and pushed.
2. Clone `tresbien-rai/solier`, then `cd server && npm install`.
3. Copy `server/.env` from the PC **by hand** (USB stick or a password
   manager — never email, chat or git). It holds `JWT_SECRET`,
   `ENCRYPTION_KEY` and the Google OAuth client. The values must match the
   PC's only if the PC's database is copied too; a fresh database (created on
   first start) works with any values.
4. Start the `server` preview, click dev login, and run `npm test` once.
5. The Claude memory on that machine starts empty. That's fine: the working
   rules are in `CLAUDE.md`.

### Local testing
- **Dev login:** set `ALLOW_DEV_LOGIN=true` (with `NODE_ENV=development`) in the
  gitignored `server/.env`, start the `server` preview (port 3457), click
  "Dev login (local)". The stub user has **no Drive token**, so Drive-backed
  features can't be exercised — that is why live checks are owed.
- **Real Google sign-in locally (test account), working since 2026-10-15.**
  A dedicated test Google account (no real data at stake) is signed into the
  browser pane; Claude never types its password. With it, Claude exercises
  real Drive features before merge — drive the API from the page with
  `fetch` (the pane has no file picker; build a `File` for `FormData`). It
  needs four things, all in place on the PC:
  - `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` in the local `.env` (the same
    OAuth client as Railway's; copy from Railway → Variables).
  - `GOOGLE_REDIRECT_URI=http://localhost:3457/api/auth/google/callback` in
    the local `.env`. **Not** the Railway address: that sends the login to the
    live site, which rejects it. The two environments differ on this one value.
  - That localhost URI listed under *Authorized redirect URIs* on the OAuth
    client, next to the Railway one. A missing one shows `redirect_uri_mismatch`.
  - **Who may sign in is decided by the server**, not Google: the
    `ALLOWED_EMAILS` variable (comma-separated) on Railway lists the user's
    main account and the test account. Outside development an empty list lets
    nobody in (fails closed); locally it can stay empty. Refused accounts land
    on the login screen with "doesn't have access" and leave no user row.
    With that in place the OAuth app can be *In production* rather than
    *Testing*, which ends Google's 7-day sign-in expiry (whose symptom was a
    Drive error until you signed out and back in). While it is still in
    *Testing*, the account must also be on the consent screen's test-user list.

  If the preview is still on the dev user, go to `/api/auth/google` directly.
  **Leave the preview running when handing the pane to the user:** if it's
  stopped, everything they try there fails with "Network request failed".
  The same account also works on the live Railway site (production database,
  separate user).
- The auth cookie doesn't survive a server restart; click dev login again.
- `npm start` doesn't auto-reload — restart after server edits.
- Rows seeded directly into the DB only appear after a browser reload.
- CSS transitions don’t advance while `document.hidden` is true, so a modal in
  a background tab reads `opacity: 0` even though its class and CSS are right.
- Clipboard writes throw `NotAllowedError` when the document isn’t focused, so
  copy-button toasts never appear in automated runs. That is not a bug.
- A browser-pane eval can time out while the page keeps executing; split long
  test chains into small evals.

### Cloud sessions (started from the mobile app)
- **cdnjs and Google Fonts are blocked**, so `marked` and `highlight.js` never
  load and the app stops at "marked is not defined". For a headless Playwright
  check, fetch the real files from npm (`npm pack marked@12.0.0 @highlightjs/cdn-assets@11.9.0`,
  which the sandbox allows) and serve them with `page.route(/cdnjs/, …)`, and
  fulfil `fonts.googleapis.com` / `fonts.gstatic.com` with empty `200` CSS so
  console errors stay at zero. A hand-written stub breaks the smoke harness's
  markdown check.
- **The session's git rules refuse remote branch deletes and force-pushes.**
  Merged session branches pile up on origin until the user deletes them. To
  reuse the session branch after a squash-merge, recreate it from
  `origin/main` and *merge* the old remote branch in (its content is already
  on `main`, so the PR diff stays clean) instead of force-pushing.
- **`server/src/db/test-dal.js` writes to the dev database**
  (`server/data/assistant.db`) and applies pending migrations there, so a
  dev server started afterwards logs "No pending migrations" even for a new
  one. Not a bug, but it makes "did my migration run?" misleading: check
  `schema_migrations` directly.
- Screenshots have been unreliable here; verify visuals with computed styles too.

---

## 10. Slice ID registry

Every piece of planned work gets an ID `PREFIX-NN` used in branch names,
commit messages, PR titles and its design doc. **Before inventing a prefix,
check it isn't here, then add it.** (Two features once both used `P-`.)

| Prefix | Feature |
|---|---|
| P0, P1, P2 | Phases 0–2 (P2-U = Phase 2 UX track) |
| WR | Workspace restructure + model de-sync |
| FC | File collaboration |
| OI | Orphaned images |
| CD | Confirm dialogs |
| CF | Chat files |
| SP | Scratchpad |
| CT | Context toggles |
| F, R, S | Refactor: fixes, restructure slices, stylesheet split |
| AP | Advanced prompts |
| TS | Streaming tool loop |
| SS | Session state |
| FP | File provenance (the design doc still says `P-`) |
| U | Usage measurement + account usage & spend dashboard (`U-01…09` shipped; `U-10` pricing sweep & catalog tags planned) |
| PC | Prompt caching |
| AX | Aux model |
| BR | Branding |
| UP | User profile (`UP-05/06` persona notes superseded by `MEM`) |
| PS | Persona sections |
| UIP | UI polish backlog |
| DOC | Documentation housekeeping |
| TT | Tool trail in history |
| PT | Persona traits |
| DF | Defaults v2 (starter persona Soli, unset model, v2 prompt architecture & workbench editor) |
| WS | Web search (Stage 1 provider-native + Gemini bridge; Stage 2 external search + `fetch_url`) |
| MM | Multimodal capabilities (capability metadata + Drive chat media, native PDFs, video/YT, image gen + vision QC, audio/TTS) |
| ST | Solier Studio (dedicated image/video/creative workspace alongside study — horizon) |
| SA | Persona-powered sub-agents (opt-in helper roster, parallel consults, Guest Cards, `@mention`) |
| OA | OpenAI provider (Responses API, tool loop, usage, Models tab & controls) |
| GW | OpenAI-compatible gateways (Chat Completions adapter for OpenRouter, Ollama, LM Studio, custom URL) |
| TL | Time & location awareness (opt-in persona clock, immutable message timestamps, coarse live location, triggers) |
| I18N | App UI localisation / multilingual UI (pre-i18n copy & tooltip audit, zero-build i18n engine, EN/KO/JA + 7 LTR languages) |
| MEM | Persona memory system, calling cards, chat reference, locked containers & `browse_solier` (`MEM-01…06` shipped; `MEM-07…08` refinements deferred) |
| CTX | Live chat context window gauge, per-chat context/usage breakdown & long-chat compaction / target retrieval (`CTX-01…03`) |
| EX | Avatar expression variety & history continuity across Main and Aux models (`EX-01`) |
