const syncOutbox = require('./syncOutbox');

function getWhatsAppConfig() {
  return {
    enabled: String(process.env.WHATSAPP_ENABLED || '').toLowerCase() === 'true',
    accessToken: (process.env.WHATSAPP_ACCESS_TOKEN || '').trim(),
    phoneNumberId: (process.env.WHATSAPP_PHONE_NUMBER_ID || '').trim(),
    apiVersion: (process.env.WHATSAPP_API_VERSION || 'v19.0').trim()
  };
}

function isConfigured() {
  const cfg = getWhatsAppConfig();
  return Boolean(cfg.enabled && cfg.accessToken && cfg.phoneNumberId);
}

function normalizePhoneIndia(raw) {
  const digits = String(raw || '').replace(/\D/g, '');
  if (!digits) return '';
  if (digits.length === 10) return `91${digits}`;
  if (digits.length === 12 && digits.startsWith('91')) return digits;
  return digits;
}

/**
 * Send a WhatsApp text or template message via Meta WhatsApp Cloud API.
 * Falls back gracefully to { configured: false, fallback: 'wa_link' } when unconfigured.
 */
async function sendMessage({ to, message, templateName = null, language = 'en', bodyParams = [] }) {
  const phone = normalizePhoneIndia(to);
  if (!phone) {
    return { ok: false, error: 'Valid recipient phone number is required' };
  }

  const cfg = getWhatsAppConfig();
  if (!cfg.enabled || !cfg.accessToken || !cfg.phoneNumberId) {
    return {
      ok: false,
      configured: false,
      fallback: 'wa_link',
      phone,
      message: 'Meta WhatsApp Cloud API is not configured; use wa.me link fallback.'
    };
  }

  const endpoint = `https://graph.facebook.com/${cfg.apiVersion}/${cfg.phoneNumberId}/messages`;
  const payload = templateName
    ? {
        messaging_product: 'whatsapp',
        to: phone,
        type: 'template',
        template: {
          name: templateName,
          language: { code: language },
          ...(bodyParams.length > 0
            ? {
                components: [
                  {
                    type: 'body',
                    parameters: bodyParams.map((p) => ({ type: 'text', text: String(p ?? '-') }))
                  }
                ]
              }
            : {})
        }
      }
    : {
        messaging_product: 'whatsapp',
        to: phone,
        type: 'text',
        text: { body: String(message || '').slice(0, 4096) }
      };

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);
  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${cfg.accessToken}`
      },
      body: JSON.stringify(payload),
      signal: controller.signal
    });

    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data?.error?.message || `HTTP ${res.status}`);
    }

    return {
      ok: true,
      configured: true,
      wamid: data?.messages?.[0]?.id || null
    };
  } catch (err) {
    const queued = syncOutbox.enqueueSync('WHATSAPP_CLOUD', 'SEND_MESSAGE', { to: phone, payload });
    return {
      ok: false,
      configured: true,
      queued: true,
      outboxId: queued.id,
      error: err.message
    };
  } finally {
    clearTimeout(timeout);
  }
}

module.exports = {
  isConfigured,
  normalizePhoneIndia,
  sendMessage
};
