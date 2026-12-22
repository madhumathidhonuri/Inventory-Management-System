const express = require('express');
const router = express.Router();
const db = require('../db/database');
const googleSheetsSync = require('../services/googleSheetsSync');

// GET devices list with search & filter (Supports optional server pagination with page & limit)
router.get('/', (req, res) => {
  try {
    const { status, current_status, device_type_id, purchase_batch_id, holder_type, holder_name, dealer_name, stock_place, search, page, limit } = req.query;
    
    let whereClauses = ['1=1'];
    const params = [];

    const activeStatus = status || current_status;
    if (activeStatus) {
      whereClauses.push('d.current_status = ?');
      params.push(activeStatus);
    }
    if (device_type_id) {
      whereClauses.push('d.device_type_id = ?');
      params.push(device_type_id);
    }
    if (purchase_batch_id) {
      whereClauses.push('d.purchase_batch_id = ?');
      params.push(purchase_batch_id);
    }
    if (holder_type) {
      whereClauses.push('d.current_holder_type = ?');
      params.push(holder_type);
    }
    const targetDealer = dealer_name || stock_place;
    if (targetDealer) {
      whereClauses.push('(d.current_holder_name LIKE ? OR d.additional_attributes LIKE ?)');
      params.push(`%${targetDealer}%`, `%${targetDealer}%`);
    } else if (holder_name) {
      whereClauses.push('d.current_holder_name LIKE ?');
      params.push(`%${holder_name}%`);
    }
    if (search) {
      whereClauses.push('(d.imei_number LIKE ? OR d.sim_number LIKE ? OR d.vehicle_number LIKE ? OR d.customer_name LIKE ? OR d.customer_contact LIKE ? OR d.vendor_name LIKE ? OR d.current_holder_name LIKE ? OR d.additional_attributes LIKE ?)');
      params.push(`%${search}%`, `%${search}%`, `%${search}%`, `%${search}%`, `%${search}%`, `%${search}%`, `%${search}%`, `%${search}%`);
    }

    const whereSql = whereClauses.join(' AND ');
    let totalRecords = 0;
    const queryParams = [...params];

    let query = `
      SELECT d.*, dt.name as device_type_name, dt.category as device_type_category
      FROM devices d
      JOIN device_types dt ON d.device_type_id = dt.id
      WHERE ${whereSql}
      ORDER BY d.updated_at DESC
    `;

    if (page !== undefined && limit !== undefined) {
      const countSql = `
        SELECT COUNT(*) as total
        FROM devices d
        JOIN device_types dt ON d.device_type_id = dt.id
        WHERE ${whereSql}
      `;
      const countRes = db.prepare(countSql).get(...params);
      totalRecords = countRes ? countRes.total : 0;

      const pageNum = Math.max(1, parseInt(page, 10) || 1);
      const limitNum = Math.max(1, parseInt(limit, 10) || 50);
      query += ` LIMIT ? OFFSET ?`;
      queryParams.push(limitNum, (pageNum - 1) * limitNum);
    }

    const devices = db.prepare(query).all(...queryParams);
    if (page === undefined || limit === undefined) {
      totalRecords = devices.length;
    }

    const formatted = devices.map(d => ({
      ...d,
      additional_attributes: JSON.parse(d.additional_attributes || '{}')
    }));

    res.json({
      success: true,
      count: formatted.length,
      total: totalRecords,
      page: page ? parseInt(page, 10) : 1,
      totalPages: (page && limit) ? Math.ceil(totalRecords / parseInt(limit, 10)) : 1,
      data: formatted
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// GET /api/devices/global-search - Universal search across IMEI, Vehicle, Customer, Phone, SIM, and Stock Place
router.get('/global-search', (req, res) => {
  const { q } = req.query;
  if (!q || !q.trim()) {
    return res.json({ success: true, count: 0, data: [] });
  }

  try {
    const term = q.trim();
    const query = `
      SELECT d.*, dt.name as device_type_name
      FROM devices d
      JOIN device_types dt ON d.device_type_id = dt.id
      WHERE d.imei_number LIKE ?
         OR d.sim_number LIKE ?
         OR d.vehicle_number LIKE ?
         OR d.customer_name LIKE ?
         OR d.customer_contact LIKE ?
         OR d.current_holder_name LIKE ?
         OR d.additional_attributes LIKE ?
      LIMIT 15
    `;
    const wildcard = `%${term}%`;
    const devices = db.prepare(query).all(wildcard, wildcard, wildcard, wildcard, wildcard, wildcard, wildcard);

    const results = devices.map(d => {
      let attrs = {};
      try { attrs = JSON.parse(d.additional_attributes || '{}'); } catch {}

      const vehKey = Object.keys(attrs).find(k => /vehicle|veh_no|reg_no/i.test(k));
      const vehNo = d.vehicle_number || (vehKey && attrs[vehKey] ? String(attrs[vehKey]).trim() : '');

      const custKey = Object.keys(attrs).find(k => /customer.*name|name|certificate.*to/i.test(k));
      const custName = d.customer_name || (custKey && attrs[custKey] ? String(attrs[custKey]).trim() : d.current_holder_name || '');

      const phoneKey = Object.keys(attrs).find(k => /phone|contact|mobile/i.test(k));
      const phone = d.customer_contact || (phoneKey && attrs[phoneKey] ? String(attrs[phoneKey]).trim() : '');

      const placeKey = Object.keys(attrs).find(k => /stock.*place|place|location/i.test(k));
      const place = placeKey && attrs[placeKey] ? String(attrs[placeKey]).trim() : '';

      return {
        id: d.id,
        imei_number: d.imei_number,
        sim_number: d.sim_number,
        device_type_name: d.device_type_name,
        current_status: d.current_status,
        vehicle_number: vehNo,
        customer_name: custName,
        phone_number: phone,
        stock_place: place
      };
    });

    res.json({ success: true, count: results.length, data: results });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// GET /api/devices/audit-logs - Super Admin complete history of all edits made by Admin and Sales teams
router.get('/audit-logs', (req, res) => {
  try {
    const { search, performed_by, limit = 500 } = req.query;
    let query = `
      SELECT dh.*, d.vendor_name, d.sim_number, d.current_status as current_device_status,
             d.additional_attributes, dt.name as device_type_name
      FROM device_history dh
      JOIN devices d ON dh.device_id = d.id
      JOIN device_types dt ON d.device_type_id = dt.id
      WHERE 1=1
    `;
    const params = [];

    if (search) {
      query += ` AND (dh.imei_number LIKE ? OR dh.remarks LIKE ? OR dh.performed_by LIKE ?)`;
      params.push(`%${search}%`, `%${search}%`, `%${search}%`);
    }

    if (performed_by) {
      query += ` AND dh.performed_by LIKE ?`;
      params.push(`%${performed_by}%`);
    }

    query += ` ORDER BY dh.id DESC LIMIT ?`;
    params.push(parseInt(limit));

    const logs = db.prepare(query).all(...params);
    const formatted = logs.map(l => ({
      ...l,
      additional_attributes: JSON.parse(l.additional_attributes || '{}')
    }));

    res.json({ success: true, count: formatted.length, data: formatted });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// GET /api/devices/dealers-summary - Group devices count by Stock Place / Dealer
router.get('/dealers-summary', (req, res) => {
  try {
    const devices = db.prepare('SELECT id, current_status, current_holder_name, additional_attributes, updated_at FROM devices').all();
    const dealerMap = {};

    for (const d of devices) {
      let attrs = {};
      try { attrs = JSON.parse(d.additional_attributes || '{}'); } catch {}

      const placeKey = Object.keys(attrs).find(k => /stock.*place/i.test(k));
      const place = (placeKey && attrs[placeKey] ? String(attrs[placeKey]).trim() : d.current_holder_name || 'Unassigned').trim();

      const dateKey = Object.keys(attrs).find(k => /stock.*place.*date|dispatch.*date|^stock.*date$/i.test(k.trim()));
      const dateVal = (dateKey && attrs[dateKey]) || attrs['STOCK PLACE DATE'] || attrs['Stock Place Date'] || '';

      const vehKey = Object.keys(attrs).find(k => /vehicle|veh_no|reg_no/i.test(k));
      const isInstalled = Boolean(vehKey && attrs[vehKey]) || d.current_status === 'INSTALLED';

      if (!dealerMap[place]) {
        dealerMap[place] = {
          stock_place: place,
          total_count: 0,
          installed_count: 0,
          in_stock_count: 0,
          latest_date: dateVal
        };
      }

      dealerMap[place].total_count++;
      if (isInstalled) {
        dealerMap[place].installed_count++;
      } else {
        dealerMap[place].in_stock_count++;
      }
      if (dateVal && (!dealerMap[place].latest_date || dateVal > dealerMap[place].latest_date)) {
        dealerMap[place].latest_date = dateVal;
      }
    }

    const summaryList = Object.values(dealerMap).sort((a, b) => b.total_count - a.total_count);
    res.json({ success: true, count: summaryList.length, data: summaryList });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// GET /api/devices/aging-analysis - Stale & Idle stock aging report
router.get('/aging-analysis', (req, res) => {
  try {
    const devices = db.prepare(`
      SELECT d.*, dt.name as device_type_name
      FROM devices d
      JOIN device_types dt ON d.device_type_id = dt.id
      WHERE d.current_status != 'INSTALLED'
    `).all();

    const now = new Date();
    const brackets = {
      fresh: [],      // < 30 days
      aging: [],      // 30 - 60 days
      stale: [],      // > 60 days
      summary: { freshCount: 0, agingCount: 0, staleCount: 0, totalIdle: 0 }
    };

    devices.forEach(dev => {
      let attrs = {};
      try { attrs = JSON.parse(dev.additional_attributes || '{}'); } catch {}

      // Calculate days in stock
      let dateStr = dev.purchase_date || dev.created_at;
      const placeDate = attrs['STOCK PLACE DATE'] || attrs['DATE'] || attrs['UPLOAD DATE'];
      if (placeDate) {
        if (typeof placeDate === 'number' && placeDate > 30000) {
          const d = new Date(Math.round((placeDate - 25569) * 86400 * 1000));
          dateStr = d.toISOString();
        } else {
          dateStr = String(placeDate);
        }
      }

      const itemDate = new Date(dateStr);
      const validDate = !isNaN(itemDate.getTime()) ? itemDate : new Date(dev.created_at);
      const ageDays = Math.max(0, Math.floor((now - validDate) / (1000 * 60 * 60 * 24)));

      const holder = dev.current_holder_name || attrs['STOCK PLACE'] || 'Central Warehouse';
      const item = {
        id: dev.id,
        imei_number: dev.imei_number,
        sim_number: dev.sim_number,
        device_type_name: dev.device_type_name,
        current_holder_name: holder,
        current_status: dev.current_status,
        age_days: ageDays,
        stock_since: validDate.toISOString().split('T')[0],
        vendor_name: dev.vendor_name
      };

      if (ageDays > 60) {
        brackets.stale.push(item);
        brackets.summary.staleCount++;
      } else if (ageDays >= 30) {
        brackets.aging.push(item);
        brackets.summary.agingCount++;
      } else {
        brackets.fresh.push(item);
        brackets.summary.freshCount++;
      }
      brackets.summary.totalIdle++;
    });

    res.json({ success: true, data: brackets });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// GET /api/devices/renewal-pipeline - SIM & AMC Renewal Pipeline (Expired, 7-day, 30-day buckets)
router.get('/renewal-pipeline', (req, res) => {
  try {
    const today = new Date();
    today.setHours(0, 0, 0, 0);

    const rows = db.prepare(`
      SELECT
        d.id as device_id,
        d.imei_number,
        d.sim_number,
        d.sim_operator,
        d.sim_expiry_date,
        i.id as installation_id,
        i.vehicle_number,
        i.customer_name,
        i.customer_contact,
        i.amc_due_date,
        i.sim_expiry_date as inst_sim_expiry_date
      FROM devices d
      LEFT JOIN installations i ON d.id = i.device_id OR d.imei_number = i.imei_number
      WHERE COALESCE(NULLIF(d.sim_expiry_date, ''), NULLIF(i.sim_expiry_date, '')) IS NOT NULL
         OR NULLIF(i.amc_due_date, '') IS NOT NULL
    `).all();

    const buckets = {
      sim: { expired: [], due_7_days: [], due_30_days: [] },
      amc: { expired: [], due_7_days: [], due_30_days: [] },
      summary: {
        sim_expired: 0, sim_due_7: 0, sim_due_30: 0,
        amc_expired: 0, amc_due_7: 0, amc_due_30: 0
      }
    };

    const classifyDate = (dateStr) => {
      if (!dateStr) return null;
      const d = new Date(dateStr);
      if (isNaN(d.getTime())) return null;
      d.setHours(0, 0, 0, 0);
      const diffDays = Math.ceil((d - today) / (1000 * 60 * 60 * 24));
      if (diffDays < 0) return { bucket: 'expired', days_remaining: diffDays };
      if (diffDays <= 7) return { bucket: 'due_7_days', days_remaining: diffDays };
      if (diffDays <= 30) return { bucket: 'due_30_days', days_remaining: diffDays };
      return null;
    };

    for (const r of rows) {
      const simDate = r.sim_expiry_date || r.inst_sim_expiry_date;
      const simClass = classifyDate(simDate);
      if (simClass) {
        buckets.sim[simClass.bucket].push({
          device_id: r.device_id,
          imei_number: r.imei_number,
          sim_number: r.sim_number,
          sim_operator: r.sim_operator,
          expiry_date: simDate,
          days_remaining: simClass.days_remaining,
          vehicle_number: r.vehicle_number,
          customer_name: r.customer_name,
          customer_contact: r.customer_contact
        });
      }

      const amcClass = classifyDate(r.amc_due_date);
      if (amcClass) {
        buckets.amc[amcClass.bucket].push({
          device_id: r.device_id,
          installation_id: r.installation_id,
          imei_number: r.imei_number,
          due_date: r.amc_due_date,
          days_remaining: amcClass.days_remaining,
          vehicle_number: r.vehicle_number,
          customer_name: r.customer_name,
          customer_contact: r.customer_contact
        });
      }
    }

    buckets.summary.sim_expired = buckets.sim.expired.length;
    buckets.summary.sim_due_7 = buckets.sim.due_7_days.length;
    buckets.summary.sim_due_30 = buckets.sim.due_30_days.length;
    buckets.summary.amc_expired = buckets.amc.expired.length;
    buckets.summary.amc_due_7 = buckets.amc.due_7_days.length;
    buckets.summary.amc_due_30 = buckets.amc.due_30_days.length;

    res.json({ success: true, data: buckets });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// GET /api/devices/sim-validity - SIM card expiry tracker & carrier analytics
router.get('/sim-validity', (req, res) => {
  try {
    const devices = db.prepare(`
      SELECT d.id, d.imei_number, d.sim_number, d.sim_operator, d.sim_expiry_date, d.sim_status,
             d.current_status, d.current_holder_name, d.purchase_date, dt.name as device_type_name,
             i.customer_name, i.customer_contact, i.vehicle_number, i.installation_date
      FROM devices d
      JOIN device_types dt ON d.device_type_id = dt.id
      LEFT JOIN installations i ON d.id = i.device_id
      WHERE d.sim_number IS NOT NULL AND d.sim_number != ''
    `).all();

    const now = new Date();
    const result = {
      expiring_soon: [], // within 30 days
      expired: [],       // past expiry
      active: [],        // safe
      carrier_counts: { Airtel: 0, Vi: 0, BSNL: 0, Jio: 0, Other: 0 }
    };

    devices.forEach(dev => {
      const carrier = dev.sim_operator || 'Airtel';
      result.carrier_counts[carrier] = (result.carrier_counts[carrier] || 0) + 1;

      // Determine expiry date: use explicit sim_expiry_date or fallback to 1 year from install/purchase
      let expDateStr = dev.sim_expiry_date;
      if (!expDateStr) {
        const baseDateStr = dev.installation_date || dev.purchase_date;
        if (baseDateStr) {
          const d = new Date(baseDateStr);
          if (!isNaN(d.getTime())) {
            d.setFullYear(d.getFullYear() + 1);
            expDateStr = d.toISOString().split('T')[0];
          }
        }
      }

      if (!expDateStr) {
        expDateStr = new Date(now.getTime() + 180 * 86400 * 1000).toISOString().split('T')[0];
      }

      const expDate = new Date(expDateStr);
      const daysRemaining = Math.ceil((expDate - now) / (1000 * 60 * 60 * 24));

      const item = {
        ...dev,
        sim_operator: carrier,
        sim_expiry_date: expDateStr,
        days_remaining: daysRemaining
      };

      if (daysRemaining < 0) {
        item.status_tag = 'EXPIRED';
        result.expired.push(item);
      } else if (daysRemaining <= 30) {
        item.status_tag = 'EXPIRING_SOON';
        result.expiring_soon.push(item);
      } else {
        item.status_tag = 'ACTIVE';
        result.active.push(item);
      }
    });

    res.json({
      success: true,
      summary: {
        totalSims: devices.length,
        expiringSoonCount: result.expiring_soon.length,
        expiredCount: result.expired.length,
        activeCount: result.active.length
      },
      data: result
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// POST /api/devices/:id/rma-update - Update RMA warranty lifecycle
router.post('/:id/rma-update', (req, res) => {
  const { id } = req.params;
  const { rma_status, rma_notes, rma_vendor_name, rma_replacement_imei, performed_by = 'Super Admin' } = req.body;

  try {
    const device = db.prepare('SELECT * FROM devices WHERE id = ?').get(id);
    if (!device) return res.status(404).json({ success: false, error: 'Device not found' });

    const newStatus = rma_status === 'REPLACED' ? 'RETURNED' : (rma_status !== 'NONE' ? 'FAULTY' : device.current_status);
    const rmaDate = new Date().toISOString().split('T')[0];

    db.prepare(`
      UPDATE devices
      SET rma_status = ?,
          rma_notes = ?,
          rma_vendor_name = ?,
          rma_replacement_imei = ?,
          rma_date = ?,
          current_status = ?,
          updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run(rma_status || 'NONE', rma_notes || '', rma_vendor_name || '', rma_replacement_imei || '', rmaDate, newStatus, id);

    // Audit log in history
    db.prepare(`
      INSERT INTO device_history (device_id, imei_number, event_type, from_holder, to_holder, performed_by, remarks)
      VALUES (?, ?, 'STATUS_CHANGED', ?, ?, ?, ?)
    `).run(
      device.id,
      device.imei_number,
      device.current_holder_name,
      rma_status === 'SENT_TO_OEM' ? (rma_vendor_name || 'OEM Vendor') : device.current_holder_name,
      performed_by,
      `RMA Stage Updated: ${rma_status}. Notes: ${rma_notes || 'N/A'}${rma_replacement_imei ? ` | Replacement IMEI: ${rma_replacement_imei}` : ''}`
    );

    try {
      db.prepare(`
        INSERT INTO inventory_audit_logs (device_id, imei_number, event_type, performed_by, old_values, new_values, remarks)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(
        device.id,
        device.imei_number,
        'RMA_UPDATE',
        performed_by,
        JSON.stringify({ rma_status: device.rma_status }),
        JSON.stringify({ rma_status, rma_vendor_name, rma_replacement_imei }),
        rma_notes || `RMA status transitioned to ${rma_status}`
      );
    } catch (e) {}

    // Auto-sync to Supabase & Google Sheets
    try {
      const cloudSync = require('../db/cloudSync');
      cloudSync.triggerDebouncedSync(1000);
      googleSheetsSync.syncDeviceUpdate(device.id);
    } catch (e) {}

    res.json({ success: true, message: `RMA status updated to ${rma_status}` });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// POST /api/devices/bulk-sim-update - Bulk update SIM validity & carrier
router.post('/bulk-sim-update', (req, res) => {
  const { imeis, sim_operator, sim_expiry_date } = req.body;
  if (!Array.isArray(imeis) || imeis.length === 0) {
    return res.status(400).json({ success: false, error: 'No IMEI numbers provided' });
  }

  try {
    const stmt = db.prepare(`
      UPDATE devices
      SET sim_operator = COALESCE(?, sim_operator),
          sim_expiry_date = COALESCE(?, sim_expiry_date),
          updated_at = CURRENT_TIMESTAMP
      WHERE imei_number = ?
    `);

    const updateMany = db.transaction((list) => {
      for (const imei of list) {
        stmt.run(sim_operator || null, sim_expiry_date || null, String(imei).trim());
      }
    });

    updateMany(imeis);

    // Auto-sync to Supabase & Google Sheets
    try {
      const cloudSync = require('../db/cloudSync');
      cloudSync.triggerDebouncedSync(1000);
      googleSheetsSync.syncBulkDevices(imeis);
    } catch (e) {}

    res.json({ success: true, message: `Updated SIM details for ${imeis.length} devices.` });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// GET single device by IMEI with complete journey / audit history timeline
router.get('/:imei', (req, res) => {
  const { imei } = req.params;
  try {
    const device = db.prepare(`
      SELECT d.*, dt.name as device_type_name, dt.category as device_type_category,
             pb.upload_date, pb.source_file, pb.uploaded_by as batch_uploader
      FROM devices d
      JOIN device_types dt ON d.device_type_id = dt.id
      LEFT JOIN purchase_batches pb ON d.purchase_batch_id = pb.id
      WHERE d.imei_number = ?
    `).get(imei);

    if (!device) {
      return res.status(404).json({ success: false, error: 'Device not found' });
    }

    const history = db.prepare(`
      SELECT * FROM device_history
      WHERE device_id = ? OR imei_number = ?
      ORDER BY event_date DESC
    `).all(device.id, imei);

    let installation = null;
    try {
      installation = db.prepare(`
        SELECT i.*, c.name as customer_name, c.phone as customer_phone, c.address as customer_address
        FROM installations i
        LEFT JOIN customers c ON i.customer_id = c.id
        WHERE i.device_id = ? OR i.imei_number = ?
        ORDER BY i.id DESC LIMIT 1
      `).get(device.id, imei);
    } catch (e) {
      installation = null;
    }

    res.json({
      success: true,
      data: {
        ...device,
        additional_attributes: JSON.parse(device.additional_attributes || '{}'),
        journey_history: history,
        history: history,
        installation: installation || null
      }
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// PUT update device record details
router.put('/:id', (req, res) => {
  const { id } = req.params;
  const { imei_number, sim_number, vendor_name, purchase_price, current_status, current_holder_name, additional_attributes } = req.body;

  try {
    const existing = db.prepare('SELECT * FROM devices WHERE id = ?').get(id);
    if (!existing) {
      return res.status(404).json({ success: false, error: 'Device not found' });
    }

    const newImei = imei_number ? String(imei_number).trim() : existing.imei_number;
    const newSim = sim_number !== undefined ? (sim_number ? String(sim_number).trim() : null) : existing.sim_number;
    const newVendor = vendor_name !== undefined ? String(vendor_name).trim() : existing.vendor_name;
    const newPrice = purchase_price !== undefined ? (purchase_price !== null ? parseFloat(purchase_price) : null) : existing.purchase_price;
    const newStatus = current_status !== undefined ? String(current_status).trim() : existing.current_status;
    const newHolder = current_holder_name !== undefined ? String(current_holder_name).trim() : existing.current_holder_name;

    let newAttrsStr = existing.additional_attributes;
    let vehNo = existing.vehicle_number;
    let custName = existing.customer_name;
    let phone = existing.customer_contact;
    let certDate = existing.certificate_date;
    let placeDate = existing.stock_place_date;

    if (additional_attributes !== undefined) {
      let parsedAttrs = typeof additional_attributes === 'object' ? { ...additional_attributes } : JSON.parse(additional_attributes || '{}');
      
      // Auto-normalize any Excel serial date numbers to readable DD-MM-YYYY format
      Object.keys(parsedAttrs).forEach(k => {
        if (/date|month|validity/i.test(k) && parsedAttrs[k] !== undefined && parsedAttrs[k] !== null) {
          const val = parsedAttrs[k];
          const num = Number(val);
          if (!isNaN(num) && num > 30000 && num < 65000) {
            try {
              const d = new Date(Math.round((num - 25569) * 86400 * 1000));
              let day = d.getUTCDate();
              let month = d.getUTCMonth() + 1;
              const year = d.getUTCFullYear();
              parsedAttrs[k] = `${String(day).padStart(2, '0')}-${String(month).padStart(2, '0')}-${year}`;
            } catch {}
          }
        }
      });

      const vehKey = Object.keys(parsedAttrs).find(k => /vehicle|veh_no|reg_no/i.test(k));
      if (vehKey && parsedAttrs[vehKey]) vehNo = String(parsedAttrs[vehKey]).trim();

      const custKey = Object.keys(parsedAttrs).find(k => /customer.*name|name|certificate.*to/i.test(k));
      if (custKey && parsedAttrs[custKey]) custName = String(parsedAttrs[custKey]).trim();

      const phoneKey = Object.keys(parsedAttrs).find(k => /phone|contact|mobile/i.test(k));
      if (phoneKey && parsedAttrs[phoneKey]) phone = String(parsedAttrs[phoneKey]).trim();

      const certKey = Object.keys(parsedAttrs).find(k => /certificate.*date|issued.*date/i.test(k));
      if (certKey && parsedAttrs[certKey]) certDate = String(parsedAttrs[certKey]).trim();

      const placeDateKey = Object.keys(parsedAttrs).find(k => /stock.*place.*date|dispatch.*date|^stock.*date$/i.test(k.trim()));
      if (placeDateKey && parsedAttrs[placeDateKey]) placeDate = String(parsedAttrs[placeDateKey]).trim();

      newAttrsStr = JSON.stringify(parsedAttrs);
    }

    db.prepare(`
      UPDATE devices
      SET imei_number = ?,
          sim_number = ?,
          vendor_name = ?,
          purchase_price = ?,
          current_status = ?,
          current_holder_name = ?,
          vehicle_number = ?,
          customer_name = ?,
          customer_contact = ?,
          certificate_date = ?,
          stock_place_date = ?,
          additional_attributes = ?,
          updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run(newImei, newSim, newVendor, newPrice, newStatus, newHolder, vehNo, custName, phone, certDate, placeDate, newAttrsStr, id);

    // Track field changes for audit
    const changes = [];
    if (newImei !== existing.imei_number) changes.push(`IMEI: ${existing.imei_number} → ${newImei}`);
    if (newSim !== existing.sim_number) changes.push(`SIM: ${existing.sim_number || 'None'} → ${newSim || 'None'}`);
    if (newVendor !== existing.vendor_name) changes.push(`Vendor: ${existing.vendor_name} → ${newVendor}`);
    if (newPrice !== existing.purchase_price) changes.push(`Price: ${existing.purchase_price ?? 'None'} → ${newPrice ?? 'None'}`);
    if (newStatus !== existing.current_status) changes.push(`Status: ${existing.current_status} → ${newStatus}`);
    if (newHolder !== existing.current_holder_name) changes.push(`Holder: ${existing.current_holder_name} → ${newHolder}`);
    
    if (newAttrsStr !== existing.additional_attributes) {
      let oldAttrs = {};
      let nextAttrs = {};
      try { oldAttrs = JSON.parse(existing.additional_attributes || '{}'); } catch {}
      try { nextAttrs = typeof additional_attributes === 'object' ? additional_attributes : JSON.parse(additional_attributes || '{}'); } catch {}

      const allKeys = Array.from(new Set([...Object.keys(oldAttrs), ...Object.keys(nextAttrs)]));
      allKeys.forEach(k => {
        const oldVal = oldAttrs[k] !== undefined && oldAttrs[k] !== null ? String(oldAttrs[k]).trim() : '';
        const newVal = nextAttrs[k] !== undefined && nextAttrs[k] !== null ? String(nextAttrs[k]).trim() : '';
        if (oldVal !== newVal) {
          changes.push(`${k}: "${oldVal || 'empty'}" → "${newVal || 'empty'}"`);
        }
      });
    }

    const remarksText = changes.length > 0 ? changes.join('; ') : 'Record details updated';

    // Insert history record for this update
    db.prepare(`
      INSERT INTO device_history (device_id, imei_number, event_type, event_date, from_holder, to_holder, performed_by, remarks)
      VALUES (?, ?, 'STATUS_CHANGED', datetime('now'), ?, ?, ?, ?)
    `).run(id, newImei, existing.current_holder_name, newHolder, req.body.performed_by || 'Admin', remarksText);

    // Auto-sync to Supabase Cloud Storage & Google Sheets
    try {
      const cloudSync = require('../db/cloudSync');
      cloudSync.triggerDebouncedSync(1000);
      googleSheetsSync.syncDeviceUpdate(id);
    } catch (e) {}

    const updated = db.prepare('SELECT * FROM devices WHERE id = ?').get(id);
    res.json({
      success: true,
      data: {
        ...updated,
        additional_attributes: JSON.parse(updated.additional_attributes || '{}')
      }
    });

  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// GET payment ledger history for a device
router.get('/:id/payments', (req, res) => {
  try {
    const { id } = req.params;
    const device = db.prepare('SELECT id, imei_number FROM devices WHERE id = ?').get(id);
    if (!device) {
      return res.status(404).json({ success: false, error: 'Device not found' });
    }
    const payments = db.prepare(`
      SELECT * FROM installation_payments
      WHERE device_id = ? OR imei_number = ?
      ORDER BY payment_date DESC, id DESC
    `).all(device.id, device.imei_number);
    res.json({ success: true, data: payments });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// PATCH update payment status & mode in 1 click (records into installation_payments ledger)
router.patch('/:id/quick-payment', (req, res) => {
  const { id } = req.params;
  const { payment_status, payment_mode, amount_received, performed_by, utr_number, payment_remarks } = req.body;

  if (amount_received !== undefined && amount_received !== null && Number(amount_received) < 0) {
    return res.status(400).json({ success: false, error: 'Payment amount cannot be negative' });
  }

  try {
    const device = db.prepare('SELECT * FROM devices WHERE id = ?').get(id);
    if (!device) {
      return res.status(404).json({ success: false, error: 'Device not found' });
    }

    let attrs = {};
    try { attrs = JSON.parse(device.additional_attributes || '{}'); } catch {}

    const reqStatus = String(payment_status || '').toUpperCase().trim();
    const linkedInsts = db.prepare('SELECT * FROM installations WHERE device_id = ? OR imei_number = ?').all(id, device.imei_number);
    const primaryInst = linkedInsts[0] || null;

    const totalDeviceCost = Math.max(
      0,
      parseFloat(attrs['TOTAL COST'] || attrs['COST'] || attrs['SALE PRICE'] || primaryInst?.sale_price || 0) || 0
    );

    const validModes = new Set(['UPI', 'CASH', 'BANK_TRANSFER', 'CHEQUE', 'CARD', 'OTHER']);
    const rawMode = String(payment_mode || 'UPI').toUpperCase().trim();
    const normalizedMode = validModes.has(rawMode) ? rawMode : 'OTHER';
    const todayStr = new Date().toISOString().split('T')[0];

    let totalPaid = 0;
    let finalStatus = 'PENDING';
    let balanceDue = totalDeviceCost;

    const tx = db.transaction(() => {
      if (reqStatus === 'PENDING') {
        for (const inst of linkedInsts) {
          db.prepare('DELETE FROM installation_payments WHERE installation_id = ?').run(inst.id);
          db.prepare(`
            UPDATE installations
            SET payment_status = 'PENDING',
                amount_paid = 0,
                payment_date = NULL,
                payment_remarks = COALESCE(?, payment_remarks)
            WHERE id = ?
          `).run(payment_remarks || null, inst.id);
        }
        totalPaid = 0;
        finalStatus = 'PENDING';
        balanceDue = totalDeviceCost;
      } else {
        const existingPaid = primaryInst
          ? (db.prepare('SELECT COALESCE(SUM(amount), 0) as total FROM installation_payments WHERE installation_id = ?').get(primaryInst.id)?.total || Number(primaryInst.amount_paid || 0))
          : Number(attrs['AMOUNT PAID'] || 0);

        const defaultRemaining = Math.max(0, totalDeviceCost - existingPaid);
        const paymentIncrement = (amount_received !== undefined && amount_received !== null && !isNaN(Number(amount_received)))
          ? Number(amount_received)
          : (reqStatus === 'RECEIVED' ? (defaultRemaining > 0 ? defaultRemaining : totalDeviceCost) : 0);

        if (primaryInst && paymentIncrement > 0) {
          db.prepare(`
            INSERT INTO installation_payments (installation_id, device_id, imei_number, amount, payment_mode, utr_number, received_by, payment_date, remarks)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).run(
            primaryInst.id,
            device.id,
            device.imei_number,
            paymentIncrement,
            normalizedMode,
            utr_number ? String(utr_number).trim() : null,
            req.body.received_by || performed_by || req.user?.name || 'Staff',
            todayStr,
            payment_remarks || null
          );

          totalPaid = db.prepare('SELECT COALESCE(SUM(amount), 0) as total FROM installation_payments WHERE installation_id = ?').get(primaryInst.id)?.total || 0;
        } else {
          totalPaid = existingPaid + paymentIncrement;
        }

        if (totalDeviceCost > 0) {
          finalStatus = totalPaid >= totalDeviceCost ? 'RECEIVED' : (totalPaid > 0 ? 'PARTIAL' : 'PENDING');
          balanceDue = Math.max(0, totalDeviceCost - totalPaid);
        } else {
          finalStatus = reqStatus === 'PARTIAL' ? 'PARTIAL' : (totalPaid > 0 || reqStatus === 'RECEIVED' ? 'RECEIVED' : 'PENDING');
          balanceDue = 0;
        }

        for (const inst of linkedInsts) {
          db.prepare(`
            UPDATE installations
            SET payment_status = ?,
                amount_paid = ?,
                payment_date = ?,
                payment_mode = COALESCE(?, payment_mode),
                utr_number = COALESCE(?, utr_number),
                payment_remarks = COALESCE(?, payment_remarks)
            WHERE id = ?
          `).run(
            finalStatus,
            totalPaid,
            todayStr,
            normalizedMode,
            utr_number ? String(utr_number).trim() : null,
            payment_remarks || null,
            inst.id
          );
        }
      }

      const isFullyPaid = finalStatus === 'RECEIVED';
      const isPartial = finalStatus === 'PARTIAL';

      attrs['AMOUNT RECEIVED'] = isFullyPaid ? 'RECEIVED' : isPartial ? 'PARTIAL' : 'PENDING';
      attrs['PAYMENT STATUS'] = finalStatus;

      if (isFullyPaid || isPartial) {
        if (payment_mode) {
          attrs['PAYMENT MODE'] = String(payment_mode).trim();
        }
        if (req.body.received_by) {
          attrs['AMOUNT RECEIVED BY'] = String(req.body.received_by).trim();
        }
        attrs['AMOUNT PAID'] = totalPaid;
        attrs['BALANCE DUE'] = balanceDue;
      } else {
        delete attrs['PAYMENT MODE'];
        delete attrs['AMOUNT PAID'];
        delete attrs['BALANCE DUE'];
      }

      db.prepare(`
        UPDATE devices
        SET additional_attributes = ?,
            updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `).run(JSON.stringify(attrs), id);

      const remarks = (isFullyPaid || isPartial)
        ? `Payment marked ${finalStatus} (₹${totalPaid} paid${payment_mode ? ` via ${payment_mode}` : ''})`
        : 'Payment marked PENDING';

      db.prepare(`
        INSERT INTO device_history (device_id, imei_number, event_type, event_date, from_holder, to_holder, performed_by, remarks)
        VALUES (?, ?, 'STATUS_CHANGED', datetime('now'), ?, ?, ?, ?)
      `).run(id, device.imei_number, device.current_holder_name || 'Dealer/Customer', device.current_holder_name || 'Dealer/Customer', performed_by || req.user?.name || 'Staff', remarks);
    });

    tx();

    // Auto-sync to Supabase & Google Sheets
    try {
      const cloudSync = require('../db/cloudSync');
      cloudSync.triggerDebouncedSync(1000);
      googleSheetsSync.syncDeviceUpdate(device.id);
    } catch (e) {}

    res.json({
      success: true,
      message: 'Payment updated successfully',
      data: {
        id: device.id,
        imei_number: device.imei_number,
        payment_status: finalStatus,
        amount_paid: totalPaid,
        balance_due: balanceDue,
        payment_mode: attrs['PAYMENT MODE'] || attrs['MODE OF PAYMENT'] || '',
        received_by: attrs['AMOUNT RECEIVED BY'] || '',
        additional_attributes: attrs
      }
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// PUT update device status manually (e.g. mark FAULTY, RETURNED, IN_WAREHOUSE)
router.put('/:id/status', (req, res) => {
  const { id } = req.params;
  const { status, remarks, performed_by } = req.body;

  if (!status) {
    return res.status(400).json({ success: false, error: 'Status is required' });
  }

  try {
    const device = db.prepare('SELECT * FROM devices WHERE id = ?').get(id);
    if (!device) {
      return res.status(404).json({ success: false, error: 'Device not found' });
    }

    const oldStatus = device.current_status;
    const oldHolder = device.current_holder_name;

    let newHolderType = device.current_holder_type;
    let newHolderId = device.current_holder_id;
    let newHolderName = device.current_holder_name;

    if (status === 'IN_WAREHOUSE' || status === 'FAULTY' || status === 'RMA') {
      newHolderType = 'WAREHOUSE';
      newHolderId = 1;
      newHolderName = status === 'FAULTY' ? 'Central Warehouse (Faulty Bay)' : 'Central Warehouse';
    }

    // Update Device
    db.prepare(`
      UPDATE devices
      SET current_status = ?,
          current_holder_type = ?,
          current_holder_id = ?,
          current_holder_name = ?,
          updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run(status, newHolderType, newHolderId, newHolderName, id);

    // Record History Audit
    db.prepare(`
      INSERT INTO device_history (device_id, imei_number, event_type, event_date, from_holder, to_holder, performed_by, remarks)
      VALUES (?, ?, 'STATUS_CHANGED', datetime('now'), ?, ?, ?, ?)
    `).run(id, device.imei_number, `${oldHolder} (${oldStatus})`, `${newHolderName} (${status})`, performed_by || 'Admin', remarks || `Status changed from ${oldStatus} to ${status}`);

    // Auto-sync to Supabase & Google Sheets
    try {
      const cloudSync = require('../db/cloudSync');
      cloudSync.triggerDebouncedSync(1000);
      googleSheetsSync.syncDeviceUpdate(id);
    } catch (e) {}

    const updated = db.prepare('SELECT * FROM devices WHERE id = ?').get(id);
    res.json({ success: true, data: updated });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// POST /api/devices/bulk-transfer - Batch transfer stock place for selected devices
router.post('/bulk-transfer', (req, res) => {
  const { ids, imeis, stock_place, stock_place_date, performed_by, remarks } = req.body;

  if ((!ids || ids.length === 0) && (!imeis || imeis.length === 0)) {
    return res.status(400).json({ success: false, error: 'No devices selected for transfer' });
  }
  if (!stock_place) {
    return res.status(400).json({ success: false, error: 'Target stock place / branch is required' });
  }

  try {
    const targetPlace = String(stock_place).trim();
    const targetDate = stock_place_date ? String(stock_place_date).trim() : new Date().toISOString().split('T')[0];
    const who = performed_by || 'Operations Team';

    let devicesToUpdate = [];
    if (ids && ids.length > 0) {
      const placeholders = ids.map(() => '?').join(',');
      devicesToUpdate = db.prepare(`SELECT * FROM devices WHERE id IN (${placeholders})`).all(...ids);
    } else if (imeis && imeis.length > 0) {
      const placeholders = imeis.map(() => '?').join(',');
      devicesToUpdate = db.prepare(`SELECT * FROM devices WHERE imei_number IN (${placeholders})`).all(...imeis);
    }

    const updateStmt = db.prepare(`
      UPDATE devices
      SET current_holder_name = ?,
          current_status = ?,
          additional_attributes = ?,
          updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `);

    const insertHistoryStmt = db.prepare(`
      INSERT INTO device_history (device_id, imei_number, event_type, event_date, from_holder, to_holder, performed_by, remarks)
      VALUES (?, ?, 'STOCK_TRANSFERRED', datetime('now'), ?, ?, ?, ?)
    `);

    db.transaction(() => {
      for (const dev of devicesToUpdate) {
        let attrs = {};
        try { attrs = JSON.parse(dev.additional_attributes || '{}'); } catch {}

        const prevPlace = dev.current_holder_name || attrs['STOCK PLACE'] || 'Unassigned Stock';

        // Update place and place date in additional_attributes
        attrs['STOCK PLACE'] = targetPlace;
        attrs['STOCK PLACE DATE'] = targetDate;
        if (attrs['Stock Place'] !== undefined) attrs['Stock Place'] = targetPlace;
        if (attrs['Stock Place Date'] !== undefined) attrs['Stock Place Date'] = targetDate;

        const isCentral = /unassigned|warehouse|office/i.test(targetPlace);
        const newStatus = isCentral ? 'IN_WAREHOUSE' : 'WITH_DEALER';

        updateStmt.run(targetPlace, newStatus, JSON.stringify(attrs), dev.id);

        insertHistoryStmt.run(
          dev.id,
          dev.imei_number,
          prevPlace,
          targetPlace,
          who,
          remarks || `Transferred from "${prevPlace}" to "${targetPlace}" on ${targetDate}`
        );
      }
    })();

    // Auto-sync to Supabase & Google Sheets
    try {
      const cloudSync = require('../db/cloudSync');
      cloudSync.triggerDebouncedSync(1000);
      const transferredIds = devicesToUpdate.map(d => d.id);
      googleSheetsSync.syncBulkDevices(transferredIds);
    } catch (e) {}

    res.json({
      success: true,
      message: `Successfully transferred ${devicesToUpdate.length} devices to ${targetPlace}`,
      count: devicesToUpdate.length
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// DELETE single device record (Super Admin permission)
router.delete('/:id', (req, res) => {
  const { id } = req.params;
  try {
    const device = db.prepare('SELECT * FROM devices WHERE id = ?').get(id);
    if (!device) {
      return res.status(404).json({ success: false, error: 'Device record not found' });
    }

    db.transaction(() => {
      db.prepare('DELETE FROM device_history WHERE device_id = ? OR imei_number = ?').run(id, device.imei_number);
      db.prepare('DELETE FROM dispatch_items WHERE device_id = ? OR imei_number = ?').run(id, device.imei_number);
      db.prepare('DELETE FROM installations WHERE device_id = ? OR imei_number = ?').run(id, device.imei_number);
      db.prepare('DELETE FROM reminders WHERE device_id = ? OR imei_number = ?').run(id, device.imei_number);
      db.prepare('DELETE FROM devices WHERE id = ?').run(id);
    })();

    // Auto-sync state to Supabase Cloud Storage & Google Sheets
    try {
      const cloudSync = require('../db/cloudSync');
      cloudSync.triggerDebouncedSync(1000);
      googleSheetsSync.syncDeviceDelete(device.imei_number);
    } catch (e) {}

    res.json({ success: true, message: `Device '${device.imei_number}' deleted successfully` });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// POST /api/devices/bulk-delete - Delete multiple selected devices, specific device type list, specific purchase batch list, or clear complete inventory list
router.post('/bulk-delete', (req, res) => {
  const { device_ids, device_type_id, purchase_batch_id, clear_all } = req.body;

  try {
    let deletedImeis = [];

    const transaction = db.transaction(() => {
      let deletedCount = 0;
      if (clear_all) {
        const allDevs = db.prepare('SELECT id, imei_number FROM devices').all();
        deletedImeis = allDevs.map(d => d.imei_number);
        deletedCount = allDevs.length;
        db.prepare('DELETE FROM device_history').run();
        db.prepare('DELETE FROM dispatch_items').run();
        db.prepare('DELETE FROM installations').run();
        db.prepare('DELETE FROM reminders').run();
        db.prepare('DELETE FROM devices').run();
        db.prepare('DELETE FROM purchase_batches').run();
      } else if (purchase_batch_id) {
        const batchDevs = db.prepare('SELECT id, imei_number FROM devices WHERE purchase_batch_id = ?').all(purchase_batch_id);
        deletedImeis = batchDevs.map(d => d.imei_number);
        deletedCount = batchDevs.length;
        for (const dev of batchDevs) {
          db.prepare('DELETE FROM device_history WHERE device_id = ? OR imei_number = ?').run(dev.id, dev.imei_number);
          db.prepare('DELETE FROM dispatch_items WHERE device_id = ? OR imei_number = ?').run(dev.id, dev.imei_number);
          db.prepare('DELETE FROM installations WHERE device_id = ? OR imei_number = ?').run(dev.id, dev.imei_number);
          db.prepare('DELETE FROM reminders WHERE device_id = ? OR imei_number = ?').run(dev.id, dev.imei_number);
        }
        db.prepare('DELETE FROM devices WHERE purchase_batch_id = ?').run(purchase_batch_id);
        db.prepare('DELETE FROM purchase_batches WHERE id = ?').run(purchase_batch_id);
      } else if (device_type_id) {
        const typeDevs = db.prepare('SELECT id, imei_number FROM devices WHERE device_type_id = ?').all(device_type_id);
        deletedImeis = typeDevs.map(d => d.imei_number);
        deletedCount = typeDevs.length;
        for (const dev of typeDevs) {
          db.prepare('DELETE FROM device_history WHERE device_id = ? OR imei_number = ?').run(dev.id, dev.imei_number);
          db.prepare('DELETE FROM dispatch_items WHERE device_id = ? OR imei_number = ?').run(dev.id, dev.imei_number);
          db.prepare('DELETE FROM installations WHERE device_id = ? OR imei_number = ?').run(dev.id, dev.imei_number);
          db.prepare('DELETE FROM reminders WHERE device_id = ? OR imei_number = ?').run(dev.id, dev.imei_number);
        }
        db.prepare('DELETE FROM devices WHERE device_type_id = ?').run(device_type_id);
        db.prepare('DELETE FROM purchase_batches WHERE device_type_id = ?').run(device_type_id);
      } else if (Array.isArray(device_ids) && device_ids.length > 0) {
        for (const id of device_ids) {
          const dev = db.prepare('SELECT id, imei_number FROM devices WHERE id = ?').get(id);
          if (dev) {
            deletedImeis.push(dev.imei_number);
            db.prepare('DELETE FROM device_history WHERE device_id = ? OR imei_number = ?').run(dev.id, dev.imei_number);
            db.prepare('DELETE FROM dispatch_items WHERE device_id = ? OR imei_number = ?').run(dev.id, dev.imei_number);
            db.prepare('DELETE FROM installations WHERE device_id = ? OR imei_number = ?').run(dev.id, dev.imei_number);
            db.prepare('DELETE FROM reminders WHERE device_id = ? OR imei_number = ?').run(dev.id, dev.imei_number);
            db.prepare('DELETE FROM devices WHERE id = ?').run(dev.id);
            deletedCount++;
          }
        }
      }
      return deletedCount;
    });

    const count = transaction();

    // Auto-sync cleared state to Supabase Cloud Storage & Google Sheets
    try {
      const cloudSync = require('../db/cloudSync');
      cloudSync.triggerDebouncedSync(1000);
      if (deletedImeis.length > 0) {
        googleSheetsSync.syncBulkDelete(deletedImeis);
      }
    } catch (e) {}

    res.json({ success: true, count, message: `Successfully deleted ${count} device record(s)` });

  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Helper: Detect Device Name and Device Type based on IMEI number
function detectDeviceByImei(rawImei) {
  const clean = String(rawImei || '').trim();
  if (!clean || clean.length < 4) {
    return {
      imei: clean,
      device_name: 'Unknown Device',
      device_type_id: null,
      device_type_name: 'Unknown',
      exists: false
    };
  }

  // 1. Exact IMEI match in devices table
  const exact = db.prepare(`
    SELECT d.id, d.imei_number, d.device_type_id, d.current_status, d.current_holder_name,
           d.additional_attributes, dt.name as device_type_name, dt.category as device_type_category
    FROM devices d
    LEFT JOIN device_types dt ON d.device_type_id = dt.id
    WHERE d.imei_number = ?
    LIMIT 1
  `).get(clean);

  if (exact) {
    let attrs = {};
    try { attrs = JSON.parse(exact.additional_attributes || '{}'); } catch {}
    const explicitName = attrs['DEVICE NAME'] || attrs['Device Name'] || attrs['MODEL'] || attrs['Device Model'] || exact.device_type_name;
    const stockPlace = exact.current_holder_name || attrs['STOCK PLACE'] || 'Central Warehouse';

    return {
      imei: clean,
      device_id: exact.id,
      device_name: explicitName || exact.device_type_name || 'GPS Tracker',
      device_type_id: exact.device_type_id,
      device_type_name: exact.device_type_name || 'GPS Tracker',
      device_type_category: exact.device_type_category || 'AIS140',
      stock_place: stockPlace,
      current_status: exact.current_status,
      exists: true,
      detection_source: 'database_match'
    };
  }

  // 2. Lookup matching TAC prefix (8, 7, 6, 5 digits) from existing devices in database
  for (const len of [8, 7, 6, 5]) {
    if (clean.length >= len) {
      const prefix = clean.slice(0, len);
      const prefixMatch = db.prepare(`
        SELECT d.device_type_id, d.additional_attributes, dt.name as device_type_name, dt.category as device_type_category
        FROM devices d
        JOIN device_types dt ON d.device_type_id = dt.id
        WHERE d.imei_number LIKE ?
        LIMIT 1
      `).get(`${prefix}%`);

      if (prefixMatch) {
        let attrs = {};
        try { attrs = JSON.parse(prefixMatch.additional_attributes || '{}'); } catch {}
        const explicitName = attrs['DEVICE NAME'] || attrs['Device Name'] || attrs['MODEL'] || prefixMatch.device_type_name;

        return {
          imei: clean,
          device_name: explicitName || prefixMatch.device_type_name,
          device_type_id: prefixMatch.device_type_id,
          device_type_name: prefixMatch.device_type_name,
          device_type_category: prefixMatch.device_type_category || 'AIS140',
          exists: false,
          detection_source: `prefix_${len}_match`
        };
      }
    }
  }

  // 3. Fallback heuristic from known GPS Tracker TAC databases & active device_types
  const allTypes = db.prepare('SELECT id, name, category FROM device_types WHERE active = 1').all();
  let matchedType = null;
  if (/^8683|^8613|^8603/i.test(clean)) {
    matchedType = allTypes.find(t => /volty/i.test(t.name));
  } else if (/^8649|^8628|^8670/i.test(clean)) {
    matchedType = allTypes.find(t => /track/i.test(t.name)) || allTypes.find(t => /vamo/i.test(t.name));
  } else if (/^8699|^8655/i.test(clean)) {
    matchedType = allTypes.find(t => /vamo/i.test(t.name));
  }

  if (!matchedType && allTypes.length > 0) {
    matchedType = allTypes[0];
  }

  return {
    imei: clean,
    device_name: matchedType ? matchedType.name : 'GPS Tracker',
    device_type_id: matchedType ? matchedType.id : null,
    device_type_name: matchedType ? matchedType.name : 'GPS Tracker',
    exists: false,
    detection_source: 'heuristic'
  };
}

// GET /api/devices/detect/:imei - Detect device name & type for a single IMEI
router.get('/detect/:imei', (req, res) => {
  try {
    const result = detectDeviceByImei(req.params.imei);
    res.json({ success: true, data: result });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// POST /api/devices/detect-batch - Detect device names & types for multiple IMEIs
router.post('/detect-batch', (req, res) => {
  try {
    const { imeis } = req.body;
    if (!Array.isArray(imeis) || imeis.length === 0) {
      return res.status(400).json({ success: false, error: 'At least one IMEI is required' });
    }

    const detections = imeis.map(i => detectDeviceByImei(i)).filter(Boolean);
    const typeCountMap = {};
    detections.forEach(d => {
      if (d.device_type_id) {
        typeCountMap[d.device_type_id] = (typeCountMap[d.device_type_id] || 0) + 1;
      }
    });

    let primaryTypeId = null;
    let maxCount = 0;
    for (const [tId, count] of Object.entries(typeCountMap)) {
      if (count > maxCount) {
        maxCount = count;
        primaryTypeId = parseInt(tId);
      }
    }

    const primaryType = detections.find(d => d.device_type_id === primaryTypeId);

    res.json({
      success: true,
      data: detections,
      detected_type_id: primaryTypeId,
      detected_type_name: primaryType ? primaryType.device_type_name : (detections[0]?.device_type_name || 'GPS Tracker')
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// POST /api/devices/bulk-assign-dealer - Bulk assign scanned IMEIs to a Dealer / Stock Place with date & history
router.post('/bulk-assign-dealer', (req, res) => {
  const { imeis, stock_place, stock_place_date, status = 'WITH_DEALER', performed_by = 'Admin', remarks = '', device_type_id } = req.body;

  if (!Array.isArray(imeis) || imeis.length === 0) {
    return res.status(400).json({ success: false, error: 'At least one IMEI is required' });
  }
  if (!stock_place || !stock_place.trim()) {
    return res.status(400).json({ success: false, error: 'Dealer / Stock Place name is required' });
  }

  const cleanPlace = stock_place.trim();
  const cleanDate = stock_place_date ? String(stock_place_date).trim() : new Date().toISOString().split('T')[0];

  try {
    const updatedDevices = [];
    const missingImeis = [];

    // Resolve intelligent default device type and custom model name
    let defaultTypeId = null;
    let customModelName = '';

    if (device_type_id) {
      if (typeof device_type_id === 'number' || /^\d+$/.test(String(device_type_id))) {
        defaultTypeId = parseInt(device_type_id);
        const dt = db.prepare('SELECT name FROM device_types WHERE id = ?').get(defaultTypeId);
        if (dt) customModelName = dt.name;
      } else {
        const rawCustomName = String(device_type_id).replace(/^NEW_/, '').trim();
        if (rawCustomName) {
          customModelName = rawCustomName;
          const found = db.prepare('SELECT id, name FROM device_types WHERE LOWER(name) = LOWER(?)').get(rawCustomName);
          if (found) {
            defaultTypeId = found.id;
            customModelName = found.name;
          } else {
            try {
              const ins = db.prepare("INSERT INTO device_types (name, category, custom_fields, template_columns) VALUES (?, 'GPS Tracker', '{}', '[]')").run(rawCustomName);
              defaultTypeId = ins.lastInsertRowid;
            } catch (e) {
              const fallback = db.prepare('SELECT id FROM device_types LIMIT 1').get();
              defaultTypeId = fallback ? fallback.id : 1;
            }
          }
        }
      }
    }
    if (!defaultTypeId) {
      const preferredType = db.prepare(`
        SELECT id FROM device_types 
        ORDER BY (CASE WHEN name LIKE '%VOLTY%' THEN 1 WHEN name LIKE '%TRACK%' THEN 2 WHEN name LIKE '%VAMO%' THEN 3 ELSE 4 END), id DESC 
        LIMIT 1
      `).get();
      defaultTypeId = preferredType ? preferredType.id : 1;
    }

    const transaction = db.transaction(() => {
      for (const rawImei of imeis) {
        const imei = String(rawImei).trim();
        if (!imei) continue;

        const detected = detectDeviceByImei(imei);
        const resolvedTypeId = defaultTypeId || detected.device_type_id || 1;
        const chosenDeviceName = customModelName || detected.device_name || 'GPS Tracker';

        let dev = db.prepare('SELECT * FROM devices WHERE imei_number = ?').get(imei);
        
        if (!dev) {
          // If not in database yet, auto-create the device record with the assigned Stock Place & Date & detected/typed Device Name
          const initAttrs = {
            'DEVICE NAME': chosenDeviceName,
            'STOCK PLACE': cleanPlace,
            'STOCK PLACE DATE': cleanDate
          };
          const info = db.prepare(`
            INSERT INTO devices (imei_number, device_type_id, purchase_date, vendor_name, current_status, current_holder_type, current_holder_name, additional_attributes)
            VALUES (?, ?, ?, 'Direct Entry', ?, 'DEALER', ?, ?)
          `).run(imei, resolvedTypeId, cleanDate, status, cleanPlace, JSON.stringify(initAttrs));

          const newId = info.lastInsertRowid;

          db.prepare(`
            INSERT INTO device_history (device_id, imei_number, event_type, event_date, from_holder, to_holder, performed_by, remarks)
            VALUES (?, ?, 'DISPATCHED', datetime('now'), 'Unassigned', ?, ?, ?)
          `).run(newId, imei, cleanPlace, performed_by, `Device (${chosenDeviceName}) added & dispatched to ${cleanPlace} on ${cleanDate}`);

          updatedDevices.push({
            id: newId,
            imei_number: imei,
            device_name: chosenDeviceName,
            stock_place: cleanPlace,
            stock_place_date: cleanDate
          });
          continue;
        }

        let attrs = {};
        try { attrs = JSON.parse(dev.additional_attributes || '{}'); } catch {}

        if (customModelName) {
          attrs['DEVICE NAME'] = customModelName;
          attrs['Device Name'] = customModelName;
          attrs['MODEL'] = customModelName;
        } else if (!attrs['DEVICE NAME'] && !attrs['Device Name']) {
          attrs['DEVICE NAME'] = detected.device_name || 'GPS Tracker';
        }

        // Preserve case or update existing key specifically for stock place and stock place date
        const placeKey = Object.keys(attrs).find(k => /stock.*place/i.test(k)) || 'STOCK PLACE';
        const dateKey = Object.keys(attrs).find(k => /stock.*place.*date|dispatch.*date|^stock.*date$/i.test(k.trim()));

        attrs[placeKey] = cleanPlace;
        attrs['STOCK PLACE'] = cleanPlace;
        if (attrs['Stock Place'] !== undefined) attrs['Stock Place'] = cleanPlace;

        if (dateKey) {
          attrs[dateKey] = cleanDate;
        }
        attrs['STOCK PLACE DATE'] = cleanDate;
        if (attrs['Stock Place Date'] !== undefined) attrs['Stock Place Date'] = cleanDate;

        const attrsJson = JSON.stringify(attrs);

        db.prepare(`
          UPDATE devices
          SET device_type_id = COALESCE(?, device_type_id),
              current_status = ?,
              current_holder_type = 'DEALER',
              current_holder_name = ?,
              additional_attributes = ?,
              updated_at = CURRENT_TIMESTAMP
          WHERE id = ?
        `).run(defaultTypeId || dev.device_type_id, status, cleanPlace, attrsJson, dev.id);

        // Audit Trail in device_history
        const historyRemarks = remarks
          ? `${remarks} | Assigned to ${cleanPlace} on ${cleanDate}`
          : `Dispatched & Allocated to ${cleanPlace} on ${cleanDate}`;

        db.prepare(`
          INSERT INTO device_history (device_id, imei_number, event_type, event_date, from_holder, to_holder, performed_by, remarks)
          VALUES (?, ?, 'DISPATCHED', datetime('now'), ?, ?, ?, ?)
        `).run(dev.id, imei, dev.current_holder_name || 'Warehouse', cleanPlace, performed_by, historyRemarks);

        updatedDevices.push({
          id: dev.id,
          imei_number: imei,
          device_name: chosenDeviceName,
          stock_place: cleanPlace,
          stock_place_date: cleanDate
        });
      }
    });

    transaction();

    // Auto-sync instantly to Supabase Cloud Storage & Google Sheets
    try {
      const cloudSync = require('../db/cloudSync');
      cloudSync.triggerDebouncedSync(1000);
      const googleSheetsSync = require('../services/googleSheetsSync');
      const syncedImeis = updatedDevices.map(d => d.imei_number || d.id);
      googleSheetsSync.syncBulkDevices(syncedImeis);
    } catch (e) {
      console.warn('[BulkAssignDealer] Sync notice:', e.message);
    }

    res.json({
      success: true,
      updated_count: updatedDevices.length,
      missing_count: missingImeis.length,
      updated_devices: updatedDevices,
      missing_imeis: missingImeis,
      message: `Successfully allocated ${updatedDevices.length} device(s) to "${cleanPlace}" on ${cleanDate}`
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// POST /api/devices/verify-imeis - Bulk verification of scanned IMEIs against inventory database
router.post('/verify-imeis', (req, res) => {
  try {
    const { imeis } = req.body;
    if (!Array.isArray(imeis) || imeis.length === 0) {
      return res.status(400).json({ success: false, error: 'At least one IMEI is required for verification' });
    }

    // Clean and normalize incoming IMEIs preserving order
    const cleanedImeis = imeis.map(i => String(i || '').trim()).filter(Boolean);
    if (cleanedImeis.length === 0) {
      return res.status(400).json({ success: false, error: 'No valid IMEIs provided' });
    }

    // Deduplicate for DB lookup
    const uniqueImeis = [...new Set(cleanedImeis)];
    
    // Batch query in chunks if needed or construct parameterized SQL
    const placeholders = uniqueImeis.map(() => '?').join(',');
    const sql = `
      SELECT d.*, dt.name as device_type_name, dt.category as device_type_category,
             i.customer_name as inst_customer_name, i.customer_contact as inst_customer_phone,
             i.vehicle_number as inst_vehicle_number, i.installation_date as inst_date,
             i.sales_person as inst_sales_person
      FROM devices d
      LEFT JOIN device_types dt ON d.device_type_id = dt.id
      LEFT JOIN installations i ON (d.imei_number = i.imei_number OR d.id = i.device_id)
      WHERE d.imei_number IN (${placeholders})
    `;

    const rows = db.prepare(sql).all(...uniqueImeis);

    // Build lookup map by IMEI
    const deviceMap = new Map();
    rows.forEach(r => {
      let attrs = {};
      try {
        attrs = typeof r.additional_attributes === 'string' ? JSON.parse(r.additional_attributes || '{}') : (r.additional_attributes || {});
      } catch {
        attrs = {};
      }

      // Extract helpful display fields
      const stockPlace = r.current_holder_name || attrs['STOCK PLACE'] || attrs['DEALER'] || 'Central Warehouse';
      const customerName = r.inst_customer_name || attrs['CUSTOMER NAME'] || attrs['Party Name'] || attrs['Customer'] || '';
      const vehicleNumber = r.inst_vehicle_number || attrs['VEHICLE NUMBER'] || attrs['Veh No'] || attrs['Vehicle No'] || '';
      const simNumber = r.sim_number || attrs['SIM NUMBER'] || attrs['Sim No'] || '';

      deviceMap.set(r.imei_number, {
        id: r.id,
        imei_number: r.imei_number,
        sim_number: simNumber,
        device_type_name: r.device_type_name || 'Standard Device',
        device_type_category: r.device_type_category || 'AIS140',
        purchase_batch_id: r.purchase_batch_id,
        vendor_name: r.vendor_name || 'Direct',
        purchase_price: r.purchase_price,
        purchase_date: r.purchase_date,
        current_status: r.current_status,
        current_holder_type: r.current_holder_type,
        current_holder_name: stockPlace,
        stock_place: stockPlace,
        customer_name: customerName,
        customer_phone: r.inst_customer_phone || attrs['MOBILE NUMBER'] || attrs['Phone'] || '',
        vehicle_number: vehicleNumber,
        additional_attributes: attrs,
        created_at: r.created_at,
        updated_at: r.updated_at
      });
    });

    // Structure response mapping for every scanned item in order
    const results = [];
    const seenScanImeis = new Set();
    let foundCount = 0;
    let missingCount = 0;
    let inStockCount = 0;
    let dispatchedCount = 0;
    let installedCount = 0;
    let rmaCount = 0;
    let duplicateScanCount = 0;

    cleanedImeis.forEach((imei, idx) => {
      const isDuplicateScan = seenScanImeis.has(imei);
      if (isDuplicateScan) {
        duplicateScanCount++;
      } else {
        seenScanImeis.add(imei);
      }

      const matched = deviceMap.get(imei);
      if (matched) {
        foundCount++;
        if (matched.current_status === 'IN_STOCK' || matched.current_status === 'IN_WAREHOUSE' || matched.current_status === 'AVAILABLE') {
          inStockCount++;
        } else if (matched.current_status === 'DISPATCHED' || matched.current_status === 'WITH_DEALER') {
          dispatchedCount++;
        } else if (matched.current_status === 'INSTALLED' || Boolean(matched.vehicle_number)) {
          installedCount++;
        } else if (matched.current_status === 'RMA_PENDING' || matched.current_status === 'FAULTY' || matched.current_status === 'RMA_DISPATCHED' || matched.current_status === 'RMA') {
          rmaCount++;
        }

        results.push({
          scan_index: idx + 1,
          imei_number: imei,
          exists: true,
          status: matched.current_status || 'IN_STOCK',
          is_duplicate_scan: isDuplicateScan,
          device: matched
        });
      } else {
        missingCount++;
        results.push({
          scan_index: idx + 1,
          imei_number: imei,
          exists: false,
          status: 'NOT_FOUND',
          is_duplicate_scan: isDuplicateScan,
          device: null
        });
      }
    });

    res.json({
      success: true,
      summary: {
        total_scanned: cleanedImeis.length,
        unique_scanned: uniqueImeis.length,
        found_count: foundCount,
        missing_count: missingCount,
        in_stock_count: inStockCount,
        dispatched_count: dispatchedCount,
        installed_count: installedCount,
        rma_count: rmaCount,
        duplicate_scan_count: duplicateScanCount
      },
      data: results
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

module.exports = router;
