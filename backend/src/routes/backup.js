const express = require('express');
const router = express.Router();
const path = require('path');
const fs = require('fs');
const db = require('../db/database');
const { requireRole } = require('../utils/auth');

// Trigger on-demand backup snapshot
router.post('/create', requireRole('SUPER_ADMIN'), async (req, res) => {
  try {
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    const filename = `inventory_backup_manual_${timestamp}.db`;
    if (db.createBackup) {
      await db.createBackup(filename);
      return res.json({ success: true, message: `Backup created successfully as ${filename}`, filename });
    }
    res.status(500).json({ success: false, error: 'Backup function not initialized' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// List all available backups
router.get('/list', (req, res) => {
  try {
    const dataDir = process.env.DATA_DIR || path.join(__dirname, '../../../data');
    const backupDir = path.join(dataDir, 'backups');
    if (!fs.existsSync(backupDir)) {
      return res.json({ success: true, data: [] });
    }
    const files = fs.readdirSync(backupDir)
      .filter(f => f.endsWith('.db'))
      .map(f => {
        const stats = fs.statSync(path.join(backupDir, f));
        return {
          filename: f,
          sizeBytes: stats.size,
          sizeFormatted: `${(stats.size / 1024).toFixed(1)} KB`,
          createdAt: stats.birthtime || stats.mtime
        };
      })
      .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));

    res.json({ success: true, data: files });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Download live database snapshot directly (flushes WAL first)
router.get('/download-live', async (req, res) => {
  try {
    if (db.flushAndCheckpoint) {
      db.flushAndCheckpoint();
    }
    const dataDir = process.env.DATA_DIR || path.join(__dirname, '../../../data');
    const dbPath = path.join(dataDir, 'inventory.db');
    if (!fs.existsSync(dbPath)) {
      return res.status(404).json({ success: false, error: 'Database file not found' });
    }
    const downloadName = `inventory_live_backup_${new Date().toISOString().split('T')[0]}.db`;
    res.download(dbPath, downloadName);
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Get Cloud Persistence Status
router.get('/cloud-status', (req, res) => {
  try {
    const cloudSync = require('../db/cloudSync');
    res.json({ success: true, ...cloudSync.getSyncStatus() });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Trigger Immediate Cloud Persistence Sync
router.post('/sync-cloud', requireRole('SUPER_ADMIN'), async (req, res) => {
  try {
    const cloudSync = require('../db/cloudSync');
    if (!cloudSync.isConfigured()) {
      return res.status(400).json({
        success: false,
        error: 'Cloud storage is not configured. Set S3/R2 credentials in environment variables.',
      });
    }
    const result = await cloudSync.uploadToCloud();
    if (result.success) {
      return res.json({
        success: true,
        message: 'Database successfully synced to cloud storage',
        ...result,
      });
    } else {
      return res.status(500).json({
        success: false,
        error: result.error || result.reason,
      });
    }
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// POST /api/backup/factory-reset - Wipe everything (devices, batches, installations, customers, dispatches, extra users) and reset to fresh state
router.post('/factory-reset', requireRole('SUPER_ADMIN'), async (req, res) => {
  try {
    const transaction = db.transaction(() => {
      db.prepare('DELETE FROM installation_payments').run();
      db.prepare('DELETE FROM device_history').run();
      db.prepare('DELETE FROM dispatch_items').run();
      db.prepare('DELETE FROM dispatches').run();
      db.prepare('DELETE FROM installations').run();
      db.prepare('DELETE FROM reminders').run();
      db.prepare('DELETE FROM devices').run();
      db.prepare('DELETE FROM purchase_batches').run();
      db.prepare('DELETE FROM customers').run();
      
      // Delete all extra users except ADMIN, ensure default ADMIN exists
      db.prepare('DELETE FROM users WHERE role != "ADMIN"').run();
      const adminUser = db.prepare('SELECT id FROM users WHERE role = "ADMIN" LIMIT 1').get();
      if (!adminUser) {
        db.prepare(`
          INSERT INTO users (name, phone, email, password, role, region, allowed_columns)
          VALUES ('DHONURI MADHUMATHI', '9999999999', 'admin@fueltracks.in', '123456', 'ADMIN', 'All India', '["*"]')
        `).run();
      }

      // Reset device types template columns / custom fields
      db.prepare('UPDATE device_types SET custom_fields = "[]", template_columns = "[]"').run();
    });

    transaction();

    // Auto-sync cleared database to Supabase Cloud Storage
    try {
      const cloudSync = require('../db/cloudSync');
      if (cloudSync.isConfigured()) {
        await cloudSync.uploadToCloud();
      }
    } catch (e) {}

    res.json({
      success: true,
      message: 'System successfully reset to factory fresh state. All devices, batches, installations, customers, and extra user roles wiped cleanly.'
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// GET /api/backup/google-sheets-status - Check if Google Sheets live sync is configured
router.get('/google-sheets-status', (req, res) => {
  try {
    const googleSheetsSync = require('../services/googleSheetsSync');
    res.json({
      success: true,
      configured: googleSheetsSync.isConfigured()
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// POST /api/backup/sync-google-sheets - Trigger full sync of all stock to Google Sheets
router.post('/sync-google-sheets', requireRole('SUPER_ADMIN'), async (req, res) => {
  try {
    const googleSheetsSync = require('../services/googleSheetsSync');
    if (!googleSheetsSync.isConfigured()) {
      return res.status(400).json({
        success: false,
        error: 'Google Sheets Webhook URL is not configured. Add GOOGLE_SHEET_WEBHOOK_URL in .env'
      });
    }

    const result = await googleSheetsSync.syncFullMasterInventory();
    res.json(result);
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// GET /api/backup/sync-outbox - View sync outbox queue stats and recent failures
router.get('/sync-outbox', requireRole('SUPER_ADMIN'), (req, res) => {
  try {
    const syncOutbox = require('../services/syncOutbox');
    res.json({ success: true, ...syncOutbox.getOutboxStats() });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// POST /api/backup/sync-outbox/retry - Requeue failed outbox jobs and process immediately
router.post('/sync-outbox/retry', requireRole('SUPER_ADMIN'), async (req, res) => {
  try {
    const syncOutbox = require('../services/syncOutbox');
    const { requeued } = syncOutbox.retryFailedJobs();
    const runResult = await syncOutbox.processPendingOutbox(50);
    res.json({ success: true, requeued, ...runResult });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

module.exports = router;


