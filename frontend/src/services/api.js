const API_BASE = '/api';

export function getAuthToken() {
  try {
    return localStorage.getItem('fueltracks_token') || '';
  } catch {
    return '';
  }
}

export function withAuthToken(url) {
  const token = getAuthToken();
  if (!token) return url;
  const sep = url.includes('?') ? '&' : '?';
  return `${url}${sep}token=${encodeURIComponent(token)}`;
}

// Authenticated fetch wrapper used by all API calls in this module
const nativeFetch = typeof window !== 'undefined' ? window.fetch.bind(window) : globalThis.fetch;
async function authFetch(url, options = {}) {
  const token = getAuthToken();
  const headers = new Headers(options.headers || {});
  if (token && !headers.has('Authorization')) {
    headers.set('Authorization', `Bearer ${token}`);
  }
  const res = await nativeFetch(url, { ...options, headers });
  if (res.status === 401 && typeof window !== 'undefined' && !String(url).includes('/users/login')) {
    try {
      localStorage.removeItem('fueltracks_token');
      localStorage.removeItem('fueltracks_auth');
      localStorage.removeItem('fueltracks_user');
      window.dispatchEvent(new Event('fueltracks:unauthorized'));
    } catch {}
  }
  return res;
}
// Ensure all direct fetch() calls in api.js automatically attach the JWT token
const fetch = authFetch;

// 🚀 In-Memory Request Cache to save Render free tier bandwidth & CPU
const apiCache = new Map();
const DEFAULT_CACHE_TTL = 60 * 1000; // 60 seconds

export function clearApiCache(prefix = '') {
  if (!prefix) {
    apiCache.clear();
  } else {
    for (const key of apiCache.keys()) {
      if (key.includes(prefix)) {
        apiCache.delete(key);
      }
    }
  }
}

function getInvalidationPrefixes(url) {
  const path = String(url || '').toLowerCase();
  if (path.includes('/installations')) {
    return ['/installations', '/devices', '/customers', '/dashboard', '/reports', '/staff-performance'];
  }
  if (path.includes('/devices') || path.includes('/purchase-batches') || path.includes('/dispatches')) {
    return ['/devices', '/purchase-batches', '/dispatches', '/dashboard', '/reports'];
  }
  if (path.includes('/expenses') || path.includes('/device-pricing')) {
    return ['/expenses', '/device-pricing', '/reports', '/dashboard'];
  }
  if (path.includes('/customers')) {
    return ['/customers', '/installations', '/dashboard'];
  }
  if (path.includes('/users')) {
    return ['/users', '/dashboard', '/staff-performance'];
  }
  if (path.includes('/device-types')) {
    return ['/device-types', '/devices', '/device-pricing', '/dashboard'];
  }
  return null; // Fallback to full clear for unknown/reset mutations
}

export async function cachedFetch(url, options = {}, ttlMs = DEFAULT_CACHE_TTL) {
  const method = (options.method || 'GET').toUpperCase();
  if (method !== 'GET') {
    const prefixes = Array.isArray(options.invalidatePrefixes)
      ? options.invalidatePrefixes
      : getInvalidationPrefixes(url);
    if (prefixes) {
      prefixes.forEach((p) => clearApiCache(p));
    } else {
      clearApiCache();
    }
    return authFetch(url, options);
  }

  if (options.noCache) {
    apiCache.delete(url);
    return authFetch(url, options);
  }

  const cached = apiCache.get(url);
  const now = Date.now();
  if (cached && now - cached.timestamp < ttlMs) {
    return {
      ok: true,
      status: 200,
      json: async () => JSON.parse(JSON.stringify(cached.data)),
      clone: () => ({ json: async () => JSON.parse(JSON.stringify(cached.data)) })
    };
  }

  const res = await authFetch(url, options);
  if (res.ok) {
    try {
      const cloned = res.clone();
      cloned.json().then(data => {
        apiCache.set(url, { timestamp: Date.now(), data });
      }).catch(() => {});
    } catch {
      // Ignore cache write errors (e.g. non-JSON response)
    }
  }
  return res;
}

export async function fetchStats(params = {}) {
  const query = new URLSearchParams(params).toString();
  const res = await cachedFetch(`${API_BASE}/dashboard/stats?${query}`, {}, 30000);
  if (!res.ok) throw new Error('Failed to fetch dashboard stats');
  return res.json();
}

export async function fetchDealerSummary(dealerName) {
  const res = await authFetch(`${API_BASE}/dashboard/dealer-summary?dealer_name=${encodeURIComponent(dealerName)}`);
  if (!res.ok) throw new Error(`Failed to fetch dealer summary for '${dealerName}'`);
  return res.json();
}

export async function updateDealerTarget(payload) {
  const res = await cachedFetch(`${API_BASE}/users/target`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  const data = await res.json();
  if (!res.ok || !data.success) throw new Error(data.error || 'Failed to update dealer target');
  return data;
}

export async function fetchDevices(params = {}) {
  const query = new URLSearchParams(params).toString();
  const res = await fetch(`${API_BASE}/devices?${query}`);
  if (!res.ok) throw new Error('Failed to fetch devices');
  return res.json();
}

export async function fetchDeviceByImei(imei) {
  const res = await fetch(`${API_BASE}/devices/${encodeURIComponent(imei)}`);
  if (!res.ok) throw new Error(`Device '${imei}' not found`);
  return res.json();
}

export async function updateDeviceStatus(id, payload) {
  const res = await cachedFetch(`${API_BASE}/devices/${id}/status`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  if (!res.ok) throw new Error('Failed to update device status');
  return res.json();
}

export async function updateDevice(id, payload) {
  const res = await fetch(`${API_BASE}/devices/${id}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  const data = await res.json();
  if (!res.ok || !data.success) throw new Error(data.error || 'Failed to update device');
  return data;
}

export async function updateQuickPayment(idOrPayload, payload = {}) {
  const targetId = typeof idOrPayload === 'object' ? (idOrPayload.id || idOrPayload.device_id) : idOrPayload;
  const body = typeof idOrPayload === 'object' ? idOrPayload : payload;

  const res = await fetch(`${API_BASE}/devices/${targetId}/quick-payment`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  const data = await res.json();
  if (!res.ok || !data.success) throw new Error(data.error || 'Failed to update payment');
  return data;
}

export async function deleteDevice(id) {
  const res = await fetch(`${API_BASE}/devices/${id}`, {
    method: 'DELETE'
  });
  const data = await res.json();
  if (!res.ok || !data.success) throw new Error(data.error || 'Failed to delete device record');
  return data;
}

export async function bulkDeleteDevices(payload) {
  const res = await fetch(`${API_BASE}/devices/bulk-delete`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  const data = await res.json();
  if (!res.ok || !data.success) throw new Error(data.error || 'Failed to delete devices');
  return data;
}

export async function fetchDeviceTypes() {
  const res = await fetch(`${API_BASE}/device-types`);
  if (!res.ok) throw new Error('Failed to fetch device types');
  return res.json();
}

export async function createDeviceType(payload) {
  const res = await fetch(`${API_BASE}/device-types`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  if (!res.ok) throw new Error('Failed to create device type');
  return res.json();
}

export async function updateDeviceType(id, payload) {
  const res = await fetch(`${API_BASE}/device-types/${id}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  const data = await res.json();
  if (!res.ok || !data.success) throw new Error(data.error || 'Failed to update device type');
  return data;
}

export async function deleteDeviceType(id, deleteDevices = true) {
  const res = await fetch(`${API_BASE}/device-types/${id}?delete_devices=${deleteDevices}`, {
    method: 'DELETE'
  });
  const data = await res.json();
  if (!res.ok || !data.success) throw new Error(data.error || 'Failed to delete device type');
  return data;
}

export async function addDeviceColumn(deviceTypeId, columnName) {
  const res = await fetch(`${API_BASE}/device-types/columns/add`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ device_type_id: deviceTypeId, column_name: columnName })
  });
  const data = await res.json();
  if (!res.ok || !data.success) throw new Error(data.error || 'Failed to add column');
  return data;
}

export async function renameDeviceColumn(deviceTypeId, oldName, newName) {
  const res = await fetch(`${API_BASE}/device-types/columns/rename`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ device_type_id: deviceTypeId, old_name: oldName, new_name: newName })
  });
  const data = await res.json();
  if (!res.ok || !data.success) throw new Error(data.error || 'Failed to rename column');
  return data;
}

export async function deleteDeviceColumn(deviceTypeId, columnName) {
  const res = await fetch(`${API_BASE}/device-types/columns/delete`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ device_type_id: deviceTypeId, column_name: columnName })
  });
  const data = await res.json();
  if (!res.ok || !data.success) throw new Error(data.error || 'Failed to delete column');
  return data;
}

export async function previewPurchaseUpload(formData) {
  const res = await fetch(`${API_BASE}/purchase-batches/preview`, {
    method: 'POST',
    body: formData
  });
  if (!res.ok) throw new Error('Failed to preview upload file');
  return res.json();
}

export async function confirmPurchaseUpload(payload) {
  const res = await fetch(`${API_BASE}/purchase-batches/confirm`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  if (!res.ok) throw new Error('Failed to confirm purchase upload');
  return res.json();
}

export async function fetchPurchaseBatches() {
  const res = await fetch(`${API_BASE}/purchase-batches`);
  if (!res.ok) throw new Error('Failed to fetch purchase batches');
  return res.json();
}

export async function deletePurchaseBatch(id) {
  try {
    const res = await fetch(`${API_BASE}/purchase-batches/${id}`, {
      method: 'DELETE'
    });
    if (res.ok) {
      const data = await res.json();
      if (data.success) return data;
    }
  } catch (e) {
    console.warn('DELETE /purchase-batches/:id failed, attempting fallback...', e);
  }

  // Resilient fallback to bulk-delete
  const fallbackRes = await fetch(`${API_BASE}/devices/bulk-delete`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ purchase_batch_id: parseInt(id) })
  });
  const fallbackData = await fallbackRes.json();
  if (!fallbackRes.ok || !fallbackData.success) {
    throw new Error(fallbackData.error || 'Failed to delete upload list');
  }
  return fallbackData;
}

export async function fetchDispatches(params = {}) {
  const query = new URLSearchParams(params).toString();
  const res = await fetch(`${API_BASE}/dispatches?${query}`);
  if (!res.ok) throw new Error('Failed to fetch dispatches');
  return res.json();
}

export async function fetchDispatchById(id) {
  const res = await fetch(`${API_BASE}/dispatches/${id}`);
  if (!res.ok) throw new Error('Failed to fetch dispatch details');
  return res.json();
}

export async function createDispatch(payload) {
  const res = await fetch(`${API_BASE}/dispatches`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  const data = await res.json();
  if (!res.ok || !data.success) throw new Error(data.error || 'Failed to create dispatch');
  return data;
}

export async function returnDispatchStock(payload) {
  const res = await fetch(`${API_BASE}/dispatches/return`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  if (!res.ok) throw new Error('Failed to return stock');
  return res.json();
}

export async function fetchDealerStockSummary(params = {}) {
  const query = new URLSearchParams(params).toString();
  const res = await fetch(`${API_BASE}/dispatches/summary/dealer-stock${query ? `?${query}` : ''}`);
  if (!res.ok) throw new Error('Failed to fetch dealer stock summary');
  return res.json();
}

export async function recordInstallation(payload) {
  const res = await fetch(`${API_BASE}/installations`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  const data = await res.json();
  if (!res.ok || !data.success) throw new Error(data.error || 'Failed to record installation');
  return data;
}

export async function recordBulkInstallations(payload) {
  const res = await fetch(`${API_BASE}/installations/bulk`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  const data = await res.json();
  if (!res.ok || !data.success) throw new Error(data.error || 'Failed to record bulk installations');
  return data;
}

export async function previewDailyInstallationExcel(formData) {
  const res = await fetch(`${API_BASE}/installations/excel-preview`, {
    method: 'POST',
    body: formData
  });
  const data = await res.json();
  if (!res.ok || !data.success) throw new Error(data.error || 'Failed to preview installation excel');
  return data;
}

export async function uploadDailyInstallationExcel(formDataOrPayload) {
  const isFormData = formDataOrPayload instanceof FormData;
  const res = await fetch(`${API_BASE}/installations/excel-upload`, {
    method: 'POST',
    headers: isFormData ? undefined : { 'Content-Type': 'application/json' },
    body: isFormData ? formDataOrPayload : JSON.stringify(formDataOrPayload)
  });
  const data = await res.json();
  if (!res.ok || !data.success) throw new Error(data.error || 'Failed to process daily report upload');
  return data;
}

export async function fetchDailyInstallationLog(params = {}) {
  const { noCache, ...restParams } = params;
  const query = new URLSearchParams(restParams).toString();
  const res = await cachedFetch(`${API_BASE}/installations/daily-log${query ? `?${query}` : ''}`, { noCache }, 30000);
  if (!res.ok) throw new Error('Failed to fetch daily installation log');
  return res.json();
}

export async function deleteInstallationsByDate(date) {
  const res = await fetch(`${API_BASE}/installations/by-date?date=${encodeURIComponent(date)}`, {
    method: 'DELETE'
  });
  const data = await res.json();
  if (!res.ok || !data.success) throw new Error(data.error || 'Failed to delete records for date');
  return data;
}

export async function clearAllInstallations() {
  const res = await fetch(`${API_BASE}/installations/clear-all`, {
    method: 'DELETE'
  });
  const data = await res.json();
  if (!res.ok || !data.success) throw new Error(data.error || 'Failed to clear all installation reports');
  return data;
}

export async function bulkDeleteInstallations(payload = {}) {
  const res = await fetch(`${API_BASE}/installations/bulk-delete`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  const data = await res.json();
  if (!res.ok || !data.success) throw new Error(data.error || 'Failed to delete selected installations');
  return data;
}

export async function deleteInstallation(id) {
  const res = await fetch(`${API_BASE}/installations/${id}`, {
    method: 'DELETE'
  });
  const data = await res.json();
  if (!res.ok || !data.success) throw new Error(data.error || 'Failed to delete installation');
  return data;
}

export async function fetchInstallations(params = {}) {
  const query = new URLSearchParams(params).toString();
  const res = await fetch(`${API_BASE}/installations?${query}`);
  if (!res.ok) throw new Error('Failed to fetch installations');
  return res.json();
}

export async function fetchPendingPaymentAlerts() {
  const res = await fetch(`${API_BASE}/installations/pending-alerts`);
  if (!res.ok) throw new Error('Failed to fetch pending payment alerts');
  return res.json();
}

export async function fetchCustomers(params = {}) {
  const query = new URLSearchParams(params).toString();
  const res = await fetch(`${API_BASE}/customers?${query}`);
  if (!res.ok) throw new Error('Failed to fetch customers');
  return res.json();
}

export async function fetchCustomerById(id) {
  const res = await fetch(`${API_BASE}/customers/${id}`);
  if (!res.ok) throw new Error('Failed to fetch customer details');
  return res.json();
}

export async function updateCustomer(id, payload) {
  const res = await fetch(`${API_BASE}/customers/${id}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  const data = await res.json();
  if (!res.ok || !data.success) throw new Error(data.error || 'Failed to update customer');
  return data;
}

export async function deleteCustomer(id) {
  const res = await fetch(`${API_BASE}/customers/${id}`, {
    method: 'DELETE'
  });
  const data = await res.json();
  if (!res.ok || !data.success) throw new Error(data.error || 'Failed to delete customer');
  return data;
}

export async function lookupCustomerByPhone(phone) {
  const res = await fetch(`${API_BASE}/customers/lookup/phone/${encodeURIComponent(phone)}`);
  if (!res.ok) throw new Error('Failed to lookup customer');
  return res.json();
}

export async function fetchUsers() {
  const res = await fetch(`${API_BASE}/users`);
  if (!res.ok) throw new Error('Failed to fetch users');
  return res.json();
}

export async function createUser(payload) {
  const res = await fetch(`${API_BASE}/users`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  const data = await res.json();
  if (!res.ok || !data.success) throw new Error(data.error || 'Failed to create user');
  return data;
}

export async function updateUser(id, payload) {
  const res = await fetch(`${API_BASE}/users/${id}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  const data = await res.json();
  if (!res.ok || !data.success) throw new Error(data.error || 'Failed to update user');
  return data;
}

export async function deleteUser(id) {
  const res = await fetch(`${API_BASE}/users/${id}`, {
    method: 'DELETE'
  });
  const data = await res.json();
  if (!res.ok || !data.success) throw new Error(data.error || 'Failed to delete user');
  return data;
}

export async function fetchReportOptions() {
  const res = await fetch(`${API_BASE}/reports/options`);
  if (!res.ok) throw new Error('Failed to fetch report filter options');
  return res.json();
}

export async function fetchReportPreview(params = {}) {
  const query = new URLSearchParams(params).toString();
  const res = await fetch(`${API_BASE}/reports/preview?${query}`);
  if (!res.ok) throw new Error('Failed to fetch report preview');
  return res.json();
}

export async function fetchDailyDistributionReport(date = null) {
  const url = date ? `${API_BASE}/reports/daily-distribution?date=${encodeURIComponent(date)}` : `${API_BASE}/reports/daily-distribution`;
  const res = await fetch(url);
  if (!res.ok) throw new Error('Failed to fetch daily distribution report');
  return res.json();
}


export async function globalSearchDevices(query) {
  const res = await fetch(`${API_BASE}/devices/global-search?q=${encodeURIComponent(query)}`);
  if (!res.ok) throw new Error('Failed to perform global search');
  return res.json();
}

export async function bulkAssignDealer(payload) {
  const res = await fetch(`${API_BASE}/devices/bulk-assign-dealer`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  if (!res.ok) throw new Error('Failed to assign devices to dealer');
  return res.json();
}

export async function detectDeviceByImei(imei) {
  const res = await fetch(`${API_BASE}/devices/detect/${encodeURIComponent(imei)}`);
  if (!res.ok) throw new Error('Failed to detect device');
  return res.json();
}

export async function detectDevicesByImeis(imeis) {
  const res = await fetch(`${API_BASE}/devices/detect-batch`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ imeis })
  });
  if (!res.ok) throw new Error('Failed to detect devices');
  return res.json();
}

export async function fetchDealersSummary() {
  const res = await fetch(`${API_BASE}/devices/dealers-summary`);
  if (!res.ok) throw new Error('Failed to fetch dealers summary');
  return res.json();
}

export async function fetchAuditLogs(params = {}) {
  const query = new URLSearchParams(params).toString();
  const res = await fetch(`${API_BASE}/devices/audit-logs?${query}`);
  if (!res.ok) throw new Error('Failed to fetch audit logs');
  return res.json();
}

export async function bulkTransferDevices(payload) {
  const res = await fetch(`${API_BASE}/devices/bulk-transfer`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  const data = await res.json();
  if (!res.ok || !data.success) throw new Error(data.error || 'Failed to transfer devices');
  return data;
}

export async function fetchCustomerDirectory() {
  const res = await fetch(`${API_BASE}/reports/customer-directory`);
  if (!res.ok) throw new Error('Failed to fetch customer directory');
  return res.json();
}

export function getCustomerDirectoryExportUrl() {
  return `${API_BASE}/reports/customer-directory/export`;
}

export async function fetchAgingAnalysis() {
  const res = await fetch(`${API_BASE}/devices/aging-analysis`);
  if (!res.ok) throw new Error('Failed to fetch aging analysis');
  return res.json();
}

export async function fetchSimValidity() {
  const res = await fetch(`${API_BASE}/devices/sim-validity`);
  if (!res.ok) throw new Error('Failed to fetch SIM validity records');
  return res.json();
}

export async function updateRmaStatus(id, payload) {
  const res = await fetch(`${API_BASE}/devices/${id}/rma-update`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  const data = await res.json();
  if (!res.ok || !data.success) throw new Error(data.error || 'Failed to update RMA status');
  return data;
}

export async function bulkSimUpdate(payload) {
  const res = await fetch(`${API_BASE}/devices/bulk-sim-update`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  const data = await res.json();
  if (!res.ok || !data.success) throw new Error(data.error || 'Failed to update SIM details');
  return data;
}

export async function fetchDispatchChallan(id) {
  const res = await fetch(`${API_BASE}/dispatches/${id}/challan`);
  if (!res.ok) throw new Error('Failed to fetch dispatch challan');
  return res.json();
}

export async function acknowledgeDispatch(id, payload) {
  const res = await fetch(`${API_BASE}/dispatches/${id}/acknowledge`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  const data = await res.json();
  if (!res.ok || !data.success) throw new Error(data.error || 'Failed to acknowledge dispatch');
  return data;
}

export async function deleteDispatch(id, params = {}) {
  const query = new URLSearchParams(params).toString();
  const res = await fetch(`${API_BASE}/dispatches/${id}?${query}`, {
    method: 'DELETE'
  });
  const data = await res.json();
  if (!res.ok || !data.success) throw new Error(data.error || 'Failed to delete dispatch');
  return data;
}

export async function clearAllDispatches(params = {}) {
  const query = new URLSearchParams(params).toString();
  const res = await fetch(`${API_BASE}/dispatches/clear-all?${query}`, {
    method: 'DELETE'
  });
  const data = await res.json();
  if (!res.ok || !data.success) throw new Error(data.error || 'Failed to clear dispatches');
  return data;
}

export async function resetDealerStock(payload) {
  const res = await fetch(`${API_BASE}/dispatches/reset-dealer-stock`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  const data = await res.json();
  if (!res.ok || !data.success) throw new Error(data.error || 'Failed to reset dealer stock');
  return data;
}

export async function verifyImeis(imeis) {
  const res = await fetch(`${API_BASE}/devices/verify-imeis`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ imeis })
  });
  const data = await res.json();
  if (!res.ok || !data.success) throw new Error(data.error || 'Failed to verify IMEIs');
  return data;
}

export async function createManualBackup() {
  const res = await fetch(`${API_BASE}/backup/create`, { method: 'POST' });
  const data = await res.json();
  if (!res.ok || !data.success) throw new Error(data.error || 'Failed to create database backup');
  return data;
}

export async function fetchBackupsList() {
  const res = await fetch(`${API_BASE}/backup/list`);
  if (!res.ok) throw new Error('Failed to fetch backup files list');
  return res.json();
}

export function getLiveBackupDownloadUrl() {
  return `${API_BASE}/backup/download-live`;
}

export async function fetchCloudSyncStatus() {
  const res = await fetch(`${API_BASE}/backup/cloud-status`);
  if (!res.ok) throw new Error('Failed to fetch cloud sync status');
  return res.json();
}

export async function triggerCloudSyncNow() {
  const res = await fetch(`${API_BASE}/backup/sync-cloud`, { method: 'POST' });
  const data = await res.json();
  if (!res.ok || !data.success) throw new Error(data.error || 'Failed to sync with cloud');
  return data;
}

export async function fetchPaymentsTelemetry(params = {}) {
  const query = new URLSearchParams(params).toString();
  const res = await fetch(`${API_BASE}/dashboard/payments-telemetry?${query}`);
  if (!res.ok) throw new Error('Failed to fetch payments telemetry');
  return res.json();
}

export function getPaymentsExcelDownloadUrl(params = {}) {
  const query = new URLSearchParams(params).toString();
  return `${API_BASE}/reports/payments-excel?${query}`;
}

export async function factoryResetSystem() {
  const res = await fetch(`${API_BASE}/backup/factory-reset`, { method: 'POST' });
  const data = await res.json();
  if (!res.ok || !data.success) throw new Error(data.error || 'Failed to execute factory reset');
  return data;
}

// ==========================================
// 💳 EXPENSES MANAGEMENT API
// ==========================================
export async function fetchExpenses(params = {}) {
  const query = new URLSearchParams(params).toString();
  const res = await fetch(`${API_BASE}/expenses?${query}`);
  if (!res.ok) throw new Error('Failed to fetch expenses');
  return res.json();
}

export async function fetchExpenseSummary(params = {}) {
  const query = new URLSearchParams(params).toString();
  const res = await fetch(`${API_BASE}/expenses/summary?${query}`);
  if (!res.ok) throw new Error('Failed to fetch expense summary');
  return res.json();
}

export async function fetchExpenseFinancialHealth(params = {}) {
  const query = new URLSearchParams(params).toString();
  const res = await fetch(`${API_BASE}/expenses/financial-health?${query}`);
  if (!res.ok) throw new Error('Failed to fetch financial health and savings metrics');
  return res.json();
}

export async function createExpense(payload) {
  const res = await fetch(`${API_BASE}/expenses`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  const data = await res.json();
  if (!res.ok || !data.success) throw new Error(data.error || 'Failed to record expense');
  return data;
}

export async function updateExpense(id, payload) {
  const res = await fetch(`${API_BASE}/expenses/${id}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  const data = await res.json();
  if (!res.ok || !data.success) throw new Error(data.error || 'Failed to update expense');
  return data;
}

export async function deleteExpense(id) {
  const res = await fetch(`${API_BASE}/expenses/${id}`, {
    method: 'DELETE'
  });
  const data = await res.json();
  if (!res.ok || !data.success) throw new Error(data.error || 'Failed to delete expense');
  return data;
}

export function getExpenseExportUrl(params = {}) {
  const query = new URLSearchParams(params).toString();
  return `${API_BASE}/expenses/export?${query}`;
}

// ==========================================
// 🏷️ DEVICE PRICING & RATE MASTER API
// ==========================================
export async function fetchDevicePricing() {
  const res = await fetch(`${API_BASE}/device-pricing`);
  if (!res.ok) throw new Error('Failed to fetch device pricing matrix');
  return res.json();
}

export async function upsertDevicePricing(payload) {
  const res = await fetch(`${API_BASE}/device-pricing/upsert`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  const data = await res.json();
  if (!res.ok || !data.success) throw new Error(data.error || 'Failed to save rate card');
  return data;
}

export async function lookupDevicePrice(deviceTypeId, projectCategory = 'GENERAL') {
  const query = new URLSearchParams({ device_type_id: deviceTypeId, project_category: projectCategory }).toString();
  const res = await fetch(`${API_BASE}/device-pricing/lookup?${query}`);
  if (!res.ok) throw new Error('Failed to lookup device price');
  return res.json();
}

export async function deleteDevicePricing(id) {
  const res = await fetch(`${API_BASE}/device-pricing/${id}`, {
    method: 'DELETE'
  });
  const data = await res.json();
  if (!res.ok || !data.success) throw new Error(data.error || 'Failed to delete pricing rule');
  return data;
}

// ==========================================
// 📈 PROFIT & LOSS (P&L) FINANCIAL API
// ==========================================
export async function fetchPnLSummary(params = {}) {
  const query = new URLSearchParams(params).toString();
  const res = await fetch(`${API_BASE}/reports/pnl?${query}`);
  if (!res.ok) throw new Error('Failed to fetch P&L financial summary');
  return res.json();
}

// ==========================================
// 👷 STAFF & FIELD PERFORMANCE (SALES & TECHNICIANS)
// ==========================================
export async function fetchStaffPerformanceSummary(params = {}) {
  const query = new URLSearchParams(params).toString();
  const res = await fetch(`${API_BASE}/staff-performance/summary?${query}`);
  if (!res.ok) throw new Error('Failed to fetch staff performance summary');
  return res.json();
}

export async function fetchTechnicianPerformance(params = {}) {
  const query = new URLSearchParams(params).toString();
  const res = await fetch(`${API_BASE}/staff-performance/technicians?${query}`);
  if (!res.ok) throw new Error('Failed to fetch technician performance');
  return res.json();
}

export async function fetchSalesPerformance(params = {}) {
  const query = new URLSearchParams(params).toString();
  const res = await fetch(`${API_BASE}/staff-performance/sales?${query}`);
  if (!res.ok) throw new Error('Failed to fetch sales performance');
  return res.json();
}

export async function fetchStaffDrilldown(params = {}) {
  const query = new URLSearchParams(params).toString();
  const res = await fetch(`${API_BASE}/staff-performance/drilldown?${query}`);
  if (!res.ok) throw new Error('Failed to fetch staff drilldown details');
  return res.json();
}

// ==========================================
// 💳 CUSTOMER AGING & CREDIT BALANCES
// ==========================================
export async function fetchCustomerAgingBalances() {
  const res = await fetch(`${API_BASE}/customers/aging-balances`);
  if (!res.ok) throw new Error('Failed to fetch customer aging balances');
  return res.json();
}

// ==========================================
// 📊 BULK PAYMENT EXCEL RECONCILIATION API
// ==========================================
export async function previewPaymentExcel(formData) {
  const res = await fetch(`${API_BASE}/installations/payment-excel-preview`, {
    method: 'POST',
    body: formData
  });
  const data = await res.json();
  if (!res.ok || !data.success) throw new Error(data.error || 'Failed to preview payment excel');
  return data;
}

export async function commitPaymentExcel(formDataOrPayload) {
  const isFormData = formDataOrPayload instanceof FormData;
  const res = await authFetch(`${API_BASE}/installations/payment-excel-commit`, {
    method: 'POST',
    headers: isFormData ? undefined : { 'Content-Type': 'application/json' },
    body: isFormData ? formDataOrPayload : JSON.stringify(formDataOrPayload)
  });
  const data = await res.json();
  if (!res.ok || !data.success) throw new Error(data.error || 'Failed to reconcile and commit payments');
  return data;
}

// ==========================================
// 🔗 FUELTRACKS LIVE PLATFORM & WHATSAPP BRIDGE
// ==========================================
export async function fetchIntegrationsStatus() {
  const res = await cachedFetch(`${API_BASE}/integrations/status`, {}, 60000);
  if (!res.ok) throw new Error('Failed to fetch integrations status');
  return res.json();
}

export async function fetchLiveTelemetryStatus(imei) {
  const res = await authFetch(`${API_BASE}/integrations/telemetry/${encodeURIComponent(imei)}`);
  if (!res.ok) throw new Error('Failed to check live telemetry');
  return res.json();
}

export async function provisionToFueltracks(payload) {
  const res = await authFetch(`${API_BASE}/integrations/provision`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  return res.json();
}

// ==========================================
// 💳 PAYMENT LEDGER, OUTBOX & HOLDING SUMMARY
// ==========================================
export async function fetchDevicePayments(deviceId) {
  const res = await authFetch(`${API_BASE}/devices/${encodeURIComponent(deviceId)}/payments`);
  if (!res.ok) throw new Error('Failed to fetch payment history');
  return res.json();
}

export async function fetchSyncOutboxStatus() {
  const res = await authFetch(`${API_BASE}/backup/sync-outbox`);
  if (!res.ok) throw new Error('Failed to fetch sync outbox status');
  return res.json();
}

export async function retrySyncOutbox() {
  const res = await authFetch(`${API_BASE}/backup/sync-outbox/retry`, { method: 'POST' });
  if (!res.ok) throw new Error('Failed to retry sync outbox');
  return res.json();
}

export async function fetchDealerHoldingSummary() {
  const res = await cachedFetch(`${API_BASE}/dispatches/holding-summary`, {}, 30000);
  if (!res.ok) throw new Error('Failed to fetch dealer holding summary');
  return res.json();
}

export async function fetchRenewalPipeline() {
  const res = await cachedFetch(`${API_BASE}/devices/renewal-pipeline`, {}, 30000);
  if (!res.ok) throw new Error('Failed to fetch renewal pipeline');
  return res.json();
}

export async function previewWorkbookUpload(formData) {
  const res = await authFetch(`${API_BASE}/purchase-batches/preview-workbook`, {
    method: 'POST',
    body: formData
  });
  const data = await res.json();
  if (!res.ok || !data.success) throw new Error(data.error || 'Failed to preview multi-sheet workbook');
  return data;
}

export async function confirmWorkbookUpload(payload) {
  const res = await cachedFetch(`${API_BASE}/purchase-batches/confirm-workbook`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  const data = await res.json();
  if (!res.ok || !data.success) throw new Error(data.error || 'Failed to import multi-sheet workbook');
  return data;
}

// ==========================================
// 🏢 DEALERS MATRIX & MULTI-DEALER REPORT API
// ==========================================
export async function fetchDealersMatrix(params = {}) {
  const { noCache, ...restParams } = params;
  const query = new URLSearchParams(restParams).toString();
  const res = await cachedFetch(`${API_BASE}/reports/dealers-matrix?${query}`, { noCache }, 60000);
  if (!res.ok) throw new Error('Failed to fetch dealers matrix report');
  return res.json();
}

export async function fetchMonthlyInstallationsMatrix(params = {}) {
  const { noCache, ...restParams } = params;
  const query = new URLSearchParams(restParams).toString();
  const res = await cachedFetch(`${API_BASE}/reports/monthly-installations-matrix?${query}`, { noCache }, 60000);
  if (!res.ok) throw new Error('Failed to fetch monthly installations matrix');
  return res.json();
}












