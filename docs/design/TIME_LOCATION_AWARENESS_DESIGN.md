# Time & Location Awareness — Design & Implementation Plan

> **Status (2026-12-09):** Stage 1 (`TL-01` + `TL-02`, Time Awareness, PRs #281–#282) and Stage 2 (`TL-03`, Opt-in Location Awareness, PRs #283–#284) shipped; live real-key checks owed in `docs/PROJECT.md` §8. Future Stage 2b (`TL-03b`: external geocoding / Google Maps API & Gemini Maps grounding) and `TL-04` (triggers) remain planned on the horizon.

Arising from: the 2026-12-08 Profile polish pass (separating **Location** and IANA **Time zone** dropdown in `Basic details` alongside optional **Full name**) and the 2026-12-09 `/grill-me` design review.

---

## 1. Problem & Goals

Today, personas have no awareness of wall-clock time or where the user is right now — even though every row in SQLite's `messages` table already records `created_at` (Unix milliseconds) and the user can store an IANA **Time zone** and optional **Location** in their Profile. Meanwhile, fictional / RP personas often *should not* know the real-world clock or the user's physical whereabouts.

**Goals:**
1. **Strictly opt-in per persona (off by default):** Time awareness and location awareness are independent persona capability toggles under **Persona → Defaults & Capabilities**. Personas that don't opt in stay completely insulated.
2. **Preserve prompt caching:** Never inject volatile clocks into the system prompt or `<user_profile>`. Keep historical message timestamps **immutable** once recorded so the cached conversation prefix stays byte-identical turn to turn; put volatile per-turn context (`<current_time>`, travel mismatch, future live location) in `<current_context>` at the volatile tail, frozen once per request across multi-round tool loops.
3. **Two-tier timezone model:** Combine a synced **Home time zone** (Profile Basic details — authoritative for future background/scheduled tasks) with an auto-detected **Device time zone** (sent silently by the browser on message save and chat requests).
4. **Strict privacy boundaries:** Never leak Profile's Home time zone when *"Let this persona see your profile"* is OFF; keep live location completely separate and coarse in Stage 2.
5. **Foundation for future triggers & scheduled tasks:** Canonical IANA time zones (`America/Vancouver`, `Asia/Tokyo`, etc.) ensure DST-safe scheduling later.

---

## 2. Architecture & Locked Decisions (Stage 1: Time Awareness)

### D1. Persona-Only Opt-In Scope
- Capability toggle `timeAwarenessEnabled` on `persona.modelConfig` (default `false`), surfaced under **Persona Editor → Defaults & Capabilities** (`Enable time awareness`).
- No per-chat composer toggle in Stage 1 (keeps the composer uncluttered alongside `File tools` and `Web search`).
- Resolved strictly **server-side** (`resolveTimeAwarenessEnabled(userId, conversation)`).

### D2. Per-Message Timezone Storage (`migration 022_message_timezone.js`)
- Add `messages.timezone TEXT DEFAULT NULL` (validated IANA identifier).
- The client **always** attaches the browser's current IANA timezone (`Intl.DateTimeFormat().resolvedOptions().timeZone`) when saving new messages (`POST /api/conversations/:id/messages`) and sends `clientTimeZone` on `/api/chat`, `/api/chat/stream`, and `/api/chat/preview`.
- **Privacy guarantee:** `messages.timezone` is stored for history accuracy and UI display, but is **never transmitted** to any model unless the active persona has `timeAwarenessEnabled === true`.
- **Legacy `NULL` fallback (cache-safe):** Messages saved before migration 022 (with `timezone = NULL`) fall back to Profile's Home time zone (only when Profile access is ON and set), else `UTC` — never the volatile `clientTimeZone`, so traveling never rewrites historical turns.

### D3. Immutable User-Message Timestamps (`TL-02`)
- **User messages only** are prefixed on their own line:
  `[Wed 2026-12-09 14:38 PST]`
  (compact 24-hour, short weekday, short zone abbreviation via `Intl.DateTimeFormat`).
- Assistant replies stay unstamped in Stage 1, avoiding the classic LLM tendency to echo timestamps at the start of replies while still exposing exact times and multi-hour/multi-day gaps between exchanges.
- **Echo guard:** Strip any accidental leading `[Day YYYY-MM-DD HH:MM ...]` prefix on assistant replies if a model echoes it.
- **Server-authoritative:** Built server-side from persisted `messages.created_at` + `messages.timezone` (matching saved rows by `id` or user-turn ordinal). Editing in place preserves the original timestamp; resending creates a new message with a fresh timestamp; regenerating keeps the user message's original timestamp while `<current_time>` shows "now".

### D4. Volatile `<current_time>` & Profile Privacy Boundary (`TL-01`)
- Emitted inside `<current_context>` at the volatile tail, frozen once per request (`now = Date.now()`) so multi-round tool loops stay cache-identical across rounds:
  - Normal: `<current_time>Wed 2026-12-09 14:38 PST (America/Vancouver)</current_time>`
  - Traveling (when Profile access is ON and `clientTimeZone !== homeTimeZone`):
    `<current_time>Thu 2026-12-10 07:38 JST (Asia/Tokyo; home time zone: America/Vancouver)</current_time>`
- **Profile privacy boundary:** When *"Let this persona see your profile"* is OFF, `<current_time>` uses only `clientTimeZone` (falling back to `UTC`) and never reveals Profile's Home time zone.
- **Bare chats (`DF-02`):** When a chat has no container, tools, scratchpad, or chat files, `<current_context>` emits *only* `<current_time>` without dragging in empty `<session_state>`.

### D5. `<capabilities>` Wording & Subtle UI Timestamps
- Emit `## Time Awareness` inside protected `<capabilities>` only when `timeAwarenessEnabled === true`, guiding the model to use time naturally when relevant (gaps, schedules, time-of-day) without unnecessarily announcing the clock or echoing timestamp prefixes.
- Display subtle, muted timestamps next to speaker labels in the chat thread across all chats (compact time/date, with full local date/time + timezone in the hover `title`).

### D6. Stage 2 — Opt-In Location Awareness (`TL-03`, Locked) & Future Maps Horizon
- **Persona-only opt-in:** Separate `locationAwarenessEnabled` toggle on `persona.modelConfig` (default `false`), surfaced under **Persona Editor → Defaults & Capabilities** (`Enable location awareness`). Completely independent of Time Awareness and Profile access.
- **Offline coarse resolution (v1) + manual override:**
  - Browser Geolocation (`navigator.geolocation`) resolves coordinates via authenticated `POST /api/location/resolve` backed by a bundled offline city table (`city-timezones`, ~7.3k cities) on the Solier server — coordinates **never leave the server**, never get logged, and never get persisted in SQLite.
  - Resolved to coarse `City, Region, Country` (explicitly marked approximate), cached transiently in session state (15–30 min TTL) so sending messages never blocks on GPS.
  - Paired with an optional manual session override (e.g., `"Shinjuku, Tokyo"`) and a clear contextual top-bar `📍` popover (visible ONLY when the active persona has Location Awareness ON) to activate, refresh, override, or pause location for the session.
- **Transient volatile tail only:** Injected as `<current_location>` inside `<current_context>` at the volatile tail, never persisted into `messages` (100% prompt-cache safe across movement). Respects the Profile privacy boundary for static Profile `Location`.
- **Future Stage 2b / Maps Horizon (`TL-03b`):** Because resolution sits cleanly behind `POST /api/location/resolve` and `locationAwareness.js`, future work can opt into external reverse geocoding and **Google Maps API / Gemini Maps grounding** for neighborhood precision, live routes, and nearby place recommendations without changing the core privacy model or chat chrome.
- **`TL-04` (Triggers & Scheduled Tasks):** Horizon — builds cleanly on Profile's DST-safe IANA `timezone`.

---

## 3. Planned Slices

| Slice | Scope | Status / Notes |
|---|---|---|
| **TL-01 + TL-02 (PR 1 — Backend)** | Migration `022_message_timezone.js`, `utils/timeAwareness.js`, DAL + conversations `timezone` validation, `## Time Awareness` in `tessera.js`, `<current_time>` + immutable user-turn timestamps in `chat.js`, unit & cache-prefix tests | Shipped (#281) |
| **TL-01 + TL-02 (PR 2 — Frontend)** | Persona Editor `Enable time awareness` toggle, `clientTimeZone` on message save + chat/preview requests, assistant echo strip guard, subtle muted message-header timestamps in `thread.js` + `styles/chat.css`, desktop + 390px verification | Shipped (#282; live check owed) |
| **TL-03 (PR 1 — Backend)** | Offline nearest-city resolver (`city-timezones`), `POST /api/location/resolve`, `## Location Awareness` in `<capabilities>`, transient `<current_location>` in `<current_context>`, unit & cache-prefix tests | Shipped (#283) |
| **TL-03 (PR 2 — Frontend)** | Persona Editor `Enable location awareness` toggle, contextual chat top-bar `📍` popover (device GPS + TTL cache + manual city override + pause), ephemeral `clientLocation` on `/api/chat*` & preview, desktop + 390px verification | Shipped (#284; live check owed) |
| **TL-03b (Horizon)** | External reverse geocoding & Google Maps API / Gemini Maps grounding (routes, nearby recommendations, opt-in finer precision) | Planned horizon |
| **TL-04** | Time & location triggers / scheduled check-ins | Horizon |
