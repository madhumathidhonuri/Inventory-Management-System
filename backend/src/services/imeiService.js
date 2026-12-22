const db = require('../db/database');

/**
 * Normalize an IMEI value (handles Excel scientific notation, trailing .0, quotes, and non-alphanumeric noise).
 */
function cleanImeiString(raw) {
  if (raw === undefined || raw === null) return '';
  let str = String(raw).trim().replace(/^['"\s]+|['"\s]+$/g, '');
  if (!str) return '';

  // Handle scientific notation numbers like 8.64925e+14 or 8.64925E14
  if (typeof raw === 'number' || /[eE][+-]?\d+/.test(str)) {
    try {
      const num = Number(str);
      if (!isNaN(num) && num > 0) {
        str = BigInt(Math.round(num)).toString();
      }
    } catch { }
  }

  // Remove trailing decimal zeroes like .0, .00
  str = str.replace(/\.0+$/, '').replace(/[^a-zA-Z0-9]/g, '').trim();
  return str;
}

/**
 * Robust device lookup by IMEI - matches exact, normalized, substring (10+ chars), or additional_attributes JSON.
 */
function findDeviceByImei(imei) {
  if (!imei) return null;
  const clean = cleanImeiString(imei);
  if (!clean) return null;

  // 1. Exact match
  let dev = db.prepare('SELECT * FROM devices WHERE imei_number = ?').get(clean);
  if (dev) return dev;

  // 2. Normalized match (stripping spaces, quotes, hyphens)
  dev = db.prepare(`
    SELECT * FROM devices 
    WHERE REPLACE(REPLACE(REPLACE(imei_number, ' ', ''), '-', ''), '''', '') = ?
    LIMIT 1
  `).get(clean);
  if (dev) return dev;

  // 3. Substring match for 10+ digits (safe for standard 15-digit IMEIs)
  if (clean.length >= 10) {
    dev = db.prepare(`SELECT * FROM devices WHERE imei_number LIKE ? LIMIT 1`).get(`%${clean}%`);
    if (dev) return dev;
  }

  // 4. Match within additional_attributes JSON
  dev = db.prepare(`SELECT * FROM devices WHERE additional_attributes LIKE ? LIMIT 1`).get(`%${clean}%`);
  return dev || null;
}

/**
 * Normalize Indian 10-digit mobile numbers and filter dummy placeholder numbers.
 */
function cleanPhoneString(raw) {
  if (raw === undefined || raw === null) return '';
  let str = String(raw).trim().replace(/\.0+$/, '').replace(/[^\d+]/g, '');
  if (str === '9999999999' || str === '0000000000') return '';
  if (str.length > 10) {
    const digitsOnly = str.replace(/\D/g, '');
    if (digitsOnly.length === 12 && digitsOnly.startsWith('91')) {
      str = digitsOnly.substring(2);
    } else if (digitsOnly.length >= 10) {
      str = digitsOnly.slice(-10);
    }
  }
  return str;
}

module.exports = {
  cleanImeiString,
  findDeviceByImei,
  cleanPhoneString
};
