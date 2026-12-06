# Multimodal Capabilities — Design & Implementation Plan

> **Status (2026-12-05):** Designed, not built — phased, model-capability-aware multimodal inputs and outputs (`MM-01`…`MM-06`: capabilities foundation → native PDFs → video/YouTube input → image generation with vision-backed QC → audio input & TTS → horizon outputs).

Arising from: the 2026-12-01 / 2026-12-05 roadmap & design session. Subsumes deferred `CF-02b` (PDFs as working files).

---

## 1. Problem & Goals

Solier already handles basic image uploads in chat (and both `providers/anthropic.js` and `providers/gemini.js` already accept `image` and `document` PDF blocks, while `gemini.js` partially parses `generatedImages`). However, multimodal support is currently uneven and invisible to the UI:

1. **No model capability metadata:** The composer and file panel don't know which models support native PDFs, video/YouTube URLs, audio, or image generation — so features can't adapt cleanly per model.
2. **PDFs as working files (`CF-02b`) are unfinished:** Project/chat PDFs rely on raw text extraction (`pdf-parse`) rather than letting vision-capable models (both Claude and Gemini) read charts, tables, and visual layout natively.
3. **No video/YouTube or audio support:** Gemini natively accepts YouTube URLs and audio/video files, but Solier has no composer affordance or Files API path for them.
4. **No cross-provider image generation or clean binary storage:** Image generation should work even from Claude personas (without forcing a mid-chat model switch), with real visual QC and without bloating SQLite with multi-MB base64 blobs.

**Priority order agreed with the user:**
1. Model capability foundation (`MM-01`)
2. Native **PDFs** — chat attachments + working files (`MM-02`)
3. **Video input** — YouTube links & video clips on Gemini (`MM-03`)
4. **Image generation** — tool-backed + direct output, Drive-stored, vision QC (`MM-04`)
5. **Audio input & TTS** — mic/audio attachments + on-demand spoken replies (`MM-05`)
6. **Horizon** — richer generative outputs (short video, animated images, 3D models) via the same tool + Drive artifact pattern (`MM-06`)

*(Specific UI details and provider quirks for each phase will be refined right before building that slice.)*

---

## 2. Locked Decisions

### D1. Model Capability Metadata (Shared Client + Server Rules)
- Extend `js/util/model-rules.js` and a mirrored server helper (guarded by `test-modelparams.js` or a sibling parity test so client and server can never drift) with a per-model capability object:
  ```js
  { vision: true, pdf: true, video: false, audio: false, imageGen: false }
  ```
- Today's mapping:
  - **Anthropic (Claude):** `vision: true`, `pdf: true`, `video: false`, `audio: false`, `imageGen: false`
  - **Google Gemini:** `vision: true`, `pdf: true`, `video: true`, `audio: true`, `imageGen: <true for image-output models>`
  - **Future providers / local LLMs:** declare only what they actually support.
- The composer, drag-and-drop handler, and file panel read these flags to offer only supported affordances (and explain clearly when a file type isn't supported by the active model).

### D2. Large Media & Native PDFs (Inline vs. Drive + Gemini Files API)
- **Native PDFs (`MM-02`, subsumes `CF-02b`):**
  - Small chat-attached PDFs continue as native visual `document` blocks (works on both Anthropic and Gemini).
  - PDFs uploaded as Drive working/project files can be passed natively to `pdf: true` models (bounded by sensible file-size / page caps so a 300-page PDF doesn't blow the context window), falling back to extracted text when needed.
- **YouTube URLs on Gemini (`MM-03`):**
  - Zero downloading or server-side scraping: Gemini's API natively accepts `{ fileData: { fileUri: "https://www.youtube.com/watch?v=..." } }`.
  - When a Gemini (`video: true`) model is active and the user pastes or attaches a YouTube link, offer a clean **Video chip** (*"Attach as video"* vs. leaving as plain text).
- **Large local video / audio files (> ~4 MB):**
  - Never stuff multi-MB base64 blobs into SQLite or Express JSON bodies. Upload temporarily via **Gemini's Files API** (`files.upload`, auto-expires after 48h) and pass the returned `fileUri`.

### D3. Image Generation: Dedicated Image Model + `generate_image` Tool with Vision QC
- **Settings:** Alongside **Aux model**, let the user designate an **Image model** from their catalog (e.g., a Gemini image model today, or OpenAI `gpt-image` later).
- **Tool-backed generation (`generate_image`):**
  - Any persona — **including Claude personas** — can opt into `Image generation` under *Defaults & Capabilities* (`chat → persona → off`, mirroring `toolsEnabled` / `webSearchEnabled`).
  - When the persona calls `generate_image(prompt, aspect_ratio)`:
    1. Solier invokes the configured Image model and saves the full-resolution image as a **chat file in Google Drive** (never raw base64 in SQLite).
    2. Solier returns a lightweight resized preview of the generated image **directly inside the `tool_result`** (both Anthropic `tool_result` and Gemini `functionResponse` support image blocks).
    3. Because Claude and Gemini have **native vision**, the persona literally *sees* the generated image before replying — enabling real visual QC without any separate captioner.
    4. **Spend guardrail:** Cap automatic self-correction (e.g., at most 1 retry per turn, plus a prompt note to ask the user before regenerating further) so a picky model never loops through 5 image calls silently.
    5. **Context hygiene:** The full image renders inline in the chat thread (served from Drive) and appears in the File Panel, while later turns carry only a compact `<tool_trail>` entry (`generated image: "cafe-sketch.png"`) rather than re-sending heavy image tokens on every turn.
- **Direct multimodal models:** If the user chats directly with a native Gemini image-output model, keep that direct path working too — saving generated images to Drive and rendering them inline identically.

### D4. Audio Input, On-Demand TTS & Future Generative Outputs
- **Audio input (`MM-05`):** Mic recording / audio file attachment in the composer. Sent natively on `audio: true` models (Gemini); on `audio: false` models (Claude), optionally transcribed first via a Gemini-backed Aux model so voice input works seamlessly across personas.
- **TTS (spoken replies, `MM-05`):** On-demand play button (`▶`) on assistant messages (never auto-playing by default), using a per-persona voice setting backed by Gemini TTS (or future OpenAI/ElevenLabs).
- **Horizon outputs (`MM-06` — short video, animated/moving images, 3D models):** Follow the exact same **tool + Drive-stored artifact + inline preview card** pattern locked in D3, requiring no chat or database redesign when models mature.

---

## 3. Implementation Slices

| Slice | Scope | Key Notes |
|---|---|---|
| **MM-01** | Model capability metadata & composer guards | Extend `js/util/model-rules.js` + server mirror + parity test; capability-aware composer attachment picker & clear unsupported-media notices |
| **MM-02** | Native PDFs as working files (`CF-02b`) | Native `document` injection for Drive-backed PDFs on `pdf: true` models (Anthropic + Gemini) with size/page bounds + text fallback; File Panel PDF preview |
| **MM-03** | Video & YouTube input (Gemini) | YouTube URL chip in composer → Gemini `fileData.fileUri`; Gemini Files API upload helper for local video clips (> 4 MB) |
| **MM-04** | Image generation (`generate_image` tool + Drive storage + vision QC) | Settings `imageModel` config, `chat → persona → off` capability toggle, `tools/generateImage.js` (Drive save + resized `tool_result` preview + retry cap), inline chat image card + `<tool_trail>` entry, direct Gemini image-output Drive persistence |
| **MM-05** | Audio input & on-demand TTS | Mic/audio upload (native on Gemini, optional Aux transcription on Claude) + per-persona voice setting & on-demand message `▶` playback |
| **MM-06** | Horizon generative outputs *(later)* | Short video, animated images, 3D model artifacts via the D3 tool + Drive + inline card pattern |

---

## 4. Verification Plan

Per `CLAUDE.md` §4 and `docs/PROJECT.md` §9:
- **Capability parity test:** Unit test ensuring client (`js/util/model-rules.js`) and server capability descriptors never diverge.
- **Prompt & cache guards:** Run `routes/test-cacheprefix.js` and `providers/test-cachecontrol.js` when adding `<capabilities>` entries (`## Image Generation`) or multimodal blocks.
- **Live checks (real keys + Drive):**
  - `MM-02`: Native PDF read on both Claude and Gemini (confirm visual chart/table comprehension).
  - `MM-03`: YouTube link summary on Gemini.
  - `MM-04`: Claude persona calling `generate_image` via Gemini image model, inspecting the returned preview, saving to Drive, rendering inline, and surviving reload.
