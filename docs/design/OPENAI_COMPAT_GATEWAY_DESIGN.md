# OpenAI-Compatible Gateways — Design & Implementation Plan

> **Status (2026-12-07):** Designed, not built — Chat Completions (`/v1/chat/completions`) adapter for third-party and local gateways (`GW-01`…`GW-04`).

Arising from: the 2026-12-07 OpenAI provider session (split deliberately from first-class OpenAI Responses API `OA-01`…`OA-04`).

---

## 1. Problem & Goals

First-class OpenAI support (`OA-01`…`OA-04`) runs on OpenAI's modern Responses API (`/v1/responses`), which unlocks stateless `reasoning.encrypted_content` replay, native PDFs, and future native web search. However, almost every **third-party gateway and local LLM server** — OpenRouter, Ollama, LM Studio, vLLM, llama.cpp, DeepSeek, Groq, Together, Mistral, xAI — speaks the universal **OpenAI Chat Completions** wire format (`POST /v1/chat/completions` + `GET /v1/models`).

**Goals:**
1. **One clean Chat Completions adapter, many endpoints:** Let a user connect OpenRouter, DeepSeek, Groq, Ollama, LM Studio, or any custom OpenAI-compatible URL without writing a bespoke provider module per vendor.
2. **Full Solier parity where the endpoint supports it:** Streaming (`stream: true`, `stream_options: { include_usage: true }`), non-streaming, File & Scratchpad tool loops (`tools` with `type: 'function'`, `tool_calls`, `role: 'tool'`), image attachments (`image_url` data URIs), usage tracking (including `cached_tokens` and `reasoning_tokens` when reported), model catalog discovery (`GET {baseUrl}/models`), and aux-model support.
3. **Zero friction for local models (optional API key):** Local servers like Ollama (`http://localhost:11434/v1`) and LM Studio (`http://localhost:1234/v1`) do not require an API key. Key storage must allow keyless endpoints cleanly while keeping remote API keys encrypted at rest.
4. **SSRF & security hygiene:** Because users supply a custom `baseUrl` and Solier's server proxies requests to it, validate URLs carefully (`https://` in production; allow `http://localhost` / `127.0.0.1` only in local/self-hosted setups or behind an explicit `ALLOW_LOCAL_GATEWAYS` config guard so a hosted Railway instance cannot be used to probe private network addresses).

---

## 2. Architecture & Locked Decisions

### D1. Data Model: User-Defined Gateway Endpoints (`custom_providers` table)
Rather than hardcoding a single `"Custom"` slot (which forces a user to choose between OpenRouter *or* Ollama), store **named gateway connections** per user in SQLite (`migration 020_custom_providers.sql`):

| Column | Purpose |
|---|---|
| `id` | Stable provider ID (`gw_<short-uuid>` or slug like `openrouter`, scoped per user) |
| `user_id` | Owner (`users.id`) |
| `name` | Display label (e.g. `OpenRouter`, `Local Ollama`, `DeepSeek`) |
| `preset_kind` | Optional template hint (`openrouter`, `ollama`, `lmstudio`, `deepseek`, `custom`) for icon/headers/placeholder defaults |
| `base_url` | Normalised base URL without trailing slash (e.g. `https://openrouter.ai/api/v1`) |
| `encrypted_api_key` | Nullable AES-256-GCM encrypted key (NULL allowed for local servers) |
| `extra_headers` | Optional JSON map for gateway-specific headers (e.g. OpenRouter `HTTP-Referer`, `X-Title`) |
| `created_at` / `updated_at` | Timestamps |

- `providers/registry.js` resolves built-in providers (`anthropic`, `google`, `openai`) first, then routes `gw_*` IDs to the shared `server/src/providers/openaiCompat.js` module with the user's loaded endpoint config.
- Built-in quick-add presets in the UI pre-fill `name` + `base_url` (e.g., **OpenRouter** `https://openrouter.ai/api/v1`, **Ollama (local)** `http://localhost:11434/v1`, **LM Studio (local)** `http://localhost:1234/v1`, **DeepSeek** `https://api.deepseek.com/v1`, **Custom URL**).

### D2. Shared Chat Completions Transport (`server/src/providers/openaiCompat.js`)
- **Endpoint:** `POST {baseUrl}/chat/completions` and `GET {baseUrl}/models`.
- **Messages:** System prompt as leading `{ role: 'system', content }`, user/assistant turns verbatim, image blocks translated to `{ type: 'image_url', image_url: { url: 'data:<mime>;base64,<data>' } }`. Unsupported binary blocks (e.g. raw PDFs if the gateway doesn't accept them) are skipped safely rather than stringified.
- **Streaming:** Sends `stream: true` and `stream_options: { include_usage: true }` (falling back cleanly if a local server ignores `stream_options`). Client SSE parser in `js/chat/send.js` reads `payload.choices?.[0]?.delta?.content` (ignoring `data: [DONE]`).
- **Tool Loop (`streamRaw` + contract):**
  - `formatTools`: `{ type: 'function', function: { name, description, parameters } }`.
  - `streamRaw`: reassembles streamed `delta.tool_calls` chunks by `index` (concatenating `function.arguments` strings across chunks) while forwarding `delta.content` verbatim to `onDelta`.
  - `extractToolCalls`: returns `{ calls, rawAssistantMessage }` preserving `tool_calls` (and any `reasoning_content` / `reasoning` field returned by DeepSeek/OpenRouter models).
  - `buildToolResultMessage`: emits `{ role: 'tool', tool_call_id, content }` items (replayed via `_compatMessages` array spread, mirroring OpenAI's `_openaiItems`).
- **Usage Watcher (`openaiCompatUsageWatcher`):** Latches `payload.usage` from the trailing usage chunk; normalises `prompt_tokens` (subtracting `prompt_tokens_details.cached_tokens` when present), `completion_tokens`, and `completion_tokens_details.reasoning_tokens` (when present, else `null`).
- **Error mapping:** Always maps upstream 401/403 to `AppError.provider` (HTTP 502) — never `AppError.auth` (401) — following the standing rule in `docs/PROJECT.md` §9.

### D3. Parameters Exposed on Compatible Models
Expose the universal Chat Completions dials cleanly in the `UIP-11` Setting Cards UI:
- **Reasoning & Output:** `Max output tokens` (`max_tokens` — with an optional toggle or automatic `max_completion_tokens` compatibility if needed), `Streaming`, optional `Reasoning effort` (`default` / `low` / `medium` / `high` for OpenRouter/reasoning gateways).
- **Sampling:** `Temperature`, `Top P`, `Presence penalty`, `Frequency penalty`, `Seed`, `Stop sequences`.
- **API & Infrastructure:** Gateway info card (endpoint URL + edit link).

### D4. SSRF & Localhost Security Guard
- Validate `base_url` on save AND at request time:
  - Require `http:` or `https:` protocol; reject credentials in URL (`user:pass@host`).
  - Block cloud metadata IPs (`169.254.169.254`, `fd00::/8`, link-local) unconditionally.
  - Block private/loopback ranges (`127.0.0.0/8`, `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `::1`, `localhost`) in production unless `ALLOW_LOCAL_GATEWAYS=true` is explicitly set (default `true` in `NODE_ENV=development` for Ollama/LM Studio locally, default `false` on Railway).

---

## 3. Implementation Slices

| Slice | Branch | Scope |
|---|---|---|
| **GW-01** | `feat/gw-01-gateway-schema-and-routes` | Migration `020_custom_providers.sql`, DAL CRUD (user-scoped, encrypted optional key), SSRF URL validator, `/api/gateways` routes + unit tests. |
| **GW-02** | `feat/gw-02-openai-compat-provider` | `server/src/providers/openaiCompat.js` (Chat Completions `buildRequestBody`, `chat`, `chatRaw`, `stream`, `streamRaw`, tool contract, `extractUsage`, `listModels`), `openaiCompatUsageWatcher`, `registry.js` dispatch, client SSE parser in `js/chat/send.js`, unit & tool-loop tests. |
| **GW-03** | `feat/gw-03-gateway-models-ui` | Models tab `+ Add provider / gateway` modal (OpenRouter, Ollama, LM Studio, DeepSeek, Custom URL presets), dynamic provider chips & catalog groups, Add Model modal (`UIP-12`) support for gateways, `UIP-11` Setting Cards for gateway models. |
| **GW-04** | `fix/gw-04-gateway-live-verify` | Live verification against at least one remote gateway (e.g. OpenRouter) and/or local Ollama/LM Studio: model fetch, streaming chat, usage, multi-round tool loop, bad-key error handling. |
