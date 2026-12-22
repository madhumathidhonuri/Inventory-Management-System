const Database = require('better-sqlite3');
const path = require('path');
const fs = require('fs');

const dataDir = process.env.DATA_DIR || path.join(__dirname, '../../data');
if (!fs.existsSync(dataDir)) {
  fs.mkdirSync(dataDir, { recursive: true });
}

// Ensure backups directory exists
const backupDir = path.join(dataDir, 'backups');
if (!fs.existsSync(backupDir)) {
  fs.mkdirSync(backupDir, { recursive: true });
}

const dbPath = path.join(dataDir, 'inventory.db');

// Fallback: If database file doesn't exist or is empty, initialize from initial_seed.db
if (!fs.existsSync(dbPath) || fs.statSync(dbPath).size === 0) {
  const seedPath = path.join(__dirname, 'initial_seed.db');
  if (fs.existsSync(seedPath) && fs.statSync(seedPath).size > 0) {
    try {
      fs.copyFileSync(seedPath, dbPath);
      console.log(`[Database] Initialized database from seed snapshot (${(fs.statSync(dbPath).size / 1024).toFixed(1)} KB).`);
    } catch (seedErr) {
      console.warn('[Database] Notice: Failed to copy seed DB:', seedErr.message);
    }
  }
}

const db = new Database(dbPath);

// Enable Foreign Keys & WAL mode for high concurrency & 100% data integrity
db.pragma('foreign_keys = ON');
db.pragma('journal_mode = WAL');
db.pragma('synchronous = NORMAL');
db.pragma('wal_autocheckpoint = 1000');
db.pragma('busy_timeout = 10000');
// Strict memory limits to protect Render 512MB RAM free tier
db.pragma('cache_size = -8000'); // Limit page cache to ~8MB RAM
db.pragma('temp_store = MEMORY');
db.pragma('mmap_size = 30000000'); // 30MB memory-mapped I/O

const cloudSync = require('./cloudSync');

// Safe, non-blocking native SQLite snapshot backup
async function createBackup(customName) {
  try {
    const todayStr = new Date().toISOString().split('T')[0];
    const backupFile = customName || `inventory_autobackup_${todayStr}.db`;
    const targetPath = path.join(backupDir, backupFile);
    if (!fs.existsSync(targetPath) || customName) {
      await db.backup(targetPath);
      console.log(`[Backup] Safe SQLite snapshot created at: ${targetPath}`);
    }
    // Also trigger cloud sync
    cloudSync.triggerDebouncedSync(3000);
  } catch (e) {
    console.warn('[Backup] Notice:', e.message);
  }
}

// Safe backup helper
// (Automatic periodic backups & cloud sync run after boot restore)

// Periodically run WAL checkpoint to keep WAL file compact without burning CPU
const checkpointTimer = setInterval(() => {
  try {
    db.pragma('wal_checkpoint(PASSIVE)');
  } catch (e) { }
}, 15 * 60 * 1000); // Lean 15-minute checkpoint
checkpointTimer.unref(); // Prevents timer from keeping CLI scripts alive

// Periodic cloud sync safety net (runs every 30 minutes instead of every 5 min)
cloudSync.startPeriodicSync(30);

function flushAndCheckpoint() {
  try {
    db.pragma('wal_checkpoint(TRUNCATE)');
  } catch (e) {
    console.error('[Database] WAL Checkpoint error:', e.message);
  }
}

// Graceful process exit handling to guarantee zero data loss
let isClosed = false;
async function gracefulClose(signal) {
  if (isClosed) return;
  isClosed = true;
  console.log(`\n[Database] Signal ${signal || 'EXIT'}: Flushing WAL to disk and syncing to cloud...`);
  try {
    flushAndCheckpoint();
    if (cloudSync.isConfigured()) {
      await cloudSync.uploadToCloud();
    }
    db.close();
    console.log('[Database] Database cleanly saved, synced and closed. Zero data loss.');
  } catch (e) {
    console.error('[Database] Shutdown error:', e.message);
  }
}

process.once('SIGINT', async () => { await gracefulClose('SIGINT'); process.exit(0); });
process.once('SIGTERM', async () => { await gracefulClose('SIGTERM'); process.exit(0); });
process.once('beforeExit', () => { gracefulClose('beforeExit'); });

function initDatabase() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      phone TEXT NOT NULL,
      email TEXT,
      password TEXT DEFAULT '123456',
      role TEXT NOT NULL,
      region TEXT DEFAULT 'All India',
      allowed_columns TEXT DEFAULT '[]',
      monthly_target INTEGER DEFAULT NULL,
      device_targets TEXT DEFAULT '{}',
      active INTEGER DEFAULT 1,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );


    CREATE TABLE IF NOT EXISTS device_types (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      category TEXT NOT NULL CHECK(category IN ('GPS Tracker', 'Fuel Sensor', 'Accessory', 'OBD Device')),
      custom_fields TEXT DEFAULT '{}',
      active INTEGER DEFAULT 1,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS purchase_batches (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      upload_date DATETIME DEFAULT CURRENT_TIMESTAMP,
      uploaded_by TEXT NOT NULL,
      vendor_name TEXT NOT NULL,
      device_type_id INTEGER NOT NULL,
      total_devices_count INTEGER DEFAULT 0,
      source_file TEXT,
      notes TEXT,
      FOREIGN KEY (device_type_id) REFERENCES device_types(id)
    );

    CREATE TABLE IF NOT EXISTS devices (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      imei_number TEXT UNIQUE NOT NULL,
      sim_number TEXT,
      device_type_id INTEGER NOT NULL,
      purchase_batch_id INTEGER,
      purchase_date TEXT NOT NULL,
      purchase_price REAL,
      vendor_name TEXT NOT NULL,
      current_status TEXT NOT NULL CHECK(current_status IN ('IN_WAREHOUSE', 'WITH_DEALER', 'INSTALLED', 'RETURNED', 'FAULTY', 'RMA')),
      current_holder_type TEXT DEFAULT 'WAREHOUSE',
      current_holder_id INTEGER,
      current_holder_name TEXT DEFAULT 'Central Warehouse',
      additional_attributes TEXT DEFAULT '{}',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (device_type_id) REFERENCES device_types(id),
      FOREIGN KEY (purchase_batch_id) REFERENCES purchase_batches(id) ON DELETE SET NULL
    );

    CREATE TABLE IF NOT EXISTS dispatches (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      dispatch_date TEXT NOT NULL,
      dispatched_by TEXT NOT NULL,
      dealer_name TEXT NOT NULL,
      dealer_contact TEXT,
      location TEXT NOT NULL,
      dispatch_type TEXT NOT NULL CHECK(dispatch_type IN ('DEALER', 'SALES_PERSON', 'OTHER')),
      device_count INTEGER NOT NULL DEFAULT 0,
      remarks TEXT,
      status TEXT NOT NULL DEFAULT 'DISPATCHED' CHECK(status IN ('DISPATCHED', 'PARTIALLY_RETURNED', 'RETURNED', 'FULLY_INSTALLED')),
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS dispatch_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      dispatch_id INTEGER NOT NULL,
      device_id INTEGER NOT NULL,
      imei_number TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'DISPATCHED' CHECK(status IN ('DISPATCHED', 'INSTALLED', 'RETURNED')),
      FOREIGN KEY (dispatch_id) REFERENCES dispatches(id) ON DELETE CASCADE,
      FOREIGN KEY (device_id) REFERENCES devices(id)
    );

    CREATE TABLE IF NOT EXISTS customers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      phone_number TEXT UNIQUE,
      alternate_phone TEXT,
      email TEXT,
      address TEXT,
      customer_type TEXT DEFAULT 'Individual' CHECK(customer_type IN ('Individual', 'Fleet Owner', 'Business')),
      source TEXT DEFAULT 'Direct Entry',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS installations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      device_id INTEGER,
      imei_number TEXT NOT NULL,
      customer_id INTEGER,
      installation_date TEXT NOT NULL,
      installed_by TEXT DEFAULT 'Technician',
      sales_manager TEXT,
      sales_person TEXT,
      customer_name TEXT,
      customer_contact TEXT,
      vehicle_number TEXT,
      vehicle_type TEXT DEFAULT 'Car',
      sale_price REAL DEFAULT 0,
      installation_location TEXT,
      remarks TEXT,
      warranty_end_date TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (device_id) REFERENCES devices(id),
      FOREIGN KEY (customer_id) REFERENCES customers(id)
    );

    CREATE TABLE IF NOT EXISTS device_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      device_id INTEGER NOT NULL,
      imei_number TEXT NOT NULL,
      event_type TEXT NOT NULL CHECK(event_type IN ('PURCHASED', 'DISPATCHED', 'RETURNED', 'INSTALLED', 'STATUS_CHANGED')),
      event_date DATETIME DEFAULT CURRENT_TIMESTAMP,
      from_holder TEXT,
      to_holder TEXT,
      performed_by TEXT NOT NULL,
      remarks TEXT,
      FOREIGN KEY (device_id) REFERENCES devices(id)
    );

    CREATE TABLE IF NOT EXISTS reminders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      customer_id INTEGER,
      device_id INTEGER,
      imei_number TEXT,
      type TEXT NOT NULL CHECK(type IN ('PAYMENT_DUE', 'WARRANTY_EXPIRY', 'SERVICE_FOLLOWUP', 'AMC_RENEWAL')),
      due_date TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'PENDING' CHECK(status IN ('PENDING', 'SENT', 'RESOLVED', 'DISMISSED')),
      remarks TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (customer_id) REFERENCES customers(id),
      FOREIGN KEY (device_id) REFERENCES devices(id)
    );

    CREATE TABLE IF NOT EXISTS inventory_audit_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      device_id INTEGER,
      imei_number TEXT NOT NULL,
      event_type TEXT NOT NULL,
      performed_by TEXT NOT NULL,
      old_values TEXT,
      new_values TEXT,
      remarks TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS expenses (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      expense_date TEXT NOT NULL,
      category TEXT NOT NULL,
      sub_category TEXT,
      amount REAL NOT NULL,
      payment_mode TEXT DEFAULT 'UPI' CHECK(payment_mode IN ('UPI', 'CASH', 'BANK_TRANSFER', 'CHEQUE', 'CARD')),
      incurred_by TEXT NOT NULL,
      paid_to TEXT,
      utr_number TEXT,
      bill_invoice_no TEXT,
      receipt_url TEXT,
      linked_entity_type TEXT DEFAULT 'GENERAL',
      linked_entity_id TEXT,
      is_recurring INTEGER DEFAULT 0,
      remarks TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS device_pricing (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      device_type_id INTEGER NOT NULL,
      project_category TEXT DEFAULT 'GENERAL',
      purchase_cost REAL DEFAULT 0,
      dealer_price REAL DEFAULT 0,
      retail_price REAL DEFAULT 0,
      min_price REAL DEFAULT 0,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (device_type_id) REFERENCES device_types(id) ON DELETE CASCADE,
      UNIQUE(device_type_id, project_category)
    );

    CREATE TABLE IF NOT EXISTS installation_payments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      installation_id INTEGER NOT NULL,
      device_id INTEGER,
      imei_number TEXT,
      amount REAL NOT NULL CHECK(amount > 0),
      payment_mode TEXT DEFAULT 'UPI' CHECK(payment_mode IN ('UPI', 'CASH', 'BANK_TRANSFER', 'CHEQUE', 'CARD', 'OTHER')),
      utr_number TEXT,
      received_by TEXT,
      payment_date TEXT NOT NULL,
      remarks TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (installation_id) REFERENCES installations(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS schema_migrations (
      version TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS sync_outbox (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      target TEXT NOT NULL,
      action TEXT NOT NULL,
      payload TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'PENDING' CHECK(status IN ('PENDING', 'PROCESSING', 'SENT', 'FAILED')),
      attempts INTEGER NOT NULL DEFAULT 0,
      max_attempts INTEGER NOT NULL DEFAULT 5,
      next_retry_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      last_error TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
  `);

  // Safe schema migrations for software credentials & payments
  try { db.exec("ALTER TABLE users ADD COLUMN monthly_target INTEGER DEFAULT NULL;"); } catch (e) { }
  try { db.exec("ALTER TABLE users ADD COLUMN device_targets TEXT DEFAULT '{}';"); } catch (e) { }

  try { db.exec("ALTER TABLE customers ADD COLUMN software_user_id TEXT;"); } catch (e) { }
  try { db.exec("ALTER TABLE customers ADD COLUMN software_password TEXT;"); } catch (e) { }
  try { db.exec("ALTER TABLE customers ADD COLUMN aadhar_number TEXT;"); } catch (e) { }
  try { db.exec("ALTER TABLE customers ADD COLUMN aadhar_hash TEXT;"); } catch (e) { }
  try { db.exec("ALTER TABLE customers ADD COLUMN pan_number TEXT;"); } catch (e) { }
  try { db.exec("ALTER TABLE customers ADD COLUMN notes TEXT;"); } catch (e) { }
  try { db.exec("ALTER TABLE installations ADD COLUMN software_user_id TEXT;"); } catch (e) { }
  try { db.exec("ALTER TABLE installations ADD COLUMN software_password TEXT;"); } catch (e) { }
  try { db.exec("ALTER TABLE installations ADD COLUMN payment_status TEXT DEFAULT 'PENDING';"); } catch (e) { }
  try { db.exec("ALTER TABLE installations ADD COLUMN amount_paid REAL DEFAULT NULL;"); } catch (e) { }
  try { db.exec("ALTER TABLE installations ADD COLUMN payment_date TEXT;"); } catch (e) { }
  try { db.exec("ALTER TABLE installations ADD COLUMN payment_mode TEXT DEFAULT 'UPI';"); } catch (e) { }
  try { db.exec("ALTER TABLE installations ADD COLUMN utr_number TEXT;"); } catch (e) { }
  try { db.exec("ALTER TABLE installations ADD COLUMN payment_remarks TEXT;"); } catch (e) { }
  try { db.exec("ALTER TABLE installations ADD COLUMN aadhar_number TEXT;"); } catch (e) { }
  try { db.exec("ALTER TABLE installations ADD COLUMN aadhar_hash TEXT;"); } catch (e) { }
  try { db.exec("ALTER TABLE installations ADD COLUMN pan_number TEXT;"); } catch (e) { }
  try { db.exec("ALTER TABLE installations ADD COLUMN chasis_number TEXT;"); } catch (e) { }
  try { db.exec("ALTER TABLE installations ADD COLUMN engine_number TEXT;"); } catch (e) { }
  try { db.exec("ALTER TABLE installations ADD COLUMN amc_due_date TEXT;"); } catch (e) { }
  try { db.exec("ALTER TABLE installations ADD COLUMN sim_expiry_date TEXT;"); } catch (e) { }

  // Enterprise SIM & RMA Tracking Columns
  try { db.exec("ALTER TABLE devices ADD COLUMN sim_operator TEXT DEFAULT 'Airtel';"); } catch (e) { }
  try { db.exec("ALTER TABLE devices ADD COLUMN sim_expiry_date TEXT;"); } catch (e) { }
  try { db.exec("ALTER TABLE devices ADD COLUMN sim_status TEXT DEFAULT 'ACTIVE';"); } catch (e) { }
  try { db.exec("ALTER TABLE devices ADD COLUMN rma_status TEXT DEFAULT 'NONE';"); } catch (e) { }
  try { db.exec("ALTER TABLE devices ADD COLUMN rma_notes TEXT;"); } catch (e) { }
  try { db.exec("ALTER TABLE devices ADD COLUMN rma_vendor_name TEXT;"); } catch (e) { }
  try { db.exec("ALTER TABLE devices ADD COLUMN rma_replacement_imei TEXT;"); } catch (e) { }
  try { db.exec("ALTER TABLE devices ADD COLUMN rma_date TEXT;"); } catch (e) { }

  // Excel Template Columns per Device Type
  try { db.exec("ALTER TABLE device_types ADD COLUMN template_columns TEXT DEFAULT '[]';"); } catch (e) { }

  // Digital Delivery Challan (DCN) Columns
  try { db.exec("ALTER TABLE dispatches ADD COLUMN challan_number TEXT;"); } catch (e) { }
  try { db.exec("ALTER TABLE dispatches ADD COLUMN accepted_at DATETIME;"); } catch (e) { }
  try { db.exec("ALTER TABLE dispatches ADD COLUMN receiver_phone TEXT;"); } catch (e) { }
  try { db.exec("ALTER TABLE dispatches ADD COLUMN transport_details TEXT;"); } catch (e) { }

  // Normalized Core Device Columns for High-Speed Indexing & O(1) Lookups
  try { db.exec("ALTER TABLE devices ADD COLUMN vehicle_number TEXT;"); } catch (e) { }
  try { db.exec("ALTER TABLE devices ADD COLUMN customer_name TEXT;"); } catch (e) { }
  try { db.exec("ALTER TABLE devices ADD COLUMN customer_contact TEXT;"); } catch (e) { }
  try { db.exec("ALTER TABLE devices ADD COLUMN certificate_date TEXT;"); } catch (e) { }
  try { db.exec("ALTER TABLE devices ADD COLUMN stock_place_date TEXT;"); } catch (e) { }

  try { db.exec("ALTER TABLE users ADD COLUMN password TEXT DEFAULT '123456';"); } catch (e) { }
  try { db.exec("ALTER TABLE users ADD COLUMN allowed_columns TEXT DEFAULT '[]';"); } catch (e) { }
  try { db.exec("CREATE INDEX IF NOT EXISTS idx_devices_holder_name ON devices(current_holder_name);"); } catch (e) { }
  try { db.exec("CREATE INDEX IF NOT EXISTS idx_devices_status ON devices(current_status);"); } catch (e) { }
  try { db.exec("CREATE INDEX IF NOT EXISTS idx_devices_imei ON devices(imei_number);"); } catch (e) { }
  try { db.exec("CREATE INDEX IF NOT EXISTS idx_devices_sim ON devices(sim_number);"); } catch (e) { }
  try { db.exec("CREATE INDEX IF NOT EXISTS idx_devices_type_id ON devices(device_type_id);"); } catch (e) { }
  try { db.exec("CREATE INDEX IF NOT EXISTS idx_devices_batch_id ON devices(purchase_batch_id);"); } catch (e) { }
  try { db.exec("CREATE INDEX IF NOT EXISTS idx_devices_updated_at ON devices(updated_at);"); } catch (e) { }
  try { db.exec("CREATE INDEX IF NOT EXISTS idx_devices_vendor ON devices(vendor_name);"); } catch (e) { }
  try { db.exec("CREATE INDEX IF NOT EXISTS idx_devices_purchase_date ON devices(purchase_date);"); } catch (e) { }
  try { db.exec("CREATE INDEX IF NOT EXISTS idx_devices_vehicle_no ON devices(vehicle_number);"); } catch (e) { }
  try { db.exec("CREATE INDEX IF NOT EXISTS idx_devices_customer_contact ON devices(customer_contact);"); } catch (e) { }
  try { db.exec("CREATE INDEX IF NOT EXISTS idx_devices_customer_name ON devices(customer_name);"); } catch (e) { }
  try { db.exec("CREATE INDEX IF NOT EXISTS idx_dispatches_dealer ON dispatches(dealer_name);"); } catch (e) { }
  try { db.exec("CREATE INDEX IF NOT EXISTS idx_inst_payments_inst_id ON installation_payments(installation_id);"); } catch (e) { }
  try { db.exec("CREATE INDEX IF NOT EXISTS idx_inst_payments_imei ON installation_payments(imei_number);"); } catch (e) { }
  try { db.exec("CREATE INDEX IF NOT EXISTS idx_sync_outbox_status_retry ON sync_outbox(status, next_retry_at);"); } catch (e) { }
  try { db.exec("CREATE INDEX IF NOT EXISTS idx_devices_rma_status ON devices(rma_status);"); } catch (e) { }
  try { db.exec("CREATE INDEX IF NOT EXISTS idx_installations_date ON installations(installation_date);"); } catch (e) { }
  try { db.exec("CREATE INDEX IF NOT EXISTS idx_installations_imei ON installations(imei_number);"); } catch (e) { }
  try { db.exec("CREATE INDEX IF NOT EXISTS idx_installations_payment ON installations(payment_status);"); } catch (e) { }
  try { db.exec("CREATE INDEX IF NOT EXISTS idx_installations_vehicle ON installations(vehicle_number);"); } catch (e) { }
  try { db.exec("CREATE INDEX IF NOT EXISTS idx_dispatch_items_imei ON dispatch_items(imei_number);"); } catch (e) { }
  try { db.exec("CREATE INDEX IF NOT EXISTS idx_dispatch_items_dispatch_id ON dispatch_items(dispatch_id);"); } catch (e) { }
  try { db.exec("CREATE INDEX IF NOT EXISTS idx_customers_phone ON customers(phone_number);"); } catch (e) { }
  try { db.exec("CREATE INDEX IF NOT EXISTS idx_expenses_date ON expenses(expense_date);"); } catch (e) { }

  // Expenses Schema Migration: Expand categories and add tracking fields
  try {
    const tableInfo = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='expenses'").get();
    if (tableInfo && tableInfo.sql && tableInfo.sql.includes('TECHNICIAN_TRAVEL') && tableInfo.sql.includes('CHECK')) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS expenses_v2 (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          expense_date TEXT NOT NULL,
          category TEXT NOT NULL,
          sub_category TEXT,
          amount REAL NOT NULL,
          payment_mode TEXT DEFAULT 'UPI',
          incurred_by TEXT NOT NULL,
          paid_to TEXT,
          utr_number TEXT,
          bill_invoice_no TEXT,
          receipt_url TEXT,
          linked_entity_type TEXT DEFAULT 'GENERAL',
          linked_entity_id TEXT,
          is_recurring INTEGER DEFAULT 0,
          remarks TEXT,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP
        );
        INSERT INTO expenses_v2 (id, expense_date, category, amount, payment_mode, incurred_by, paid_to, utr_number, linked_entity_type, linked_entity_id, remarks, created_at)
          SELECT id, expense_date, category, amount, payment_mode, incurred_by, paid_to, utr_number, linked_entity_type, linked_entity_id, remarks, created_at FROM expenses;
        DROP TABLE expenses;
        ALTER TABLE expenses_v2 RENAME TO expenses;
      `);
      console.log('[Database] Migrated expenses table to flexible schema successfully.');
    }
  } catch (e) {
    console.warn('[Database] Expenses migration notice:', e.message);
  }

  // Installations Schema Migration: Relax NOT NULL constraints on customer_id, customer_name, vehicle_number etc.
  try {
    const instTableInfo = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='installations'").get();
    if (instTableInfo && instTableInfo.sql && (instTableInfo.sql.includes('customer_id INTEGER NOT NULL') || instTableInfo.sql.includes('customer_name TEXT NOT NULL') || instTableInfo.sql.includes('customer_contact TEXT NOT NULL') || instTableInfo.sql.includes('installation_location TEXT NOT NULL'))) {
      const existingCols = db.prepare("PRAGMA table_info(installations)").all().map(c => c.name);
      const targetCols = [
        'id', 'device_id', 'imei_number', 'customer_id', 'installation_date', 'installed_by',
        'sales_manager', 'sales_person', 'customer_name', 'customer_contact',
        'vehicle_number', 'vehicle_type', 'sale_price', 'installation_location',
        'remarks', 'warranty_end_date', 'software_user_id', 'software_password',
        'payment_status', 'amount_paid', 'payment_date', 'payment_mode', 'utr_number',
        'payment_remarks', 'aadhar_number', 'pan_number', 'chasis_number', 'engine_number',
        'amc_due_date', 'sim_expiry_date', 'created_at'
      ];
      const commonCols = targetCols.filter(c => existingCols.includes(c));
      const colListStr = commonCols.join(', ');

      db.exec(`
        CREATE TABLE IF NOT EXISTS installations_v2 (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          device_id INTEGER,
          imei_number TEXT NOT NULL,
          customer_id INTEGER,
          installation_date TEXT NOT NULL,
          installed_by TEXT DEFAULT 'Technician',
          sales_manager TEXT,
          sales_person TEXT,
          customer_name TEXT,
          customer_contact TEXT,
          vehicle_number TEXT,
          vehicle_type TEXT DEFAULT 'Car',
          sale_price REAL DEFAULT 0,
          installation_location TEXT,
          remarks TEXT,
          warranty_end_date TEXT,
          software_user_id TEXT,
          software_password TEXT,
          payment_status TEXT DEFAULT 'PENDING',
          amount_paid REAL DEFAULT NULL,
          payment_date TEXT,
          payment_mode TEXT DEFAULT 'UPI',
          utr_number TEXT,
          payment_remarks TEXT,
          aadhar_number TEXT,
          pan_number TEXT,
          chasis_number TEXT,
          engine_number TEXT,
          amc_due_date TEXT,
          sim_expiry_date TEXT,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          FOREIGN KEY (device_id) REFERENCES devices(id),
          FOREIGN KEY (customer_id) REFERENCES customers(id)
        );
        INSERT INTO installations_v2 (${colListStr})
        SELECT ${colListStr} FROM installations;
        DROP TABLE installations;
        ALTER TABLE installations_v2 RENAME TO installations;
      `);
      console.log('[Database] Migrated installations table to flexible nullable schema successfully.');
    }
  } catch (e) {
    console.warn('[Database] Installations migration notice:', e.message);
  }

  try { db.exec("ALTER TABLE expenses ADD COLUMN sub_category TEXT;"); } catch (e) { }
  try { db.exec("ALTER TABLE expenses ADD COLUMN bill_invoice_no TEXT;"); } catch (e) { }
  try { db.exec("ALTER TABLE expenses ADD COLUMN receipt_url TEXT;"); } catch (e) { }
  try { db.exec("ALTER TABLE expenses ADD COLUMN is_recurring INTEGER DEFAULT 0;"); } catch (e) { }
  try { db.exec("CREATE INDEX IF NOT EXISTS idx_expenses_date ON expenses(expense_date);"); } catch (e) { }
  try { db.exec("CREATE INDEX IF NOT EXISTS idx_expenses_category ON expenses(category);"); } catch (e) { }

  // Automatically remove legacy mock dummy dealer numbers
  try {
    db.prepare("DELETE FROM users WHERE phone = '8096985742' OR email = 'allabakshu@gmail.com'").run();
  } catch (e) { }

  // Auto-sync fitments from devices table to installations table on startup
  try {
    const { syncFitmentsToInstallations } = require('./syncFitments');
    const syncRes = syncFitmentsToInstallations(db);
    if (syncRes && syncRes.synchronized > 0) {
      console.log(`[Database] Auto-synced ${syncRes.synchronized} fitment records to installations ledger.`);
    }
  } catch (e) {
    console.warn('[Database] Sync fitments warning:', e.message);
  }

  // Automatically sanitize and purge ghost __EMPTY columns from device_types and devices
  try {
    const isGhostKey = (k) => !k || typeof k !== 'string' || /^__empty|^empty(\s*|_)\d*/i.test(k.trim()) || k.trim() === 'original_row';

    // 1. Clean device_types custom_fields & template_columns
    const allDeviceTypes = db.prepare('SELECT id, custom_fields, template_columns FROM device_types').all();
    for (const dt of allDeviceTypes) {
      let customFields = [];
      let templateCols = [];
      try {
        const parsedCf = JSON.parse(dt.custom_fields || '[]');
        customFields = Array.isArray(parsedCf) ? parsedCf : Object.keys(parsedCf);
      } catch { customFields = []; }

      try {
        const parsedTc = JSON.parse(dt.template_columns || '[]');
        templateCols = Array.isArray(parsedTc) ? parsedTc : Object.keys(parsedTc);
      } catch { templateCols = []; }

      const cleanedCf = customFields.filter(f => !isGhostKey(f));
      const cleanedTc = templateCols.filter(f => !isGhostKey(f));

      if (cleanedCf.length !== customFields.length || cleanedTc.length !== templateCols.length) {
        db.prepare('UPDATE device_types SET custom_fields = ?, template_columns = ? WHERE id = ?')
          .run(JSON.stringify(cleanedCf), JSON.stringify(cleanedTc), dt.id);
        console.log(`[Database] Purged ghost columns from device type ID ${dt.id}`);
      }
    }

    // 2. Clean devices additional_attributes
    const devicesWithGhostAttrs = db.prepare("SELECT id, additional_attributes FROM devices WHERE additional_attributes LIKE '%__EMPTY%' OR additional_attributes LIKE '%EMPTY_%'").all();
    const updateDevStmt = db.prepare('UPDATE devices SET additional_attributes = ? WHERE id = ?');
    let devicesCleaned = 0;
    for (const dev of devicesWithGhostAttrs) {
      try {
        const attrs = JSON.parse(dev.additional_attributes || '{}');
        let modified = false;
        Object.keys(attrs).forEach(k => {
          if (isGhostKey(k)) {
            delete attrs[k];
            modified = true;
          }
        });
        if (modified) {
          updateDevStmt.run(JSON.stringify(attrs), dev.id);
          devicesCleaned++;
        }
      } catch {}
    }
    if (devicesCleaned > 0) {
      console.log(`[Database] Cleaned ghost __EMPTY attributes from ${devicesCleaned} device records.`);
    }
  } catch (e) {
    console.warn('[Database] Cleanup ghost columns warning:', e.message);
  }

  // Automatically purge legacy dummy placeholder data ("Customer", "9999999999", "Field Site") from database
  try {
    // 1. Clean installations table
    db.prepare(`
      UPDATE installations
      SET customer_name = NULL
      WHERE customer_name IS NOT NULL AND LOWER(TRIM(customer_name)) IN ('customer', 'valued customer', 'client', 'party', '-', '—', 'na', 'n/a');
    `).run();

    db.prepare(`
      UPDATE installations
      SET customer_contact = NULL
      WHERE customer_contact IS NOT NULL AND TRIM(customer_contact) IN ('9999999999', '0000000000', '1234567890', 'Customer', 'customer', '-', '—');
    `).run();

    db.prepare(`
      UPDATE installations
      SET installation_location = NULL
      WHERE installation_location IS NOT NULL AND LOWER(TRIM(installation_location)) IN ('field site', '-', '—', 'na', 'n/a');
    `).run();

    // 2. Unlink dummy customer IDs from installations and remove dummy customer rows
    const dummyCustIds = db.prepare(`
      SELECT id FROM customers
      WHERE LOWER(TRIM(name)) IN ('customer', 'valued customer', 'client', 'party', '-', '—')
         OR TRIM(phone_number) IN ('9999999999', '0000000000', '1234567890')
         OR phone_number LIKE 'WALKIN_%';
    `).all().map(c => c.id);

    if (dummyCustIds.length > 0) {
      const phs = dummyCustIds.map(() => '?').join(',');
      db.prepare(`UPDATE installations SET customer_id = NULL WHERE customer_id IN (${phs})`).run(...dummyCustIds);
      db.prepare(`DELETE FROM customers WHERE id IN (${phs})`).run(...dummyCustIds);
    }

    // 3. Clean devices additional_attributes and current_holder_name
    const devsToClean = db.prepare(`
      SELECT id, current_holder_name, additional_attributes
      FROM devices
      WHERE additional_attributes LIKE '%Customer%'
         OR additional_attributes LIKE '%9999999999%'
         OR additional_attributes LIKE '%Field Site%'
         OR current_holder_name LIKE 'Customer%'
    `).all();

    const updateDevAttrsStmt = db.prepare('UPDATE devices SET current_holder_name = ?, additional_attributes = ? WHERE id = ?');

    let cleanedDevCount = 0;
    for (const dev of devsToClean) {
      let attrs = {};
      try { attrs = JSON.parse(dev.additional_attributes || '{}'); } catch { attrs = {}; }
      let modified = false;

      // Clean dummy customer names in attrs
      ['CUSTOMER NAME', 'Customer Name', 'CUSTOMER', 'Customer', 'Party Name', 'PARTY NAME', 'client_name', 'owner_name'].forEach(k => {
        if (attrs[k] && /^(customer|valued customer|client|party|-|—|na|n\/a)$/i.test(String(attrs[k]).trim())) {
          delete attrs[k];
          modified = true;
        }
      });

      // Clean dummy phone numbers in attrs
      ['CUSTOMER PHONE NUMBER', 'Customer Phone Number', 'CUSTOMER PHONE', 'Customer Phone', 'Phone Number', 'phone_number', 'MOBILE NUMBER', 'Phone', 'CUSTOMER CONTACT'].forEach(k => {
        if (attrs[k] && (/^9999999999$|^0000000000$|^1234567890$|^customer$/i.test(String(attrs[k]).trim()) || String(attrs[k]).replace(/\D/g, '') === '9999999999')) {
          delete attrs[k];
          modified = true;
        }
      });

      // Clean dummy location in attrs
      ['RTO LOCATION', 'LOCATION', 'Location', 'rto_location', 'site_name', 'SITE NAME'].forEach(k => {
        if (attrs[k] && /^(field site|-|—|na|n\/a)$/i.test(String(attrs[k]).trim())) {
          delete attrs[k];
          modified = true;
        }
      });

      // Clean current_holder_name
      let holder = dev.current_holder_name || '';
      if (/^Customer\s*\((.*)\)$/i.test(holder)) {
        holder = holder.replace(/^Customer\s*\((.*)\)$/i, '$1').trim();
        modified = true;
      } else if (/^Customer$/i.test(holder)) {
        holder = attrs['VEHICLE NUMBER'] || attrs['STOCK PLACE'] || '';
        modified = true;
      }

      if (modified) {
        updateDevAttrsStmt.run(holder, JSON.stringify(attrs), dev.id);
        cleanedDevCount++;
      }
    }
    if (cleanedDevCount > 0) {
      console.log(`[Database] Purged dummy placeholder values (Customer, 9999999999, Field Site) from ${cleanedDevCount} device records.`);
    }
  } catch (e) {
    console.warn('[Database] Cleanup dummy data warning:', e.message);
  }

  // Phase 1 Migration: Mask any unmasked Aadhaar numbers & backfill installation_payments ledger
  try {
    const { maskAadhaar, isMaskedAadhaar } = require('../utils/pii');

    const custRows = db.prepare("SELECT id, aadhar_number FROM customers WHERE aadhar_number IS NOT NULL AND TRIM(aadhar_number) != ''").all();
    const updCust = db.prepare('UPDATE customers SET aadhar_number = ?, aadhar_hash = COALESCE(?, aadhar_hash) WHERE id = ?');
    let maskedCustCount = 0;
    for (const c of custRows) {
      if (!isMaskedAadhaar(c.aadhar_number)) {
        const { masked, hash } = maskAadhaar(c.aadhar_number);
        updCust.run(masked, hash, c.id);
        maskedCustCount++;
      }
    }

    const instRows = db.prepare("SELECT id, aadhar_number FROM installations WHERE aadhar_number IS NOT NULL AND TRIM(aadhar_number) != ''").all();
    const updInst = db.prepare('UPDATE installations SET aadhar_number = ?, aadhar_hash = COALESCE(?, aadhar_hash) WHERE id = ?');
    let maskedInstCount = 0;
    for (const inst of instRows) {
      if (!isMaskedAadhaar(inst.aadhar_number)) {
        const { masked, hash } = maskAadhaar(inst.aadhar_number);
        updInst.run(masked, hash, inst.id);
        maskedInstCount++;
      }
    }

    const devAadharRows = db.prepare("SELECT id, additional_attributes FROM devices WHERE additional_attributes LIKE '%aadhar%' OR additional_attributes LIKE '%Aadhaar%' OR additional_attributes LIKE '%AADHAR%' OR additional_attributes LIKE '%AADHAAR%'").all();
    const updDevAadhar = db.prepare('UPDATE devices SET additional_attributes = ? WHERE id = ?');
    let maskedDevCount = 0;
    for (const d of devAadharRows) {
      let attrs = {};
      try { attrs = JSON.parse(d.additional_attributes || '{}'); } catch { continue; }
      let changed = false;
      for (const k of Object.keys(attrs)) {
        if (/aadha?r/i.test(k) && attrs[k] && !isMaskedAadhaar(String(attrs[k]))) {
          const { masked } = maskAadhaar(attrs[k]);
          if (masked) {
            attrs[k] = masked;
            changed = true;
          }
        }
      }
      if (changed) {
        updDevAadhar.run(JSON.stringify(attrs), d.id);
        maskedDevCount++;
      }
    }

    if (maskedCustCount + maskedInstCount + maskedDevCount > 0) {
      console.log(`[Security] Masked Aadhaar PII across ${maskedCustCount} customers, ${maskedInstCount} installations, ${maskedDevCount} devices.`);
    }

    // Backfill installation_payments for existing paid/partial installations without ledger rows
    const paidInsts = db.prepare(`
      SELECT i.id, i.device_id, i.imei_number, i.sale_price, i.amount_paid, i.payment_status, i.payment_mode, i.utr_number, i.payment_date, i.installation_date, i.payment_remarks
      FROM installations i
      WHERE (COALESCE(i.amount_paid, 0) > 0 OR UPPER(COALESCE(i.payment_status, '')) IN ('RECEIVED', 'PAID'))
        AND NOT EXISTS (SELECT 1 FROM installation_payments p WHERE p.installation_id = i.id)
    `).all();

    if (paidInsts.length > 0) {
      const insertPay = db.prepare(`
        INSERT INTO installation_payments (installation_id, device_id, imei_number, amount, payment_mode, utr_number, received_by, payment_date, remarks)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const validModes = new Set(['UPI', 'CASH', 'BANK_TRANSFER', 'CHEQUE', 'CARD', 'OTHER']);
      const txBackfill = db.transaction(() => {
        for (const row of paidInsts) {
          const amt = Number(row.amount_paid) > 0 ? Number(row.amount_paid) : Number(row.sale_price || 0);
          if (amt <= 0) continue;
          const rawMode = String(row.payment_mode || 'UPI').toUpperCase().trim();
          const mode = validModes.has(rawMode) ? rawMode : 'OTHER';
          const pDate = row.payment_date || row.installation_date || new Date().toISOString().split('T')[0];
          insertPay.run(
            row.id,
            row.device_id || null,
            row.imei_number || null,
            amt,
            mode,
            row.utr_number || null,
            'System Backfill',
            pDate,
            row.payment_remarks || 'Initial payment ledger backfill'
          );
        }
      });
      txBackfill();
      console.log(`[Database] Backfilled ${paidInsts.length} historical payments into installation_payments ledger.`);
    }
  } catch (e) {
    console.warn('[Database] Phase 1 migration warning:', e.message);
  }

  // Record versioned schema migrations
  try {
    const insertMig = db.prepare('INSERT OR IGNORE INTO schema_migrations (version, name) VALUES (?, ?)');
    insertMig.run('001', 'phase1_installation_payments_and_aadhar_masking');
    insertMig.run('002', 'phase2_schema_migrations_and_sync_outbox');
  } catch (e) {
    console.warn('[Database] Migration registry warning:', e.message);
  }
}

initDatabase();

db.createBackup = createBackup;
db.flushAndCheckpoint = flushAndCheckpoint;
db.gracefulClose = gracefulClose;
db.cloudSync = cloudSync;
db.triggerCloudSync = cloudSync.triggerDebouncedSync;

module.exports = db;

