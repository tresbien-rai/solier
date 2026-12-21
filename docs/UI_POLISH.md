# UI polish backlog

Things noticed in passing that are worth fixing but did not belong to the slice
that found them. Not a bug tracker — items here are cosmetic or copy-level, and
anything that breaks behaviour should be fixed where it is found instead.

---

## UIP-01 — Preset editor: the font changes mid-block

**Status:** done (2026-11-11). Raised 2026-09-16.

Reading a preset block top to bottom, the typeface changes partway down. The
block's description and conditional note render in Inter at 12px; the editable
text box directly beneath them renders in monospace. So the moment you click in
to write, you are typing in a different font from every other field in the app.

Measured in the running app (`.preset-block-text` vs `.preset-block-desc`):

| | font-family | size |
|---|---|---|
| block description | Inter | 12px |
| block text box (and its placeholder) | Fira Code → Consolas → monospace | 12px |
| every other textarea in the app | Inter | 14px |

The rule is `styles/forms.css`, `.settings-section .preset-block-text`, which
sets `font-family: var(--font-mono)` and `font-size: var(--text-xs)`.

Worth noting what is **not** the problem, since it is the obvious suspect: the
placeholder and the typed value have identical computed styles. The built-in
prompt is shown as the textarea's `placeholder` attribute, so empty and filled
states use the same font. The jump is between the *prose around the box* and the
*box*, not between two states of the box.

There is a defensible reason the box is monospace — prompt text is whitespace-
sensitive and the block's content is arguably code-like. But it is the only
monospace field in the app, and it is two points smaller than every other field,
which reads as an accident rather than a decision.

### A second, quieter problem

`--font-mono` is `'Fira Code', 'Consolas', monospace`, but **Fira Code is never
loaded**. `index.html` fetches only Inter from Google Fonts. So the editor
renders in whatever the visitor happens to have installed — Consolas on Windows,
something else on macOS, a generic monospace on Linux. The app looks different
on different machines in exactly one place, and nobody chose that.

Either load the font or stop naming it.

### Resolution (shipped 2026-11-11)

- `.settings-section .preset-block-text` now uses `var(--font-main)` at `var(--text-sm)` (`14px`), matching every other prose textarea in the app.
- `index.html` loads `JetBrains Mono` from Google Fonts and `--font-mono` resolves to `'JetBrains Mono', 'Fira Code', 'Consolas', monospace`.
- The **Solier** brand wordmark (`.login-title` and `.rail-brand` at the top of the section rail) is set in **Newsreader Italic** (`--font-brand: 'Newsreader', Georgia, serif`).
- Added a device-local **Font** picker (`Inter`, `Jakarta Sans`, `Newsreader`, `Source Serif`, `Atkinson`, `JetBrains Mono`, `System`) and **Font Scope** toggle (`Whole app` vs `Chat & prose only`) in Settings → Appearance (`UiPrefs.fontFamily` / `UiPrefs.fontScope`).


---

## UIP-02 — A wording pass over the whole UI

**Status:** done (2026-11-11). Raised 2026-09-16.

Copy has accumulated slice by slice, each written in the moment. Labels, help
text, placeholders and empty states have never been read end to end as one
voice, and several were written before the feature around them settled.

### Resolution (shipped 2026-11-11)

- **Persona section teaching placeholders & help text (`js/persona-sections.js`, `index.html`):** Rewrote the six section help lines and placeholders (`Personality`, `Voice`, `Expertise`, `Relationship`, `Background`, `General guidance`) so each example models concrete, drift-resistant character direction, and updated the section intro and `General guidance` help text to reflect the `PT-05` trait picker + prompt text drawers instead of referring to `"boxes"`.
- **Stale & inaccurate strings fixed (`index.html`, `js/chat/thread.js`):**
  - Updated the welcome empty states in `index.html` and `js/chat/thread.js` to point to **Models** (without the obsolete sidebar/hamburger reference) and escaped `assistantName`.
  - Updated the persona avatar upload note from `"Stored locally in your browser"` to `"PNG, JPG, GIF, or WebP up to 5 MB. Synced with this persona across your devices."`
  - Updated the File panel mode note in Settings → Appearance to reference the top-bar **Files** activity dot rather than the retired right-edge tab.
  - Removed the legacy hardcoded `[expression: happy]` paragraph from `#systemPrompt` in `index.html` and simplified `#messageInput`'s placeholder to `"Write a message…"`.
- **Profile, Trait Editor, Workspaces & Models copy (`js/views/profile.js`, `server/src/utils/userProfile.js`, `js/views/persona-traits-editor.js`, `js/views/workspaces.js`, `js/views/models.js`, `js/main.js`):**
  - Refined `SUGGESTED_SECTIONS` placeholders and Profile intro/delete confirmation.
  - Polished trait editor empty states, tooltips, workspace/project instruction placeholders (replacing `"injected into"` jargon), and toast/validation messages.
  - Unified form labels, headings, and modal controls to sentence case across Settings, Persona Editor, Expression Modal, and Add Model Modal.

---

## UIP-03 — Enriched navigation rail & active/recent chat context

**Status:** done (2026-11-12). Raised 2026-09-16; finalised & shipped 2026-11-12.

Since WR-07 moved all lists into the main area, `<aside class="sidebar">` holds
only 6 rail buttons (~248px tall) inside a `240px`–`640px` drag-resizable column
(~80% empty vertical space), and offers no direct way back to an open
conversation after visiting `Models`, `Personas`, `Profile`, or `Settings`
(clicking `Chats` opens the unfiled list instead, and a chat filed inside a
Workspace or Project does not appear in `Chats` at all). The **Solier**
wordmark at the top of the rail already shipped in UIP-01.

Scope: the side rail only. The top bar is UIP-04; the Chats page is UIP-08.

### How it was decided

Prototyped iteratively (v1–v6 HTML mockups). Layouts A (*Stacked*), B (*Recents
first*), and C (*Compact*) were compared, along with flat vs grouped Recent
lists and custom icon drafts (quill pen variants, open folder tab proportions,
and personas deck/silhouette variants). The user locked the v6 design on
2026-11-12.

### Decisions

- **D1 — Layout (variant C, Compact, with split footer).** Top to bottom:
  1. Compact header: the **Solier** wordmark (`Newsreader` Italic) with a 25px
     accent quill **New chat** button on its right (and `×` beside it on mobile).
  2. Top 4 sections (`Chats`, `Workspaces`, `Personas`, `Models`).
  3. Divider + **Recent** heading, filling the middle space and scrolling
     inside itself.
  4. Separated bottom footer anchored above the bottom edge: `Profile` and
     `Settings`.
- **D2 — Width: resizable, not fixed.** Default **220px**, drag-resizable
  between **200px** and **360px**; double-clicking the edge resets to 220.
  The desktop seam uses a single `1px` hairline on `#sidebarResizeHandle` that
  highlights to `3px` `--accent` on hover/drag (no double border). The width
  stays device-local (`UiPrefs.sidebarWidth`).
- **D3 — Recent shows chats from every home, and always keeps the open chat.**
  Shows the 8 most recently active chats across Unfiled, Workspaces, and
  Projects. If the currently open conversation (`state.activeConversationId`)
  falls outside the top 8, it is still kept in the 8-item list so navigating to
  `Models`/`Settings`/`Profile` never loses the way back to the active chat.
- **D4 — Recent style: Grouped (default) or Flat list (`UiPrefs.recentStyle`).**
  User preference in Settings → Appearance:
  - **Grouped by workspace (default):** One header per Workspace (`Open folder`
    icon + Workspace name). Direct Workspace chats come first, followed by muted
    `› Project name` subheaders and their chats. Unfiled chats get an
    **Unfiled** header with the chat-bubble icon. Groups sort by newest chat.
  - **Flat list:** Strict chronological list with a muted second line showing
    `Workspace › Project` (or `Unfiled`).
- **D5 — Each row: persona avatar and title.** Uses `personaAvatarHTML` (image
  or emoji) beside the ellipsis-truncated chat title; full title + home path
  show on hover (`title`).
- **D6 — The open chat** is marked with a 2px accent bar placed directly under
  the centre of its group's header icon (`left: 16px` under the `14px` icon at
  `10px`; `left: 4px` in Flat mode), plus a faint accent tint behind the row
  (~10% accent on dark themes, ~7% on light themes via `color-mix`). Hover keeps
  the plain `--bg-tertiary` background, so a hovered row never looks like a
  second open chat. Stays marked across all section views.
- **D7 — No "All chats" link.** Making the Chats page hold every chat is UIP-08.
- **D8 — Bigger targets.** On desktop, section rows are 36px tall and chat
  rows ≥34px. In the phone drawer (`< 768px`), every tappable item (sections,
  chats, New chat, close) is ≥44px.
- **D9 — No Recent block when there are no chats.** The divider and Recent
  block stay hidden while zero chats exist and return with the next new chat.
- **D10 — The rail's scrollbar** is slim (8px), arrow-less, with a track in
  `--bg-secondary` and `--scrollbar-thumb` revealed on hover, scoped to
  `.rail-recent-scroll`.
- **D11 — Icons.**
  - **Profile and Personas:** Profile takes a single-person outline (a future
    post-polish pass will allow a user-uploaded profile avatar to replace this
    icon); Personas takes the **Wider card carousel** (`13px` character card
    flanked by deck lines on each side).
  - **Workspaces:** **Open folder with bigger tab** (`24×24`, no background
    rect), shared by the `Workspaces` nav item and Workspace Recent headers.
  - **Chats:** Compact chat bubble (~20% shorter), shared with the `Unfiled`
    Recent header.
  - **New chat:** `25px × 25px` **G5 low-notch squiggle** quill path in
    `--accent`.
- **D12 — Phone.** The drawer shows the same rail, Recent included. Tapping a
  chat opens it and closes the drawer.

### Build notes

One slice, one PR. Keep the drag-resize in `js/sidebar.js` and change its
limits (200–360px) and default (220px). Recent lives in `js/rail-recent.js`
and re-renders whenever the conversation list, active conversation, workspace,
or persona avatar changes.

---

## UIP-04 — Contextual top status bar & section header cleanup

**Status:** shipped (2026-11-12; decisions locked from `uip04_topbar_mockup_v2.html`).

`renderTopBar` previously showed the Persona dropdown, Model dropdown, and
Floating Avatar toggle **only when not in a chat** (cluttering `Models`,
`Settings`, `Profile`, `Workspaces`), and hid the Persona indicator when in a
chat. Meanwhile `#avatarToggleBtn` reused the single-person outline icon now
claimed by `Profile` in the rail footer.

Locked decisions (signed off from `uip04_topbar_mockup_v2.html`):
- **D1 — Stacked Title + Meta in chats (`mainView.type === 'chat'`):** `.status-bar`
  shows only inside chats (`hidden` outside chats). Left side holds the active
  persona avatar (`30px` / `26px` on mobile, opens Persona popover), **Chat Title**
  (clickable to rename), and a meta line below (`Persona Name · Workspace › Project`
  or `Chats (unfiled)`, each segment clickable). Right side holds chat-scoped tools:
  `View request` (dev mode only), **Avatar PIP**, and **Files** (with activity dot /
  muted non-loaded count).
- **D2 — Distinct Avatar PIP icon:** `#avatarToggleBtn` uses a `22px` centered
  framed-portrait icon with a broken top-right corner gap and 4-point sparkle,
  clearly distinct from the rail footer `Profile` icon.
- **D3 — Usage counter moved near the composer:** Remove `.status-center` from the
  top bar so long chat titles never collide. Place `#statusTokensBtn` in a quiet
  `.composer-footer` row directly beneath `.composer-field` formatted as
  `Usage: <count>` (alongside the synced Enter/Shift+Enter hint on desktop, visible
  on mobile too). Clicking opens the breakdown modal titled **Token Usage (This chat)**.
- **D4 — Clean non-chat section headers (no duplicate mobile title):** Outside chats,
  desktop hides `.status-bar` completely (`>= 768px`). On mobile (`< 768px`), each
  section header (`.section-head`, `.models-head`) and sub-page back row embeds an
  inline `☰` drawer button directly beside the page `<h1>` / back crumb rather than
  rendering a separate mobile top bar that duplicates the title.
- **D5 — `Chats` page "next chat" controls & Quill `New chat` button:** Row 1 holds
  `Chats` + a primary `New chat` button carrying the `G5 low-notch squiggle` quill
  icon. Row 2 holds a `.chats-next-strip` utility bar (`Next chat starts with` +
  Persona & Model selector pills) so mobile never wraps `New chat` below dropdowns.
- **D6 — Unified section alignment:** Harmonize `#messagesContainer` top padding
  on `.section-view` / `.container-page` with `.main-view-panel`, and standardize
  `.section-head` / `.models-head` height and bottom margin so every section title
  (`Chats`, `Workspaces`, `Personas`, `Models`, `Settings`, `Profile`) lands on the
  exact same baseline on both Desktop and Phone.

---

## UIP-05 — Persona editor sub-tabs, live card preview & fixed-model picker

**Status:** shipped (2026-11-13; decisions locked from `uip05_persona_editor_mockup_v3.html`). Raised 2026-11-11.

`#personaEditView` previously stacked every section into one long vertical scroll, leaving the live WYSIWYG Persona Card preview buried inside `#personaAvatarSection` where it could not be seen while editing `Name`, `Tagline`, or `Role`, and selecting `Fixed` under Model pinned whatever global model happened to be active with no inline picker.

Locked decisions & implementation (`feat/uip-05-persona-editor`):
- **D1 — 3-Tab Strip (`#personaEditTabs.settings-tabs`):** `Identity & Prompt` (`identity`) | `Avatar & Expressions` (`avatar`) | `Defaults & Capabilities` (`defaults`). Opening a persona via `editPersona()` resets to `Identity & Prompt`; background `updateUI()` calls keep the current tab open. `showSettingsTab()` in `js/views/settings.js` is scoped to `#settingsView .settings-tab` so both tab strips stay independent.
- **D2 — Separate desktop WYSIWYG card preview (`>= 768px`):** Standalone `.persona-live-aside` / `.persona-live-card` positioned as a sibling beside `#personaIdentitySection` (Tab 1, with `Change portrait →` button) and beside `#personaAvatarSection` (Tab 2) — not nested inside `.settings-section` — while `Character & prompt` and `Expressions` span full editor width underneath. Keystrokes in `Name`, `Tagline`, and `Role` sync in real time without resetting `<img>` via `dataset.avatarKey`.
- **D3 — Phone Strip A (`< 768px`):** Compact `#personaPhoneStrip` pinned above `#personaEditTabs` featuring a `94×94px` portrait with `Edit art →` / `Identity →` tucked directly beneath it, live name + role chip + 2-line clamped tagline + art-type label, and `Shared model` / `Fixed · <Model>` indicator. Desktop `.persona-live-aside` cards hide on phone to avoid duplicate previews, and mobile tab spacing fits `390px` viewports cleanly (scrolling inside the tab strip on narrower widths with zero page overflow).
- **D4 — Inline Fixed-model picker (`Defaults & Capabilities → Model`):** Selecting `Fixed` reveals `#personaFixedModelBox` with `#personaFixedModelBtn` (provider badge + model display name + optional `no key` pill) opening a grouped popover menu (`showPersonaFixedModelMenu`, supporting `catalogProviders` filtering + `Show all providers` + `Manage models…`), plus `Edit model profile in Models →` (`#personaEditModelsLink`) navigating straight to `{ type: 'models', detail: { provider, model } }`. Choosing a model updates `persona.modelConfig` and calls `applyPersonaModelSettings()` immediately so keystroke autosaves never revert the pick.

---

## UIP-06 — Component UX, design system hygiene & accessibility

**Status:** shipped (2026-11-13, #237; Persona card actions Option A locked). Raised 2026-11-11.

Quick wins and structural CSS/DOM hygiene from the 2026-11-11 audit (`feat/uip-06-polish`):
- **Workspace & Project auto-save:** replaced `#cpSave` in `js/views/workspaces.js`
  with debounced (300ms) auto-save (`scheduleContainerSave` / `commitContainerSave`)
  and `flushContainerSave()` invoked from `renderMainView()` in `js/router.js`,
  showing `#cpSaveStatus` (`Saved` / `Saving…` / `Name is required to save` / `Failed to save`).
- **Persona grid card actions (Option A):** `.persona-tile-open` (portrait +
  caption) activates the persona (`activatePersona`) and stays on the grid,
  while a persistent `.persona-tile-actions` footer holds `Chat` (`chatWithPersona`)
  and `Edit` (`editPersona`), and `.persona-tile-menu` (`⋯`) reveals on hover,
  `:focus-within`, and `:focus-visible` (always visible on touch/phone).
- **Onboarding empty state:** rendered clickable `Go to Models` (`#welcomeModelsBtn`)
  in `.welcome-message` when `!hasApiKey`, calling `navigate({ type: 'models' })`.
- **Button system consolidation & dead CSS cleanup:** standardized `.btn`,
  `.btn-pill`, `.btn-sm`, `.btn-primary`, `.btn-soft-accent`, `.btn-secondary`,
  `.btn-danger`, `.btn-danger-outline`, and `.btn-danger-quiet` in
  `styles/buttons.css`; fixed `#copyRequestBtn` in `index.html` (`modal-btn primary`
  with `type="button"`); removed dead pre-WR-07 CSS selectors across `base.css`,
  `buttons.css`, `forms.css`, `models.css`, and `views.css`.
- **CSS & accessibility fixes:**
  - Fixed undefined `var(--border)` → `var(--border-color)` on Markdown tables and
    `<hr>` dividers in `styles/chat.css`.
  - Replaced all 21 `transition: all` declarations across `styles/` (including
    `.sidebar-overlay`, `.floating-avatar`, `.avatar-image`, and `#modelModal`
    buttons/cards) with explicit property lists.
  - Added `role="button" tabindex="0"` + `Enter`/`Space` handlers on
    `.conversation-info`, `.model-card-open`, `.ws-info`, `.project-info`, and
    `[data-persona-open]`; converted `#personaEditBack`, `#presetEditorBack`,
    `.cp-crumb`, and `.breadcrumb-seg` to native `<button type="button">` elements;
    added `aria-label`s to `⋯` row/card menus; and revealed hover-only controls
    (`.persona-tile-menu`, `.attachment-image-wrapper .download-btn`) on
    `:focus-within` / `:focus-visible`.

---

## UIP-07 — Colour themes & light/dark surface polish

**Status:** shipped (2026-11-16; palette & tactile shadow decisions locked from `theme_palette_proposals.html`). Raised 2026-11-11.

Curated 4 Light + 4 Dark colour system on `feat/uip-07-themes` (`styles/tokens.css`, `styles/base.css`, `styles/buttons.css`, `styles/forms.css`, `styles/chat.css`, `styles/file-panel.css`, `styles/models.css`, `styles/system.css`, `styles/views.css`, `index.html`, `js/ui-prefs.js`, `js/dom.js`, `js/main.js`):
- **Parchment as `:root` default + 4/4 Light/Dark balance:**
  - **Light (4):** `Parchment` (`parchment`, default — warm cream `#f4ede0` + terracotta `#9c4a2f`), `Alabaster` (`alabaster` — neutral gallery `#f5f6f8` + cobalt `#3b5bdb`), `Camellia` (`camellia` — soft petal-linen `#f8f1f3` + carmine `#a83258`), `Celadon` (`celadon` — botanical sage-mist `#eef3ef` + deep jade `#2d6a4f`). Default highlight.js stylesheet in `index.html` is `hljsLight`.
  - **Dark (4):** `Espresso` (`espresso` — roasted umber `#1b1714` + amber `#d98a4b`, dark twin to Parchment), `Nocturne` (`nocturne` — deep ink-slate `#181b24` + periwinkle `#7b84f7`), `Verdant` (`verdant` — deep pine `#161f19` + sage-emerald `#57b889`), `Abyssal` (`abyssal` — sea-slate `#101b24` + seafoam `#3bbbc9`).
- **Shelved `Custom` OKLCH builder & `localStorage` migration:** removed the custom palette engine and controls from Appearance settings for now; `UiPrefs.load()` and `applyTheme()` migrate legacy theme IDs (`midnight`/`slate` → `nocturne`, `forest` → `verdant`, `ocean` → `abyssal`, `light` → `alabaster`, `rose` → `camellia`, `custom`/`.accent` → `parchment` or `espresso`).
- **Subtle tactile shadows & button height parity:** added `--shadow-xs`, `--shadow-btn`, and `--shadow-btn-secondary` tokens plus `:active` press feedback on `.btn`, `.modal-btn`, `.section-new-btn`, `.section-secondary-btn`, `.persona-tile`, `.param-card`, and `.model-card`; changed `.modal-btn` from `border: none` to `border: 1px solid transparent` so Primary and Secondary buttons share identical heights and baseline alignment across all themes.
- **Light/dark surface & contrast fixes:** added theme-aware `--warning`, `--error`, `--on-error`, `--success`, `--info`, `--diff-add`, `--diff-del`, `--surface-tint`, and `--surface-tint-strong` tokens; replaced hardcoded `rgba(0,0,0,...)` in `styles/chat.css`, `#3fb950`/`#f85149` in `styles/file-panel.css`, and `#fff`/`white` on `.stop-button`, `.critical-banner-action`, and `.key-popover-save` with `--on-error`/`--on-accent`; added themed `::selection` styling in `styles/base.css` and updated `.rail-chat-row.open` light-theme selectors for `:root:not([data-theme])`.

---

## UIP-08 — The Chats page holds every chat

**Status:** shipped (2026-11-16; decisions locked from `uip08_chats_page_mockup.html`). Raised 2026-11-12.

Found while designing UIP-03: a rail link to "All chats" would have led to the
Chats page, which previously listed only unfiled chats, grouped by persona. The
user's idea: give the Chats page the same treatment as the rail's Recent list,
so it becomes the place where every chat lives, organised by Workspace and
Project. New chats can be started there when the user doesn't need the
Workspace or Project pages.

This reverses the Workspace Restructure rule that the Chats tab shows only
unfiled chats (`docs/design/WORKSPACE_RESTRUCTURE.md`, Issue 1). That rule
exists because a Workspace chat opened from the Chats tab used to show the
wrong location in the UI. The new page is a *view* of every chat, and nothing
moves between homes, so it is allowed because `switchConversation` sets
`state.activeWorkspaceId` and `state.activeProjectId` from the chat itself (just
as the rail does).

Locked decisions & implementation (`feat/uip-08-all-chats`, `js/state.js`, `js/views/chats.js`, `styles/views.css`):
- **D1 — Option A (Organised by Home, inline Persona identity):** Lists every
  chat across Workspaces (direct chats first, then collapsible `› Project`
  sub-groups) and `Unfiled`, sorted by most-recent activity. Empty Workspaces and
  Projects are omitted from the list; every row shows its persona avatar +
  `"<Persona> · <timeAgo>"` metadata and `⋯` menu.
- **D2 — Top 4 + stepped +10 expansion + `Show less`:** Replaces the fixed-height
  nested scrollbox with a default cap of 4 rows per container/sub-group,
  revealing `+10` rows per click (`Show 10 more (N left)…` / `Show N more…`) plus
  a quiet `Show less` button to return to 4.
- **D3 — Live search & persona filter pills:** `#chatsToolbar` provides live
  filtering by chat title, workspace, project, `unfiled`, or persona name while
  preserving input focus, alongside persona filter pills when `>= 2` personas
  exist. Active filtering bypasses the 4-row cap and collapsed state.
- **D4 — Starting new chats (`Strip + Group "+ New"`):** `.chats-next-strip`
  adds an `In: <Home> ▾` popover listing `Unfiled` and every Workspace/Project
  (including empty containers so first chats can start from `Chats`) to control
  where the top-right `New chat` button lands, while each Workspace/`Unfiled`
  header (`+ New chat`) and `› Project` header (`+ New`) can start a chat
  directly in that home. The rail `New chat` button stays unfiled.

---

## UIP-09 — Settings redesign & app-wide font-switching stability

**Status:** shipped (2026-11-24; Option A + self-themed swatches locked from interactive prototype).

Redesigned `#settingsView` across all four tabs (`Appearance`, `Files`, `Advanced`, `Account`) and eliminated layout jitter when switching fonts across the app (`feat/uip-09-settings-polish`, `index.html`, `js/main.js`, `js/ui-prefs.js`, `styles/tokens.css`, `styles/base.css`, `styles/forms.css`, `styles/system.css`, `styles/buttons.css`):
- **Structured Setting Cards & Rows (Option A):** Replaced stretched full-width flex buttons and italic-accent `.section-note` paragraphs with grouped `.setting-card` surfaces, calm `--text-muted` descriptions, subtle inline `This device` / `Synced` pills, compact right-aligned segmented controls (stacking cleanly on phone), and accessible `role="switch"` toggle switches.
- **Self-themed 4×2 Theme Grid & 4-col Font Grid:** Replaced flex-wrapped theme/font rows (which stretched orphan items on row 2/3) with explicit CSS Grids (`4×2` Light/Dark desktop, `2×4` phone for Themes; `4-col` desktop, `2-col` phone for Fonts). Each theme tile wears its own palette background, border, text ink, and solid accent dot.
- **Tactile Files Stepper, Unified Advanced & Compact Account:** Replaced the native `<input type="number">` spinner on Files with a `− / N / +` stepper (`Off` at `0`, `1 turn` / `N turns`), tightened Advanced Automation/Presets copy, unified `Import…` / `+ New preset` / `Assemble now` / `.preset-action` onto `32px` `.btn-sm` pills, and replaced the `720px` `Sign out` bar with a compact Account identity card.
- **App-wide Font-Switching Stability & Alignment:** Added `--font-adjust: 0.54` (`font-size-adjust` with `@supports` fallback), explicit `line-height` on base controls and fixed `40px` height on `.settings-tabs`, `text-box: trim-both cap alphabetic` (`.ui-btn-label`) for optical vertical centering across fonts, `scrollbar-gutter: stable` on `.main-view-panel` (eliminating the `7px` horizontal tab jump), mobile tab fit on `390px`, fixed `.settings-section .checkbox-row` specificity, and removed dead `#settingsModal` CSS.

---

## UIP-10 — Live activity chips & tool-run progress polish

**Status:** shipped (2026-12-08; A+C Hybrid Quiet Disclosure Thread with Category Badges locked from interactive prototype). Raised 2026-12-05.

Replaced the flat per-tool completion chips with a calm, borderless `<details class="tool-run">` disclosure (`js/chat/tool-progress.js`, `js/chat/thread.js`, `js/chat/send.js`, `styles/chat.css`, `server/src/routes/chat.js`):
- **Real-time `tool_start` + `tool_activity` events:** `runToolLoop` emits `tool_start` right before each tool executes (with matching `callId`, `tool`, `filename`/`destination`/`query`) and updates the disclosure **in place** when `tool_activity` completes — zero DOM rebuild flicker and suppressed bottom typing dots while a tool spinner is active.
- **A+C Hybrid auto-collapse summary:** Stays open with a delicate left hairline while running (scrollable with themed slim scrollbars above `220px` for long chains) and auto-collapses when finished into an exact single-step action (`Read notes.md`, `Listed files`, `Searched "…"`) or compact icon-prefixed category counts (`2 searches · 4 file ops · Scratchpad`, plus error counts). Clickable created-file cards remain visible directly beneath the disclosure so files are never hidden.

---

## UIP-11 — Model customisation detail view polish

**Status:** shipped (2026-12-07; Option A Unified Setting Cards locked from interactive prototype).

Redesigned `#modelDetailPanel` (`js/model-layer.js`, `js/views/models.js`, `styles/models.css`) into **Option A (Unified Setting Cards)** matching `UIP-09` Settings, alongside full frontier parameter parity for Anthropic (`output_config.effort`, `speed`, `service_tier`) and Google Gemini (`mediaResolution`, `seed`, `presencePenalty`, `frequencyPenalty`):
- Grouped controls into three calm `.setting-card` surfaces (**Reasoning & Output**, **Sampling**, **API & Infrastructure**) with helper text tucked directly below each label inside `.setting-copy`, a **Reset defaults** action in the header, and calm inline info rows when a model locks sampling/prefill.
- Replaced native `<input type="number">` spin triangles on **Max output tokens** / **Thinking budget** with Solier's tactile `.stepper` + quick-preset chips (`4k / 8k / 16k / 32k`), centered cleanly at `390px` phone width.
- Upgraded short option controls to `.segmented` pills, binary/optional knobs to `role="switch"` `.setting-switch` + `.value-pill`, and 5+ option selects to native Customizable Select (`appearance: base-select`) with a single styled arrow and themed picker popover (plus a single-chevron fallback for Firefox).

---

## UIP-12 — Add model modal redesign

**Status:** shipped (2026-12-07; Family-Grouped List + 2-Tab Modal locked from interactive prototype).

Redesigned `#modelModal` (`index.html`, `js/dom.js`, `js/views/models.js`, `styles/forms.css`) into a clean two-tab modal (**Browse from API** / **Add manually**) with provider chips + refresh/key action in the top strip:
- **Auto-fetching Family-Grouped List:** Opening the modal or switching to a keyed provider fetches and caches its models automatically, rendering single-column rows (human-readable name + muted monospace ID + `+ Add` / `✓ Added` pill) under sticky family headers (`GPT-6`, `GPT-5`, `o-Series`, `GPT-4`, `Claude 5`, `Claude 4`, `Gemini 4`, `Gemini 3`, etc.).
- **Live search + optically centered Snapshot toggle:** Instant filtering by name or ID (keeping focus intact) plus a default-on **Snapshots hidden (N)** toggle using `.ui-btn-label` (`text-box: trim-both cap alphabetic; line-height: 1;`) for clean optical vertical centering.
- **Dedicated Add manually tab:** Keeps custom Model ID + Display Name entry one click away without crowding the browsable list.

---

## UIP-13 — Profile menu polish & prompt-editor alignment

**Status:** shipped (2026-12-07; Option A Prompt Section Cards + structured Basic details locked from interactive prototype; retired composer preset pill).

Redesigned `#profileView` (`js/views/profile.js`, `styles/views.css`, migration `020_user_profile_details.js`, `server/src/utils/userProfile.js`, `server/src/prompts/profile.js`):
- Replaced conversational/dated copy (`"What should I call you?"`, `"Synced to your account."`, `"About you"`) with calm, neutral UI labels (`Preferred name`, `Synced` pill, live `Saved · X chars (~Y tokens)` header pill, `Context sections`).
- Added collapsible **Basic details** (`Full name`, `Pronouns`, `Age`, `Role / Occupation`, `Location`, IANA `Time zone` dropdown with one-click `Use device`, `Language & culture`, `Quick notes`) mirroring Persona Profile (`#252`) — stored in `user_profile.details`, assembled ahead of free-text sections in `<user_profile>`, and omitted completely when blank (`#271`, `#273`).
- Upgraded free-text sections to elevated Prompt Section Cards (Option A) with inline editable headings, `role="switch"` toggles, crisp SVG move/delete buttons, resizable textareas, and a **Preview as sent** toggle.
- Retired `#composerPresetButton` from the chat composer and updated the Persona Editor Prompt Preset copy so presets live cleanly in Settings (account default) and Persona Editor (per persona).

---

## UIP-14 — Stage & Inline avatar display modes, profile photo, and expression persistence

**Status:** shipped (2026-12-14).

Expanded avatar display from binary Floating PIP on/off into four mutually exclusive modes (only one avatar system ever renders at a time), fixed the floating card desktop right-edge overflow, persisted per-message expressions, and delivered the deferred `UIP-03` D11 custom user profile photo:
- **Four mutually exclusive modes:** Synced between **Settings → Appearance → Avatar display** (`Stage`, `Inline`, `Floating`, `Off`) and the chat top-bar **Avatar options** popover (`avatarMode` persisted via migration `030_avatar_modes_and_user_avatar`, mapping legacy `showAvatar === false` to `off` and `true` to `stage`).
- **Stage mode (default):** Sticky left persona portrait card (`S 96` / `M 128` / `L 160`, default `M` `128px`, clean name-only look with no mood label) + mirrored sticky right user portrait card (shown when a user profile picture is uploaded). Optional **Sync expression on scroll** (ON by default) updates the Stage/Floating persona expression as the user scrolls through messages, with `@container chat-area` responsive fallback into compact header-tuck portraits when the chat area narrows (e.g. File Panel open or phone viewports).
- **Inline mode:** Non-sticky gutter portraits beside assistant replies (`S 36` / `M 48` / `L 64`, default `L` `64px`) displaying each message's persisted expression, and mirrored user profile photos beside user messages (omitted cleanly when no photo is uploaded), tucking into `.message-label` (`28` / `34` / `40px`) under `600px`.
- **Floating mode:** Classic draggable & resizable (`32–480px`) floating card with optional scroll-sync expression and desktop right-edge bounds clamping (`ResizeObserver` on `#chatArea` and `#floatingAvatar`, `transitionend` re-clamp, target-dimension clamping, and `compact` class ordering before `applyAvatarPosition`).
- **Per-message expression persistence & restore:** Saves resolved expressions into `messages.meta.expression` (both inline `[expression: name]` tags and async aux-model `/api/conversations/:id/expression` picks) and restores the last assistant message's expression when reopening a conversation (falling back to `neutral` on legacy/new chats).
- **User profile picture upload (`UIP-03` D11):** Upload/remove `PNG`/`JPG`/`GIF`/`WebP` (max `5 MB`) on **Profile** (`POST/DELETE /api/profile/avatar`, served at `GET /api/avatars/user/avatar`), protected from orphan sweep (`avatarSweep.js`), deleted on account reset/delete, rendered in the Stage right card and Inline user bubbles, and replacing the sidebar rail footer's generic `Profile` icon when set.

---

## UIP-15 — Persona & User Profile unification, 10-language inline switcher, WYSIWYG card & bottom dock

**Status:** shipped (2026-12-15; locked across 3 interactive prototype passes in `docs/design/prototypes/persona-profile-slice2.html`).

Unified the visual structure, localization model, field layout, and prompt-inspection affordances of **Persona Editor** (`#personaEditView`) and **User Profile** (`#profileView`):
- **Autosave & localized input bugfixes (Slice 1):** Fixed space-stripping while typing in localized inputs, relaxed debounced autosave from `300ms` to `1000ms` (with view-exit and `pagehide` flushes) while caching avatar URLs so typing never flickers portrait images, standardized all helper text above input controls, simplified prompt name aliases from `Name (also known as A / B)` to `Name (A, B)`, paired User Profile `Gender / Sex` + `Identity` + `Language & culture` into a clean `4×2` grid, and removed unused `Custom notes` / `Quick notes` (`notes`) from both editors.
- **10-Language Inline Switcher (`js/components/locale-switcher.js`):** Replaced the separate collapsible `Localized labels` / `Localized names` disclosures with fixed-dimension (`min-width: 54px; height: 26px`) inside-input language code pills (`EN`, `KO`, `JA`, `ZH-S`, `ZH-T`, `ES`, `FR`, `DE`, `PT`, `IT`) and a native `popover="auto"` `Language` menu listing only the 10 real languages (no abstract 11th `"Default (fallback)"` slot). Empty language slots display the canonical fallback string directly as ghost placeholder text; canonical values derive automatically (`_base -> en -> firstFilledLocale`) from whichever language was authored first (`Primary` badge shown when 2+ languages are filled). Switching languages syncs across Persona `Display name`, `Full name`, and card `Role badge` / `Tagline`, and across User Profile `Preferred name` and `Full name`.
- **Localized `Full name` on Persona & User Profile (migration `031_localized_full_names`):** Added `user_profile.localized_full_names` and `personas.localized_meta[locale].fullName` (`MAX_LOCALIZED_FULL_NAME_CHARS = 80`), emitting `- Full name: Canonical (Alias1, Alias2)` in `<user_profile>` and `<main_persona>` `## Profile`.
- **1:1 Unified Persona `Profile` Card & Elevated Prompt Cards:** Persona Tab 1 (`Profile & prompt`) mirrors User Profile's top `.setting-card` (`Portrait image` row → `Display name` row → nested `Basic details` disclosure with aligned `Full name`, `Gender / Sex`, `Age`, `Role / Occupation`, `Identity`, `Language & culture`, and `Appearance`), followed by elevated `--bg-secondary` `.prompt-card` sections (`Personality`, `Voice`, `Expertise`, `Relationship`, `Background`, `General guidance`) with live `~N tokens` badges. Retired the duplicate `#personaAvatarSection` from Tab 2 and renamed Tab 2 to **`Expressions`**.
- **WYSIWYG Editable Persona Card (Stage Card + Light-Dismiss Modal):** Moved card-only `Role badge` (`24` chars) and `Tagline` (`80` chars) directly onto the Persona Card face. On wide screens (`@container chat-area (min-width: 1250px)`), renders as a sticky right-hand **Stage Card** flanking the centered `720px` editor column on Tab 1; on narrower screens or other tabs, opens from the bottom bar as a native top-layer `<dialog id="personaCardDialog" closedby="any">` modal (with coordinate-checked backdrop fallback and an in-dialog `#personaDialogLocalePopover`).
- **Shared Sticky Centered Bottom Dock:** Added `.editor-bottom-dock` (`max-width: var(--section-max-width)`) to both `#personaEditView` and `#profileView`, hosting **`Preview as sent`** (plus **`Persona card`** on Persona Editor) on the left and a clickable **`X chars (~Y tokens) ▾`** usage pill on the right, opening mutually exclusive `260px` max-height inner-scrolling drawers for `Prompt preview as sent` and `Prompt size breakdown`.

---

## UIP-16 — Two-tab Expression & Pose Vocabulary Picker

**Status:** shipped (2026-12-20).

Upgraded `#expressionModal` (`index.html`, `js/expression-library.js`, `js/main.js`, `styles/forms.css`, 10 `locales/*.json`, `tests/expression-library.test.js`) from a blank single-input dialog into a two-tab **Add expressions** modal when adding slots (while clicking an existing slot still opens its direct single-slot **Edit expression** dialog):
- **Browse library tab (`js/expression-library.js`):** 65 curated emotion, expression, pose, and action chips grouped into 7 mood families (*Warm & bright*, *Playful & wry*, *Curious & surprised*, *Thoughtful & poised*, *Flustered & vulnerable*, *Low, tired & tense*, *Poses & actions* — including poses like `sipping-tea`, `reading`, `writing`, `adjusting-glasses`, `shrugging`), with live search by name, group, or synonym keywords, one-click multi-toggle (`aria-pressed`), custom-art indicator dots, confirm guard when removing a slot that already has portrait art, and an active count readout.
- **Custom tab & raised cap:** Preserves arbitrary hyphenated/underscored custom expression creation with immediate portrait upload, and raises `MAX_EXPRESSIONS` from `24` to `48` across prompt assembly (`server/src/prompts/tessera.js`), bundle import (`server/src/utils/personaBundle.js`), and the client picker.
