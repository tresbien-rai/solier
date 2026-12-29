#!/usr/bin/env node
/**
 * Repeatable Dev / CLI Pricing Audit Workflow (U-10, docs/design/USAGE_DASHBOARD_DESIGN.md §5)
 *
 * Calls each implemented provider's `listModels()` adapter using either
 * environment-variable keys or encrypted keys stored in the local Solier SQLite
 * database (never printing, logging, or persisting secrets), checks every
 * selectable model against `BUILTIN_PRICING_RULES` + generation flags, and
 * prints a crisp diff report of any newly released or unpriced model IDs.
 *
 * Usage:
 *   cd server && npm run audit-pricing
 *   cd server && npm run audit-pricing -- --all --strict
 *   cd server && npm run audit-pricing -- --provider=anthropic,google --json
 *   cd server && npm run audit-pricing -- --no-db
 */

const fs = require('node:fs');
const path = require('node:path');

const ENV_VAR_BY_PROVIDER = {
  anthropic: ['ANTHROPIC_API_KEY'],
  google: ['GOOGLE_API_KEY', 'GEMINI_API_KEY'],
  openai: ['OPENAI_API_KEY'],
};

function parseCliArgs(argv) {
  const opts = {
    providers: null,
    user: null,
    dbPath: null,
    envPath: null,
    noDb: false,
    all: false,
    json: false,
    strict: false,
    help: false,
  };

  for (const arg of argv) {
    if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--no-db') opts.noDb = true;
    else if (arg === '--all') opts.all = true;
    else if (arg === '--json') opts.json = true;
    else if (arg === '--strict') opts.strict = true;
    else if (arg.startsWith('--provider=')) {
      opts.providers = arg.slice('--provider='.length).split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
    } else if (arg.startsWith('--user=')) {
      opts.user = arg.slice('--user='.length).trim() || null;
    } else if (arg.startsWith('--db=')) {
      opts.dbPath = arg.slice('--db='.length).trim() || null;
    } else if (arg.startsWith('--env=')) {
      opts.envPath = arg.slice('--env='.length).trim() || null;
    }
  }
  return opts;
}

function printHelp() {
  console.log([
    'Solier Model Pricing Audit (U-10)',
    '',
    'Usage: node src/scripts/audit-pricing.js [options]',
    '',
    'Options:',
    '  --provider=a,b      Audit only listed providers (anthropic, google, openai)',
    '  --user=<email|id>   Use a specific DB user\'s stored encrypted keys',
    '  --db=<path>         Override SQLite database path',
    '  --env=<path>        Override .env path (for ENCRYPTION_KEY)',
    '  --no-db             Read API keys from environment variables only',
    '  --all               Include already-priced models in output',
    '  --json              Emit machine-readable JSON report',
    '  --strict            Exit with code 1 if any selectable model is unpriced',
    '  --help, -h          Show this help',
  ].join('\n'));
}

function findMatchedPrefix(provider, modelId, builtinRules) {
  const rules = builtinRules[provider];
  if (!Array.isArray(rules)) return null;
  let id = String(modelId || '').trim().toLowerCase();
  if (provider === 'google' && id.startsWith('models/')) {
    id = id.slice('models/'.length);
  }
  for (const rule of rules) {
    if (id === rule.prefix || id.startsWith(`${rule.prefix}-`)) {
      return rule.prefix;
    }
  }
  return null;
}

function formatCompactRate(rates) {
  if (!rates) return 'UNPRICED';
  const fmt = (n) => {
    if (n == null) return '—';
    const s = Number(n.toPrecision(6)).toString();
    return `$${s}`;
  };
  if (rates.perImage != null && rates.outputPer1M == null && rates.imageOutputPer1M == null) {
    return `${fmt(rates.perImage)}/img`;
  }
  if (rates.imageOutputPer1M != null) {
    return `${fmt(rates.inputPer1M)} / ${fmt(rates.imageOutputPer1M)} /M img`;
  }
  return `${fmt(rates.inputPer1M)} / ${fmt(rates.outputPer1M)} /M`;
}

function inspectGenerationNote(provider, modelId, providerModule) {
  if (!providerModule) return null;
  if (provider === 'anthropic' && typeof providerModule.isCurrentGenerationModel === 'function') {
    return providerModule.isCurrentGenerationModel(modelId) ? 'claude-4.7+' : 'legacy';
  }
  if (provider === 'google' && typeof providerModule.isCurrentGenerationModel === 'function') {
    return providerModule.isCurrentGenerationModel(modelId) ? 'gemini-3.5+' : 'legacy';
  }
  if (provider === 'openai') {
    if (typeof providerModule.isGpt6PlusModel === 'function' && providerModule.isGpt6PlusModel(modelId)) return 'gpt-6+';
    if (typeof providerModule.isReasoningModel === 'function' && providerModule.isReasoningModel(modelId)) return 'reasoning';
    return 'standard';
  }
  return null;
}

/**
 * Pure audit evaluator: compares a provider's returned selectable models list
 * against `pricingCatalog` and provider generation rules.
 *
 * @param {string} provider
 * @param {Array<Object>} models
 * @param {Object} deps
 * @returns {{
 *   provider: string,
 *   total: number,
 *   pricedCount: number,
 *   unpricedCount: number,
 *   priced: Array<Object>,
 *   unpriced: Array<Object>,
 * }}
 */
function auditProviderModels(provider, models, { pricingCatalog, providerModule = null } = {}) {
  const list = Array.isArray(models) ? models : [];
  const priced = [];
  const unpriced = [];

  for (const m of list) {
    const id = String(m?.id || '').trim();
    if (!id) continue;
    const name = String(m?.display_name || m?.name || id).trim();
    const role = m?.role || 'chat';
    const rates = pricingCatalog.getBuiltinRateCard(provider, id);
    const matchedPrefix = rates ? findMatchedPrefix(provider, id, pricingCatalog.BUILTIN_PRICING_RULES) : null;
    const generation = inspectGenerationNote(provider, id, providerModule);

    const entry = {
      id,
      name,
      role,
      generation,
      matchedPrefix,
      rateSummary: formatCompactRate(rates),
    };
    if (rates) priced.push(entry);
    else unpriced.push(entry);
  }

  return {
    provider,
    total: priced.length + unpriced.length,
    pricedCount: priced.length,
    unpricedCount: unpriced.length,
    priced,
    unpriced,
  };
}

function loadEnvIfPresent(explicitEnvPath) {
  const dotenv = require('dotenv');
  const candidates = explicitEnvPath
    ? [path.resolve(explicitEnvPath)]
    : [path.resolve(__dirname, '../../.env')];
  for (const p of candidates) {
    if (fs.existsSync(p)) {
      dotenv.config({ path: p, override: false });
      return p;
    }
  }
  return null;
}

function loadDbKeys({ dbPath, userFilter, providers }) {
  const result = {};
  const resolvedDb = dbPath
    ? path.resolve(dbPath)
    : path.resolve(__dirname, '../../data/assistant.db');
  if (!fs.existsSync(resolvedDb)) {
    return { keys: result, note: `DB not found at ${resolvedDb}` };
  }

  let Database;
  try {
    Database = require('better-sqlite3');
  } catch {
    return { keys: result, note: 'better-sqlite3 unavailable' };
  }

  const { decrypt } = require('../utils/encryption');
  const db = new Database(resolvedDb, { readonly: true });
  try {
    let targetUserId = null;
    if (userFilter) {
      const u = db.prepare('SELECT id FROM users WHERE id = ? OR lower(email) = lower(?) LIMIT 1').get(userFilter, userFilter);
      if (!u) return { keys: result, note: `User "${userFilter}" not found in DB` };
      targetUserId = u.id;
    }

    for (const prov of providers) {
      const rows = targetUserId
        ? db.prepare('SELECT encrypted_key FROM api_keys WHERE user_id = ? AND provider = ?').all(targetUserId, prov)
        : db.prepare('SELECT encrypted_key FROM api_keys WHERE provider = ? ORDER BY updated_at DESC').all(prov);
      if (!rows || rows.length === 0) continue;
      let decrypted = null;
      for (const row of rows) {
        if (!row?.encrypted_key) continue;
        try {
          const plain = decrypt(row.encrypted_key);
          if (plain) {
            decrypted = plain;
            break;
          }
        } catch {
          // Try next stored row; never surface ciphertext.
        }
      }
      result[prov] = decrypted
        ? { key: decrypted, source: 'db' }
        : { key: null, source: 'db-decrypt-failed' };
    }
  } finally {
    db.close();
  }
  return { keys: result, note: null };
}

function resolveProviderKeys(providers, opts) {
  const resolved = {};
  const needDb = [];

  for (const prov of providers) {
    const envNames = ENV_VAR_BY_PROVIDER[prov] || [];
    let found = null;
    for (const envName of envNames) {
      const val = process.env[envName];
      if (typeof val === 'string' && val.trim()) {
        found = { key: val.trim(), source: `env:${envName}` };
        break;
      }
    }
    if (found) resolved[prov] = found;
    else needDb.push(prov);
  }

  let dbNote = null;
  if (!opts.noDb && needDb.length > 0) {
    const dbRes = loadDbKeys({ dbPath: opts.dbPath, userFilter: opts.user, providers: needDb });
    dbNote = dbRes.note;
    for (const [prov, info] of Object.entries(dbRes.keys)) {
      resolved[prov] = info;
    }
  }

  return { resolved, dbNote };
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    process.exit(0);
  }

  loadEnvIfPresent(opts.envPath);

  const registry = require('../providers/registry');
  const pricingCatalog = require('../providers/pricingCatalog');

  const targetProviders = (opts.providers && opts.providers.length > 0)
    ? opts.providers.filter((p) => registry.IMPLEMENTED_PROVIDER_IDS.includes(p))
    : registry.IMPLEMENTED_PROVIDER_IDS;

  if (targetProviders.length === 0) {
    console.error(`No implemented providers matched. Available: ${registry.IMPLEMENTED_PROVIDER_IDS.join(', ')}`);
    process.exit(2);
  }

  const { resolved: keyMap, dbNote } = resolveProviderKeys(targetProviders, opts);
  const reports = [];
  let totalUnpriced = 0;
  let totalErrors = 0;

  for (const provider of targetProviders) {
    const entry = keyMap[provider];
    const providerModule = registry.getProviderModule(provider);
    if (!entry || !entry.key) {
      const reason = entry?.source === 'db-decrypt-failed'
        ? 'stored DB key could not be decrypted (check ENCRYPTION_KEY / --env)'
        : 'no API key in env or local DB';
      reports.push({ provider, skipped: true, reason });
      continue;
    }

    try {
      const models = await providerModule.listModels(entry.key);
      const audit = auditProviderModels(provider, models, { pricingCatalog, providerModule });
      totalUnpriced += audit.unpricedCount;
      reports.push({ ...audit, keySource: entry.source, skipped: false });
    } catch (err) {
      totalErrors++;
      reports.push({ provider, skipped: false, error: err.message || String(err), keySource: entry.source });
    }
  }

  if (opts.json) {
    console.log(JSON.stringify({ auditedAt: new Date().toISOString(), dbNote, reports }, null, 2));
  } else {
    console.log('='.repeat(68));
    console.log('Solier Live Model Pricing Audit (U-10)');
    console.log('='.repeat(68));
    if (dbNote) console.log(`Note: ${dbNote}`);

    for (const r of reports) {
      console.log(`\n[${r.provider.toUpperCase()}]`);
      if (r.skipped) {
        console.log(`  Skipped: ${r.reason}`);
        continue;
      }
      if (r.error) {
        console.log(`  ERROR: ${r.error}`);
        continue;
      }
      console.log(`  Selectable: ${r.total}  |  Priced: ${r.pricedCount}  |  Unpriced: ${r.unpricedCount}  (key: ${r.keySource})`);
      if (r.unpricedCount > 0) {
        console.log('  Unpriced models:');
        for (const m of r.unpriced) {
          const meta = [m.role, m.generation].filter(Boolean).join(', ');
          console.log(`    - ${m.id}  (${m.name})  [${meta}]`);
        }
      } else {
        console.log('  ✓ All selectable models match a built-in pricing rule.');
      }
      if (opts.all && r.priced.length > 0) {
        console.log('  Priced models:');
        for (const m of r.priced) {
          console.log(`    · ${m.id}  →  ${m.rateSummary}  (rule: ${m.matchedPrefix})`);
        }
      }
    }
    console.log('\n' + '='.repeat(68));
  }

  if (totalErrors > 0) process.exit(1);
  if (opts.strict && totalUnpriced > 0) process.exit(1);
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err.message || err);
    process.exit(1);
  });
}

module.exports = {
  parseCliArgs,
  auditProviderModels,
  findMatchedPrefix,
  formatCompactRate,
};
