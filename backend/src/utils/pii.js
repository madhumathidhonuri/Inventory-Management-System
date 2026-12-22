const crypto = require('crypto');

const PII_HMAC_SECRET = process.env.PII_HMAC_SECRET || process.env.JWT_SECRET || 'fueltracks-pii-hmac-dev-salt';

/**
 * Check if a value is already in masked Aadhaar format (XXXX-XXXX-1234).
 */
function isMaskedAadhaar(val) {
  if (!val || typeof val !== 'string') return false;
  return /^X{4}-X{4}-\d{4}$/i.test(val.trim());
}

/**
 * Mask an Aadhaar number to XXXX-XXXX-1234 and compute a salted HMAC-SHA256 hash.
 * If already masked, preserves the masked string and returns hash: null.
 */
function maskAadhaar(raw) {
  if (raw === undefined || raw === null) return { masked: null, hash: null };
  const str = String(raw).trim();
  if (!str || str === '-' || str.toLowerCase() === 'null' || str.toLowerCase() === 'undefined') {
    return { masked: null, hash: null };
  }

  if (isMaskedAadhaar(str)) {
    return { masked: str.toUpperCase(), hash: null };
  }

  const digits = str.replace(/\D/g, '');
  if (digits.length < 4) {
    return { masked: null, hash: null };
  }

  const last4 = digits.slice(-4);
  const masked = `XXXX-XXXX-${last4}`;
  const hash = crypto
    .createHmac('sha256', PII_HMAC_SECRET)
    .update(digits)
    .digest('hex');

  return { masked, hash };
}

module.exports = {
  isMaskedAadhaar,
  maskAadhaar
};
