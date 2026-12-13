# Multilingual UI (i18n) & Pre-i18n Copy Audit — Design & Implementation Plan

> **Status (2026-12-13):** In progress — `I18N-01` (English copy audit & house conventions), `I18N-02` (core i18n engine, synced locale preference & CJK typography), `I18N-03` (`I18N-03a`/`03b`/`03c` complete English string extraction into `locales/en.json` + server `AppError` `i18nKey` plumbing), and `I18N-04` (`ko`, `ja` Wave 1 translations + desktop & phone CJK layout/typography pass) are complete; `I18N-05` (Wave 2: 7 remaining LTR locales) is next.

Arising from: the post-Multimodal feature milestone (Chats, Workspaces/Projects, Personas + 171-trait library + Profile + Expressions, Models across 3 providers, File Panel + Scratchpad + `CF-03`, Web Search, Time & Location Awareness, Multimodal, Prompt Preset Workbench, and Account/Danger Zone) and the 2026-12-11 planning discussion.

---

## 1. Problem & Goals

Solier now has a rich feature set across 57 frontend ES modules and a 1,277-line `index.html`, and almost every visible string is still hardcoded inline in English. Meanwhile, the last UI wording pass (`UIP-02` in `docs/UI_POLISH.md`) happened on 2026-11-11 — before the OpenAI provider, the Models/Profile/Settings redesigns, Web Search, Time & Location Awareness, Multimodal, QoL Passes 1–3, and `CF-03` landed.

Extracting and translating hundreds of labels, tooltips, and descriptions across 10 languages before cleaning up the English source copy would multiply every inconsistency, stale phrasing, or bit of internal jargon by 10.

**Goals:**
1. **Clean the English baseline first (`I18N-01`):** Audit every visible label, tooltip, help note, placeholder, empty state, modal, toast, and error message for consistency, accuracy, general naturalness, and appropriateness before freezing keys for translation.
2. **Fit Solier's zero-build ES-module stack:** Keep the frontend framework-free and build-step-free with a lightweight `js/i18n.js` module and static `locales/<lang>.json` files.
3. **Roll out in two deliberate waves (`I18N-04` → `I18N-05`):** Prove the engine, CJK typography, layout wrapping, and plural/interpolation rules on English (`en`), Korean (`ko`), and Japanese (`ja`) before translating the remaining 7 languages.
4. **Never break prompt caching or AI instruction quality:** Keep system/prompt assembly, trait prompt sentences, and immutable message timestamps in English while translating all user-facing UI surfaces cleanly.
5. **Enforce parity automatically:** Catch missing keys, orphan keys, empty strings, and mismatched `{placeholder}` variables in CI/tests before a translation ships.

---

## 2. Locked Decisions

### D1. Target 10 LTR Languages & Two-Wave Rollout
- **Wave 1 (core 3):**
  - `en` — **English** (`English`, canonical source & fallback)
  - `ko` — **Korean** (`한국어`)
  - `ja` — **Japanese** (`日本語`)
- **Wave 2 (7 additional LTR locales):**
  - `zh-Hans` — **Simplified Chinese** (`简体中文`)
  - `zh-Hant` — **Traditional Chinese** (`繁體中文`)
  - `es` — **Spanish** (`Español`)
  - `fr` — **French** (`Français`)
  - `de` — **German** (`Deutsch`)
  - `pt-BR` — **Portuguese (Brazil)** (`Português (Brasil)`)
  - `it` — **Italian** (`Italiano`)
- **Why two waves:** Validating `ko` and `ja` first tests CJK font pairing, compact-vs-expanded line wrapping, date/number formatting, and UI state re-rendering on real screens before multiplying string maintenance across 10 files. German (`de`) and French (`fr`) in Wave 2 also serve as an intentional stress test for longer European UI labels.
- **RTL intentionally deferred:** Right-to-left languages (e.g., Arabic, Hebrew) are left out of scope for v1 so we do not need to convert all 9 cascade-ordered stylesheets in `styles/` to CSS logical properties (`margin-inline-start`, `inset-inline-end`, etc.) or mirror directional drawers and icons right now. Recorded under §6 for future expansion.

### D2. Language Preference Storage & Detection
- **Synced to account + fast-boot `localStorage` cache:**
  - Persist `settings.ui_language TEXT DEFAULT NULL` in SQLite via numbered migration `028_ui_language.js` (`NULL` / `'auto'` means follow browser detection; otherwise one of the 10 supported BCP-47 tags).
  - Mirror the resolved or chosen locale into `localStorage` (`UiPrefs.language` / fast-boot key) so page reloads and the signed-out **Login screen** render immediately in the right language with zero flash of English.
  - **Reasoning:** Language is an account-wide identity/UX preference (unlike layout preferences such as sidebar width or Enter-to-send), so desktop and mobile stay in sync automatically while still loading synchronously before auth finishes.
- **First-visit browser detection:** Match `navigator.languages` (with regional mapping such as `zh-CN`/`zh-SG` → `zh-Hans`, `zh-TW`/`zh-HK`/`zh-MO` → `zh-Hant`, `pt` → `pt-BR`, `ko-*` → `ko`, `ja-*` → `ja`, etc.) against the 10 supported locales; fall back to `en` if none match.
- **UI surfaces:**
  - **Settings → Appearance:** Language selector listing `'Auto (browser)'` (localized) plus all 10 languages in their native autonyms (`English`, `한국어`, `日本語`, `简体中文`, `繁體中文`, `Español`, `Français`, `Deutsch`, `Português (Brasil)`, `Italiano`).
  - **Login screen:** Compact language selector so unauthenticated visitors can switch languages before signing in.

### D3. Boundary Between Translatable UI and English AI Prompts
Several features sit right on the boundary between user-facing UI and the text assembled into LLM requests. The split is locked as follows:

- **Translated (all user-facing UI):**
  - Navigation rail, top bar, contextual popovers (including Location popover), sidebar Recent/Pinned menus, and empty states.
  - Chat thread chrome, message headers/actions/info popovers, composer placeholders/attachments, live `UIP-10` tool progress disclosures, `Sources` strips, and Token Usage breakdown modal.
  - File Panel, Scratchpad, `+ New file` modal (`CF-03`), revision history, and context toggle labels.
  - Chats, Workspaces/Projects, Profile (`Basic details` field labels/placeholders + section controls), Settings (all 4 tabs + Prompt Preset Workbench chrome & block labels/descriptions), Models catalog, Add Model modal, and Model Detail Setting Cards.
  - Global `confirmDialog` / `promptName` modals, toasts, save-sync pill, and inline/banner error messages.
  - Persona Editor tabs, section headings/help text/placeholders (`js/persona-sections.js`), and **Persona Trait Library picker labels, group names, and localized short picker descriptions/previews** (`js/persona-traits.js`).
- **Kept in English (prompt invariants):**
  - All server-assembled structural blocks sent to models: `<operating_environment>`, `<capabilities>`, `<main_persona>`, `<user_profile>`, `<current_context>`, `##` Markdown headings, `"Reference context noted."`, `<tool_trail>`, and immutable `[Day YYYY-MM-DD HH:MM TZ]` user timestamps.
  - Assembled trait prompt sentences (`trait.text` in `js/persona-traits.js`) and Profile `<user_profile>` field keys.
  - **Reasoning:** Frontier models follow English structural scaffolding most reliably; keeping prompt fragments invariant guarantees prompt caching is never invalidated when switching UI language, and guarantees toggling UI language never silently alters an existing persona's behaviour. User-authored free text (custom persona prompts, workspace/project instructions, chat titles, profile notes) in any language is preserved verbatim.
- **Untranslated proper nouns & identifiers:**
  - The **Solier** brand wordmark (`Newsreader` Italic), AI provider names (`Anthropic`, `Google`, `OpenAI`), model IDs, and technical format/extension tags (`.txt`, `.md`, `JSON`, etc.).
  - Starter persona **Soli** keeps the name `Soli` (localized tagline/role at initial account seeding may be considered later, kept deferred for v1).

### D4. Server Errors & Legal Pages
- **Server errors:** Add optional `i18nKey` and `i18nParams` metadata on `AppError` (`server/src/utils/AppError.js`) for Solier's own user-facing errors (auth/allowlist refusal, Drive folder/auth errors, duplicate filename, validation limits, rate limits). `js/components/errors.js` translates matching keys cleanly in the active locale and falls back to `error.message`; raw upstream provider messages (Anthropic/Gemini/OpenAI errors) remain untouched inside collapsible **Technical details** so debugging stays accurate.
- **Legal pages (`/privacy`, `/terms` in `server/src/routes/legal.js`):** Stay in English for v1. Google Auth Platform verification reviews English legal disclosures, and translating binding privacy/terms text introduces accuracy risk. Revisit before any public multi-region release.

### D5. CJK & Multilingual Typography
- Keep Solier's existing 7 font families in `js/ui-prefs.js` (`Inter`, `Plus Jakarta Sans`, `Newsreader`, `Source Serif 4`, `Atkinson Hyperlegible`, `JetBrains Mono`, `System`) and append clean OS CJK fallbacks (`'Apple SD Gothic Neo'`, `'Malgun Gothic'`, `'Hiragino Sans'`, `'Yu Gothic UI'`, `'Microsoft YaHei'`, `'PingFang SC'`, `'PingFang TC'`, etc.) to every font stack right away.
- **Lazy-loaded CJK webfonts:** Dynamically inject/toggle a locale-specific Google Fonts `<link>` only when `ko`, `ja`, `zh-Hans`, or `zh-Hant` is active (`Noto Sans KR` / `Noto Serif KR`, `Noto Sans JP` / `Noto Serif JP`, `Noto Sans SC`, `Noto Sans TC` — or `Pretendard` / `Noto` pairings evaluated during `I18N-02`), so Latin-script users pay zero extra font download weight while CJK users get crisp sans and editorial serif pairings matching Solier's themes.
- **Dynamic `<html lang="...">`:** Always keep `document.documentElement.lang` synced to the active locale code (for example `ko`, `ja`, `zh-Hans`, `zh-Hant`, `pt-BR`) so browsers select the right Han/CJK glyph variants and screen readers announce text accurately.

### D6. Pre-i18n English Copy, Label & Tooltip Audit First (`I18N-01`)
Before any string is extracted into `locales/en.json`, run a structured audit over every visible label, tooltip (`title` and `popover="hint"` toggletips), help note, placeholder, empty state, modal, toast, and error across the app along four dimensions:
1. **Consistency:** Shared terminology across views (e.g., *Files* vs *File panel*, *Persona* vs *Assistant*, *Shared* vs *Global*), consistent sentence case, paired action names, and uniform ellipsis (`…`) usage on actions that open a modal/prompt.
2. **Accuracy:** Remove stale claims from earlier architectures (pre-refactor, pre-Multimodal, pre-OpenAI, pre-`CF-03`), ensure capability notes and error messages match real behaviour.
3. **Naturalness:** Replace mechanical, stiff, or internal-jargon wording (`"injected into"`, raw DB terms, awkward phrasing) with calm, concise human prose.
4. **Appropriateness:** Match Solier's quiet, thoughtful editorial study voice and keep labels, pills, and tooltips concise enough to survive translation expansion (especially in German/French and at `390px` phone width).

---

## 3. Technical Architecture (Zero-Build Vanilla ES Modules)

### Locale Storage & Key Schema
- Directory: `locales/` served statically by Express alongside `js/` and `styles/` (`en.json`, `ko.json`, `ja.json`, `zh-Hans.json`, `zh-Hant.json`, `es.json`, `fr.json`, `de.json`, `pt-BR.json`, `it.json`).
- Key structure: Shallowly namespaced dot-keys grouped by surface/domain (e.g. `common.*`, `nav.*`, `login.*`, `chat.*`, `files.*`, `chats.*`, `workspaces.*`, `personas.*`, `traits.groups.*`, `traits.items.*.label`, `traits.items.*.hint`, `models.*`, `profile.*`, `settings.*`, `errors.*`).
- Pluralization & interpolation:
  - Simple `{name}` / `{count}` placeholder substitution via `t(key, params)`.
  - Where singular/plural or count wording varies by language (especially Slavic/Romance/CJK rules), support `Intl.PluralRules`-backed sibling subkeys (`.zero`, `.one`, `.other`, etc.) via a helper so English (`1 turn` / `N turns`), Korean/Japanese (`N턴` / `Nターン`), and French/Portuguese (`0` vs `1` vs `N`) all sound natural.

### `js/i18n.js` Module
- `initI18n()`: Reads fast-boot cache / `navigator.languages`, loads `locales/en.json` as guaranteed fallback plus the active locale JSON (only one extra fetch when non-English), sets `<html lang="...">`, wires lazy CJK font `<link>` if needed, and translates static `index.html` nodes before revealing the UI.
- `setLocale(code, { persist = true } = {})`: Validates against the 10 supported codes (or `'auto'`), fetches the target JSON if not cached, updates `document.documentElement.lang`, updates CJK font `<link>`, writes fast-boot `localStorage`, runs `applyTranslations(document)`, notifies subscribed views/components to re-render dynamic DOM, and persists to `/api/settings` when authenticated and requested.
- `t(key, params)`: Resolves from active locale → `en` fallback → `key` (never throws or renders `undefined`), performing `{var}` interpolation.
- `renderInlineTemplate(el, template, tokenBuilders)`: Pure-DOM helper for mixed-markup templates with `{token}` element builders (no `innerHTML`; preserves translator clause reordering).
- `applyTranslations(root = document)`: Scans `[data-i18n]` (`textContent`, plus safe inline tag attributes `data-i18n-code`, `data-i18n-strong-key`, `data-i18n-em`), `[data-i18n-placeholder]`, `[data-i18n-title]`, `[data-i18n-aria-label]`, and `[data-i18n-alt]`.
- **Locale-aware `Intl` formatters:** Expose `formatDate`, `formatTime`, `formatRelativeTime` (`Intl.RelativeTimeFormat`), and `formatNumber` (`Intl.NumberFormat`), wiring them cleanly into `js/util/format.js` (`formatTimeAgo`, `formatFileSize` units if needed, token counts) and `js/util/time.js` (`formatMessageTimeDisplay` respecting the active UI locale rather than falling back to OS-only formatting when the user switches Solier's language).

### Guardrails & Automated Verification
- **`tests/i18n.test.js` (Node test):**
  - Validates every `locales/*.json` parses cleanly as UTF-8 JSON.
  - Asserts zero missing keys and zero orphan/extra keys relative to `locales/en.json`.
  - Asserts zero empty string values and exact `{placeholder}` variable parity across all 10 locales.
- **Invariants from `docs/PROJECT.md` §9:**
  - Never rename DOM element IDs or stored DB IDs when updating labels.
  - Keep `<html lang>` synced whenever the locale changes.
  - Re-rendering views on locale change must preserve focused inputs or avoid running mid-edit (update cleanly from the Settings/Login picker).

---

## 4. Pre-i18n Copy Audit Batches (`I18N-01`)

To keep review lightweight and thorough, `I18N-01` runs as 7 structured view-by-view batches (reviewed 2–3 batches at a time):

| Batch | Scope | Key Files |
|---|---|---|
| **1. Global Shell & Chrome** | Login screen, Navigation Rail, Recent/Pinned context menus, Global `confirmDialog`/`promptName` modals, Toasts, Save-sync pill, Error banners | `index.html`, `js/rail-recent.js`, `js/components/*` |
| **2. Chat Workspace** | Chat thread empty/welcome states, Contextual top bar (incl. Location popover), Message headers/actions/info popover, Composer, Attachment tray, `UIP-10` Tool progress, `Sources` strip & Token Usage modal | `index.html`, `js/chat/*`, `js/status-bar.js`, `js/views/usage-panel.js` |
| **3. File Panel & Scratchpad** | File browser, `+ New file` modal (`CF-03`), Editor/Viewer controls, Scratchpad + Save as file, Revision history & Context toggles | `index.html`, `js/file-panel/index.js` |
| **4. Chats & Workspaces** | Chats directory (Next-chat strip, search/filters, group headers, menus) & Workspaces/Projects list + container detail view | `index.html`, `js/views/chats.js`, `js/views/workspaces.js` |
| **5. Personas & Traits** | Personas grid/cards, Persona Editor (3 tabs), Trait Picker labels/tooltips/empty states, Persona Profile fields & Expression modal | `index.html`, `js/views/personas.js`, `js/views/persona-traits-editor.js`, `js/persona-sections.js`, `js/persona-traits.js` |
| **6. Models** | Models catalog, capability pills, Add Model modal (Browse/Manual) & Model Detail Setting Cards (`modelParamRules` descriptions & `popover="hint"` toggletips) | `index.html`, `js/views/models.js`, `js/model-layer.js` |
| **7. Profile, Settings & Presets** | Profile page (`Basic details` + sections + preview), Settings (Appearance, Files/Context, Advanced, Account + Danger Zone) & Prompt Preset Workbench | `index.html`, `js/views/profile.js`, `js/views/settings.js`, `server/src/utils/userProfile.js` |

**Audit workflow per batch:** Inspect all visible strings and tooltips in code → present a compact *Location · Current · Proposed · Reason* table for user sign-off → apply approved edits cleanly and verify English copy in-browser before starting string extraction. The locked UI copy house conventions (US English, sentence case, natural contractions, punctuation/units, and plain terminology) are recorded under **UI Copy Conventions** in [`CLAUDE.md`](../../CLAUDE.md).

---

## 5. Planned Slices

| Slice | Scope | Status / Notes |
|---|---|---|
| **`I18N-01`** | **Pre-i18n Copy, Label & Tooltip Audit (English baseline):** 7-batch view-by-view audit across `index.html`, `js/`, and user-facing server error/profile strings; align consistency, accuracy, naturalness, and tone before extracting keys; record standing UI Copy Conventions in `CLAUDE.md`. | ✅ Done |
| **`I18N-02`** | **Core i18n Engine, Locale Pref & Typography:** `js/i18n.js`, `locales/en.json` loader + fallback, `migration 028_ui_language.js` + `localStorage` fast-boot cache, browser auto-detect, Language picker (Settings → Appearance + Login), `Intl` formatters in `format.js`/`time.js`/`model-layer.js`, OS CJK fallbacks + lazy CJK webfont loader, and `tests/i18n.test.js`. | ✅ Done |
| **`I18N-03`** | **English String Extraction (`locales/en.json`):** Split into reviewable PRs:<br>• `I18N-03a` ✅: `index.html` static markup (`data-i18n*`), global chrome, components, chat thread/composer, file panel, and shared utils (`js/components/*`, `js/chat/*`, `js/file-panel/index.js`, `js/util/*`).<br>• `I18N-03b` ✅: Views (`chats`, `workspaces`, `models`, `profile`, `settings`, `usage-panel`) + Settings dynamic status notes + server `AppError` `i18nKey` mappings.<br>• `I18N-03c` ✅: Personas editor, sections, and 171-trait library picker labels/groups/descriptions.<br>Zero visible change in English; full `i18n.test.js` + server suite + live browser checks pass. | ✅ Done (`I18N-04` Wave 1 `ko`/`ja` next) |
| **`I18N-04`** | **Wave 1 Translations (`ko`, `ja`) + Layout/Typography Pass:** Author `locales/ko.json` and `locales/ja.json`, pass `tests/i18n.test.js`, and visually verify every major view on desktop (`1280×900`) and phone (`390×844`) for CJK font rendering, button wrapping, truncation, and date/plural formatting. | ✅ Done |
| **`I18N-05`** | **Wave 2 Translations (7 remaining LTR locales) + QA:** Author `zh-Hans.json`, `zh-Hant.json`, `es.json`, `fr.json`, `de.json`, `pt-BR.json`, `it.json`; run `tests/i18n.test.js` across all 10 locales and perform a desktop/phone overflow check in German (`de`) and French (`fr`). | Planned |

---

## 6. Deferred / Horizon

- **RTL layout support:** Convert directional CSS properties (`margin-left`/`right`, `padding-left`/`right`, `left`/`right`, drawer slide animations, and directional SVG icons) across `styles/` to logical properties (`*-inline-start`/`end`) if Arabic or Hebrew is added later.
- **Localized `/privacy` and `/terms` pages:** Keep legal documents English-only for v1; translate and legally review before a public multilingual launch.
- **Localized starter persona `Soli` tagline/role:** Keep `Soli` and its starter copy in English for v1 (`server/src/db/starterDefaults.js`), optionally localizing new-account seeding later.
