import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setup, sleep, until, approvalId } from './helpers.mjs';

const CHAT = { title: 'Alpha', turns: [{ role: 'user', text: 'hi' }], approval: { context: 'Allow access to notes?' } };

test('--tg-confirm and the bridge share one poller, so the tap is not lost', async (t) => {
  const env = await setup(t, { chats: [CHAT], open: 'Alpha' });
  const bridge = env.start('gemini-tg-bridge.mjs');
  await until(() => env.telegram.polls > 0, 'the bridge to poll');
  const running = env.ctl('approve', '--tg-confirm');
  const id = await approvalId(env);
  await sleep(500);
  env.telegram.tap(`va:a:${id}`);
  const res = await Promise.race([running, sleep(8000).then(() => null)]);
  assert.ok(res, 'the tap got lost');
  assert.equal(res.json.decision, 'approve');
  assert.equal(env.telegram.conflicts, 0);
  assert.equal(bridge.exitCode, null);
});

test('two confirmations without a bridge do not fight over updates', async (t) => {
  const env = await setup(t, { chats: [CHAT], open: 'Alpha' });
  const first = env.ctl('approve', '--tg-confirm');
  await approvalId(env);
  const second = env.ctl('approve', '--tg-confirm');
  const ids = await until(() => {
    const all = env.notifications().map((n) => n[n.indexOf('--approve') + 1]);
    return all.length === 2 && all;
  }, 'both requests');
  await sleep(500);
  env.telegram.tap(`va:r:${ids[1]}`);
  assert.equal((await second).json.decision, 'reject');
  env.telegram.tap(`va:r:${ids[0]}`);
  assert.equal((await first).json.decision, 'reject');
  assert.equal(env.telegram.conflicts, 0);
});

test('a second bridge refuses to start instead of stealing updates', async (t) => {
  const env = await setup(t, { chats: [CHAT], open: 'Alpha' });
  env.start('gemini-tg-bridge.mjs');
  await until(() => env.telegram.polls > 0, 'the bridge to poll');
  const second = env.start('gemini-tg-bridge.mjs');
  await until(() => second.exitCode !== null, 'the second bridge to exit', 5000);
  assert.match(second.log, /already/);
  assert.equal(env.telegram.conflicts, 0);
});

test('a bridge tap approves only the request it was sent for', async (t) => {
  const env = await setup(t, { chats: [CHAT, { title: 'Beta' }], open: 'Alpha' });
  env.env.GEMINI_TG_WATCHDOG_MS = '300';
  const bin = `${env.dir}/.local/bin`;
  const fs = await import('node:fs');
  const { ROOT } = await import('./helpers.mjs');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(`${bin}/gemini-desktop-ctl`, `#!/bin/sh\nexec "${process.execPath}" "${ROOT}/bin/gemini-desktop-ctl.mjs" "$@"\n`, { mode: 0o755 });
  env.start('gemini-tg-bridge.mjs');
  const ask = await until(() => env.telegram.sent.find((m) => m.reply_markup), 'the approval request');
  env.app.find('Alpha').approval = { context: 'Run command: delete everything?' };
  env.telegram.tap(ask.reply_markup.inline_keyboard[0][0].callback_data);
  await until(() => env.telegram.sent.some((m) => /Gagal klik|ACC berhasil/.test(m.text)), 'the outcome');
  assert.deepEqual(env.app.approved, []);
});
