#!/usr/bin/env node
/**
 * gemini-tg-bridge — General 2-way Telegram Command Center & Approval Watchdog
 * for Gemini Desktop via gemini-desktop-ctl + Orca Unix-socket RPC.
 *
 * Security:
 * - Never prints or logs TELEGRAM_BOT_TOKEN.
 * - Accepts commands/callbacks only from configured chat/user IDs.
 * - Auto-ACC applies strictly to safe allowlisted repetitive prompts (workspace folders + Orca REPL).
 * - All other approval prompts require explicit ✅ ACC / ❌ Tolak tap in Telegram.
 */
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { OrcaComputerBackend } from '../src/backends/orca-computer.mjs';
import {
  parseTree,
  extractSidebarChats,
  detectApprovalPrompt,
  isGenerating,
  extractLastReply,
} from '../src/tree-parser.mjs';
import { withUiLock } from '../src/lock.mjs';

const HOME = os.homedir();
const ENV_FILES = [
  path.join(HOME, '.config', 'tg-notify', 'env'),
  path.join(HOME, '.config', 'plupin-ops', 'env'),
  path.join(HOME, '.hermes', '.env'),
];
const BWS_CACHE = path.join(HOME, '.hermes', 'bws_cache.json');
const TOPICS_FILE = path.join(HOME, '.config', 'tg-notify', 'topics.json');
const STATE_DIR = path.join(HOME, '.config', 'gemini-desktop-ctl');
const BRIDGE_STATE_FILE = path.join(STATE_DIR, 'tg-bridge-state.json');
const GDC_BIN = path.join(HOME, '.local', 'bin', 'gemini-desktop-ctl');
const TG_NOTIFY_BIN = path.join(HOME, '.local', 'bin', 'tg-notify');

const COMMAND_CENTER_TOPIC = process.env.GEMINI_TG_TOPIC || 'Gemini Command Center';
const WATCHDOG_INTERVAL_MS = Number(process.env.GEMINI_TG_WATCHDOG_MS || 15000);
const DEFAULT_TARGET_CHAT = process.env.GEMINI_TG_DEFAULT_CHAT || 'Ringkasan Riwayat Percakapan';

const ALLOWLIST_FOLDERS = [
  'orca',
  'plupin-remedi',
  'plupin-remedi-cat7',
  'plupin-app',
  'plupin-app-vtuber-batch1',
  'plupin',
  'gemini-desktop-ctl',
  'jarp1s-ops',
];

const DANGEROUS_RE = /\b(rm\s+-rf|git\s+push|force|sudo|mkfs|dd\s+if=|shutdown|reboot|drop\s+table)\b/i;

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function log(msg) {
  const ts = new Date().toISOString();
  console.log(`[${ts}] ${msg}`);
}

function readEnvFileValue(filePath, key) {
  if (!fs.existsSync(filePath)) return '';
  try {
    const lines = fs.readFileSync(filePath, 'utf8').split('\n');
    for (const raw of lines) {
      const line = raw.trim();
      if (!line || line.startsWith('#')) continue;
      if (line.startsWith(`${key}=`)) {
        let val = line.slice(key.length + 1).trim();
        if (val.length >= 2 && val[0] === val[val.length - 1] && (val[0] === '"' || val[0] === "'")) {
          val = val.slice(1, -1);
        }
        return val;
      }
    }
  } catch {}
  return '';
}

function readBwsSecret(key) {
  if (!fs.existsSync(BWS_CACHE)) return '';
  try {
    const data = JSON.parse(fs.readFileSync(BWS_CACHE, 'utf8'));
    if (Array.isArray(data)) {
      const hit = data.find((x) => x && (x.key === key || x.name === key));
      return hit?.value ? String(hit.value).trim() : '';
    }
    if (data && typeof data === 'object') {
      if (data.secrets && typeof data.secrets === 'object' && data.secrets[key]) {
        return String(data.secrets[key]).trim();
      }
      if (data[key]) return String(data[key]).trim();
    }
  } catch {}
  return '';
}

function loadConfig() {
  const getKey = (k) => {
    if (process.env[k]) return process.env[k].trim();
    for (const ef of ENV_FILES) {
      const v = readEnvFileValue(ef, k);
      if (v) return v;
    }
    return readBwsSecret(k);
  };

  const token = getKey('TELEGRAM_BOT_TOKEN');
  const chatId = getKey('TELEGRAM_CHAT_ID') || getKey('TELEGRAM_HOME_CHANNEL');
  const allowedRaw = getKey('TELEGRAM_ALLOWED_USERS');
  const allowedUsers = new Set(
    allowedRaw
      .split(/[,\s]+/)
      .map((s) => s.trim())
      .filter(Boolean)
  );
  return { token, chatId, allowedUsers };
}

function loadTopicThreadId(topicName) {
  try {
    if (fs.existsSync(TOPICS_FILE)) {
      const data = JSON.parse(fs.readFileSync(TOPICS_FILE, 'utf8'));
      if (data[topicName]) return Number(data[topicName]);
      const lower = topicName.toLowerCase();
      for (const [k, v] of Object.entries(data)) {
        if (k.toLowerCase() === lower) return Number(v);
      }
    }
  } catch {}
  return null;
}

function ensureCommandCenterTopic() {
  let tid = loadTopicThreadId(COMMAND_CENTER_TOPIC);
  if (tid) return tid;
  try {
    execFileSync(TG_NOTIFY_BIN, ['--create-topic', COMMAND_CENTER_TOPIC], {
      stdio: 'ignore',
      timeout: 15000,
    });
    tid = loadTopicThreadId(COMMAND_CENTER_TOPIC);
  } catch {}
  return tid;
}

function loadState() {
  try {
    if (fs.existsSync(BRIDGE_STATE_FILE)) {
      return JSON.parse(fs.readFileSync(BRIDGE_STATE_FILE, 'utf8'));
    }
  } catch {}
  return { targetChat: DEFAULT_TARGET_CHAT, offset: 0 };
}

function saveState(state) {
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    fs.writeFileSync(BRIDGE_STATE_FILE, JSON.stringify(state, null, 2));
  } catch {}
}

async function tgApi(token, method, body = {}) {
  const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return res.json();
}

async function sendTg(token, chatId, text, { threadId = null, replyMarkup = null, parseMode = null } = {}) {
  const chunks = [];
  const raw = String(text || '');
  for (let i = 0; i < raw.length; i += 3800) {
    chunks.push(raw.slice(i, i + 3800));
  }
  if (chunks.length === 0) chunks.push('(kosong)');

  let lastRes = null;
  for (let i = 0; i < chunks.length; i++) {
    const payload = {
      chat_id: chatId,
      text: chunks[i],
    };
    if (threadId) payload.message_thread_id = Number(threadId);
    if (parseMode) payload.parse_mode = parseMode;
    if (replyMarkup && i === chunks.length - 1) payload.reply_markup = replyMarkup;
    lastRes = await tgApi(token, 'sendMessage', payload);
  }
  return lastRes;
}

function runGdc(args, timeoutMs = 60000) {
  const env = {
    ...process.env,
    PATH: `/opt/homebrew/bin:${path.join(HOME, '.local', 'bin')}:/usr/local/bin:/usr/bin:/bin`,
  };
  const out = execFileSync(GDC_BIN, args, { encoding: 'utf8', timeout: timeoutMs, env });
  return out.trim();
}

function extractApprovalContext(nodes, approvalButtons) {
  if (!approvalButtons || approvalButtons.length === 0) return '';
  const firstIdx = approvalButtons[0].index;
  const pos = nodes.findIndex((n) => n.index === firstIdx);
  if (pos === -1) return '';
  const slice = nodes.slice(Math.max(0, pos - 12), pos + 1);
  return slice
    .filter((n) => ['heading', 'text', 'static text', 'container'].includes(n.role) && n.label)
    .map((n) => n.label.replace(/[\u2068\u2069]/g, '').trim())
    .join(' | ')
    .slice(0, 600);
}

function isAutoAllowlisted(contextText) {
  const ctx = String(contextText || '');
  if (!ctx || DANGEROUS_RE.test(ctx)) return { allowed: false, reason: 'unsafe_or_empty' };

  // 1. Orca persistent REPL command
  if (/orca-rpc\.js\s+repl/i.test(ctx) && /ORCA_RUNTIME_JSON/i.test(ctx)) {
    return { allowed: true, reason: 'Orca REPL persistent bridge' };
  }

  // 2. Folder access prompt for allowlisted workspace folders only
  const folderMatch = ctx.match(/Allow access to\s+([^?]+)\?/i);
  if (folderMatch) {
    const requested = folderMatch[1]
      .split(',')
      .map((s) => s.replace(/[\u2068\u2069]/g, '').trim().toLowerCase())
      .filter(Boolean);
    if (requested.length > 0 && requested.every((f) => ALLOWLIST_FOLDERS.includes(f))) {
      return { allowed: true, reason: `Folder akses (${requested.join(', ')})` };
    }
  }

  return { allowed: false, reason: 'requires_manual_confirm' };
}

function isAuthorized(cfg, msgOrCb) {
  const chat = msgOrCb.chat || msgOrCb.message?.chat;
  const from = msgOrCb.from;
  if (chat && String(chat.id) === String(cfg.chatId)) return true;
  if (from && cfg.allowedUsers.size > 0 && cfg.allowedUsers.has(String(from.id))) return true;
  if (chat && chat.type === 'private' && cfg.allowedUsers.size === 0) return true;
  return false;
}

async function main() {
  const cfg = loadConfig();
  if (!cfg.token || !cfg.chatId) {
    console.error('Missing TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID/TELEGRAM_HOME_CHANNEL in env files.');
    process.exit(1);
  }

  const state = loadState();
  const commandCenterThreadId = ensureCommandCenterTopic();
  const backend = new OrcaComputerBackend({ transport: 'rpc' });

  // Pending manual Telegram approval requests: reqId -> { chatTitle, contextText, createdAt }
  const pendingApprovals = new Map();
  // Cooldown map: signature -> timestampMs
  const recentAlerts = new Map();

  // Flush old pending updates on first boot if offset === 0
  if (!state.offset) {
    try {
      const init = await tgApi(cfg.token, 'getUpdates', { timeout: 0 });
      if (init.ok && Array.isArray(init.result) && init.result.length > 0) {
        state.offset = init.result[init.result.length - 1].update_id + 1;
        saveState(state);
      }
    } catch {}
  }

  log(`gemini-tg-bridge started (topic="${COMMAND_CENTER_TOPIC}", threadId=${commandCenterThreadId || 'none'}, target="${state.targetChat}")`);

  await sendTg(
    cfg.token,
    cfg.chatId,
    `🟢 <b>Gemini Bridge & Watchdog aktif</b>\n• Target chat default: <code>${state.targetChat}</code>\n• Watchdog Auto-ACC: folder kerja & Orca REPL (tiap ${Math.round(WATCHDOG_INTERVAL_MS / 1000)}s)\n• Ketik /help untuk daftar perintah, atau langsung chat di sini.`,
    { threadId: commandCenterThreadId, parseMode: 'HTML' }
  ).catch(() => {});

  // Watchdog loop (non-blocking periodic scan of active window)
  let watchdogBusy = false;
  async function runWatchdogTick() {
    if (watchdogBusy) return;
    watchdogBusy = true;
    try {
      await withUiLock('tg-bridge-watchdog', async () => {
        const res = await backend.getAppState({ maxElements: 350 });
        const snap = res.snapshot;
        const nodes = parseTree(snap.treeText || '');
        const approval = detectApprovalPrompt(nodes);
        const winTitle = (snap.window?.title || 'Gemini').replace(/^Gemini\s+[—-]\s+/i, '').trim();

        if (!approval.pending) return;

        const contextText = extractApprovalContext(nodes, approval.buttons);
        const sig = `${winTitle}::${approval.buttons[0]?.label || ''}::${contextText.slice(0, 120)}`;
        const lastAt = recentAlerts.get(sig) || 0;
        if (Date.now() - lastAt < 30000) return;

        const check = isAutoAllowlisted(contextText);
        if (check.allowed) {
          await backend.clickElement(approval.buttons[0].index);
          await sleep(500);
          recentAlerts.set(sig, Date.now());
          log(`Auto-ACC "${winTitle}": ${check.reason}`);
          await sendTg(
            cfg.token,
            cfg.chatId,
            `⚡ <b>Auto-ACC</b> di <b>${winTitle}</b>\nAlasan: ${check.reason}`,
            { threadId: commandCenterThreadId, parseMode: 'HTML' }
          ).catch(() => {});
          return;
        }

        // Non-allowlisted -> ask user via Telegram inline buttons
        recentAlerts.set(sig, Date.now());
        const reqId = crypto.randomBytes(4).toString('hex');
        pendingApprovals.set(reqId, { chatTitle: winTitle, contextText, createdAt: Date.now() });
        const labels = approval.buttons.map((b) => b.label).join(', ');
        await sendTg(
          cfg.token,
          cfg.chatId,
          `🚩 <b>Butuh ACC</b> di <b>${winTitle}</b>\nTombol: [${labels}]\nKonteks: ${contextText.slice(0, 350)}`,
          {
            threadId: commandCenterThreadId,
            parseMode: 'HTML',
            replyMarkup: {
              inline_keyboard: [
                [
                  { text: '✅ ACC', callback_data: `gctl:a:${reqId}` },
                  { text: '❌ Tolak', callback_data: `gctl:r:${reqId}` },
                ],
              ],
            },
          }
        ).catch(() => {});
      });
    } catch (err) {
      log(`Watchdog tick skipped: ${err.message}`);
    } finally {
      watchdogBusy = false;
    }
  }

  setInterval(() => {
    runWatchdogTick().catch(() => {});
  }, WATCHDOG_INTERVAL_MS);

  async function handleTextMessage(msg) {
    const chatId = msg.chat.id;
    const threadId = msg.message_thread_id || null;
    const isDm = msg.chat.type === 'private';

    // In group forum, only react inside the Command Center topic or explicit /commands
    const text = String(msg.text || '').trim();
    if (!text) return;
    if (!isDm && commandCenterThreadId && Number(threadId) !== Number(commandCenterThreadId) && !text.startsWith('/')) {
      return;
    }

    const reply = (body, opts = {}) => sendTg(cfg.token, chatId, body, { threadId, ...opts });

    if (text === '/help' || text === '/start') {
      await reply(
        [
          '🤖 <b>Gemini Command Center</b>',
          '• Chat biasa → kirim ke tab target & ambil balasannya',
          '• <code>/chats</code> → daftar sesi di Gemini Desktop',
          '• <code>/status</code> → status tab aktif saat ini',
          '• <code>/target &lt;nama tab&gt;</code> → ganti tab default chat biasa',
          '• <code>/spawn &lt;prompt&gt;</code> → buat sesi Task baru',
          '• <code>/send &lt;nama tab&gt; | &lt;pesan&gt;</code> → kirim pesan ke tab tertentu',
          '• <code>/approve &lt;nama tab&gt;</code> → klik Allow/Izinkan di tab tertentu',
        ].join('\n'),
        { parseMode: 'HTML' }
      );
      return;
    }

    if (text === '/chats') {
      try {
        const raw = runGdc(['list-chats']);
        const top = raw.split('\n').slice(0, 18).join('\n');
        await reply(`<pre>${top.replace(/[<>&]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' }[c]))}</pre>`, {
          parseMode: 'HTML',
        });
      } catch (e) {
        await reply(`Gagal baca daftar chat: ${e.message}`);
      }
      return;
    }

    if (text === '/status') {
      try {
        const data = JSON.parse(runGdc(['status', '--json']));
        await reply(
          `Tab aktif: <b>${data.activeChat?.title || data.window?.title}</b>\nModel: ${data.currentModel || '-'}\nGenerating: ${data.generating ? 'Ya' : 'Tidak'}\nApproval pending: ${data.approvalPending ? '🚩 Ya' : 'Tidak'}\nTarget default: <code>${state.targetChat}</code>`,
          { parseMode: 'HTML' }
        );
      } catch (e) {
        await reply(`Gagal cek status: ${e.message}`);
      }
      return;
    }

    if (text.startsWith('/target ')) {
      const nextTarget = text.slice('/target '.length).trim();
      if (!nextTarget) {
        await reply(`Target saat ini: ${state.targetChat}`);
        return;
      }
      state.targetChat = nextTarget;
      saveState(state);
      await reply(`Target chat default diubah ke: <b>${nextTarget}</b>`, { parseMode: 'HTML' });
      return;
    }

    if (text.startsWith('/spawn ')) {
      const prompt = text.slice('/spawn '.length).trim();
      if (!prompt) {
        await reply('Format: /spawn <prompt>');
        return;
      }
      await reply('⏳ Membuat sesi Task baru di Gemini Desktop...');
      try {
        const res = JSON.parse(runGdc(['spawn', '--return-to-prev', '--json', prompt], 90000));
        await reply(`✅ Sesi Task baru dibuat: <b>${res.agent?.chatTitle || 'baru'}</b> (status: ${res.agent?.status})`, {
          parseMode: 'HTML',
        });
      } catch (e) {
        await reply(`Gagal spawn sesi baru: ${e.message}`);
      }
      return;
    }

    if (text.startsWith('/approve')) {
      const tab = text.slice('/approve'.length).trim();
      try {
        const args = ['approve'];
        if (tab) args.push(tab);
        args.push('--yes', '--return-to', state.targetChat, '--json');
        const res = JSON.parse(runGdc(args, 45000));
        await reply(`✅ ACC berhasil di <b>${res.windowTitle}</b> (tombol: ${res.clicked?.label || 'Allow'})`, {
          parseMode: 'HTML',
        });
      } catch (e) {
        await reply(`Gagal ACC: ${e.message}`);
      }
      return;
    }

    if (text.startsWith('/send ')) {
      const rest = text.slice('/send '.length);
      const sep = rest.indexOf('|');
      if (sep === -1) {
        await reply('Format: /send <nama tab> | <pesan>');
        return;
      }
      const tab = rest.slice(0, sep).trim();
      const body = rest.slice(sep + 1).trim();
      await reply(`⏳ Mengirim ke "${tab}"...`);
      try {
        runGdc(['switch-chat', tab, '--json'], 30000);
        runGdc(['send', '--json', body], 45000);
        runGdc(['switch-chat', state.targetChat, '--json'], 30000);
        await reply(`✅ Terkirim ke <b>${tab}</b>.`, { parseMode: 'HTML' });
      } catch (e) {
        await reply(`Gagal kirim ke "${tab}": ${e.message}`);
      }
      return;
    }

    // Plain chat -> forward to state.targetChat, wait for reply, send back!
    await reply(`⏳ Meneruskan ke <b>${state.targetChat}</b>...`, { parseMode: 'HTML' });
    try {
      runGdc(['switch-chat', state.targetChat, '--json'], 30000);
      const res = JSON.parse(runGdc(['send', '--wait', '--timeout', '180000', '--json', text], 200000));
      if (res.reply) {
        await reply(res.reply);
      } else {
        await reply(`Selesai (status: ${res.status || 'ok'}), cek tab "${state.targetChat}" di Gemini Desktop.`);
      }
    } catch (e) {
      await reply(`Gagal meneruskan pesan: ${e.message}`);
    }
  }

  async function handleCallback(cb) {
    const data = String(cb.data || '');
    if (!data.startsWith('gctl:')) return;
    const [, action, reqId] = data.split(':');
    const item = pendingApprovals.get(reqId);
    if (!item) {
      await tgApi(cfg.token, 'answerCallbackQuery', {
        callback_query_id: cb.id,
        text: 'Permintaan ini sudah diproses atau kedaluwarsa.',
      }).catch(() => {});
      return;
    }
    pendingApprovals.delete(reqId);

    if (action === 'r') {
      await tgApi(cfg.token, 'answerCallbackQuery', {
        callback_query_id: cb.id,
        text: 'Ditolak.',
      }).catch(() => {});
      await sendTg(
        cfg.token,
        cb.message.chat.id,
        `❌ Ditolak untuk <b>${item.chatTitle}</b>.`,
        { threadId: cb.message.message_thread_id || null, parseMode: 'HTML' }
      ).catch(() => {});
      return;
    }

    await tgApi(cfg.token, 'answerCallbackQuery', {
      callback_query_id: cb.id,
      text: `Menyetujui di ${item.chatTitle}...`,
    }).catch(() => {});

    try {
      const res = JSON.parse(
        runGdc(['approve', item.chatTitle, '--yes', '--return-to', state.targetChat, '--json'], 45000)
      );
      await sendTg(
        cfg.token,
        cb.message.chat.id,
        `✅ <b>ACC berhasil</b> di <b>${res.windowTitle}</b> (klik: ${res.clicked?.label || 'Allow'})`,
        { threadId: cb.message.message_thread_id || null, parseMode: 'HTML' }
      ).catch(() => {});
    } catch (e) {
      await sendTg(
        cfg.token,
        cb.message.chat.id,
        `⚠️ Gagal klik ACC di <b>${item.chatTitle}</b>: ${e.message}`,
        { threadId: cb.message.message_thread_id || null, parseMode: 'HTML' }
      ).catch(() => {});
    }
  }

  // Main Telegram long-polling loop
  while (true) {
    try {
      const resp = await tgApi(cfg.token, 'getUpdates', {
        offset: state.offset,
        timeout: 20,
        allowed_updates: ['message', 'callback_query'],
      });
      if (!resp.ok) {
        log(`getUpdates error: ${resp.description || 'unknown'}`);
        await sleep(5000);
        continue;
      }
      for (const upd of resp.result || []) {
        state.offset = Math.max(state.offset, upd.update_id + 1);
        saveState(state);
        if (upd.callback_query && isAuthorized(cfg, upd.callback_query)) {
          handleCallback(upd.callback_query).catch((e) => log(`Callback err: ${e.message}`));
        } else if (upd.message && isAuthorized(cfg, upd.message)) {
          handleTextMessage(upd.message).catch((e) => log(`Message err: ${e.message}`));
        }
      }
    } catch (err) {
      log(`Polling error: ${err.message}`);
      await sleep(3000);
    }
  }
}

main().catch((err) => {
  console.error(`Fatal gemini-tg-bridge error: ${err.message}`);
  process.exit(1);
});
