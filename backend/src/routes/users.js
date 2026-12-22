const express = require('express');
const router = express.Router();
const db = require('../db/database');
const { hashPassword, verifyPassword, signJwt, requireAuth, requireRole } = require('../utils/auth');

function formatSafeUser(user) {
  if (!user) return null;
  const { password: _, ...safeUser } = user;
  let allowed = [];
  try { allowed = JSON.parse(safeUser.allowed_columns || '[]'); } catch { }
  let targets = {};
  try { targets = JSON.parse(safeUser.device_targets || '{}'); } catch { }
  const isDealer = safeUser.role === 'DEALER';
  return {
    ...safeUser,
    monthly_target: isDealer ? (Number(safeUser.monthly_target) || 0) : null,
    allowed_columns: allowed,
    device_targets: isDealer ? targets : {}
  };
}

// POST /api/users/login - Secure user authentication endpoint
router.post('/login', (req, res) => {
  const { username, email, phone, password } = req.body;
  const identifier = (username || email || phone || '').trim().toLowerCase();
  const rawPass = String(password || '').trim();

  if (!identifier || !rawPass) {
    return res.status(400).json({ success: false, error: 'Username/Email/Phone and password are required' });
  }

  try {
    const isSuperAdminAlias = ['admin@fueltracks.com', 'admin@fueltracks.in', 'admin', 'superadmin', 'owner@fueltracks.in'].includes(identifier);

    let user;
    if (isSuperAdminAlias) {
      user = db.prepare('SELECT * FROM users WHERE role = "SUPER_ADMIN" LIMIT 1').get();
    } else {
      user = db.prepare(`
        SELECT * FROM users 
        WHERE (LOWER(email) = LOWER(?) OR LOWER(phone) = LOWER(?) OR LOWER(name) = LOWER(?))
        LIMIT 1
      `).get(identifier, identifier, identifier);
    }

    if (!user) {
      return res.status(401).json({ success: false, error: 'Invalid credentials. User not found.' });
    }

    // Verify password against scrypt hash or legacy plaintext (with lazy rehash)
    const { valid, needsRehash } = verifyPassword(rawPass, user.password);
    if (!valid) {
      return res.status(401).json({ success: false, error: 'Invalid password.' });
    }

    if (needsRehash) {
      try {
        const hashed = hashPassword(rawPass);
        db.prepare('UPDATE users SET password = ? WHERE id = ?').run(hashed, user.id);
      } catch (e) {
        console.warn('[Auth] Lazy password rehash warning:', e.message);
      }
    }

    const safeUser = formatSafeUser(user);
    const token = signJwt({
      id: safeUser.id,
      name: safeUser.name,
      email: safeUser.email,
      role: safeUser.role
    });

    return res.json({
      success: true,
      token,
      user: safeUser
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// GET /api/users/me - Return currently authenticated user profile
router.get('/me', requireAuth, (req, res) => {
  try {
    const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
    if (!user) {
      return res.status(404).json({ success: false, error: 'User not found' });
    }
    res.json({ success: true, user: formatSafeUser(user) });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// GET /api/users - List users with roles, column permissions, and fitment targets (Passwords scrubbed for security)
router.get('/', requireAuth, requireRole('SUPER_ADMIN'), (req, res) => {
  try {
    const users = db.prepare('SELECT id, name, phone, email, role, region, allowed_columns, monthly_target, device_targets, active, created_at FROM users ORDER BY id ASC').all();
    const formatted = users.map(u => {
      let allowed = [];
      try {
        allowed = JSON.parse(u.allowed_columns || '[]');
      } catch {
        allowed = [];
      }
      let targets = {};
      try {
        targets = JSON.parse(u.device_targets || '{}');
      } catch {
        targets = {};
      }
      const isDealer = u.role === 'DEALER';
      return {
        ...u,
        monthly_target: isDealer ? (Number(u.monthly_target) || 0) : null,
        device_targets: isDealer ? targets : {},
        allowed_columns: allowed
      };
    });
    res.json({ success: true, data: formatted });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// POST /api/users - Create new user with custom column edit permissions & monthly targets (Dealers only)
router.post('/', requireAuth, requireRole('SUPER_ADMIN'), (req, res) => {
  const { name, phone, email, password, role, region, allowed_columns, monthly_target, device_targets } = req.body;
  if (!name || !role) {
    return res.status(400).json({ success: false, error: 'Name and role are required' });
  }
  try {
    const isDealer = role === 'DEALER';
    const colsJson = Array.isArray(allowed_columns) ? JSON.stringify(allowed_columns) : (allowed_columns || '[]');
    const devTargetsJson = isDealer && typeof device_targets === 'object' && device_targets !== null ? JSON.stringify(device_targets) : '{}';
    const userPhone = phone || `USR-${Date.now()}`;
    const userEmail = email || `${name.toLowerCase().replace(/\s+/g, '')}@fueltracks.in`;
    const userPassHash = hashPassword(password || '123456');
    const targetNum = isDealer && monthly_target !== undefined && monthly_target !== '' && !isNaN(Number(monthly_target)) ? Number(monthly_target) : null;

    const stmt = db.prepare(`
      INSERT INTO users (name, phone, email, password, role, region, allowed_columns, monthly_target, device_targets)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const result = stmt.run(name, userPhone, userEmail, userPassHash, role, region || 'All India', colsJson, targetNum, devTargetsJson);
    const created = db.prepare('SELECT * FROM users WHERE id = ?').get(result.lastInsertRowid);
    res.json({
      success: true,
      data: formatSafeUser(created)
    });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// PUT /api/users/:id - Update user, password, role, column permissions, and fitment targets
router.put('/:id', requireAuth, requireRole('SUPER_ADMIN'), (req, res) => {
  const { id } = req.params;
  const { name, phone, email, password, role, region, active, allowed_columns, monthly_target, device_targets } = req.body;
  try {
    const current = db.prepare('SELECT * FROM users WHERE id = ?').get(id);
    if (!current) {
      return res.status(404).json({ success: false, error: 'User not found' });
    }

    const nextRole = role || current.role;
    const isDealer = nextRole === 'DEALER';

    const colsJson = allowed_columns !== undefined
      ? (Array.isArray(allowed_columns) ? JSON.stringify(allowed_columns) : String(allowed_columns))
      : undefined;
    
    let devTargetsJson = undefined;
    let targetNum = undefined;

    if (!isDealer) {
      targetNum = null;
      devTargetsJson = '{}';
    } else {
      if (monthly_target !== undefined) {
        targetNum = monthly_target !== '' && !isNaN(Number(monthly_target)) ? Number(monthly_target) : 0;
      }
      if (device_targets !== undefined) {
        devTargetsJson = typeof device_targets === 'object' && device_targets !== null ? JSON.stringify(device_targets) : String(device_targets);
      }
    }

    const nextPasswordHash = (password !== undefined && String(password).trim() !== '')
      ? hashPassword(String(password).trim())
      : null;

    const stmt = db.prepare(`
      UPDATE users
      SET name = COALESCE(?, name),
          phone = COALESCE(?, phone),
          email = COALESCE(?, email),
          password = COALESCE(?, password),
          role = COALESCE(?, role),
          region = COALESCE(?, region),
          active = COALESCE(?, active),
          allowed_columns = COALESCE(?, allowed_columns),
          monthly_target = CASE WHEN ? = 'DEALER' THEN ? ELSE NULL END,
          device_targets = CASE WHEN ? = 'DEALER' THEN COALESCE(?, device_targets) ELSE '{}' END
      WHERE id = ?
    `);
    stmt.run(
      name, phone, email, nextPasswordHash, role, region, active, colsJson,
      nextRole, targetNum !== undefined ? targetNum : current.monthly_target,
      nextRole, devTargetsJson,
      id
    );
    const updated = db.prepare('SELECT * FROM users WHERE id = ?').get(id);
    res.json({
      success: true,
      data: formatSafeUser(updated)
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// PATCH /api/users/target - Super Admin updates monthly fitment target for a dealer (by ID or Name)
router.patch('/target', requireAuth, requireRole('SUPER_ADMIN'), (req, res) => {
  const { id, dealer_name, monthly_target, device_targets } = req.body;
  const targetNum = Number(monthly_target);
  if (isNaN(targetNum) || targetNum < 0) {
    return res.status(400).json({ success: false, error: 'Valid monthly_target is required' });
  }
  const devTargetsJson = typeof device_targets === 'object' && device_targets !== null ? JSON.stringify(device_targets) : undefined;
  try {
    let userRecord = null;
    if (id) {
      db.prepare('UPDATE users SET monthly_target = ?, device_targets = COALESCE(?, device_targets) WHERE id = ? AND role = "DEALER"').run(targetNum, devTargetsJson, id);
      userRecord = db.prepare('SELECT * FROM users WHERE id = ?').get(id);
    } else if (dealer_name) {
      const cleanName = dealer_name.replace(/\s*\(.*?\)/, '').trim().toLowerCase();
      const allUsers = db.prepare('SELECT * FROM users WHERE role = "DEALER"').all();
      const existing = allUsers.find(u =>
        (u.name && u.name.toLowerCase().includes(cleanName)) ||
        dealer_name.toLowerCase().includes((u.name || '').toLowerCase())
      );

      if (existing) {
        if (devTargetsJson !== undefined) {
          db.prepare('UPDATE users SET monthly_target = ?, device_targets = ? WHERE id = ?').run(targetNum, devTargetsJson, existing.id);
        } else {
          db.prepare('UPDATE users SET monthly_target = ? WHERE id = ?').run(targetNum, existing.id);
        }
        userRecord = db.prepare('SELECT * FROM users WHERE id = ?').get(existing.id);
      } else {
        const insertStmt = db.prepare(`
          INSERT INTO users (name, phone, role, monthly_target, device_targets)
          VALUES (?, ?, 'DEALER', ?, ?)
        `);
        const info = insertStmt.run(dealer_name, `DLR-${Date.now()}`, targetNum, devTargetsJson || '{}');
        userRecord = db.prepare('SELECT * FROM users WHERE id = ?').get(info.lastInsertRowid);
      }
    }
 else {
      return res.status(400).json({ success: false, error: 'User ID or dealer_name is required' });
    }

    res.json({
      success: true,
      message: `Monthly fitment target updated to ${targetNum}`,
      data: formatSafeUser(userRecord)
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// DELETE /api/users/:id - Remove or revoke user access
router.delete('/:id', requireAuth, requireRole('SUPER_ADMIN'), (req, res) => {
  const { id } = req.params;
  try {
    const stmt = db.prepare('DELETE FROM users WHERE id = ?');
    const result = stmt.run(id);
    if (result.changes === 0) {
      return res.status(404).json({ success: false, error: 'User not found' });
    }
    res.json({ success: true, message: 'User deleted successfully' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

module.exports = router;
