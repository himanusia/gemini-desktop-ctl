import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { FakeGemini } from './fake-orca.mjs';
import { FakeTelegram } from './fake-telegram.mjs';

/** CTL_ROOT points the same tests at another checkout, e.g. to show a bug on an older commit. */
export const ROOT = process.env.CTL_ROOT || path.resolve(import.meta.dirname, '..');
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function until(fn, what = 'condition', ms = 15000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await fn();
    if (v) return v;
    await sleep(25);
  }
  throw new Error(`Timed out waiting for ${what}`);
}

async function freePort() {
  const s = net.createServer();
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  const { port } = s.address();
  await new Promise((r) => s.close(r));
  return port;
}

/** A temp HOME, a fake Gemini, a fake Telegram and a `ctl(...)` that runs the real CLI against them. */
export async function setup(t, gemini = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gdc-'));
  const app = new FakeGemini(gemini);
  const telegram = new FakeTelegram();
  const notifyLog = path.join(dir, 'notify.log');
  const notify = path.join(dir, 'tg-notify');
  fs.writeFileSync(notify, `#!/bin/sh\nprintf '%s\\037' "$@" >> '${notifyLog}'\nprintf '\\036' >> '${notifyLog}'\n`, { mode: 0o755 });
  // What macOS says about the user: the app in front and the seconds since the last key or click.
  const desktop = path.join(dir, 'desktop');
  fs.mkdirSync(desktop);
  const setUser = ({ front = 'com.example.other', idle = 999 } = {}) => {
    fs.writeFileSync(path.join(desktop, 'lsappinfo'), `#!/bin/sh\n[ "$1" = front ] && echo ASN:1 || echo '"CFBundleIdentifier"="${front}"'\n`, { mode: 0o755 });
    fs.writeFileSync(path.join(desktop, 'ioreg'), `#!/bin/sh\necho '  "HIDIdleTime" = ${idle}000000000'\n`, { mode: 0o755 });
  };
  setUser();
  // Choosing "Rename" in the chat's menu opens the box in the fake Gemini.
  fs.writeFileSync(path.join(desktop, 'osascript'), `#!/bin/sh\ncase "$2" in *'"Rename"'*) printf '{"id":1,"method":"test.rename"}\\n' | nc -U '${path.join(dir, 'orca.sock')}';; esac\n`, { mode: 0o755 });
  const busPort = await freePort();
  const env = {
    PATH: `${desktop}:${process.env.PATH}`,
    GEMINI_CTL_USER_WAIT_MS: '1000',
    HOME: dir,
    USER: 'nobody-test',
    ORCA_BIN: '/usr/bin/false',
    ORCA_RUNTIME_JSON: await app.listen(dir),
    GEMINI_CTL_LOCK: path.join(dir, 'ui.lock'),
    GEMINI_CTL_REGISTRY: path.join(dir, 'agents.json'),
    GEMINI_CTL_CONFIRM_MS: '1500',
    TG_NOTIFY_BIN: notify,
    TG_SWITCHBOARD_URL: `http://127.0.0.1:${busPort}`,
    TELEGRAM_BOT_TOKEN: 'test-token',
    TELEGRAM_CHAT_ID: '1',
    FAKE_TELEGRAM_URL: await telegram.listen(),
    NODE_OPTIONS: `--import=${path.join(import.meta.dirname, 'redirect-telegram.mjs')}`,
  };
  const children = new Set();
  t.after(() => {
    for (const c of children) c.kill('SIGKILL');
    app.close();
    telegram.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const run = (bin, args, extra = {}) =>
    new Promise((resolve) => {
      const child = execFile(process.execPath, [path.join(ROOT, 'bin', bin), ...args], { env: { ...env, ...extra }, timeout: 60000 }, (err, stdout, stderr) => {
        children.delete(child);
        let json = null;
        try {
          json = JSON.parse(stdout || stderr);
        } catch {}
        resolve({ code: err ? (err.code ?? 'killed') : 0, json, stdout, stderr });
      });
      children.add(child);
    });

  return {
    dir,
    env,
    app,
    setUser,
    telegram,
    busPort,
    ctl: (...args) => run('gemini-desktop-ctl.mjs', [...args, '--json']),
    ctlWith: (extra, ...args) => run('gemini-desktop-ctl.mjs', [...args, '--json'], extra),
    start: (bin) => {
      const child = spawn(process.execPath, [path.join(ROOT, 'bin', bin)], { env, stdio: ['ignore', 'pipe', 'pipe'] });
      children.add(child);
      child.log = '';
      child.stdout.on('data', (d) => (child.log += d));
      child.stderr.on('data', (d) => (child.log += d));
      return child;
    },
    registry: () => JSON.parse(fs.readFileSync(env.GEMINI_CTL_REGISTRY, 'utf8')).agents,
    saveRegistry: (agents) => fs.writeFileSync(env.GEMINI_CTL_REGISTRY, JSON.stringify({ agents })),
    notifications: () => (fs.existsSync(notifyLog) ? fs.readFileSync(notifyLog, 'utf8').split('\x1e').filter(Boolean).map((m) => m.split('\x1f')) : []),
  };
}

/** The id on the Telegram buttons, once the request is out and the CLI is listening. */
export async function approvalId(env) {
  const id = await until(() => {
    const args = env.notifications().find((n) => n.includes('--approve'));
    return args && args[args.indexOf('--approve') + 1];
  }, 'the Telegram request');
  await sleep(1000);
  return id;
}
