const syncOutbox = require('./syncOutbox');

function getBridgeConfig() {
  const apiUrl = (process.env.FUELTRACKS_API_URL || '').replace(/\/+$/, '');
  const apiKey = (process.env.FUELTRACKS_API_KEY || '').trim();
  const provisionUrl = (process.env.FUELTRACKS_PROVISION_WEBHOOK_URL || '').replace(/\/+$/, '');
  return { apiUrl, apiKey, provisionUrl };
}

function isConfigured() {
  const { apiUrl, apiKey } = getBridgeConfig();
  return Boolean(apiUrl && apiKey);
}

/**
 * Query fueltracks1 Public API (/api/v1/location/live) to verify whether an IMEI
 * has live GPS/fuel telemetry packets on the TCP server.
 */
async function checkLiveTelemetry(imei) {
  const cleanImei = String(imei || '').trim();
  if (!cleanImei) {
    return { configured: isConfigured(), online: false, status: 'INVALID_IMEI' };
  }

  const { apiUrl, apiKey } = getBridgeConfig();
  if (!apiUrl || !apiKey) {
    return {
      configured: false,
      online: false,
      status: 'UNCONFIGURED',
      imei: cleanImei,
      message: 'Set FUELTRACKS_API_URL and FUELTRACKS_API_KEY to enable live telemetry checks.'
    };
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5000);

  try {
    const res = await fetch(`${apiUrl}/api/v1/location/live`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-API-Key': apiKey
      },
      body: JSON.stringify({ imei: cleanImei }),
      signal: controller.signal
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      return {
        configured: true,
        online: false,
        status: 'API_ERROR',
        imei: cleanImei,
        error: `HTTP ${res.status}: ${errText.slice(0, 150)}`
      };
    }

    const payload = await res.json().catch(() => ({}));
    const vehicles = Array.isArray(payload.vehicles)
      ? payload.vehicles
      : (payload.data ? (Array.isArray(payload.data) ? payload.data : [payload.data]) : []);

    const match = vehicles.find((v) => String(v.imei || v.device_imei || '').trim() === cleanImei) || vehicles[0] || null;
    if (!match) {
      return {
        configured: true,
        online: false,
        status: 'NO_PACKET_YET',
        imei: cleanImei
      };
    }

    const lastSeen = match.timestamp || match.lastUpdated || match.gps_time || match.updated_at || null;
    return {
      configured: true,
      online: true,
      status: 'ONLINE',
      imei: cleanImei,
      vehicleNumber: match.vehicleRegistrationNumber || match.vehicle_number || null,
      lastSeen,
      lat: match.lat ?? match.latitude ?? null,
      lng: match.lng ?? match.longitude ?? null,
      speed: match.speed ?? null,
      ignition: match.ignition ?? null
    };
  } catch (err) {
    return {
      configured: true,
      online: false,
      status: 'UNREACHABLE',
      imei: cleanImei,
      error: err.message
    };
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Provision an installed device/vehicle to fueltracks1, falling back to sync_outbox if offline.
 */
async function provisionInstallation(installationData) {
  const { apiUrl, apiKey, provisionUrl } = getBridgeConfig();
  const targetEndpoint = provisionUrl || (apiUrl ? `${apiUrl}/api/v1/webhooks` : '');

  if (!targetEndpoint || !apiKey) {
    const queued = syncOutbox.enqueueSync('FUELTRACKS_LIVE', 'PROVISION_INSTALLATION', installationData);
    return {
      success: true,
      queued: true,
      configured: false,
      outboxId: queued.id,
      message: 'FuelTracks Live API not configured; queued in sync_outbox for later delivery.'
    };
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);
  try {
    const res = await fetch(targetEndpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-API-Key': apiKey
      },
      body: JSON.stringify(installationData),
      signal: controller.signal
    });

    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }

    const data = await res.json().catch(() => ({ success: true }));
    return { success: true, queued: false, configured: true, data };
  } catch (err) {
    const queued = syncOutbox.enqueueSync('FUELTRACKS_LIVE', 'PROVISION_INSTALLATION', installationData);
    return {
      success: true,
      queued: true,
      configured: true,
      outboxId: queued.id,
      warning: `Live provisioning failed (${err.message}); queued in sync_outbox for automatic retry.`
    };
  } finally {
    clearTimeout(timeout);
  }
}

module.exports = {
  isConfigured,
  checkLiveTelemetry,
  provisionInstallation
};
