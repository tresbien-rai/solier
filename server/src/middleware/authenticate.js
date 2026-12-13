/**
 * Authentication Middleware
 *
 * Verifies JWT tokens from the Authorization header or cookies.
 * Attaches user info to req.user for downstream handlers.
 */

const jwt = require('jsonwebtoken');
const config = require('../config');
const AppError = require('../utils/AppError');

/**
 * Extract JWT token from request
 * Checks Authorization header first, then cookies
 * @param {Request} req - Express request object
 * @returns {string|null} The JWT token or null if not found
 */
function extractToken(req) {
  // Check Authorization header (Bearer token)
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    return authHeader.slice(7);
  }

  // Check cookies
  if (req.cookies && req.cookies.token) {
    return req.cookies.token;
  }

  // Check query parameter (for OAuth callback redirect)
  if (req.query && req.query.token) {
    return req.query.token;
  }

  return null;
}

/**
 * Set the auth JWT as an httpOnly cookie. Shared by OAuth callback, dev-login,
 * and sliding session refresh so cookie flags and lifetime stay identical.
 * @param {import('express').Response} res
 * @param {string} token
 */
function setAuthCookie(res, token) {
  res.cookie('token', token, {
    httpOnly: true,
    secure: !config.isDev,
    sameSite: 'lax',
    maxAge: config.sessionMaxAgeMs,
  });
}

/**
 * Return true when a verified JWT is old enough to warrant sliding the session
 * window forward.
 * @param {{ iat?: number }} decoded
 * @param {number} [nowSec]
 * @returns {boolean}
 */
function shouldRefreshSession(decoded, nowSec = Math.floor(Date.now() / 1000)) {
  if (!decoded || typeof decoded.iat !== 'number') return false;
  return (nowSec - decoded.iat) >= config.sessionRefreshAfterSeconds;
}

/**
 * Re-issue the auth cookie when the current session token is past the sliding
 * refresh threshold. No-ops if the token is still fresh or headers were sent.
 * @param {import('express').Response} res
 * @param {{ userId: string, email: string, displayName?: string, iat?: number }} decoded
 * @param {number} [nowSec]
 * @returns {boolean} true if a refreshed cookie was written
 */
function maybeRefreshSessionCookie(res, decoded, nowSec = Math.floor(Date.now() / 1000)) {
  if (!res || res.headersSent || !shouldRefreshSession(decoded, nowSec)) {
    return false;
  }
  const freshToken = generateToken({
    userId: decoded.userId,
    email: decoded.email,
    displayName: decoded.displayName,
  });
  setAuthCookie(res, freshToken);
  return true;
}

/**
 * Authentication middleware
 * Verifies JWT and attaches user to request
 *
 * Usage: app.use('/api/protected', authenticate, routes);
 *
 * After this middleware, req.user contains:
 * - userId: string (database user ID)
 * - email: string
 * - displayName: string
 */
function authenticate(req, res, next) {
  const token = extractToken(req);

  if (!token) {
    return next(AppError.auth('No authentication token provided').withI18n('errors.server.authMissingToken'));
  }

  try {
    const decoded = jwt.verify(token, config.jwtSecret);

    // Attach user info to request
    req.user = {
      userId: decoded.userId,
      email: decoded.email,
      displayName: decoded.displayName,
    };

    // Slide the 30-day session forward on active cookie-authenticated requests
    // (never for Bearer-header or query-token callers).
    const authHeader = req.headers.authorization;
    const usedBearer = Boolean(authHeader && authHeader.startsWith('Bearer '));
    if (!usedBearer && req.cookies?.token && token === req.cookies.token) {
      maybeRefreshSessionCookie(res, decoded);
    }

    next();
  } catch (err) {
    if (err.name === 'TokenExpiredError') {
      return next(
        AppError.auth('Your session has expired. Please sign in again.').withI18n('errors.server.authSessionExpired')
      );
    }

    if (err.name === 'JsonWebTokenError') {
      return next(AppError.auth('Invalid authentication token').withI18n('errors.server.authInvalidToken'));
    }

    return next(AppError.auth('Authentication failed').withI18n('errors.server.authFailed'));
  }
}

/**
 * Optional authentication middleware
 * Attaches user if token is valid, but doesn't require it
 *
 * Usage: app.use(optionalAuth); // Makes req.user available if logged in
 */
function optionalAuth(req, res, next) {
  const token = extractToken(req);

  if (!token) {
    req.user = null;
    return next();
  }

  try {
    const decoded = jwt.verify(token, config.jwtSecret);
    req.user = {
      userId: decoded.userId,
      email: decoded.email,
      displayName: decoded.displayName,
    };
  } catch {
    req.user = null;
  }

  next();
}

/**
 * Generate a JWT token for a user
 * @param {Object} user - User data to encode
 * @param {string} user.userId - Database user ID
 * @param {string} user.email - User's email
 * @param {string} user.displayName - User's display name
 * @returns {string} Signed JWT token
 */
function generateToken(user) {
  return jwt.sign(
    {
      userId: user.userId,
      email: user.email,
      displayName: user.displayName,
    },
    config.jwtSecret,
    {
      expiresIn: config.jwtExpiresIn,
    }
  );
}

/**
 * Verify a JWT token without middleware context
 * @param {string} token - JWT token to verify
 * @returns {Object|null} Decoded token payload or null if invalid
 */
function verifyToken(token) {
  try {
    return jwt.verify(token, config.jwtSecret);
  } catch {
    return null;
  }
}

module.exports = {
  authenticate,
  optionalAuth,
  generateToken,
  verifyToken,
  extractToken,
  setAuthCookie,
  shouldRefreshSession,
  maybeRefreshSessionCookie,
};
