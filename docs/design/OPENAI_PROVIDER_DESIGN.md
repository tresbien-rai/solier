# OpenAI Provider — Design & Implementation Plan

> **Status (2026-12-07):** Complete (live-verified) — Responses API (`/v1/responses`) provider shipped at full parity with Anthropic & Gemini (`OA-01`…`OA-04`, PRs `#261–#265`). Live-verified on `gpt-6.2-sol` (catalog fetch, streaming tool loop with `list_files` + `<session_state>`, round-1 prompt cache hit, usage tracking).

Arising from: the 2026-12-07 OpenAI provider kickoff session.

---

## 1. Problem & Goals

Solier already stores encrypted OpenAI API keys (`server/src/routes/apiKeys.js`) and shows OpenAI as a `"Coming soon"` card in the Models tab (`js/model-layer.js`), but has no provider module in `server/src/providers/registry.js`.

**Goals:**
1. **First-class OpenAI support on the Responses API (`/v1/responses`):** Full parity with Anthropic and Google Gemini — streaming and non-streaming chat, multi-round File & Scratchpad tool loops with `<tool_trail>`, usage measurement (input, cached input, output, reasoning tokens), image + PDF attachments, model catalog discovery, and aux-model support (auto-titling & opt-in expressions).
2. **Rich, honest model controls:** Expose every meaningful Responses API parameter OpenAI lets users configure (`temperature`, `top_p`, `max_output_tokens`, `reasoning.effort`, `text.verbosity`, `service_tier`, `truncation`, `prompt_cache_retention`, `streaming`), while using model-aware rules (`js/util/model-rules.js` mirrored in `server/src/providers/openai.js`) to hide and omit parameters a given model rejects (e.g., sampling on reasoning-only models, and prefill / `top_k` / `stop_sequences` across all OpenAI models).
3. **Privacy-first stateless operation:** Always send `store: false` so Solier conversations remain in the user's own SQLite database rather than OpenAI's server-side storage. Preserve multi-round reasoning continuity statelessly via `include: ['reasoning.encrypted_content']` when tools are active on reasoning-capable models.
4. **Clean separation from future OpenAI-compatible gateways:** Keep OpenAI on Responses API so it gets native reasoning continuity, native PDFs, and future native web search (`WS-01`). A generic Chat Completions (`/v1/chat/completions`) adapter for OpenRouter / Ollama / LM Studio / local gateways can be added later as its own provider without compromising OpenAI's native feature set.

---

## 2. Locked Decisions

### D1. Build on the Responses API (`POST /v1/responses`), not Chat Completions
- **Choice:** Use `https://api.openai.com/v1/responses` with `store: false`.
- **Why:** OpenAI's primary API for current and future models (GPT-5+, o-series, GPT-4.1/4o). Supports stateless encrypted reasoning replay across tool calls, native PDF `input_file` blocks, `text.verbosity`, `prompt_cache_retention`, and future native `web_search`. Third-party OpenAI-compatible gateways (OpenRouter, Ollama, etc.) will get their own Chat Completions provider later.

### D2. Prompt & Message Translation
- **`instructions`:** Receives Solier's assembled `systemPrompt` verbatim.
- **`input` array:**
  - Standard `user` messages map to `{ role: 'user', content: [...] }` where text uses `{ type: 'input_text', text }`, images use `{ type: 'input_image', image_url: 'data:<mime>;base64,<data>' }`, and PDFs (`type: 'document'`) use `{ type: 'input_file', filename: 'attachment.pdf', file_data: 'data:<mime>;base64,<data>' }`.
  - Standard `assistant` messages map to `{ role: 'assistant', content: [{ type: 'output_text', text }] }` (or plain string content when text-only).
  - Audio blocks are not sent to OpenAI (same client-side gating as Anthropic; only Gemini receives inline audio today).
  - **Tool-loop raw replay (`_openaiItems`):** Just as Gemini preserves `msg.parts` (with `thoughtSignature`) and Anthropic preserves content block arrays (with signed `thinking` blocks), OpenAI's `extractToolCalls` returns `{ _openaiItems: data.output }` (filtered/cleaned to valid input replay items, keeping `reasoning` with `encrypted_content`, `message`, and `function_call` items intact), and `buildToolResultMessage` returns `{ _openaiItems: [{ type: 'function_call_output', call_id, output }] }`. `buildRequestBody` spreads `_openaiItems` directly into `input`. This keeps `routes/chat.js` 100% provider-agnostic.

### D3. Parameters & Model-Aware Rules
OpenAI exposes a richer control surface than Anthropic/Gemini on Responses API, with model-dependent restrictions:

| Control | Path | API field | Rules |
|---|---|---|---|
| Temperature | `temperature` (`temperatureEnabled`) | `temperature` | Sent only when model accepts sampling (non-reasoning models, or GPT-5.1+ when `reasoningEffort === 'none'`). Hidden/omitted on o-series and reasoning-active GPT-5. |
| Top P | `topP` (`topPEnabled`) | `top_p` | Same sampling rule as `temperature`. |
| Max tokens | `maxTokens` | `max_output_tokens` | Always sent (includes hidden reasoning tokens on reasoning models). |
| Streaming | `streaming` | `stream: true` | Standard toggle. |
| Reasoning effort | `openai.reasoningEffort` | `reasoning: { effort }` | Options adapt by generation: GPT-6+ (`low`, `medium`, `high`, `xhigh`, `max` — rejects `none`/`minimal`); GPT-5.1/5.2 (`none`, `minimal`, `low`, `medium`, `high`, `xhigh`); base GPT-5 (`minimal`..`high`); o-series (`low`..`high`). Server drops stale incompatible values when switching models. Omitted on non-reasoning models (`gpt-4o`, `gpt-4.1`). |
| Verbosity | `openai.verbosity` | `text: { verbosity }` | Options: `default` (omit), `low`, `medium`, `high`. Shown on GPT-5+ models. |
| Service tier | `openai.serviceTier` | `service_tier` | Options: `auto` (omit), `default`, `flex`, `priority`. Available across models; OpenAI returns a clear 400 if an account/model doesn't support `flex`/`priority`. |
| Truncation | `openai.truncation` | `truncation` | Options: `disabled` (omit — error if context exceeded), `auto` (drop middle items). |
| Prompt cache retention | `openai.promptCacheRetention` | `prompt_cache_retention` | Options: `default` (omit — standard in-memory), `24h` (extended 24-hour cache). Shown on GPT-4.1 / GPT-5+ models. |

**Deliberately omitted for OpenAI:**
- `topK` — not supported by OpenAI Responses API.
- `stopSequences` — not supported by OpenAI Responses API.
- `prefill` — OpenAI does not support assistant message prefill.
- `reasoning.summary` — Solier does not render model thinking blocks in the chat UI yet; defer until thinking display is designed across providers.

Model classification helpers live in `server/src/providers/openai.js` and are mirrored in `js/util/model-rules.js`, locked together by `server/src/providers/test-modelparams.js`.

### D4. Usage Normalisation (Tokens, Never Money)
Responses API reports `usage`:
- `input_tokens` (total input, **including** `input_tokens_details.cached_tokens`)
- `output_tokens` (total output, **including** `output_tokens_details.reasoning_tokens`)

To match Solier's cross-provider usage contract (`USAGE_MEASUREMENT_DESIGN.md`):
- `cacheRead = u.input_tokens_details?.cached_tokens || 0`
- `cacheWrite = 0` (OpenAI caching is automatic with no separate write-token class)
- `inputTokens = Math.max(0, (u.input_tokens || 0) - cacheRead)` (uncached remainder, so `inputTokens + cacheRead` equals total input without double-counting)
- `outputTokens = u.output_tokens || 0` (includes reasoning tokens, matching Anthropic & Gemini)
- `thinkingTokens = u.output_tokens_details?.reasoning_tokens || 0`
- `raw = u`

On passthrough streams, `openaiUsageWatcher()` in `server/src/providers/usageWatcher.js` latches `payload.response.usage` from `response.completed` and `response.incomplete` SSE frames.

### D5. Model Catalog Filtering (`GET /v1/models`)
OpenAI's `/v1/models` returns 70+ IDs including embeddings, audio/TTS/Whisper, image generation (`dall-e`, `gpt-image`), moderation, realtime, batch/babbage/davinci legacy completions, and fine-tunes. `listModels(apiKey)` filters to chat/reasoning models (`gpt-*`, `o1*`, `o3*`, `o4*`, `chatgpt-*`) while excluding non-chat suffixes (`-realtime`, `-audio`, `-transcribe`, `-tts`, `-instruct`, `-image`, `-search`, `sora`, `whisper`, `embedding`, `moderation`, `dall-e`, `omni-moderation`). Users can still add any custom model ID manually via the Models tab.

### D6. Streaming Wire Format
- Responses API SSE emits `event: <type>\ndata: <json>\n\n`.
- Text deltas arrive as `payload.type === 'response.output_text.delta'` with `payload.delta` (string).
- Mid-stream failures arrive as `payload.type === 'response.failed'` (with `payload.response.error`) or `payload.type === 'error'`.
- `formatFinalSseEvent({ text })` emits `{ event: 'response.output_text.delta', data: { type: 'response.output_text.delta', delta: text } }` so both `streamRaw`'s multi-round `\n\n` separator and the non-streaming fallback work seamlessly through `js/chat/send.js`.

---

## 3. Implementation Slices

| Slice | Branch | Scope |
|---|---|---|
| **Design doc** | `docs/oa-design-openai-provider` | This document + register `OA` in `docs/PROJECT.md` §10 & §6. |
| **OA-01** | `feat/oa-01-openai-core-provider` | `server/src/providers/openai.js` (`buildRequestBody`, `chat`, `chatRaw`, `stream`, `streamRaw`, `extractUsage`, `formatChatResult`, `listModels`, `mapApiError`, model rules), `openaiUsageWatcher` in `usageWatcher.js`, register `openai` in `registry.js`, unit tests (`test-openai.js`, `test-usagewatcher.js`, `db/test-usage.js`). |
| **OA-02** | `feat/oa-02-openai-tool-loop` | Tool contract in `openai.js` (`formatTools`, `extractToolCalls`, `buildToolResultMessage`, `formatFinalSseEvent`, `reasoning.encrypted_content` stateless replay), client SSE parser in `js/chat/send.js`, tests in `test-tools.js` & `routes/test-toolloop.js`. |
| **OA-03** | `feat/oa-03-openai-models-ui` | `js/config.js` (`modelParams.openai` defaults), `js/util/model-rules.js` (OpenAI rules + `test-modelparams.js` parity check), `js/model-layer.js` (`status: 'live'`, `OPENAI_EXTRA_PARAMS`, `mergeModelConfig`, `modelParamRules`), UI & smoke verification (desktop + phone width). |
| **OA-04** | `fix/oa-04-openai-live-verify` *(if needed)* | Live checks with user's OpenAI API key: model list, streaming & non-streaming chat, usage panel, multi-round tool loop + `<tool_trail>`, aux-model auto-titling; capture any real wire-shape fixes & update fixtures + `docs/PROJECT.md`. |
