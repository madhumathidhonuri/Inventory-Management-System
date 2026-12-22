const express = require('express');
const router = express.Router();
const multer = require('multer');
const xlsx = require('xlsx');
const db = require('../db/database');

const upload = multer({ storage: multer.memoryStorage() });

/**
 * Parse a single worksheet into headers, autoMapping, and validated previewRows.
 */
function parseWorksheet(worksheet, existingImeis) {
  const rawData = xlsx.utils.sheet_to_json(worksheet, { header: 1 });
  if (rawData.length === 0) {
    return null;
  }

  const range = xlsx.utils.decode_range(worksheet['!ref'] || 'A1:A1');
  const headers = [];
  let emptyIdx = 0;

  for (let c = range.s.c; c <= range.e.c; c++) {
    const cellAddress = xlsx.utils.encode_cell({ r: range.s.r, c });
    const cell = worksheet[cellAddress];
    const val = cell && cell.v !== undefined && cell.v !== null ? String(cell.v).trim() : '';
    if (val) {
      headers.push(val);
    } else {
      const emptyKey = emptyIdx === 0 ? '__EMPTY' : `__EMPTY_${emptyIdx}`;
      headers.push(emptyKey);
      emptyIdx++;
    }
  }

  const rowObjects = xlsx.utils.sheet_to_json(worksheet, { header: headers, range: range.s.r + 1, defval: '' });

  let detectedImeiCol = '';
  let detectedSimCol = '';
  let detectedPriceCol = '';
  const numRowsToCheck = Math.min(rawData.length, 15);
  const imeiCounts = {};
  const simCounts = {};

  for (let r = 1; r < numRowsToCheck; r++) {
    const row = rawData[r];
    if (Array.isArray(row)) {
      row.forEach((cell, colIdx) => {
        const val = String(cell || '').trim();
        if (/^\d{14,16}$/.test(val)) {
          imeiCounts[colIdx] = (imeiCounts[colIdx] || 0) + 1;
        }
        if (/^\d{10,22}$/.test(val) && !/^\d{15}$/.test(val)) {
          simCounts[colIdx] = (simCounts[colIdx] || 0) + 1;
        }
      });
    }
  }

  let bestImeiColIdx = -1;
  let maxImeiCount = 0;
  Object.keys(imeiCounts).forEach(colIdx => {
    if (imeiCounts[colIdx] > maxImeiCount) {
      maxImeiCount = imeiCounts[colIdx];
      bestImeiColIdx = parseInt(colIdx);
    }
  });

  if (bestImeiColIdx !== -1 && headers[bestImeiColIdx]) {
    detectedImeiCol = headers[bestImeiColIdx];
  } else {
    detectedImeiCol = headers.find(h => /imei|device.*id|serial|vltd/i.test(h)) || headers[0] || '';
  }

  let bestSimColIdx = -1;
  let maxSimCount = 0;
  Object.keys(simCounts).forEach(colIdx => {
    if (parseInt(colIdx) !== bestImeiColIdx && simCounts[colIdx] > maxSimCount) {
      maxSimCount = simCounts[colIdx];
      bestSimColIdx = parseInt(colIdx);
    }
  });

  if (bestSimColIdx !== -1 && headers[bestSimColIdx]) {
    detectedSimCol = headers[bestSimColIdx];
  } else {
    detectedSimCol = headers.find(h => /sim|iccid|mobile|contact/i.test(h) && !/imei/i.test(h)) || '';
  }

  detectedPriceCol = headers.find(h => /^cost$|price|rate|amount|purchase.*price/i.test(h)) || '';

  const autoMapping = {
    imei: detectedImeiCol,
    sim: detectedSimCol,
    price: detectedPriceCol
  };

  const rowsWithValidation = rowObjects.map((row, index) => {
    const imeiVal = String(row[autoMapping.imei] || '').trim();
    const simVal = autoMapping.sim ? String(row[autoMapping.sim] || '').trim() : '';
    const errors = [];
    const isExisting = Boolean(imeiVal && existingImeis.has(imeiVal));
    if (!imeiVal) errors.push('Missing IMEI');

    return {
      row_number: index + 2,
      raw: row,
      detected_imei: imeiVal,
      detected_sim: simVal,
      detected_price: autoMapping.price ? row[autoMapping.price] : null,
      is_existing: isExisting,
      valid: errors.length === 0,
      errors
    };
  });

  const totalRows = rowsWithValidation.length;
  const validRows = rowsWithValidation.filter(r => r.valid).length;
  const existingRows = rowsWithValidation.filter(r => r.valid && r.is_existing).length;
  const newRows = rowsWithValidation.filter(r => r.valid && !r.is_existing).length;

  return {
    headers,
    autoMapping,
    totalRows,
    validRows,
    newRows,
    existingRows,
    invalidRows: totalRows - validRows,
    previewRows: rowsWithValidation
  };
}

// POST /api/purchase-batches/preview - Upload & parse Excel/CSV file before confirming
router.post('/preview', upload.single('file'), (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ success: false, error: 'No file uploaded' });
    }

    const workbook = xlsx.read(req.file.buffer, { type: 'buffer' });
    const requestedSheet = req.body?.sheet_name;
    const sheetName = (requestedSheet && workbook.SheetNames.includes(requestedSheet))
      ? requestedSheet
      : workbook.SheetNames[0];
    const worksheet = workbook.Sheets[sheetName];

    const existingImeis = new Set(
      db.prepare('SELECT imei_number FROM devices').all().map(d => d.imei_number)
    );

    const parsed = parseWorksheet(worksheet, existingImeis);
    if (!parsed) {
      return res.status(400).json({ success: false, error: 'Uploaded sheet is empty' });
    }

    res.json({
      success: true,
      filename: req.file.originalname,
      sheetNames: workbook.SheetNames,
      activeSheet: sheetName,
      ...parsed
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// POST /api/purchase-batches/preview-workbook - Parse ALL sheets in a multi-tab Excel workbook
router.post('/preview-workbook', upload.single('file'), (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ success: false, error: 'No file uploaded' });
    }

    const workbook = xlsx.read(req.file.buffer, { type: 'buffer' });
    const existingImeis = new Set(
      db.prepare('SELECT imei_number FROM devices').all().map(d => d.imei_number)
    );
    const allTypes = db.prepare('SELECT id, name, category FROM device_types WHERE active = 1').all();

    const sheets = [];
    for (const sheetName of workbook.SheetNames) {
      const worksheet = workbook.Sheets[sheetName];
      const parsed = parseWorksheet(worksheet, existingImeis);
      if (!parsed || parsed.totalRows === 0) continue;

      const normSheet = sheetName.trim().toLowerCase();
      let matchedType = allTypes.find(t => t.name.trim().toLowerCase() === normSheet) || null;
      if (!matchedType) {
        // Fuzzy match for shorthand tab names (e.g. PIONEER -> PIONEERX 101 2G, HDVR CAMERA -> HD CAR DVR DASHCAM)
        matchedType = allTypes.find(t => {
          const tNorm = t.name.trim().toLowerCase();
          return tNorm.includes(normSheet) || normSheet.includes(tNorm) ||
            (normSheet.includes('hdvr') && tNorm.includes('hd') && tNorm.includes('dvr'));
        }) || null;
      }

      sheets.push({
        sheetName,
        matchedDeviceType: matchedType,
        willAutoCreateType: !matchedType,
        ...parsed
      });
    }

    if (sheets.length === 0) {
      return res.status(400).json({ success: false, error: 'No non-empty sheets found in workbook' });
    }

    res.json({
      success: true,
      filename: req.file.originalname,
      totalSheets: sheets.length,
      sheets
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// POST /api/purchase-batches/confirm - Execute bulk insertion & updates of purchase batch & devices
router.post('/confirm', (req, res) => {
  const {
    uploaded_by,
    vendor_name,
    device_type_id,
    new_device_type_name,
    purchase_date,
    source_file,
    notes,
    headers, // Array of column headers in exact uploaded Excel order
    update_existing = true, // Default to true (Upsert Mode)
    items // Array of { imei, sim, price, additional_attributes }
  } = req.body;

  const vendor = (vendor_name && vendor_name.trim()) ? vendor_name.trim() : 'FuelTracks Vendor';

  if ((!device_type_id && !new_device_type_name) || !items || !Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ success: false, error: 'Device type (ID or Name) and at least 1 device item are required' });
  }

  try {
    const transaction = db.transaction(() => {
      let targetDeviceTypeId = device_type_id;

      // Check or create device type if new_device_type_name is provided
      if (new_device_type_name && new_device_type_name.trim()) {
        const typeName = new_device_type_name.trim();
        const existingType = db.prepare('SELECT id FROM device_types WHERE LOWER(name) = LOWER(?)').get(typeName);
        if (existingType) {
          targetDeviceTypeId = existingType.id;
        } else {
          const insertTypeStmt = db.prepare('INSERT INTO device_types (name, category, custom_fields, template_columns) VALUES (?, ?, ?, ?)');
          const typeRes = insertTypeStmt.run(typeName, 'GPS Tracker', '[]', '[]');
          targetDeviceTypeId = typeRes.lastInsertRowid;
        }
      }

      // Fetch existing registered columns of the target device type
      const currentType = db.prepare('SELECT template_columns, custom_fields FROM device_types WHERE id = ?').get(targetDeviceTypeId);
      let existingCols = [];
      if (currentType) {
        try {
          const parsed = JSON.parse(currentType.template_columns || currentType.custom_fields || '[]');
          existingCols = Array.isArray(parsed) ? parsed : Object.keys(parsed);
        } catch {
          existingCols = [];
        }
      }

      // Preserve existing template columns and merge any new columns from upload
      let orderedHeaders = [];
      const seen = new Set();
      const isGhostCol = (k) => !k || typeof k !== 'string' || /^__empty|^empty(\s*|_)\d*/i.test(k.trim()) || k.trim() === 'original_row';

      // Seed with existing device type template columns to keep all master operational fields intact
      if (existingCols.length > 0) {
        existingCols.forEach(h => {
          const trimmed = String(h || '').trim();
          if (trimmed && !isGhostCol(trimmed) && !seen.has(trimmed)) {
            seen.add(trimmed);
            orderedHeaders.push(trimmed);
          }
        });
      }

      // Append any new uploaded Excel columns in their exact sequence
      if (Array.isArray(headers) && headers.length > 0) {
        headers.forEach(h => {
          const trimmed = String(h || '').trim();
          if (trimmed && !isGhostCol(trimmed) && !seen.has(trimmed)) {
            seen.add(trimmed);
            orderedHeaders.push(trimmed);
          }
        });
      } else {
        for (const item of items) {
          if (item.additional_attributes) {
            Object.keys(item.additional_attributes).forEach(k => {
              if (k && !isGhostCol(k) && !seen.has(k)) {
                seen.add(k);
                orderedHeaders.push(k);
              }
            });
          }
        }
      }

      // Update device_types custom_fields and template_columns with merged complete column list
      db.prepare('UPDATE device_types SET custom_fields = ?, template_columns = ? WHERE id = ?').run(
        JSON.stringify(orderedHeaders),
        JSON.stringify(orderedHeaders),
        targetDeviceTypeId
      );

      // 1. Create Purchase Batch
      const batchResult = db.prepare(`
        INSERT INTO purchase_batches (upload_date, uploaded_by, vendor_name, device_type_id, total_devices_count, source_file, notes)
        VALUES (datetime('now'), ?, ?, ?, ?, ?, ?)
      `).run(uploaded_by || 'Warehouse Admin', vendor, targetDeviceTypeId, items.length, source_file || 'manual_upload.xlsx', notes || '');

      const batchId = batchResult.lastInsertRowid;

      // 2. Insert or Update Devices & Log History
      const getExistingDeviceStmt = db.prepare('SELECT id, imei_number, additional_attributes, current_holder_name FROM devices WHERE imei_number = ?');

      const insertDeviceStmt = db.prepare(`
        INSERT INTO devices (
          imei_number, sim_number, device_type_id, purchase_batch_id, purchase_date,
          purchase_price, vendor_name, current_status, current_holder_type, current_holder_name,
          vehicle_number, customer_name, customer_contact, certificate_date, stock_place_date,
          additional_attributes
        ) VALUES (
          ?, ?, ?, ?, ?,
          ?, ?, 'IN_WAREHOUSE', 'WAREHOUSE', 'Central Warehouse',
          ?, ?, ?, ?, ?,
          ?
        )
      `);

      const updateDeviceStmt = db.prepare(`
        UPDATE devices
        SET sim_number = COALESCE(?, sim_number),
            purchase_price = COALESCE(?, purchase_price),
            vehicle_number = COALESCE(?, vehicle_number),
            customer_name = COALESCE(?, customer_name),
            customer_contact = COALESCE(?, customer_contact),
            certificate_date = COALESCE(?, certificate_date),
            stock_place_date = COALESCE(?, stock_place_date),
            additional_attributes = ?,
            updated_at = datetime('now')
        WHERE id = ?
      `);

      const insertHistoryStmt = db.prepare(`
        INSERT INTO device_history (device_id, imei_number, event_type, event_date, from_holder, to_holder, performed_by, remarks)
        VALUES (?, ?, ?, datetime('now'), NULL, ?, ?, ?)
      `);

      const createdDevices = [];
      const updatedDevices = [];
      const skippedItems = [];

      for (const item of items) {
        const imei = String(item.imei || '').trim();
        if (!imei) continue;

        try {
          const extraAttrs = { ...(item.additional_attributes || {}) };
          // Purge any ghost keys
          Object.keys(extraAttrs).forEach(k => {
            if (isGhostCol(k)) {
              delete extraAttrs[k];
            }
          });

          // Auto-normalize any Excel serial date numbers to readable DD-MM-YYYY format
          Object.keys(extraAttrs).forEach(k => {
            if (/date|month|validity/i.test(k) && extraAttrs[k] !== undefined && extraAttrs[k] !== null) {
              const val = extraAttrs[k];
              const num = Number(val);
              if (!isNaN(num) && num > 30000 && num < 65000) {
                try {
                  const d = new Date(Math.round((num - 25569) * 86400 * 1000));
                  let day = d.getUTCDate();
                  let month = d.getUTCMonth() + 1;
                  const year = d.getUTCFullYear();
                  extraAttrs[k] = `${String(day).padStart(2, '0')}-${String(month).padStart(2, '0')}-${year}`;
                } catch {}
              }
            }
          });

          // Extract normalized operational attributes for high-speed indexing
          const vehKey = Object.keys(extraAttrs).find(k => /vehicle|veh_no|reg_no/i.test(k));
          const vehNo = vehKey && extraAttrs[vehKey] ? String(extraAttrs[vehKey]).trim() : null;

          const custKey = Object.keys(extraAttrs).find(k => /customer.*name|name|certificate.*to/i.test(k));
          const custName = custKey && extraAttrs[custKey] ? String(extraAttrs[custKey]).trim() : null;

          const phoneKey = Object.keys(extraAttrs).find(k => /phone|contact|mobile/i.test(k));
          const phone = phoneKey && extraAttrs[phoneKey] ? String(extraAttrs[phoneKey]).trim() : null;

          const certKey = Object.keys(extraAttrs).find(k => /certificate.*date|issued.*date/i.test(k));
          const certDate = certKey && extraAttrs[certKey] ? String(extraAttrs[certKey]).trim() : null;

          const placeDateKey = Object.keys(extraAttrs).find(k => /stock.*place.*date|dispatch.*date|^stock.*date$/i.test(k.trim()));
          const placeDate = placeDateKey && extraAttrs[placeDateKey] ? String(extraAttrs[placeDateKey]).trim() : null;

          const existingDev = getExistingDeviceStmt.get(imei);

          if (existingDev) {
            if (update_existing) {
              // Merge existing attributes with newly uploaded spreadsheet attributes
              let oldAttrs = {};
              try { oldAttrs = JSON.parse(existingDev.additional_attributes || '{}'); } catch {}
              Object.keys(oldAttrs).forEach(k => {
                if (isGhostCol(k)) delete oldAttrs[k];
              });
              const mergedAttrs = { ...oldAttrs, ...extraAttrs };

              updateDeviceStmt.run(
                item.sim || null,
                item.price ? parseFloat(item.price) : null,
                vehNo,
                custName,
                phone,
                certDate,
                placeDate,
                JSON.stringify(mergedAttrs),
                existingDev.id
              );

              insertHistoryStmt.run(
                existingDev.id,
                imei,
                'STATUS_CHANGED',
                existingDev.current_holder_name || 'Central Warehouse',
                uploaded_by || 'Warehouse Admin',
                `Updated attributes via Excel Upload (Batch #${batchId})`
              );

              updatedDevices.push({ id: existingDev.id, imei });
            } else {
              skippedItems.push({ imei, reason: 'Already exists in database' });
            }
          } else {
            // New Device Insert
            const result = insertDeviceStmt.run(
              imei,
              item.sim || null,
              targetDeviceTypeId,
              batchId,
              purchase_date || new Date().toISOString().split('T')[0],
              item.price ? parseFloat(item.price) : null,
              vendor,
              vehNo,
              custName,
              phone,
              certDate,
              placeDate,
              JSON.stringify(extraAttrs)
            );

            const devId = result.lastInsertRowid;
            insertHistoryStmt.run(
              devId,
              imei,
              'PURCHASED',
              'Central Warehouse',
              uploaded_by || 'Warehouse Admin',
              `Purchased from ${vendor} (Batch #${batchId})`
            );

            createdDevices.push({ id: devId, imei });
          }
        } catch (err) {
          skippedItems.push({ imei, reason: err.message });
        }
      }

      return {
        batchId,
        deviceTypeId: targetDeviceTypeId,
        totalCount: createdDevices.length + updatedDevices.length,
        createdCount: createdDevices.length,
        updatedCount: updatedDevices.length,
        skippedCount: skippedItems.length,
        skippedItems
      };
    });

    const result = transaction();

    // Auto-sync fitments to installations table
    try {
      const { syncFitmentsToInstallations } = require('../db/syncFitments');
      syncFitmentsToInstallations();
    } catch (e) {}

    // Auto-sync instantly to Supabase Cloud Storage & Google Sheets (No manual click needed)
    try {
      const cloudSync = require('../db/cloudSync');
      cloudSync.triggerDebouncedSync(1000);
      const googleSheetsSync = require('../services/googleSheetsSync');
      const importedImeis = items.map(i => i.imei).filter(Boolean);
      googleSheetsSync.syncBulkDevices(importedImeis);
    } catch (e) {}

    res.json({
      success: true,
      data: result
    });

  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// POST /api/purchase-batches/confirm-workbook - Import multiple sheets in 1 click (mapping each tab to its Device Type)
router.post('/confirm-workbook', (req, res) => {
  const {
    uploaded_by,
    vendor_name,
    purchase_date,
    source_file,
    notes,
    update_existing = true,
    sheets // Array of { sheetName, device_type_id, new_device_type_name, headers, items }
  } = req.body;

  if (!Array.isArray(sheets) || sheets.length === 0) {
    return res.status(400).json({ success: false, error: 'At least one sheet with items is required' });
  }

  const vendor = (vendor_name && vendor_name.trim()) ? vendor_name.trim() : 'FuelTracks Vendor';
  const { maskAadhaar } = require('../utils/pii');

  try {
    const allImportedImeis = [];

    const tx = db.transaction(() => {
      const perSheet = [];
      let totalCreated = 0;
      let totalUpdated = 0;
      let totalSkipped = 0;

      for (const sheet of sheets) {
        const items = Array.isArray(sheet.items) ? sheet.items : [];
        if (items.length === 0) continue;

        let targetDeviceTypeId = sheet.device_type_id;
        const typeName = (sheet.new_device_type_name || sheet.sheetName || '').trim();
        if (!targetDeviceTypeId && typeName) {
          const existingType = db.prepare('SELECT id FROM device_types WHERE LOWER(name) = LOWER(?)').get(typeName);
          if (existingType) {
            targetDeviceTypeId = existingType.id;
          } else {
            const typeRes = db.prepare('INSERT INTO device_types (name, category, custom_fields, template_columns) VALUES (?, ?, ?, ?)')
              .run(typeName, 'GPS Tracker', '[]', '[]');
            targetDeviceTypeId = typeRes.lastInsertRowid;
          }
        }

        if (!targetDeviceTypeId) continue;

        const sheetHeaders = Array.isArray(sheet.headers) ? sheet.headers : [];
        if (sheetHeaders.length > 0) {
          const currentType = db.prepare('SELECT template_columns, custom_fields FROM device_types WHERE id = ?').get(targetDeviceTypeId);
          let existingCols = [];
          try {
            const parsed = JSON.parse(currentType?.template_columns || currentType?.custom_fields || '[]');
            existingCols = Array.isArray(parsed) ? parsed : Object.keys(parsed);
          } catch {}
          const mergedCols = Array.from(new Set([...existingCols, ...sheetHeaders]));
          db.prepare('UPDATE device_types SET template_columns = ? WHERE id = ?').run(JSON.stringify(mergedCols), targetDeviceTypeId);
        }

        const batchRes = db.prepare(`
          INSERT INTO purchase_batches (uploaded_by, vendor_name, device_type_id, total_devices_count, source_file, notes)
          VALUES (?, ?, ?, ?, ?, ?)
        `).run(
          uploaded_by || 'Warehouse Admin',
          vendor,
          targetDeviceTypeId,
          items.length,
          `${source_file || 'workbook.xlsx'} [${sheet.sheetName}]`,
          notes || `Multi-sheet import (${sheet.sheetName})`
        );
        const batchId = batchRes.lastInsertRowid;

        const checkStmt = db.prepare('SELECT * FROM devices WHERE imei_number = ?');
        const insertDevStmt = db.prepare(`
          INSERT INTO devices (
            imei_number, sim_number, device_type_id, purchase_batch_id, purchase_date, purchase_price, vendor_name,
            current_status, current_holder_type, current_holder_name,
            vehicle_number, customer_name, customer_contact, certificate_date, stock_place_date,
            additional_attributes
          )
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);
        const updateDevStmt = db.prepare(`
          UPDATE devices SET
            sim_number = COALESCE(NULLIF(?, ''), sim_number),
            purchase_price = COALESCE(?, purchase_price),
            current_status = ?,
            current_holder_type = ?,
            current_holder_name = ?,
            vehicle_number = COALESCE(NULLIF(?, ''), vehicle_number),
            customer_name = COALESCE(NULLIF(?, ''), customer_name),
            customer_contact = COALESCE(NULLIF(?, ''), customer_contact),
            certificate_date = COALESCE(NULLIF(?, ''), certificate_date),
            stock_place_date = COALESCE(NULLIF(?, ''), stock_place_date),
            additional_attributes = ?,
            updated_at = CURRENT_TIMESTAMP
          WHERE id = ?
        `);
        const insertHistoryStmt = db.prepare(`
          INSERT INTO device_history (device_id, imei_number, event_type, to_holder, performed_by, remarks)
          VALUES (?, ?, ?, ?, ?, ?)
        `);

        let createdCount = 0;
        let updatedCount = 0;
        let skippedCount = 0;

        for (const item of items) {
          const imei = String(item.imei || '').trim();
          if (!imei) { skippedCount++; continue; }

          const extraAttrs = { ...(item.additional_attributes || {}) };
          for (const k of Object.keys(extraAttrs)) {
            if (/aadha?r/i.test(k) && extraAttrs[k]) {
              const { masked } = maskAadhaar(extraAttrs[k]);
              if (masked) extraAttrs[k] = masked;
            }
          }

          const vehNo = String(extraAttrs['VEHICLE NUMBER'] || extraAttrs['vehicle_number'] || '').trim();
          const custName = String(extraAttrs['CUSTOMER NAME'] || extraAttrs['customer_name'] || '').trim();
          const phone = String(extraAttrs['CUSTOMER PHONE NUMBER'] || extraAttrs['MOBILE NUMBER'] || extraAttrs['phone_number'] || '').trim();
          const certDate = String(extraAttrs['CERTIFICATE ISSUED DATE'] || '').trim();
          const placeDate = String(extraAttrs['STOCK PLACE DATE'] || '').trim();
          const stockPlace = String(extraAttrs['STOCK PLACE'] || '').trim();

          let nextStatus = 'IN_WAREHOUSE';
          let nextHolderType = 'WAREHOUSE';
          let nextHolderName = stockPlace || 'Central Warehouse';
          if (vehNo && !/^(office|stock|warehouse)$/i.test(vehNo)) {
            nextStatus = 'INSTALLED';
            nextHolderType = 'CUSTOMER';
            nextHolderName = custName ? `${custName} (${vehNo})` : vehNo;
          } else if (stockPlace && !/^(office|warehouse|central warehouse)$/i.test(stockPlace)) {
            nextStatus = 'WITH_DEALER';
            nextHolderType = 'DEALER';
            nextHolderName = stockPlace;
          }

          const existing = checkStmt.get(imei);
          if (existing) {
            if (!update_existing) {
              skippedCount++;
              continue;
            }
            let prevAttrs = {};
            try { prevAttrs = JSON.parse(existing.additional_attributes || '{}'); } catch {}
            const mergedAttrs = { ...prevAttrs, ...extraAttrs };
            updateDevStmt.run(
              item.sim || '',
              item.price ? parseFloat(item.price) : null,
              nextStatus,
              nextHolderType,
              nextHolderName,
              vehNo, custName, phone, certDate, placeDate,
              JSON.stringify(mergedAttrs),
              existing.id
            );
            updatedCount++;
            allImportedImeis.push(imei);
          } else {
            const info = insertDevStmt.run(
              imei,
              item.sim || null,
              targetDeviceTypeId,
              batchId,
              purchase_date || new Date().toISOString().split('T')[0],
              item.price ? parseFloat(item.price) : null,
              vendor,
              nextStatus,
              nextHolderType,
              nextHolderName,
              vehNo || null, custName || null, phone || null, certDate || null, placeDate || null,
              JSON.stringify(extraAttrs)
            );
            insertHistoryStmt.run(info.lastInsertRowid, imei, 'PURCHASED', nextHolderName, uploaded_by || 'Warehouse Admin', `Multi-sheet import (${sheet.sheetName}, Batch #${batchId})`);
            createdCount++;
            allImportedImeis.push(imei);
          }
        }

        totalCreated += createdCount;
        totalUpdated += updatedCount;
        totalSkipped += skippedCount;
        perSheet.push({
          sheetName: sheet.sheetName,
          batchId,
          deviceTypeId: targetDeviceTypeId,
          createdCount,
          updatedCount,
          skippedCount
        });
      }

      return {
        totalSheetsImported: perSheet.length,
        totalCount: totalCreated + totalUpdated,
        createdCount: totalCreated,
        updatedCount: totalUpdated,
        skippedCount: totalSkipped,
        perSheet
      };
    });

    const result = tx();

    try {
      const { syncFitmentsToInstallations } = require('../db/syncFitments');
      syncFitmentsToInstallations();
    } catch (e) {}

    try {
      const cloudSync = require('../db/cloudSync');
      cloudSync.triggerDebouncedSync(1000);
      const googleSheetsSync = require('../services/googleSheetsSync');
      googleSheetsSync.syncBulkDevices(allImportedImeis);
    } catch (e) {}

    res.json({ success: true, data: result });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// GET /api/purchase-batches - List past upload batches
router.get('/', (req, res) => {
  try {
    const batches = db.prepare(`
      SELECT pb.*, dt.name as device_type_name, dt.category as device_type_category,
             (SELECT COUNT(*) FROM devices d WHERE d.purchase_batch_id = pb.id) as live_devices_count
      FROM purchase_batches pb
      JOIN device_types dt ON pb.device_type_id = dt.id
      WHERE (SELECT COUNT(*) FROM devices d WHERE d.purchase_batch_id = pb.id) > 0
      ORDER BY pb.upload_date DESC
    `).all();

    res.json({ success: true, data: batches });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// DELETE /api/purchase-batches/:id - Delete an entire purchase batch/upload list and all its devices
router.delete('/:id', (req, res) => {
  const { id } = req.params;
  try {
    const batch = db.prepare('SELECT * FROM purchase_batches WHERE id = ?').get(id);
    if (!batch) {
      return res.status(404).json({ success: false, error: 'Upload list / purchase batch not found' });
    }

    const transaction = db.transaction(() => {
      const devs = db.prepare('SELECT id, imei_number, current_status FROM devices WHERE purchase_batch_id = ?').all(id);
      let uninstalledDeletedCount = 0;
      let decoupledCount = 0;

      for (const dev of devs) {
        const hasInstallation = db.prepare('SELECT id FROM installations WHERE device_id = ? OR imei_number = ? LIMIT 1').get(dev.id, dev.imei_number);
        
        if (dev.current_status === 'INSTALLED' || hasInstallation) {
          // Keep customer installation & history 100% safe, only decouple batch reference
          db.prepare('UPDATE devices SET purchase_batch_id = NULL WHERE id = ?').run(dev.id);
          decoupledCount++;
        } else {
          // Only remove uninstalled devices that have no customer records
          db.prepare('DELETE FROM device_history WHERE device_id = ? OR imei_number = ?').run(dev.id, dev.imei_number);
          db.prepare('DELETE FROM dispatch_items WHERE device_id = ? OR imei_number = ?').run(dev.id, dev.imei_number);
          db.prepare('DELETE FROM reminders WHERE device_id = ? OR imei_number = ?').run(dev.id, dev.imei_number);
          db.prepare('DELETE FROM devices WHERE id = ?').run(dev.id);
          uninstalledDeletedCount++;
        }
      }

      db.prepare('DELETE FROM purchase_batches WHERE id = ?').run(id);
      return { uninstalledDeletedCount, decoupledCount, total: devs.length };
    });

    const result = transaction();
    res.json({
      success: true,
      count: result.uninstalledDeletedCount,
      decoupled_count: result.decoupledCount,
      message: `Successfully deleted upload batch '${batch.source_file || batch.notes || id}'. Removed ${result.uninstalledDeletedCount} uninstalled stock item(s) and preserved ${result.decoupledCount} installed customer record(s).`
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

module.exports = router;
