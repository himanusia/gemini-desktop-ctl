import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function loadBotToken() {
  if (process.env.TELEGRAM_BOT_TOKEN) return process.env.TELEGRAM_BOT_TOKEN;
  // Optional fallback: read from ~/.config/tg-notify/env or similar if present
  const envFile = path.join(os.homedir(), '.config', 'tg-notify', 'env');
  if (fs.existsSync(envFile)) {
    const content = fs.readFileSync(envFile, 'utf8');
    const m = content.match(/^TELEGRAM_BOT_TOKEN=(.+)$/m);
    if (m) return m[1].trim().replace(/^['"]|['"]$/g, '');
  }
  return null;
}

async function tgApi(token, method, body = {}) {
  const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return res.json();
}

/**
 * Sends a Telegram approval request via tg-notify --approve <reqId> and polls
 * Telegram getUpdates until the user explicitly taps ACC or Tolak.
 * Returns { decision: 'approve' | 'reject' | 'timeout' | 'no_token', reqId }.
 */
export async function requestTelegramConfirmation({
  windowTitle,
  buttons,
  contextText = '',
  timeoutMs = 180000,
  topic = 'Reports & General',
} = {}) {
  const reqId = 'gctl_' + crypto.randomBytes(4).toString('hex');
  const tgNotify = process.env.TG_NOTIFY_BIN || path.join(os.homedir(), '.local', 'bin', 'tg-notify');
  const labels = buttons.map((b) => b.label).join(', ');
  const msg = [
    `Gemini Desktop butuh konfirmasi di "${windowTitle}"`,
    `Tombol: [${labels}]`,
    contextText ? `Konteks: ${contextText.slice(0, 300)}` : '',
    'Tap ✅ ACC untuk setujui atau ❌ Tolak untuk batalkan.',
  ]
    .filter(Boolean)
    .join('\n');

  execFileSync(tgNotify, ['--topic', topic, '--approve', reqId, msg], {
    stdio: 'ignore',
    timeout: 15000,
  });

  const token = loadBotToken();
  if (!token) {
    return { decision: 'no_token', reqId };
  }

  // Advance offset past existing updates
  let offset = 0;
  try {
    const init = await tgApi(token, 'getUpdates', { timeout: 0, allowed_updates: ['callback_query'] });
    if (init.ok && Array.isArray(init.result) && init.result.length > 0) {
      offset = init.result[init.result.length - 1].update_id + 1;
    }
  } catch {}

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const resp = await tgApi(token, 'getUpdates', {
        offset,
        timeout: 10,
        allowed_updates: ['callback_query'],
      });
      if (resp.ok && Array.isArray(resp.result)) {
        for (const upd of resp.result) {
          offset = Math.max(offset, upd.update_id + 1);
          const cb = upd.callback_query;
          if (!cb || !cb.data) continue;
          if (cb.data === `va:a:${reqId}`) {
            await tgApi(token, 'answerCallbackQuery', {
              callback_query_id: cb.id,
              text: 'Disetujui — klik Accept di Gemini Desktop...',
            });
            return { decision: 'approve', reqId, by: cb.from?.username || cb.from?.id };
          }
          if (cb.data === `va:r:${reqId}`) {
            await tgApi(token, 'answerCallbackQuery', {
              callback_query_id: cb.id,
              text: 'Ditolak — tidak menyetujui prompt.',
            });
            return { decision: 'reject', reqId, by: cb.from?.username || cb.from?.id };
          }
        }
      }
    } catch {
      await sleep(2000);
    }
  }

  return { decision: 'timeout', reqId };
}
