const db = require('../db/database');

let outboxTimer = null;
let isProcessing = false;

/**
 * Enqueue an external sync job into sync_outbox so it is never lost on network/API failures.
 */
function enqueueSync(target, action, payload) {
  try {
    const payloadStr = typeof payload === 'string' ? payload : JSON.stringify(payload || {});
    const info = db.prepare(`
      INSERT INTO sync_outbox (target, action, payload, status, attempts, next_retry_at)
      VALUES (?, ?, ?, 'PENDING', 0, datetime('now'))
    `).run(String(target), String(action), payloadStr);
    return { success: true, id: info.lastInsertRowid };
  } catch (err) {
    console.warn('[SyncOutbox] Failed to enqueue job:', err.message);
    return { success: false, error: err.message };
  }
}

async function deliverGoogleSheetJob(action, payload) {
  const url = process.env.GOOGLE_SHEET_WEBHOOK_URL;
  if (!url || !url.startsWith('http')) {
    throw new Error('GOOGLE_SHEET_WEBHOOK_URL not configured');
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 30000);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, ...payload }),
      signal: controller.signal
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`HTTP ${res.status}: ${errText.slice(0, 200)}`);
    }
    return await res.json().catch(() => ({ success: true }));
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Process due PENDING / retryable jobs in sync_outbox with exponential backoff.
 */
async function processPendingOutbox(limit = 20) {
  if (isProcessing) return { skipped: true };
  isProcessing = true;

  let processed = 0;
  let sent = 0;
  let failed = 0;

  try {
    const jobs = db.prepare(`
      SELECT * FROM sync_outbox
      WHERE status = 'PENDING'
        AND attempts < max_attempts
        AND datetime(next_retry_at) <= datetime('now')
      ORDER BY id ASC
      LIMIT ?
    `).all(limit);

    for (const job of jobs) {
      processed++;
      db.prepare(`UPDATE sync_outbox SET status = 'PROCESSING', updated_at = CURRENT_TIMESTAMP WHERE id = ?`).run(job.id);

      let parsedPayload = {};
      try { parsedPayload = JSON.parse(job.payload || '{}'); } catch {}

      try {
        if (job.target === 'GOOGLE_SHEETS') {
          if (!process.env.GOOGLE_SHEET_WEBHOOK_URL || !process.env.GOOGLE_SHEET_WEBHOOK_URL.startsWith('http')) {
            // Defer without burning attempts when webhook URL isn't configured
            db.prepare(`
              UPDATE sync_outbox
              SET status = 'PENDING',
                  next_retry_at = datetime('now', '+15 minutes'),
                  last_error = 'GOOGLE_SHEET_WEBHOOK_URL not configured',
                  updated_at = CURRENT_TIMESTAMP
              WHERE id = ?
            `).run(job.id);
            continue;
          }
          await deliverGoogleSheetJob(job.action, parsedPayload);
        }

        db.prepare(`
          UPDATE sync_outbox
          SET status = 'SENT',
              attempts = attempts + 1,
              last_error = NULL,
              updated_at = CURRENT_TIMESTAMP
          WHERE id = ?
        `).run(job.id);
        sent++;
      } catch (err) {
        const nextAttempts = (job.attempts || 0) + 1;
        const exhausted = nextAttempts >= (job.max_attempts || 5);
        const backoffSeconds = Math.min(3600, 30 * Math.pow(2, Math.max(0, nextAttempts - 1)));

        db.prepare(`
          UPDATE sync_outbox
          SET status = ?,
              attempts = ?,
              next_retry_at = datetime('now', '+' || ? || ' seconds'),
              last_error = ?,
              updated_at = CURRENT_TIMESTAMP
          WHERE id = ?
        `).run(
          exhausted ? 'FAILED' : 'PENDING',
          nextAttempts,
          backoffSeconds,
          String(err.message || 'Sync failed').slice(0, 500),
          job.id
        );
        failed++;
      }
    }
  } catch (err) {
    console.warn('[SyncOutbox] Worker error:', err.message);
  } finally {
    isProcessing = false;
  }

  return { processed, sent, failed };
}

function retryFailedJobs() {
  const info = db.prepare(`
    UPDATE sync_outbox
    SET status = 'PENDING',
        attempts = 0,
        next_retry_at = datetime('now'),
        updated_at = CURRENT_TIMESTAMP
    WHERE status = 'FAILED'
  `).run();
  return { requeued: info.changes || 0 };
}

function getOutboxStats() {
  const counts = db.prepare(`
    SELECT status, COUNT(*) as count
    FROM sync_outbox
    GROUP BY status
  `).all();
  const summary = { PENDING: 0, PROCESSING: 0, SENT: 0, FAILED: 0 };
  for (const r of counts) {
    summary[r.status] = r.count;
  }
  const recentFailures = db.prepare(`
    SELECT id, target, action, attempts, max_attempts, last_error, next_retry_at, created_at
    FROM sync_outbox
    WHERE status = 'FAILED' OR (status = 'PENDING' AND last_error IS NOT NULL)
    ORDER BY id DESC
    LIMIT 10
  `).all();
  return { summary, recentFailures };
}

function startOutboxWorker(intervalMs = 60000) {
  if (outboxTimer) return;
  outboxTimer = setInterval(() => {
    processPendingOutbox(20).catch(() => {});
  }, intervalMs);
  if (outboxTimer.unref) outboxTimer.unref();
}

module.exports = {
  enqueueSync,
  processPendingOutbox,
  retryFailedJobs,
  getOutboxStats,
  startOutboxWorker
};
