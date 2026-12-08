# Time & Location Awareness — Design & Implementation Plan

> **Status (2026-12-08):** Designed, not built — opt-in persona time awareness (immutable message-chain timestamps + device timezone context) and future opt-in location awareness (`TL-01`…`TL-04`).

Arising from: the 2026-12-08 Profile polish pass (separating **Location** and IANA **Time zone** dropdown in `Basic details` alongside optional **Full name**).

---

## 1. Problem & Goals

Today, personas have no awareness of wall-clock time or where the user is right now — even though every row in SQLite's `messages` table already records `created_at` (Unix milliseconds) and the user can now store an IANA **Time zone** and optional **Location** in their Profile. Meanwhile, fictional / RP personas often *should not* know the real-world clock or the user's physical whereabouts.

**Goals:**
1. **Strictly opt-in per persona (off by default):** Time awareness and location awareness are independent capability toggles under **Persona → Defaults & Capabilities** (with optional per-chat override, matching File Tools / Scratchpad / User Profile). Personas that don't opt in stay completely insulated.
2. **Preserve prompt caching:** Never inject volatile clocks into the system prompt or `<user_profile>`. Keep historical message timestamps **immutable** once formatted so the cached conversation prefix stays byte-identical turn to turn; put volatile per-turn context (current local time / timezone mismatch / live location) in `<current_context>` at the volatile tail.
3. **Two-tier timezone model:** Combine a synced **Home time zone** (Profile Basic details — authoritative for future background/scheduled tasks when no browser is open) with an auto-detected **Device time zone** (sent silently by the browser on each chat request when traveling).
4. **Privacy-first location awareness (later stage):** Keep physical/live location completely separate, optional, coarse by default (city/region rather than raw GPS coordinates), and never transmitted unless explicitly enabled for that persona/chat.
5. **Foundation for future triggers & scheduled tasks:** Storing canonical IANA time zones (`America/Vancouver`, `Asia/Tokyo`, etc.) ensures DST-safe scheduling when time-based or location-based reminders/triggers are built later.

---

## 2. Architecture & Decisions

### D1. Two-Tier Time Zone Model
- **Home time zone (Profile, synced):** Stored in `user_profile.details.timezone` as a validated IANA identifier (shipped in `#273`). Transmitted inside `<user_profile>` when set (and omitted when blank), and serves as the canonical zone for future server-side scheduled jobs.
- **Current device time zone (ephemeral, per request):** The client reads `Intl.DateTimeFormat().resolvedOptions().timeZone` and sends `clientTimeZone` alongside chat requests (when valid). No extra Settings UI is required for v1; a manual device override can be added later only if needed.

### D2. Persona Time Awareness — Whole Timestamp Chain (Cache-Safe)
- **Capability toggle:** `timeAwarenessEnabled` on `persona.modelConfig` (default `false`), with optional tri-state per-chat override (`conversations.time_awareness_enabled`: `NULL` inherit / `1` on / `0` off) — matching `tools_enabled` and `scratchpad_enabled`.
- **Immutable per-message timestamps:** Every message in SQLite already stores `messages.created_at` (Unix ms). When Time Awareness is enabled for a request, the server formats each message's `created_at` into a compact, consistent prefix on the message chain (e.g., `[2026-12-08 14:30 PST]` or `[Mon 2026-12-08 14:30]`).
  - **Cache-stability rule:** Historical turns must be formatted in a **stable timezone for the conversation** (prefer the conversation's recorded timezone / user's Home timezone, falling back to `clientTimeZone` once and persisting it on the conversation if Home is unset) so traveling across timezones mid-thread never rewrites earlier messages and busts the prompt cache.
  - **Re-runs & edits:** Uses the persisted `created_at` of each message row so historical timestamps never drift between turns.
- **Current turn context (`<current_context>`):** On the latest turn (volatile tail, below the cache boundary), emit a compact `<current_time>` line inside `<current_context>` showing the current local date, day of week, time, and timezone — plus a brief note if the device timezone currently differs from the user's Home timezone (e.g., `Home timezone: America/Vancouver; current device timezone: Asia/Tokyo`).

### D3. Future Opt-In Location Awareness (Stage 2)
- **Completely separate capability toggle:** `locationAwarenessEnabled` (default `false`), never implied by Time Awareness.
- **Explicit user control & coarse granularity:**
  - Static home/base city can already live in `Profile → Basic details → Location` (only sent when filled and when Profile access is enabled for the persona).
  - Dynamic/live location (when built in `TL-03`) will be explicitly requested via browser Geolocation on user opt-in and **coarsened to city / region / country** (never raw latitude/longitude by default) before entering `<current_context>` on the latest turn only.
  - Never persisted into message history or SQLite logs unless the user explicitly mentions it in chat.

### D4. Future Time- & Location-Based Triggers (Horizon)
- Out of scope for `TL-01`…`TL-03`, but enabled cleanly by `user_profile.details.timezone` (DST-safe IANA scheduling) and opt-in persona awareness once background jobs / scheduled check-ins are designed.

---

## 3. Planned Slices

| Slice | Scope | Notes |
|---|---|---|
| **TL-01** | **Time Awareness storage, toggle & `<current_time>`** | Add `timeAwarenessEnabled` to Persona **Defaults & Capabilities** (off by default) + optional per-chat override (`migration`), send `clientTimeZone` from client, inject `<current_time>` in `<current_context>`, and verify prompt-cache prefix invariance (`test-cacheprefix.js`). |
| **TL-02** | **Immutable message-chain timestamps** | Pass persisted `created_at` timestamps through chat assembly when Time Awareness is on, pin formatting timezone per conversation for cache stability, render clean compact prefixes on historical turns, and verify in Prompt Preview (`POST /api/chat/preview`) + cache tests. |
| **TL-03** | **Opt-in Location Awareness (coarse live location)** | Separate `locationAwarenessEnabled` toggle (off by default), explicit browser consent flow, city/region coarsening, transient `<current_location>` injection in `<current_context>`, and clear privacy indicator in chat chrome when active. |
| **TL-04** | **Time & location triggers (horizon)** | Revisit once background task/notification architecture exists; uses Profile IANA `timezone` for DST-safe schedules. |
