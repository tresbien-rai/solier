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
