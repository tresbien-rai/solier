# Avatar Expression Variety & History Continuity — Design & Slice Plan

> **Status (2026-12-28):** Complete — `EX-01` shipped (Main-model cache-safe `[expression: <name>]` history replay + `EXPRESSION_SECTION` variety nudge, and Aux-model recent-expression sequence + variety rules + safe `temperature: 0.35` override); live multi-turn verification via actual usage owed in `docs/PROJECT.md` §8. Current status of everything: `docs/PROJECT.md`.

Arising from: the 2026-12-28 post-`UIP-16` / `DF-06` live expression review.
**Relates to:** `server/src/prompts/tessera.js` (`EXPRESSION_SECTION`), `server/src/prompts/expression.js` (Aux Option B), `js/chat/expressions.js`, `js/chat/send.js`, and `docs/design/PROMPT_CACHING_DESIGN.md` (`PC-01`).

---

## 1. Problem

In live multi-turn conversations — now with richer expression palettes (Soli's 16 built-in portraits in `DF-06` and the 65-item emotion & pose vocabulary picker in `UIP-16`) — avatar expressions feel overly repetitive on **both** the Main-model inline tag path (Option A) and the opt-in Aux-model picker path (Option B). While a real person can hold one baseline mood through an ordinary chat, an avatar-driven interface feels static when the character parks on a single default pose (`happy`, `amused`, or `neutral`) turn after turn despite shifts in subtext, curiosity, teasing, hesitation, or thoughtfulness.

### Root Causes in Current Code

1. **Main model is completely blind to its own prior expressions:**
   - When a reply finishes, `js/chat/send.js` (`finalizeStreamingMessage` and `appendMessage`) strips `[expression: <name>]` from `msg.content` before saving and stores the resolved pose only in `msg.meta.expression`.
   - On subsequent turns, `buildChatRequest()` (`js/chat/send.js`) maps historical assistant turns using `withToolTrail(msg.content, msg.attachments)` — **omitting `msg.meta.expression`**.
   - As a result, the main model never sees a single `[expression: ...]` tag on any of its own previous replies in conversation history. Every turn looks like Turn 1, so given the same persona sheet and general rapport, the model repeatedly picks its #1 default mood (or occasionally forgets the tag format in long threads).
   - Meanwhile, `EXPRESSION_SECTION` in `server/src/prompts/tessera.js` asks the model to *"Pick one tag from the list above (pick the closest match if none is exact)"* with zero guidance on expressive progression or variety across turns.
2. **Aux model is also blind to prior expressions and pinned to greedy `temperature: 0`:**
   - `POST /api/conversations/:id/expression` (`server/src/routes/conversations.js`) maps recent messages down to `{ role, content }`, discarding `m.meta.expression` before calling `buildExpressionRequest()` (`server/src/prompts/expression.js`).
   - It dispatches via `buildAuxModelParams()`, which forces `temperature: 0` wherever sampling is supported. With no memory of what pose was shown on the last 1–4 turns and greedy decoding, the Aux classifier deterministically collapses onto the same 1–2 safe expressions for most of a thread.

---

## 2. Locked Decisions (`EX-01`)

### D1. Main-Model Path — Replay Historical `[expression: <name>]` Prefix + Variety Nudge (100% Cache-Safe)

- **Re-attach historical expression tags on outbound requests:**
  - When `buildChatRequest()` formats prior `assistant` messages for `/api/chat` and `/api/chat/stream`, prepend `[expression: <name>] ` whenever `msg.meta?.expression` is a valid non-reserved expression (alongside `withToolTrail`, e.g., `withExpressionAndToolTrail` or inside message serialization; never persisted back into display `msg.content`).
  - **Prompt-caching safety (`PC-01`):** Once an assistant turn finishes, its `msg.meta.expression` is immutable. Every historical turn's serialized string therefore stays **100% byte-identical** from turn to turn, preserving full prompt-cache hits (`test-cacheprefix.js` / `test-cachecontrol.js`) while giving the main model complete visibility into its own emotional arc and reinforcing the exact leading-tag syntax by example.
  - **Aux-mode boundary:** Prepend historical `[expression: <name>]` prefixes on main-model requests only when Aux Expressions (`state.settings.auxExpressions` / `resolveAuxExpressionsActive`) is **off**. When Aux Expressions is off, any prior `msg.meta.expression` (even from earlier turns taken under Aux) cleanly seeds the main model's history; when Aux Expressions is **on**, omitting the tag from main-model history ensures the main model isn't primed by example into emitting inline tags that Option B suppressed.
- **Light prompt guidance in `EXPRESSION_SECTION` (`prompts/tessera.js`):**
  - Keep `EXPRESSION_SECTION` concise and character-agnostic, adding a brief nudge to vary expressions naturally across conversational beats, reactions, and poses in the persona's palette rather than repeating the same default expression every turn when a more specific nuance fits.

### D2. Aux-Model Path — Recent Expression Sequence, Variety Prompting & Safe Non-Zero Sampling

- **Include recent expressions in `buildExpressionRequest` (`prompts/expression.js`):**
  - Pass `expression` (`m.meta?.expression`) on `recentMessages` from `routes/conversations.js`.
  - Render prior assistant expressions inline or as a compact sequence line (e.g., `Recent expressions used (oldest → newest): happy → amused → amused`) ahead of `Available expressions: ...` so Aux knows whether a pose has already been held for multiple turns.
- **Prompt guidance for expressive dynamics:**
  - Update `EXPRESSION_SYSTEM_PROMPT` so Aux weighs both the character's tone in the latest reply *and* recent expression history — picking shifts in reaction, subtext, or pose across the available palette when a turn introduces a new beat (curiosity, wryness, warmth, focus, surprise, etc.), while still allowing a sustained emotion when the moment genuinely calls for staying in it rather than forcing artificial whiplash.
- **Modest sampling temperature where supported:**
  - Allow `buildAuxModelParams` to accept an optional `temperature` override (e.g., `temperature: 0.35` for `/expression`, keeping `0` for deterministic tasks like JSON `memory_extract` / `memory_tidy`), automatically respecting generation rules that reject sampling parameters (Claude 4.7+, Gemini 3.5+, OpenAI o-series / GPT-5+ reasoning modes omit `temperature` cleanly without 400s).

---

## 3. Slice Breakdown & Verification

| Slice | Scope | Verification |
|---|---|---|
| **EX-01** | Historical `[expression: <name>]` replay on Main-model requests (gated off when `auxExpressions` is active), `EXPRESSION_SECTION` variety nudge, Aux `recentMessages` expression history + prompt update + conditional non-zero sampling temperature | Unit tests in `server/src/prompts/test-expression.js`, `tests/expression-tags.test.js`, `server/src/routes/test-cacheprefix.js`, and `server/src/providers/test-cachecontrol.js`; live multi-turn check on Soli (16 portraits) in both Main and Aux modes |
