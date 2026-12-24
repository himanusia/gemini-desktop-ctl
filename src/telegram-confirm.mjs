import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { tgApi, waitForTap } from './telegram-updates.mjs';

function loadBotToken() {
  if (process.env.TELEGRAM_BOT_TOKEN) return process.env.TELEGRAM_BOT_TOKEN;
  const envFile = path.join(os.homedir(), '.config', 'tg-notify', 'env');
  if (fs.existsSync(envFile)) {
    const content = fs.readFileSync(envFile, 'utf8');
    const m = content.match(/^TELEGRAM_BOT_TOKEN=(.+)$/m);
    if (m) return m[1].trim().replace(/^['"]|['"]$/g, '');
  }
  return null;
}

/**
 * Asks the owner through `tg-notify --approve` and waits for a tap on ACC or Tolak.
 * Returns { decision: 'approve' | 'reject' | 'timeout', reqId, by? }.
 */
export async function requestTelegramConfirmation({
  chatTitle,
  button,
  contextText = '',
  timeoutMs = 180000,
  topic = 'Reports & General',
} = {}) {
  const reqId = 'gctl_' + crypto.randomBytes(4).toString('hex');
  const token = loadBotToken();
  const tgNotify = process.env.TG_NOTIFY_BIN || path.join(os.homedir(), '.local', 'bin', 'tg-notify');
  const msg = [
    `Gemini Desktop butuh konfirmasi di "${chatTitle}"`,
    contextText ? `Permintaan: ${contextText}` : '',
    `ACC akan klik: [${button}]`,
    'Tap ✅ ACC untuk setujui atau ❌ Tolak untuk batalkan.',
  ]
    .filter(Boolean)
    .join('\n');

  const yes = `va:a:${reqId}`;
  const no = `va:r:${reqId}`;
  const tap = await waitForTap([yes, no], {
    token,
    timeoutMs,
    onReady: () => {
      try {
        execFileSync(tgNotify, ['--topic', topic, '--approve', reqId, msg], { stdio: 'ignore', timeout: 15000 });
      } catch (e) {
        throw Object.assign(new Error(`tg-notify could not send the request: ${e.code || `exit ${e.status}`}`), { fatal: true });
      }
    },
  });
  if (!tap) return { decision: 'timeout', reqId };

  const approved = tap.data === yes;
  if (token) {
    await tgApi(token, 'answerCallbackQuery', {
      callback_query_id: tap.id,
      text: approved ? `Disetujui — klik ${button} di Gemini Desktop...` : 'Ditolak — tidak menyetujui prompt.',
    }).catch(() => {});
  }
  return { decision: approved ? 'approve' : 'reject', reqId, by: tap.from?.username || tap.from?.id };
}
