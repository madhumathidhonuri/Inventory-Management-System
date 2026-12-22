const express = require('express');
const router = express.Router();
const fueltracksBridge = require('../services/fueltracksBridge');
const whatsappCloud = require('../services/whatsappCloudService');
const googleSheetsSync = require('../services/googleSheetsSync');

// GET /api/integrations/status - Unified integration readiness status
router.get('/status', (req, res) => {
  res.json({
    success: true,
    integrations: {
      fueltracksLive: fueltracksBridge.isConfigured(),
      whatsappCloud: whatsappCloud.isConfigured(),
      googleSheets: googleSheetsSync.isConfigured()
    }
  });
});

// GET /api/integrations/telemetry/:imei - Check live GPS/fuel packet status in fueltracks1
router.get('/telemetry/:imei', async (req, res) => {
  try {
    const result = await fueltracksBridge.checkLiveTelemetry(req.params.imei);
    res.json({ success: true, data: result });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// POST /api/integrations/provision - Push installation/device to fueltracks1 Live Platform
router.post('/provision', async (req, res) => {
  try {
    const { imei_number, vehicle_number, customer_name, customer_phone, category } = req.body || {};
    if (!imei_number) {
      return res.status(400).json({ success: false, error: 'imei_number is required' });
    }
    const result = await fueltracksBridge.provisionInstallation({
      imei_number,
      vehicle_number: vehicle_number || null,
      customer_name: customer_name || null,
      customer_phone: customer_phone || null,
      category: category || 'GENERAL',
      requested_by: req.user?.name || 'IMS'
    });
    res.json(result);
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// POST /api/integrations/whatsapp/send - Server-side WhatsApp Cloud API dispatch
router.post('/whatsapp/send', async (req, res) => {
  try {
    const { to, message, templateName, language, bodyParams } = req.body || {};
    if (!to || (!message && !templateName)) {
      return res.status(400).json({ success: false, error: 'Recipient phone (to) and message or templateName are required' });
    }
    const result = await whatsappCloud.sendMessage({ to, message, templateName, language, bodyParams });
    res.json({ success: result.ok, ...result });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

module.exports = router;
