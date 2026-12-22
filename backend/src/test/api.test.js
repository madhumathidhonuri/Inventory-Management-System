const http = require('http');
const express = require('express');
const cors = require('cors');
const db = require('../db/database');
const { requireAuth, signJwt } = require('../utils/auth');
const { maskAadhaar } = require('../utils/pii');

function createTestApp() {
  const app = express();
  app.use(cors());
  app.use(express.json({ limit: '50mb' }));
  app.use(express.urlencoded({ extended: true, limit: '50mb' }));

  app.get('/api/health', (req, res) => {
    res.json({ status: 'OK', system: 'FuelTracks IMS Test Server', timestamp: new Date().toISOString() });
  });

  app.use('/api/users', require('../routes/users'));
  app.use('/api', requireAuth);

  app.use('/api/device-types', require('../routes/deviceTypes'));
  app.use('/api/devices', require('../routes/devices'));
  app.use('/api/purchase-batches', require('../routes/purchaseBatches'));
  app.use('/api/dispatches', require('../routes/dispatches'));
  app.use('/api/installations', require('../routes/installations'));
  app.use('/api/customers', require('../routes/customers'));
  app.use('/api/dashboard', require('../routes/dashboard'));
  app.use('/api/reports', require('../routes/reports'));
  app.use('/api/backup', require('../routes/backup'));
  app.use('/api/expenses', require('../routes/expenses'));
  app.use('/api/device-pricing', require('../routes/devicePricing'));
  app.use('/api/integrations', require('../routes/integrations'));

  return app;
}

function makeRequest(port, path, method = 'GET', body = null, token = null) {
  return new Promise((resolve, reject) => {
    const headers = { 'Content-Type': 'application/json' };
    if (token) headers['Authorization'] = `Bearer ${token}`;

    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path,
      method,
      timeout: 3000,
      headers
    }, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        try {
          resolve({ status: res.statusCode, body: JSON.parse(data) });
        } catch (e) {
          resolve({ status: res.statusCode, data });
        }
      });
    });

    req.on('timeout', () => {
      req.destroy();
      reject(new Error('Request timed out'));
    });
    req.on('error', reject);
    if (body) req.write(JSON.stringify(body));
    req.end();
  });
}

async function runTests() {
  console.log('--- STARTING FUELTRACKS IMS INTEGRATION SUITE ---');

  const testApp = createTestApp();
  const server = testApp.listen(0, '127.0.0.1');
  await new Promise((res) => server.once('listening', res));
  const testPort = server.address().port;
  console.log(`[Test Runner] Live test server listening on ephemeral port ${testPort}`);

  let passed = 0;
  let failed = 0;

  async function assertTest(name, fn) {
    try {
      await fn();
      console.log(`  ✓ ${name}: PASSED`);
      passed++;
    } catch (err) {
      console.error(`  ✗ ${name}: FAILED - ${err.message}`);
      failed++;
    }
  }

  const adminToken = signJwt({ id: 1, name: 'Test Super Admin', email: 'owner@fueltracks.in', role: 'SUPER_ADMIN' });
  const salesToken = signJwt({ id: 99, name: 'Test Sales', email: 'sales@fueltracks.in', role: 'SALES_TEAM' });

  try {
    // 1. Health Check
    await assertTest('API Health Check', async () => {
      const res = await makeRequest(testPort, '/api/health');
      if (res.status !== 200 || res.body.status !== 'OK') throw new Error(`Status ${res.status}`);
    });

    // 1b. Auth Enforcement (401 without token)
    await assertTest('JWT Auth Enforcement (401 Unauthenticated)', async () => {
      const res = await makeRequest(testPort, '/api/devices');
      if (res.status !== 401) throw new Error(`Expected 401, got ${res.status}`);
    });

    // 1c. RBAC Enforcement (403 for non-SUPER_ADMIN on /api/users)
    await assertTest('RBAC Enforcement (403 Non-SuperAdmin)', async () => {
      const res = await makeRequest(testPort, '/api/users', 'GET', null, salesToken);
      if (res.status !== 403) throw new Error(`Expected 403, got ${res.status}`);
    });

    // 2. Database Integrity Check
    await assertTest('SQLite Database Integrity', async () => {
      const integrity = db.pragma('integrity_check');
      if (!integrity || integrity[0]?.integrity_check !== 'ok') {
        throw new Error('Integrity check failed');
      }
    });

    // 3. Device Types API & Deletion
    await assertTest('Device Types Catalog & Deletion API', async () => {
      const res = await makeRequest(testPort, '/api/device-types', 'GET', null, adminToken);
      if (res.status !== 200 || !res.body.success || !Array.isArray(res.body.data)) {
        throw new Error('Invalid device types response');
      }

      // Create test device type
      const createRes = await makeRequest(testPort, '/api/device-types', 'POST', {
        name: 'TEST_BASIC_DEVICE',
        category: 'GPS Tracker',
        template_columns: ['IMEI Number', 'SIM Number', 'Price', 'Vendor']
      }, adminToken);
      if (createRes.status !== 200 || !createRes.body.success) {
        throw new Error('Failed to create test device type');
      }
      const testTypeId = createRes.body.data.id;

      // Delete test device type
      const delRes = await makeRequest(testPort, `/api/device-types/${testTypeId}?delete_devices=true`, 'DELETE', null, adminToken);
      if (delRes.status !== 200 || !delRes.body.success) {
        throw new Error('Failed to delete test device type');
      }
    });

    // 4. Devices List API
    let testImei = '86501000001';
    await assertTest('Devices List & Attributes API', async () => {
      const res = await makeRequest(testPort, '/api/devices', 'GET', null, adminToken);
      if (res.status !== 200 || !res.body.success) throw new Error('Failed to fetch devices');
      if (res.body.data?.length > 0) {
        testImei = res.body.data[0].imei_number;
      }
    });

    // 5. Global Universal Search
    await assertTest('Global Search (IMEI & Attributes)', async () => {
      const searchStr = testImei.slice(0, 6);
      const res = await makeRequest(testPort, `/api/devices/global-search?q=${searchStr}`, 'GET', null, adminToken);
      if (res.status !== 200 || !res.body.success) throw new Error('Search failed');
    });

    // 6. SIM Validity Watcher
    await assertTest('SIM Validity & Expiry API', async () => {
      const res = await makeRequest(testPort, '/api/devices/sim-validity', 'GET', null, adminToken);
      if (res.status !== 200 || !res.body.success) throw new Error('SIM validity check failed');
    });

    // 7. Aging Analysis
    await assertTest('Stock Aging Analysis API', async () => {
      const res = await makeRequest(testPort, '/api/devices/aging-analysis', 'GET', null, adminToken);
      if (res.status !== 200 || !res.body.success) throw new Error('Aging analysis failed');
    });

    // 8. Users & Target Configuration
    await assertTest('Users Management API', async () => {
      const res = await makeRequest(testPort, '/api/users', 'GET', null, adminToken);
      if (res.status !== 200 || !res.body.success) throw new Error('Failed to fetch users');
    });

    // 9. Backups List API
    await assertTest('Database Backups System API', async () => {
      const res = await makeRequest(testPort, '/api/backup/list', 'GET', null, adminToken);
      if (res.status !== 200 || !res.body.success) throw new Error('Failed to list backups');
    });

    // 10. Dashboard Stats
    await assertTest('Executive Dashboard Analytics API', async () => {
      const res = await makeRequest(testPort, '/api/dashboard/stats', 'GET', null, adminToken);
      if (res.status !== 200 || !res.body.success) throw new Error('Dashboard stats failed');
    });

    // 11. Cloud Persistence Status API
    await assertTest('Cloud Persistence Status API', async () => {
      const res = await makeRequest(testPort, '/api/backup/cloud-status', 'GET', null, adminToken);
      if (res.status !== 200 || !res.body.success || typeof res.body.configured !== 'boolean') {
        throw new Error('Cloud status API failed');
      }
    });

    // 12. Daily & Custom Range Payments Telemetry API
    await assertTest('Payments Telemetry API', async () => {
      const res = await makeRequest(testPort, '/api/dashboard/payments-telemetry?range=today', 'GET', null, adminToken);
      if (res.status !== 200 || !res.body.success || !res.body.data.kpis) {
        throw new Error('Payments telemetry API failed');
      }
    });

    // 13. Payments Excel Report Export Endpoint
    await assertTest('Payments Statement Excel Export API', async () => {
      const res = await makeRequest(testPort, '/api/reports/payments-excel?range=today', 'GET', null, adminToken);
      if (res.status !== 200) {
        throw new Error('Payments Excel endpoint returned status ' + res.status);
      }
    });

    // 14. Operational Expenses CRUD & Summary API
    await assertTest('Operational Expenses API', async () => {
      // Create expense
      const createRes = await makeRequest(testPort, '/api/expenses', 'POST', {
        expense_date: '2026-09-03',
        category: 'TECHNICIAN_TRAVEL',
        amount: 450,
        payment_mode: 'UPI',
        incurred_by: 'Test Technician',
        paid_to: 'HP Petrol',
        utr_number: 'UPI987654321',
        remarks: 'Test conveyance'
      }, adminToken);
      if (createRes.status !== 201 || !createRes.body.success) {
        throw new Error('Create expense failed');
      }

      const expenseId = createRes.body.data.id;

      // Fetch summary
      const sumRes = await makeRequest(testPort, '/api/expenses/summary', 'GET', null, adminToken);
      if (sumRes.status !== 200 || !sumRes.body.success || sumRes.body.summary.total_amount <= 0) {
        throw new Error('Expense summary failed');
      }

      // Cleanup
      await makeRequest(testPort, `/api/expenses/${expenseId}`, 'DELETE', null, adminToken);
    });

    // 15. Device Pricing & Rate Master API
    await assertTest('Device Pricing & Rate Master API', async () => {
      const listRes = await makeRequest(testPort, '/api/device-pricing', 'GET', null, adminToken);
      if (listRes.status !== 200 || !listRes.body.success) {
        throw new Error('Device pricing list failed');
      }
    });

    // 16. P&L Financial Summary Report API
    await assertTest('Executive P&L Financial Report API', async () => {
      const pnlRes = await makeRequest(testPort, '/api/reports/pnl', 'GET', null, adminToken);
      if (pnlRes.status !== 200 || !pnlRes.body.success || !('net_profit' in pnlRes.body.data)) {
        throw new Error('P&L summary API failed');
      }
    });

    // 17. Expenses Excel Export API
    await assertTest('Expenses Statement Excel Export API', async () => {
      const res = await makeRequest(testPort, '/api/expenses/export', 'GET', null, adminToken);
      if (res.status !== 200) {
        throw new Error('Expenses export endpoint returned status ' + res.status);
      }
    });

    // 18. Aadhaar Masking & PII Utility
    await assertTest('Aadhaar PII Masking & HMAC Hash', async () => {
      const { masked, hash } = maskAadhaar('1234 5678 9012');
      if (masked !== 'XXXX-XXXX-9012' || !hash || hash.length !== 64) {
        throw new Error(`Unexpected masking output: ${masked}`);
      }
      const unmaskedRow = db.prepare("SELECT COUNT(*) as cnt FROM customers WHERE aadhar_number IS NOT NULL AND TRIM(aadhar_number) != '' AND aadhar_number NOT LIKE 'XXXX-XXXX-%'").get();
      if (unmaskedRow.cnt > 0) {
        throw new Error(`Found ${unmaskedRow.cnt} unmasked Aadhaar rows in customers`);
      }
    });

    // 19. Installation Payments Ledger (Partial -> Received)
    await assertTest('Installation Payments Ledger Accumulation', async () => {
      const testImeiPay = `TESTPAY${Date.now()}`;
      const instRes = await makeRequest(testPort, '/api/installations', 'POST', {
        imei_number: testImeiPay,
        vehicle_number: 'TS09TEST0001',
        customer_name: 'Ledger Test Customer',
        customer_phone: '9876500001',
        sale_price: 5000,
        payment_status: 'PENDING',
        aadhar_number: '111122223333'
      }, adminToken);
      if ((instRes.status !== 200 && instRes.status !== 201) || !instRes.body.success) {
        throw new Error(`Failed to create test installation: ${instRes.body?.error || instRes.status}`);
      }
      const instId = instRes.body.data.installationId;
      const devId = db.prepare('SELECT id FROM devices WHERE imei_number = ?').get(testImeiPay).id;

      // Partial payment 1: ₹2000
      const p1 = await makeRequest(testPort, `/api/devices/${devId}/quick-payment`, 'PATCH', {
        payment_status: 'PARTIAL',
        payment_mode: 'UPI',
        amount_received: 2000
      }, adminToken);
      if (p1.status !== 200 || p1.body.data.payment_status !== 'PARTIAL' || p1.body.data.amount_paid !== 2000 || p1.body.data.balance_due !== 3000) {
        throw new Error(`Partial payment 1 mismatch: ${JSON.stringify(p1.body.data)}`);
      }

      // Partial payment 2: ₹3000 -> total 5000 -> RECEIVED
      const p2 = await makeRequest(testPort, `/api/devices/${devId}/quick-payment`, 'PATCH', {
        payment_status: 'RECEIVED',
        payment_mode: 'CASH',
        amount_received: 3000
      }, adminToken);
      if (p2.status !== 200 || p2.body.data.payment_status !== 'RECEIVED' || p2.body.data.amount_paid !== 5000 || p2.body.data.balance_due !== 0) {
        throw new Error(`Final payment 2 mismatch: ${JSON.stringify(p2.body.data)}`);
      }

      // Verify ledger rows
      const ledgerRes = await makeRequest(testPort, `/api/installations/${instId}/payments`, 'GET', null, adminToken);
      if (ledgerRes.status !== 200 || !ledgerRes.body.success || ledgerRes.body.data.length !== 2) {
        throw new Error(`Expected 2 ledger rows, got ${ledgerRes.body?.data?.length}`);
      }

      // Cleanup test installation & device
      await makeRequest(testPort, `/api/installations/${instId}`, 'DELETE', null, adminToken);
      db.prepare('DELETE FROM reminders WHERE device_id = ?').run(devId);
      db.prepare('DELETE FROM device_history WHERE device_id = ?').run(devId);
      db.prepare('DELETE FROM devices WHERE id = ?').run(devId);
    });

    // 20. Versioned Schema Migrations & Sync Outbox API
    await assertTest('Schema Migrations & Sync Outbox Queue', async () => {
      const migs = db.prepare('SELECT version FROM schema_migrations ORDER BY version ASC').all().map(r => r.version);
      if (!migs.includes('001') || !migs.includes('002')) {
        throw new Error(`Expected migrations 001 and 002, got ${JSON.stringify(migs)}`);
      }
      const syncOutbox = require('../services/syncOutbox');
      const enq = syncOutbox.enqueueSync('GOOGLE_SHEETS', 'TEST_PING', { test: true });
      if (!enq.success || !enq.id) throw new Error('Failed to enqueue outbox job');

      const outboxRes = await makeRequest(testPort, '/api/backup/sync-outbox', 'GET', null, adminToken);
      if (outboxRes.status !== 200 || !outboxRes.body.success || outboxRes.body.summary.PENDING < 1) {
        throw new Error('Outbox stats endpoint failed');
      }
      db.prepare('DELETE FROM sync_outbox WHERE id = ?').run(enq.id);
    });

    // 21. Shared IMEI Service Normalization
    await assertTest('Shared IMEI Service Normalization', async () => {
      const { cleanImeiString, cleanPhoneString } = require('../services/imeiService');
      if (cleanImeiString(8.64925e+14) !== '864925000000000') {
        throw new Error(`Scientific notation IMEI mismatch: ${cleanImeiString(8.64925e+14)}`);
      }
      if (cleanImeiString('865010000012345.0') !== '865010000012345') {
        throw new Error('Trailing .0 IMEI mismatch');
      }
      if (cleanPhoneString('+91 9876543210') !== '9876543210') {
        throw new Error('Phone normalization mismatch');
      }
    });

    // 22. Integrations Bridge (FuelTracks Live Telemetry & WhatsApp Cloud Status)
    await assertTest('Integrations Bridge Status & Telemetry Check', async () => {
      const statusRes = await makeRequest(testPort, '/api/integrations/status', 'GET', null, adminToken);
      if (statusRes.status !== 200 || !statusRes.body.success || !statusRes.body.integrations) {
        throw new Error('Integrations status endpoint failed');
      }
      const telRes = await makeRequest(testPort, `/api/integrations/telemetry/${testImei}`, 'GET', null, adminToken);
      if (telRes.status !== 200 || !telRes.body.success || typeof telRes.body.data.online !== 'boolean') {
        throw new Error('Telemetry check endpoint failed');
      }
    });

    // 23. Dealer Holding Summary API
    await assertTest('Dealer Holding Summary API', async () => {
      const holdRes = await makeRequest(testPort, '/api/dispatches/holding-summary', 'GET', null, adminToken);
      if (holdRes.status !== 200 || !holdRes.body.success || !Array.isArray(holdRes.body.data)) {
        throw new Error('Holding summary endpoint failed');
      }
    });

    // 24. SIM & AMC Renewal Pipeline API
    await assertTest('SIM & AMC Renewal Pipeline API', async () => {
      const renRes = await makeRequest(testPort, '/api/devices/renewal-pipeline', 'GET', null, adminToken);
      if (renRes.status !== 200 || !renRes.body.success || !renRes.body.data?.summary) {
        throw new Error('Renewal pipeline endpoint failed');
      }
    });

    // 25. Multi-Sheet Workbook Confirm API
    await assertTest('Multi-Sheet Workbook Import API', async () => {
      const imeiA = `999000111${Date.now().toString().slice(-6)}`;
      const imeiB = `999000222${Date.now().toString().slice(-6)}`;
      const wbRes = await makeRequest(testPort, '/api/purchase-batches/confirm-workbook', 'POST', {
        uploaded_by: 'Test Admin',
        vendor_name: 'MultiSheet Test Vendor',
        source_file: 'all_sheets_test.xlsx',
        sheets: [
          {
            sheetName: 'VOLTY',
            headers: ['IMEI', 'STOCK PLACE'],
            items: [{ imei: imeiA, sim: '', price: 4500, additional_attributes: { 'STOCK PLACE': 'OFFICE' } }]
          },
          {
            sheetName: 'FMB920',
            headers: ['IMEI', 'STOCK PLACE'],
            items: [{ imei: imeiB, sim: '', price: 3200, additional_attributes: { 'STOCK PLACE': 'OFFICE' } }]
          }
        ]
      }, adminToken);
      if (wbRes.status !== 200 || !wbRes.body.success || wbRes.body.data.totalSheetsImported !== 2) {
        throw new Error(`Multi-sheet import failed: ${JSON.stringify(wbRes.body)}`);
      }
      // Cleanup test devices & batches
      for (const imei of [imeiA, imeiB]) {
        const d = db.prepare('SELECT id, purchase_batch_id FROM devices WHERE imei_number = ?').get(imei);
        if (d) {
          db.prepare('DELETE FROM device_history WHERE device_id = ?').run(d.id);
          db.prepare('DELETE FROM devices WHERE id = ?').run(d.id);
          if (d.purchase_batch_id) db.prepare('DELETE FROM purchase_batches WHERE id = ?').run(d.purchase_batch_id);
        }
      }
    });



    console.log('====================================================');
    console.log(` RESULT: ${passed} PASSED, ${failed} FAILED`);
    console.log('====================================================');
  } finally {
    server.close(() => {
      process.exit(failed > 0 ? 1 : 0);
    });
  }
}

runTests();
