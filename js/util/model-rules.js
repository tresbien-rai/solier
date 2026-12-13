/**
 * Which request parameters a model accepts, decided from its id.
 *
 * The client copy of the rules in server/src/providers/anthropic.js and
 * gemini.js (each's `isCurrentGenerationModel`, plus Anthropic's
 * `acceptsPrefill`), which are what actually shape the request. The server
 * can't import a browser module (it is CommonJS on Node 20), so this file
 * mirrors them, and server/src/providers/test-modelparams.js loads THIS file
 * and checks both agree on every id it knows — change one and that test makes
 * you change the other. Dependency-free on purpose: the test imports it as-is.
 */

// ---------------------------------------------------------------------------
// Claude
// ---------------------------------------------------------------------------

const CLAUDE_ID = /^claude-[a-z]+-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?$/;

/**
 * Parse `claude-<family>-<major>[-<minor>][-<date>]` into its version.
 * Old `claude-3-5-sonnet-…` naming and custom ids don't parse → null.
 * @param {string} model
 * @returns {{major: number, minor: number} | null}
 */
function claudeVersion(model) {
    const m = CLAUDE_ID.exec(String(model || ''));
    if (!m) return null;
    return { major: Number(m[1]), minor: m[2] === undefined ? 0 : Number(m[2]) };
}

function atLeast(model, major, minor) {
    const v = claudeVersion(model);
    return Boolean(v) && (v.major > major || (v.major === major && v.minor >= minor));
}

/**
 * Claude 4.7 and later (Opus 4.7/4.8/5/5.5, Sonnet 5/5.5, Haiku 5.5, Fable):
 * no temperature / top_p / top_k, and thinking is adaptive only (no budget).
 * @param {string} model
 * @returns {boolean}
 */
export function isCurrentClaude(model) {
    return atLeast(model, 4, 7);
}

/**
 * Prefill (a trailing assistant message) is rejected with a 400 from Claude
 * 4.6 on.
 * @param {string} model
 * @returns {boolean}
 */
export function claudeAcceptsPrefill(model) {
    return !atLeast(model, 4, 6);
}

/**
 * Effort (`output_config.effort`) is supported from Claude 4.6 on.
 * @param {string} model
 * @returns {boolean}
 */
export function claudeSupportsEffort(model) {
    return atLeast(model, 4, 6);
}

/**
 * Effort `'max'` is supported on Opus 4.6 and later.
 * @param {string} model
 * @returns {boolean}
 */
export function claudeSupportsMaxEffort(model) {
    return atLeast(model, 4, 6) && /^claude-opus-/i.test(String(model || ''));
}

// ---------------------------------------------------------------------------
// Gemini
// ---------------------------------------------------------------------------

const GEMINI_ID = /^gemini-(\d+)(?:\.(\d+))?-/;

/**
 * Gemini 3.5 and later (3.6 Flash, 3.5 Flash-Lite, 3.8 Flash, 4 Argon; 3.5
 * Flash is routed to 3.6): temperature / top_p / top_k are ignored (a 400 in
 * future generations), prefill is a 400, and thinking is set by level — the
 * budget is deprecated. Ids are `gemini-<major>[.<minor>]-<name>`; aliases
 * like `gemini-flash-latest` don't parse and are treated as older.
 * @param {string} model
 * @returns {boolean}
 */
export function isCurrentGemini(model) {
    const m = GEMINI_ID.exec(String(model || ''));
    if (!m) return false;
    const major = Number(m[1]);
    const minor = m[2] === undefined ? 0 : Number(m[2]);
    return major > 3 || (major === 3 && minor >= 5);
}

// ---------------------------------------------------------------------------
// OpenAI (OA-03 — mirrors server/src/providers/openai.js)
// ---------------------------------------------------------------------------

const OPENAI_O_SERIES_ID = /^o[134](?:-|$)/i;
const OPENAI_GPT5_PLUS_ID = /^gpt-([5-9]|\d{2,})(?:\.(\d+))?(?:-|$)/i;
const OPENAI_GPT6_PLUS_ID = /^gpt-([6-9]|\d{2,})(?:\.(\d+))?(?:-|$)/i;
const OPENAI_GPT41_ID = /^gpt-4\.1(?:-|$)/i;
const OPENAI_CHAT_ALIAS_SUFFIX = /-chat(?:-|$)/i;

/**
 * Reasoning-capable OpenAI models (o-series and GPT-5+, excluding `-chat`
 * non-reasoning aliases like `gpt-5-chat-latest`).
 * @param {string} model
 * @returns {boolean}
 */
export function isOpenAIReasoningModel(model) {
    const id = String(model || '');
    if (OPENAI_O_SERIES_ID.test(id)) return true;
    if (OPENAI_GPT5_PLUS_ID.test(id) && !OPENAI_CHAT_ALIAS_SUFFIX.test(id)) return true;
    return false;
}

/**
 * GPT-5+ family (excluding `-chat` aliases), which supports `text.verbosity`.
 * @param {string} model
 * @returns {boolean}
 */
export function isOpenAIGpt5Plus(model) {
    const id = String(model || '');
    return OPENAI_GPT5_PLUS_ID.test(id) && !OPENAI_CHAT_ALIAS_SUFFIX.test(id);
}

/**
 * GPT-6+ family (e.g. `gpt-6.2-sol`, `gpt-6-luna`), which supports
 * `low` / `medium` / `high` / `xhigh` / `max` and rejects `none` / `minimal`.
 * @param {string} model
 * @returns {boolean}
 */
export function isOpenAIGpt6Plus(model) {
    const id = String(model || '');
    return OPENAI_GPT6_PLUS_ID.test(id) && !OPENAI_CHAT_ALIAS_SUFFIX.test(id);
}

/**
 * GPT-5.1 / 5.2 models accept `reasoning.effort: 'none'`, unlocking sampling
 * parameters (`temperature` / `top_p`). Base GPT-5 and GPT-6+ reject `none`.
 * @param {string} model
 * @returns {boolean}
 */
export function openaiSupportsNoneEffort(model) {
    const id = String(model || '');
    if (OPENAI_CHAT_ALIAS_SUFFIX.test(id)) return false;
    const m = OPENAI_GPT5_PLUS_ID.exec(id);
    if (!m) return false;
    const major = Number(m[1]);
    const minor = m[2] === undefined ? 0 : Number(m[2]);
    return major === 5 && minor >= 1;
}

/**
 * Whether OpenAI accepts `temperature` / `top_p` for this model + effort.
 * @param {string} model
 * @param {string} [reasoningEffort]
 * @returns {boolean}
 */
export function openaiSupportsSampling(model, reasoningEffort) {
    if (!isOpenAIReasoningModel(model)) return true;
    if (openaiSupportsNoneEffort(model) && reasoningEffort === 'none') return true;
    return false;
}

/**
 * Whether OpenAI supports `prompt_cache_retention: '24h'` (GPT-4.1 & GPT-5+).
 * @param {string} model
 * @returns {boolean}
 */
export function openaiSupportsCacheRetention(model) {
    const id = String(model || '');
    return OPENAI_GPT41_ID.test(id) || OPENAI_GPT5_PLUS_ID.test(id);
}

// ---------------------------------------------------------------------------
// Multimodal capabilities & roles (MM-01 — mirrors server/src/providers/capabilities.js)
// ---------------------------------------------------------------------------

const GOOGLE_IMAGEN_ID = /^imagen(?:-|$)/i;
const GOOGLE_NATIVE_IMAGE_CHAT_ID = /(?:^|-)image(?:-|$)|nano-banana/i;
const OPENAI_IMAGE_ID = /^(?:gpt-image|dall-e)(?:-|$)/i;
const OPENAI_GPT_IMAGE_ID = /^gpt-image(?:-|$)/i;

/**
 * Derive a model's multimodal capability profile and role from its provider + id.
 * Mirrors `server/src/providers/capabilities.js`; `test-modelparams.js` checks
 * both copies stay identical.
 *
 * @param {string} provider
 * @param {string} modelId
 * @returns {{
 *   role: 'chat' | 'image',
 *   vision: boolean,
 *   pdf: boolean,
 *   audio: boolean,
 *   video: boolean,
 *   imageGen: boolean,
 *   referenceImage: boolean,
 * }}
 */
export function getModelCapabilities(provider, modelId) {
    const p = String(provider || '').toLowerCase();
    const id = String(modelId || '').trim();

    if (p === 'anthropic') {
        return {
            role: 'chat',
            vision: true,
            pdf: true,
            audio: false,
            video: false,
            imageGen: false,
            referenceImage: false,
        };
    }

    if (p === 'google') {
        if (GOOGLE_IMAGEN_ID.test(id)) {
            return {
                role: 'image',
                vision: false,
                pdf: false,
                audio: false,
                video: false,
                imageGen: true,
                referenceImage: false,
            };
        }
        const nativeImg = GOOGLE_NATIVE_IMAGE_CHAT_ID.test(id);
        return {
            role: 'chat',
            vision: true,
            pdf: true,
            audio: true,
            video: true,
            imageGen: nativeImg,
            referenceImage: nativeImg,
        };
    }

    if (p === 'openai') {
        if (OPENAI_IMAGE_ID.test(id)) {
            return {
                role: 'image',
                vision: false,
                pdf: false,
                audio: false,
                video: false,
                imageGen: true,
                referenceImage: OPENAI_GPT_IMAGE_ID.test(id),
            };
        }
        return {
            role: 'chat',
            vision: true,
            pdf: true,
            audio: false,
            video: false,
            imageGen: false,
            referenceImage: false,
        };
    }

    return {
        role: 'chat',
        vision: true,
        pdf: false,
        audio: false,
        video: false,
        imageGen: false,
        referenceImage: false,
    };
}

/** True when a model is a pure image generator (never usable as a chat LLM). */
export function isPureImageModel(provider, modelId) {
    return getModelCapabilities(provider, modelId).role === 'image';
}

/** True when a chat model natively outputs images inline (e.g. gemini-*-image*). */
export function isNativeImageChatModel(provider, modelId) {
    const caps = getModelCapabilities(provider, modelId);
    return caps.role === 'chat' && caps.imageGen;
}

/** True when a model can generate images (either pure image or native chat image). */
export function isImageCapableModel(provider, modelId) {
    return getModelCapabilities(provider, modelId).imageGen;
}

/**
 * Check whether an attachment of `mediaKind` ('image'|'pdf'|'audio'|'video'|'code'|'document')
 * is supported by a model's capabilities.
 *
 * @param {ReturnType<typeof getModelCapabilities>} caps
 * @param {string} mediaKind
 * @param {string} [modelLabel]
 * @returns {{ supported: boolean, reasonKey?: string, reason?: string }}
 */
export function checkAttachmentSupport(caps, mediaKind, modelLabel = 'the current model') {
    if (!caps || mediaKind === 'code' || mediaKind === 'document' || mediaKind === 'web_link') {
        return { supported: true };
    }
    if (mediaKind === 'image') {
        return caps.vision
            ? { supported: true }
            : {
                supported: false,
                reasonKey: 'modelRules.unsupportedImage',
                reason: `Images aren't supported by ${modelLabel}.`,
            };
    }
    if (mediaKind === 'pdf') {
        return caps.pdf
            ? { supported: true }
            : {
                supported: false,
                reasonKey: 'modelRules.unsupportedPdf',
                reason: `PDF files aren't supported by ${modelLabel}.`,
            };
    }
    if (mediaKind === 'video') {
        return caps.video
            ? { supported: true }
            : {
                supported: false,
                reasonKey: 'modelRules.unsupportedVideo',
                reason: `Video attachments aren't supported by ${modelLabel}. Switch to a Gemini model to attach video.`,
            };
    }
    if (mediaKind === 'audio') {
        return caps.audio
            ? { supported: true }
            : {
                supported: false,
                reasonKey: 'modelRules.unsupportedAudio',
                reason: `Audio attachments aren't supported by ${modelLabel}. Switch to a Gemini model to attach audio.`,
            };
    }
    return { supported: true };
}
