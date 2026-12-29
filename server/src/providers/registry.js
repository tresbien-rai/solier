/**
 * The provider dispatch map (AX-01).
 *
 * One source of truth for "which providers can this server actually call".
 * That can be narrower than "which provider ids are valid" whenever a future
 * provider has API-key storage before its module lands, so anything that
 * intends to MAKE a call checks this list rather than the id list.
 *
 * It lives here rather than in routes/chat.js because the chat loop is no
 * longer the only caller: the aux model (settings) and chat titling (AX-02)
 * both dispatch outside the chat path, and a third copy of the map is how the
 * three drift apart.
 */

const anthropic = require('./anthropic');
const gemini = require('./gemini');
const openai = require('./openai');

/** Provider id -> module. Add a provider here and every dispatcher sees it. */
const providers = {
  anthropic,
  google: gemini,
  openai,
};

/** Ids this server can actually make a call with. */
const IMPLEMENTED_PROVIDER_IDS = Object.keys(providers);

/**
 * The module for a provider id, or null when it cannot be dispatched to.
 * Returning null rather than throwing lets background work (titling) degrade
 * quietly; the request paths wrap this in their own validation.
 */
function getProviderModule(id) {
  return providers[id] || null;
}

/**
 * Build model parameters for short, deterministic background tasks (chat
 * auto-naming, aux expressions).
 *
 * Delegates to an optional `buildAuxModelParams(model, opts)` hook on the
 * provider module so reasoning-capable models are pinned to their lowest
 * supported reasoning effort while future providers (OpenRouter, local models)
 * fall back safely with zero extra boilerplate unless they need overrides.
 *
 * @param {string|Object} providerOrModule - Provider id or resolved module
 * @param {string} model
 * @param {{ maxTokens?: number, temperature?: number }} [opts]
 * @returns {Object}
 */
function buildAuxModelParams(providerOrModule, model, { maxTokens = 512, temperature = 0 } = {}) {
  const mod = typeof providerOrModule === 'string'
    ? getProviderModule(providerOrModule)
    : providerOrModule;
  if (typeof mod?.buildAuxModelParams === 'function') {
    return mod.buildAuxModelParams(model, { maxTokens, temperature });
  }
  return { maxTokens, temperature, temperatureEnabled: true };
}

module.exports = { providers, IMPLEMENTED_PROVIDER_IDS, getProviderModule, buildAuxModelParams };
