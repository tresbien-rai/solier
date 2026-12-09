/**
 * Opt-in Location Awareness helpers (TL-03, docs/design/TIME_LOCATION_AWARENESS_DESIGN.md)
 *
 * Privacy-first coarse location resolution and prompt block builders:
 *   - `resolveNearestCity(lat, lon)`: offline nearest-city lookup backed by
 *     `city-timezones` (~7.3k world cities). Coordinates never leave the Solier
 *     server, and only coarse city/region/country labels are returned.
 *   - `sanitizeClientLocation(raw)`: validates transient client-supplied
 *     location labels (device-resolved or user-typed manual overrides),
 *     stripping angle brackets so input can never break XML framing.
 *   - `buildCurrentLocationBlock(...)`: emits `<current_location>...</current_location>`
 *     for the volatile `<current_context>` tail, respecting the Profile privacy
 *     boundary for the user's static Home location.
 *
 * Designed behind a clean seam so future Stage 2+ capabilities (external
 * reverse geocoding, Google Maps grounding / routing APIs) can plug in without
 * changing the prompt contract.
 */

const cityTimezones = require('city-timezones');

const MAX_LOCATION_CHARS = 120;
const MAX_CITY_DISTANCE_KM = 250;
const EARTH_RADIUS_KM = 6371;
const DEG_TO_RAD = Math.PI / 180;

let cachedCities = null;

function getCityTable() {
  if (!cachedCities) {
    cachedCities = (cityTimezones.cityMapping || [])
      .filter((c) => c && typeof c.lat === 'number' && typeof c.lng === 'number' && Number.isFinite(c.lat) && Number.isFinite(c.lng) && c.city)
      .map((c) => ({
        city: String(c.city).trim(),
        region: typeof c.province === 'string' ? c.province.trim() : '',
        country: typeof c.country === 'string' ? c.country.trim() : '',
        countryCode: typeof c.iso2 === 'string' ? c.iso2.trim().toUpperCase() : '',
        lat: c.lat,
        lng: c.lng,
        latRad: c.lat * DEG_TO_RAD,
        lngRad: c.lng * DEG_TO_RAD,
      }));
  }
  return cachedCities;
}

function haversineKm(lat1Rad, lng1Rad, lat2Rad, lng2Rad) {
  const dLat = lat2Rad - lat1Rad;
  const dLng = lng2Rad - lng1Rad;
  const a = Math.sin(dLat / 2) ** 2
    + Math.cos(lat1Rad) * Math.cos(lat2Rad) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.min(1, Math.sqrt(a)));
}

/**
 * Format coarse city / region / country without duplicating identical names
 * (e.g., Tokyo / Tokyo / Japan -> "Tokyo, Japan").
 */
function formatCoarseLabel({ city, region, country }) {
  const parts = [];
  const seen = new Set();
  for (const raw of [city, region, country]) {
    const val = typeof raw === 'string' ? raw.trim() : '';
    if (!val) continue;
    const key = val.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    parts.push(val);
  }
  return parts.join(', ');
}

/**
 * Offline nearest-city lookup from WGS-84 coordinates.
 * Returns null if coordinates are invalid or farther than MAX_CITY_DISTANCE_KM
 * (e.g., open ocean) so we never fabricate an inaccurate city.
 *
 * @param {number} latitude
 * @param {number} longitude
 * @returns {{ city: string, region: string, country: string, countryCode: string, label: string, source: 'device' }|null}
 */
function resolveNearestCity(latitude, longitude) {
  if (typeof latitude !== 'number' || typeof longitude !== 'number') return null;
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return null;
  if (latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180) return null;

  const cities = getCityTable();
  const latRad = latitude * DEG_TO_RAD;
  const lngRad = longitude * DEG_TO_RAD;

  let best = null;
  let bestDist = Infinity;

  for (let i = 0; i < cities.length; i++) {
    const c = cities[i];
    // Quick bounding-box pre-filter (~2.5 deg lat ≈ 278 km) to keep scan fast.
    if (Math.abs(c.lat - latitude) > 2.5) continue;
    const dist = haversineKm(latRad, lngRad, c.latRad, c.lngRad);
    if (dist < bestDist) {
      bestDist = dist;
      best = c;
    }
  }

  if (!best || bestDist > MAX_CITY_DISTANCE_KM) return null;

  return {
    city: best.city,
    region: best.region,
    country: best.country,
    countryCode: best.countryCode,
    label: formatCoarseLabel(best),
    source: 'device',
  };
}

/** Strip angle brackets & collapse whitespace so labels cannot break XML tags. */
function cleanLocationText(raw) {
  if (typeof raw !== 'string') return '';
  return raw
    .replace(/[<>]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_LOCATION_CHARS);
}

/**
 * Normalize an ephemeral client-supplied location payload (either a string or
 * `{ label, source: 'device' | 'manual' }`). Returns null when empty/invalid.
 *
 * @param {unknown} raw
 * @returns {{ label: string, source: 'device'|'manual' }|null}
 */
function sanitizeClientLocation(raw) {
  if (!raw) return null;
  if (typeof raw === 'string') {
    const label = cleanLocationText(raw);
    return label ? { label, source: 'manual' } : null;
  }
  if (typeof raw === 'object' && !Array.isArray(raw)) {
    const label = cleanLocationText(raw.label);
    if (!label) return null;
    const source = raw.source === 'device' ? 'device' : 'manual';
    return { label, source };
  }
  return null;
}

/** Primary city token before the first comma, lowercased, for travel deduping. */
function primaryCityToken(label) {
  return String(label || '').split(',')[0].trim().toLowerCase();
}

/**
 * Build the volatile `<current_location>` block for `<current_context>`.
 *
 * Privacy boundary:
 *   - Returns '' when `clientLocation` is absent/empty (paused or unset).
 *   - When `profileEnabled` is false, `homeLocation` is NEVER consulted or
 *     revealed.
 *   - When `profileEnabled` is true and `homeLocation` clearly names a
 *     different city than `clientLocation`, notes the home location cleanly.
 *
 * @param {Object} opts
 * @param {unknown} opts.clientLocation
 * @param {string|null} [opts.homeLocation]
 * @param {boolean} [opts.profileEnabled=false]
 * @returns {string}
 */
function buildCurrentLocationBlock({ clientLocation = null, homeLocation = null, profileEnabled = false } = {}) {
  const loc = sanitizeClientLocation(clientLocation);
  if (!loc) return '';

  const cleanHome = profileEnabled ? cleanLocationText(homeLocation) : '';
  const differsFromHome = Boolean(
    cleanHome
    && cleanHome.toLowerCase() !== loc.label.toLowerCase()
    && primaryCityToken(cleanHome) !== primaryCityToken(loc.label)
  );

  const notes = [];
  if (loc.source === 'device') notes.push('approximate');
  if (differsFromHome) notes.push(`home location: ${cleanHome}`);

  if (notes.length > 0) {
    return `<current_location>${loc.label} (${notes.join('; ')})</current_location>`;
  }
  return `<current_location>${loc.label}</current_location>`;
}

module.exports = {
  MAX_LOCATION_CHARS,
  MAX_CITY_DISTANCE_KM,
  formatCoarseLabel,
  resolveNearestCity,
  sanitizeClientLocation,
  buildCurrentLocationBlock,
};
