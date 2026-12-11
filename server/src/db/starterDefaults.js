/**
 * Shared starter defaults for Soli & new-user settings (DF-01 / QoL Pass 3).
 *
 * Kept in its own leaf module so `routes/auth.js` (new-user seeding),
 * `dal.ensureStarterPersona` (auto-backfilling older accounts),
 * `dal.resetStarterPersona` ("Reset Soli to defaults"), and
 * `dal.resetUserAccount` (Danger Zone factory reset) all read the exact same
 * single source of truth.
 */

const DEFAULT_STARTER_PERSONA = {
  name: 'Soli',
  roleLabel: 'Companion',
  tagline: 'Always a spare chair by the window.',
  traits: {
    personality: [{ id: 'calm' }, { id: 'warm' }, { id: 'curious' }],
    speech: [{ id: 'conversational' }],
    expertise: [{ id: 'general_helper' }],
    relationship: [{ id: 'peer' }],
  },
  systemPrompt: "Keep answers clear and grounded, say when you're unsure, and match the pace of the conversation.",
  modelConfig: { mode: 'shared' },
  isStarter: true,
};

/**
 * Seed a brand-new (or factory-reset) user with Soli + starter settings.
 * Accepts an optional `dalApi` so `dal.js` can call this directly without
 * circular module initialization issues.
 * @param {string} userId
 * @param {{ createPersona: Function, upsertSettings: Function }} [dalApi]
 */
function seedNewUserDefaults(userId, dalApi = null) {
  const store = dalApi || require('./dal');
  store.createPersona(userId, DEFAULT_STARTER_PERSONA);

  store.upsertSettings(userId, {
    avatarSize: 'medium',
    avatarPosition: 'top-right',
    showAvatar: true,
    currentModelConfig: { provider: null, model: null },
  });
}

module.exports = {
  DEFAULT_STARTER_PERSONA,
  seedNewUserDefaults,
};
