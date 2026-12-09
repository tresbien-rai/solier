/**
 * Location Routes (TL-03, docs/design/TIME_LOCATION_AWARENESS_DESIGN.md)
 *
 * Authenticated endpoint for resolving browser WGS-84 coordinates into a
 * coarse, human-readable city/region/country label using the server's bundled
 * offline city table. Coordinates are never persisted or logged.
 *
 * Endpoints:
 *   - POST /api/location/resolve — { latitude, longitude } -> { resolved, location }
 */

const express = require('express');
const { authenticate } = require('../middleware/authenticate');
const { asyncHandler } = require('../middleware/errorHandler');
const { resolveNearestCity } = require('../utils/locationAwareness');
const AppError = require('../utils/AppError');
const { logger } = require('../utils/logger');

const router = express.Router();

router.use(authenticate);

/**
 * POST /api/location/resolve
 * Body: { latitude: number, longitude: number }
 * Response: { resolved: boolean, location: { label, city, region, country, countryCode, source } | null }
 */
router.post('/resolve', asyncHandler(async (req, res) => {
  const { latitude, longitude } = req.body || {};

  if (typeof latitude !== 'number' || !Number.isFinite(latitude) || latitude < -90 || latitude > 90) {
    throw AppError.validation('latitude must be a finite number between -90 and 90');
  }
  if (typeof longitude !== 'number' || !Number.isFinite(longitude) || longitude < -180 || longitude > 180) {
    throw AppError.validation('longitude must be a finite number between -180 and 180');
  }

  const location = resolveNearestCity(latitude, longitude);
  // Privacy by design: never log raw coordinates.
  logger.debug({ userId: req.user.userId, resolved: Boolean(location) }, 'Coarse location resolved');

  res.json({
    resolved: Boolean(location),
    location,
  });
}));

module.exports = router;
