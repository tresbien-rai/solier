# Multimodal Capabilities — Design & Implementation Plan

> **Status (2026-12-09):** In progress — design refined for first-class OpenAI support, cross-device Google Drive chat media persistence, pure Image model role, and reference-image generation (`MM-01`…`MM-05` build pass before live localhost test; `MM-06` Audio/TTS deferred for dedicated planning; Solier Studio logged as a future horizon track).

Arising from: the 2026-12-01 / 2026-12-05 roadmap & design session, refined on 2026-12-09 after OpenAI Responses API (`OA-01`…`OA-04`), live tool progress (`UIP-10`), and Web Search Stage 1 (`WS-01`…`WS-04`) shipped. Subsumes deferred `CF-02b` (PDFs as working files).

---

## 1. Problem & Goals

Solier already handles basic image/PDF uploads in chat (stored locally in IndexedDB) and `providers/anthropic.js`, `providers/gemini.js`, and `providers/openai.js` accept image and PDF blocks. However, multimodal support is currently uneven, single-device, and invisible to the UI:

1. **No model capability metadata or Image model role:** The composer, file panel, and Models tab don't know which models support vision, native PDFs, video/YouTube URLs, audio, or image generation — and pure image models (`imagen-*`, `gpt-image-*`) are currently hidden from model discovery.
2. **Attachments don't sync across devices:** Chat attachments live only in the browser's `IndexedDB` (`ImageStore`) and are sent as base64 inside chat JSON bodies. Opening a chat on another device shows missing media, and large uploads hit Express's JSON payload limit.
3. **PDFs as working files (`CF-02b`) are unfinished:** Project/workspace/chat PDFs rely on raw text extraction (`pdf-parse`) rather than letting vision-capable models (Claude, Gemini, and OpenAI) read charts, tables, and visual layout natively.
4. **No video/YouTube support:** Gemini natively accepts YouTube URLs and video files, but Solier has no composer affordance or Files API staging path for them.
5. **No cross-provider image generation or Drive-persisted visual output:** Image generation should work both from dedicated Image models via a `generate_image` tool (so Claude/OpenAI/Gemini personas can generate and visually QC images, including optional reference-image editing) and natively from conversational multimodal image models, with full-resolution assets saved to Google Drive.

**Agreed build sequence for this pass (`MM-01` → `MM-05`, followed by live localhost verification with a real test account & keys):**
1. Model capability metadata, `Image` role & composer guards (`MM-01`)
2. Cross-device Drive-backed chat media & unified media artifact foundation (`MM-02`)
3. Native **PDFs** as working files + File Panel preview (`MM-03`, subsumes `CF-02b`)
4. **Video & YouTube input** on Gemini (`MM-04`)
5. **Image generation** — dedicated Image model + `generate_image` tool (with optional reference image + vision QC) + direct multimodal image output, all Drive-stored (`MM-05`)

**Parked for dedicated design later:**
- **Audio input & on-demand TTS (`MM-06`):** Will receive its own deeper planning discussion before building.
- **Solier Studio (`ST-*`, horizon):** A dedicated Studio workspace alongside the *solar* study for direct prompting of pure image models, video generation models, specialized creative providers (e.g., NovelAI native controls, Nano Banana 3 advanced editing controls after API research), Drive-backed gallery, and future 3D/rigging/MCP creative tools.

---

## 2. Locked Decisions

### D1. Model Capability Metadata & Roles (Shared Client + Server Rules)
- Extend `js/util/model-rules.js` and a mirrored server helper (`server/src/providers/capabilities.js`, guarded by a parity test in `server/src/providers/test-modelparams.js` so client and server can never drift) with per-model capabilities and role:
  ```js
  {
    role: 'chat', // 'chat' | 'image'
    vision: true,
    pdf: true,
    video: false,
    audio: false,
    imageGen: false, // true for native inline image-output chat models & pure image models
  }
  ```
- Today's first-class provider mapping:
  - **Anthropic (Claude):** `role: 'chat'`, `vision: true`, `pdf: true`, `video: false`, `audio: false`, `imageGen: false`
  - **Google Gemini (chat models):** `role: 'chat'`, `vision: true`, `pdf: true`, `video: true`, `audio: true`, `imageGen: <true for gemini-*-image* conversational image models>`
  - **Google Imagen (`imagen-*`):** `role: 'image'`, `vision: false`, `pdf: false`, `video: false`, `audio: false`, `imageGen: true`
  - **OpenAI (Responses API chat/reasoning models):** `role: 'chat'`, `vision: true`, `pdf: true`, `video: false`, `audio: false`, `imageGen: false`
  - **OpenAI Image (`gpt-image-*`, `dall-e-*`):** `role: 'image'`, `vision: false`, `pdf: false`, `video: false`, `audio: false`, `imageGen: true`
  - **Future providers / local LLMs:** declare only what they actually support.
- **Pure image models stay out of the normal Chat model switcher (Option A):** Pure `role: 'image'` models appear in the Models catalog and Add Model modal with an `Image` role badge and can be designated as the **Dedicated Image Model** in Settings (powering `generate_image`), while **native multimodal image models** (e.g., `gemini-*-image*`) remain `role: 'chat'` models that work directly in chat and as fixed-model personas. Direct prompting of pure image models is deferred to the future **Solier Studio** (`ST-*`).
- The composer, drag-and-drop handler, file panel, and Model detail card read these flags to display capabilities clearly, offer only supported affordances, and explain cleanly when a file type isn't supported by the active model.

### D2. Cross-Device Drive-Backed Chat Media & Unified Artifact Contract (`MM-02`)
- **Single Drive-backed binary store:** Uploaded chat attachments (images, PDFs, audio, video) and generated media are stored in the user's Google Drive under `Tessera/Chats/<conversationId>/` via `conversation_files` (with `drive.file` scope — private to Solier, zero SQLite blob bloat, automatic cross-device sync).
- **Unified Media Artifact metadata shape:** Attachments saved on `messages.attachments` carry a consistent contract:
  ```js
  {
    id, type, mediaKind, // 'image' | 'pdf' | 'audio' | 'video' | 'file'
    fileId,              // conversation_files.id (Drive-backed)
    url,                 // /api/conversations/:id/files/:fileId/content
    fileName, mimeType, fileSize,
    source,              // 'user' | 'model' | 'tool'
    width?, height?,     // optional dimensions
    imageStoreKey?,      // legacy / dev-login fallback only
  }
  ```
- **Multipart upload + server-side resolution:** The composer uploads binary attachments via multipart (`POST /api/conversations/:id/files/upload`) directly to Drive instead of shipping multi-MB base64 payloads inside `POST /api/chat`. When building a provider request, the server resolves `fileId` attachments from Drive (or forwards large media to the provider's Files API).
- **Performance & fallback:**
  - Media content endpoints emit `Cache-Control: private, max-age=86400` and support `?inline=1` for `<img>`/`<video>`/`<iframe>` rendering alongside download disposition.
  - Chat thread renders media through a `mediaKind`-keyed renderer (images with click-to-open lightbox, PDF preview cards, video/audio cards).
  - Dev-login (no Drive token) gracefully falls back to local `IndexedDB` + inline base64, and legacy IndexedDB-backed messages remain readable.
- **Future platform readiness:** Keeping all binary outputs as durable Drive-backed `conversation_files` ensures future long-running generators (video/3D) and MCP tools plug straight into the same File Panel and inline card pipeline.

### D3. Native PDFs as Working Files (`MM-03`, Subsumes `CF-02b`)
- **All three providers:** Drive-backed PDFs (chat attachments, chat working files, and enabled project/workspace knowledge files) can be passed natively to `pdf: true` models across **Anthropic** (`document`), **Gemini** (`inline_data` / `fileData`), and **OpenAI** (`input_file`).
- **Context bounds & graceful fallback:** Native PDF injection enforces sensible per-file and per-request byte/page caps (e.g., ≤ 10 MB per PDF, ≤ 20 MB total native PDFs per request) so a massive manual doesn't blow the context window or API limits; oversized PDFs or non-PDF models automatically fall back to `pdf-parse` extracted text (with a clear note).
- **File Panel preview:** Uploaded chat PDFs are promoted into `conversation_files` (working files) and can be previewed inline in the File Panel (using an embedded `<iframe src="...&inline=1">` / download fallback).

### D4. Video & YouTube Input on Gemini (`MM-04`)
- **YouTube URLs on Gemini (`video: true`):** Zero downloading or server-side scraping — Gemini's API natively accepts `{ fileData: { fileUri: "https://www.youtube.com/watch?v=..." } }`. When a `video: true` model is active and the user pastes a YouTube URL (or clicks attach video link), offer a clean **YouTube chip** (*"Attach as video"* vs. leaving as plain text).
- **Large local video clips (> 4 MB):** Stored permanently in Google Drive (`MM-02`), and uploaded temporarily on send via **Gemini's Files API** (`upload/v1beta/files`, auto-expires after 48h) with a cached `fileUri` + expiry timestamp so multi-turn follow-ups don't re-upload on every turn. Small clips (≤ 4 MB) may go inline or via Files API uniformly.
- **Inline video cards:** Attached video clips render as inline `<video controls>` cards (from Drive) and YouTube attachments render as compact video link cards in the chat thread.

### D5. Image Generation: Dedicated Image Model + `generate_image` Tool + Direct Multimodal (`MM-05`)
- **Settings — Dedicated Image Model:** Alongside **Aux model**, let the user designate an **Image model** (`imageModel: { provider, model } | null`) from their catalog — supporting **Google** (`imagen-*` via `:predict`, `gemini-*-image*` via `:generateContent` with `responseModalities: ['IMAGE']`) and **OpenAI** (`gpt-image-*` via `/v1/images/generations` and `/v1/images/edits`).
- **Capability toggle (`chat → persona → off`):** Any persona — **including Claude and OpenAI personas** — can opt into `Image generation` under *Defaults & Capabilities*, with a matching per-chat composer pill toggle (mirroring `webSearchEnabled`). Only active when an Image model is configured (or the active chat model itself has `imageGen: true`).
- **Tool-backed generation (`generate_image`):**
  - Parameters: `prompt` (required), `aspect_ratio` (optional: `1:1`, `16:9`, `9:16`, `4:3`, `3:4`, `3:2`, `2:3`), `filename` (optional slug), and **`reference_image`** (optional filename of a conversation/project/workspace image on Drive for image-to-image editing or style/character consistency on models that support reference images — Gemini Image & OpenAI `gpt-image-*`).
  - Execution flow:
    1. Emits a live `UIP-10` progress step (*"Generating image…"*).
    2. Invokes the configured Image model (passing reference image bytes from Drive when requested) and saves the full-resolution image as a **conversation file in Google Drive** (`conversation_files`).
    3. Resizes a lightweight preview (e.g., max 768px JPEG/PNG) and returns it **directly inside the `tool_result`** (Anthropic `tool_result` image block, Gemini `functionResponse` multimodal part, OpenAI Responses `function_call_output` `input_image` block).
    4. Because Claude, Gemini, and OpenAI have **native vision**, the persona literally *sees* the generated image before replying — enabling genuine visual QC with zero extra captioner.
    5. **Spend guardrail:** Cap automatic self-correction at **at most 2 calls per turn** (initial + 1 retry), plus a `<capabilities>` prompt note telling the model to ask the user before regenerating further.
    6. **Context hygiene:** The full image renders inline in the chat thread (served from Drive, click for lightbox, also visible in File Panel), while subsequent turns carry only a compact `<tool_trail>` entry (`generated image: "cafe-sketch.png"`) rather than re-sending image tokens on every turn.
- **Direct native multimodal image models:** When chatting directly with a `role: 'chat', imageGen: true` model (e.g., `gemini-*-image*`), Solier requests `responseModalities: ['TEXT', 'IMAGE']`, automatically persists returned inline images to Google Drive (`conversation_files`), attaches them to the saved assistant message, and renders them with the exact same inline image card + lightbox.

### D6. Deferred / Horizon Tracks
- **Audio input & on-demand TTS (`MM-06`):** Parked until after `MM-01`…`MM-05` are live-verified, so mic recording, transcription fallback, per-persona voices, and playback UX can be scoped cleanly in their own design session.
- **Solier Studio (`ST-*`, horizon):** A dedicated creative workspace alongside the study for direct image & video workflows (pure image models, NovelAI native controls, Nano Banana 3 advanced editing controls after developer-doc research, video generation with async background jobs, Drive-backed gallery, and future 3D/rigging/MCP pipelines).

---

## 3. Implementation Slices

| Slice | Scope | Key Notes |
|---|---|---|
| **MM-01** | Model capabilities, `Image` role & composer guards | Extend `js/util/model-rules.js` + `server/src/providers/capabilities.js` + parity test across Anthropic/Gemini/OpenAI; expose `gpt-image-*` & `imagen-*` with `role: 'image'` in `listModels` & Add Model modal; capability badges on Model detail card; capability-aware composer attachment picker & clear unsupported-media notices |
| **MM-02** | Cross-device Drive-backed chat media | Multipart upload `POST /api/conversations/:id/files/upload` → Drive + `conversation_files`; `GET /api/conversations/:id/files/:fileId/content?inline=1` with `Cache-Control`; unified media artifact shape on `messages.attachments`; server-side Drive byte resolution on chat send; inline lightbox viewer; graceful dev-login/legacy IndexedDB fallback |
| **MM-03** | Native PDFs as working files (`CF-02b`) | Native `document`/`input_file` injection for Drive-backed PDFs across Anthropic, Gemini & OpenAI with size/page caps + `pdf-parse` text fallback; promote chat PDF uploads to working files; File Panel inline PDF preview |
| **MM-04** | Video & YouTube input (Gemini) | YouTube URL chip in composer → Gemini `fileData.fileUri`; Gemini Files API staging helper (cached `fileUri` + expiry) for Drive-backed video clips; inline video/YouTube cards in chat thread |
| **MM-05** | Image generation (`generate_image` + direct multimodal + vision QC) | Migration for `settings.image_model`, `personas.image_gen_enabled`, `conversations.image_gen_enabled`; Settings `Image` model selector (Gemini Imagen/Image + OpenAI `gpt-image-*`); Persona + Composer C1 pill toggle; `tools/generateImage.js` (Drive save, optional `reference_image`, resized `tool_result` preview across Anthropic/Gemini/OpenAI, 1-retry cap); `<capabilities>` section + `<tool_trail>`; direct Gemini multimodal image persistence to Drive |
| **MM-06** | Audio input & on-demand TTS *(design before building)* | Dedicated planning pass after `MM-01`…`MM-05` live verification |

---

## 4. Verification Plan

Per `CLAUDE.md` §4 and `docs/PROJECT.md` §9:
- **Unit & parity tests:** `cd server && npm test`, including client/server capability parity tests in `test-modelparams.js`, media resolution tests, PDF budget/fallback tests, Gemini Files API & YouTube payload tests, and `generate_image` tool loop + vision QC tests across all three providers.
- **Prompt & cache guards:** Run `routes/test-cacheprefix.js` and `providers/test-cachecontrol.js` whenever `<capabilities>` (`## Image Generation`) or multimodal message blocks change.
- **Live localhost verification (after `MM-01`…`MM-05` land, using the real test Google account + real provider keys):**
  - `MM-02`: Upload an image in chat, verify it persists on Google Drive and loads cleanly across browser sessions/reloads.
  - `MM-03`: Native visual PDF read on Claude, Gemini, and OpenAI (confirm chart/table comprehension + File Panel preview).
  - `MM-04`: YouTube link summary and local video clip upload on Gemini.
  - `MM-05`: Claude/OpenAI persona calling `generate_image` (and a follow-up edit using `reference_image`), inspecting the returned preview, saving to Drive, rendering inline, surviving reload, and direct image output on a Gemini multimodal image model.
