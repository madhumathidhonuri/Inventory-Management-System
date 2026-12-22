const crypto = require('crypto');

const JWT_SECRET = process.env.JWT_SECRET || 'fueltracks-ims-dev-secret-change-in-prod';
const TOKEN_TTL_SECONDS = Number(process.env.JWT_TTL_SECONDS || 7 * 24 * 60 * 60);

if (process.env.NODE_ENV === 'production' && !process.env.JWT_SECRET) {
  console.warn('[Security] WARNING: JWT_SECRET is not set in production. Set JWT_SECRET in your environment variables.');
}

function base64UrlEncode(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input), 'utf8');
  return buf.toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

function base64UrlDecode(str) {
  let b64 = String(str).replace(/-/g, '+').replace(/_/g, '/');
  while (b64.length % 4) b64 += '=';
  return Buffer.from(b64, 'base64').toString('utf8');
}

/**
 * Hash a plaintext password using scrypt with a random 16-byte salt.
 */
function hashPassword(plainPassword) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(String(plainPassword), salt, 64).toString('hex');
  return `scrypt$${salt}$${derived}`;
}

/**
 * Verify a plaintext password against a stored scrypt hash or legacy plaintext password.
 * Returns { valid: boolean, needsRehash: boolean }.
 */
function verifyPassword(plainPassword, storedPassword) {
  const plain = String(plainPassword || '');
  const stored = String(storedPassword || '');
  if (!plain || !stored) {
    return { valid: false, needsRehash: false };
  }

  if (stored.startsWith('scrypt$')) {
    const parts = stored.split('$');
    if (parts.length !== 3) return { valid: false, needsRehash: false };
    const [, salt, hashHex] = parts;
    try {
      const derived = crypto.scryptSync(plain, salt, 64);
      const storedBuf = Buffer.from(hashHex, 'hex');
      if (derived.length !== storedBuf.length) return { valid: false, needsRehash: false };
      return { valid: crypto.timingSafeEqual(derived, storedBuf), needsRehash: false };
    } catch {
      return { valid: false, needsRehash: false };
    }
  }

  // Legacy plaintext comparison (triggers lazy rehash on successful login)
  const plainBuf = Buffer.from(plain, 'utf8');
  const storedBuf = Buffer.from(stored, 'utf8');
  if (plainBuf.length !== storedBuf.length) return { valid: false, needsRehash: false };
  const valid = crypto.timingSafeEqual(plainBuf, storedBuf);
  return { valid, needsRehash: valid };
}

/**
 * Sign an HS256 JWT token.
 */
function signJwt(payload, expiresInSeconds = TOKEN_TTL_SECONDS) {
  const now = Math.floor(Date.now() / 1000);
  const header = base64UrlEncode(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = base64UrlEncode(JSON.stringify({
    ...payload,
    iat: now,
    exp: now + expiresInSeconds
  }));
  const signature = crypto
    .createHmac('sha256', JWT_SECRET)
    .update(`${header}.${body}`)
    .digest('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');

  return `${header}.${body}.${signature}`;
}

/**
 * Verify an HS256 JWT token and return its decoded payload, or null if invalid/expired.
 */
function verifyJwt(token) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;

  const [header, body, sig] = parts;
  const expectedSig = crypto
    .createHmac('sha256', JWT_SECRET)
    .update(`${header}.${body}`)
    .digest('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');

  const sigBuf = Buffer.from(sig, 'utf8');
  const expectedBuf = Buffer.from(expectedSig, 'utf8');
  if (sigBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(sigBuf, expectedBuf)) {
    return null;
  }

  try {
    const payload = JSON.parse(base64UrlDecode(body));
    const now = Math.floor(Date.now() / 1000);
    if (payload.exp && payload.exp < now) return null;
    return payload;
  } catch {
    return null;
  }
}

/**
 * Extract Bearer token from Authorization header or ?token= query param (for file downloads).
 */
function extractToken(req) {
  const authHeader = req.headers?.authorization || '';
  if (authHeader.startsWith('Bearer ')) {
    return authHeader.slice(7).trim();
  }
  if (req.query && typeof req.query.token === 'string' && req.query.token.trim()) {
    return req.query.token.trim();
  }
  return null;
}

/**
 * Express middleware: Require valid JWT authentication.
 */
function requireAuth(req, res, next) {
  const token = extractToken(req);
  const payload = verifyJwt(token);
  if (!payload) {
    return res.status(401).json({ success: false, error: 'Authentication required. Please log in.' });
  }
  req.user = payload;
  next();
}

/**
 * Express middleware: Require one of the specified roles.
 */
function requireRole(...allowedRoles) {
  return (req, res, next) => {
    if (!req.user) {
      return res.status(401).json({ success: false, error: 'Authentication required.' });
    }
    if (!allowedRoles.includes(req.user.role)) {
      return res.status(403).json({
        success: false,
        error: `Access denied. Required role: ${allowedRoles.join(' or ')}.`
      });
    }
    next();
  };
}

module.exports = {
  hashPassword,
  verifyPassword,
  signJwt,
  verifyJwt,
  extractToken,
  requireAuth,
  requireRole
};
