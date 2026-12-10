/**
 * Per-model capability metadata & role classification (MM-01).
 *
 * Mirrored verbatim in `js/util/model-rules.js` (dependency-free browser ES
 * module). `server/src/providers/test-modelparams.js` checks that both copies
 * return identical results for every provider + model id — change one and that
 * test makes you change the other.
 *
 * Roles:
 * - `'chat'`  — conversational LLM (usable as Main, Aux, or fixed-model persona)
 * - `'image'` — pure image-generation model (e.g. `imagen-*`, `gpt-image-*`,
 *               `dall-e-*`); usable as the Dedicated Image Model (MM-05), never
 *               as a chat LLM.
 */

const GOOGLE_IMAGEN_ID = /^imagen(?:-|$)/i;
const GOOGLE_NATIVE_IMAGE_CHAT_ID = /(?:^|-)image(?:-|$)|nano-banana/i;
const OPENAI_IMAGE_ID = /^(?:gpt-image|dall-e)(?:-|$)/i;
const OPENAI_GPT_IMAGE_ID = /^gpt-image(?:-|$)/i;

/**
 * Derive a model's capability profile and role from its provider + id.
 *
 * @param {string} provider - 'anthropic' | 'google' | 'openai' | other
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
function getModelCapabilities(provider, modelId) {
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

  // Conservative fallback for unknown / future providers.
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
function isPureImageModel(provider, modelId) {
  return getModelCapabilities(provider, modelId).role === 'image';
}

/** True when a chat model natively outputs images inline (e.g. gemini-*-image*). */
function isNativeImageChatModel(provider, modelId) {
  const caps = getModelCapabilities(provider, modelId);
  return caps.role === 'chat' && caps.imageGen;
}

/** True when a model can generate images (either pure image or native chat image). */
function isImageCapableModel(provider, modelId) {
  return getModelCapabilities(provider, modelId).imageGen;
}

module.exports = {
  getModelCapabilities,
  isPureImageModel,
  isNativeImageChatModel,
  isImageCapableModel,
};
