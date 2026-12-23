import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const DEFAULT_ORCA_BIN = process.env.ORCA_BIN || '/usr/local/bin/orca';
const DEFAULT_APP = process.env.GEMINI_DESKTOP_APP || 'com.google.GeminiMacOS';
const DEFAULT_RPC_TIMEOUT_MS = Number(process.env.GEMINI_CTL_RPC_TIMEOUT_MS || 30000);
const DEFAULT_TRANSPORT = (process.env.GEMINI_CTL_TRANSPORT || 'rpc').toLowerCase();

const SECONDARY_WINDOW_TITLE_RE =
  /^(usage limits|settings|preferences|about|account|sign in|updates?|check for updates|permissions?)$/i;

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

export function resolveOrcaRuntimePath() {
  if (process.env.ORCA_RUNTIME_JSON) {
    return process.env.ORCA_RUNTIME_JSON;
  }
  const user = process.env.USER || process.env.LOGNAME || os.userInfo().username;
  const candidates = [
    path.join(os.homedir(), 'Library', 'Application Support', 'orca', 'orca-runtime.json'),
    ...(user ? [path.join('/Users', user, 'Library', 'Application Support', 'orca', 'orca-runtime.json')] : []),
  ];
  return candidates.find((c) => fs.existsSync(c)) || candidates[0];
}

export function loadOrcaRuntime(metaPath = resolveOrcaRuntimePath()) {
  if (!fs.existsSync(metaPath)) return null;
  try {
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    const unixTransport = (meta.transports || []).find((t) => t.kind === 'unix');
    if (!unixTransport?.endpoint || !meta.authToken) return null;
    return {
      endpoint: unixTransport.endpoint,
      authToken: meta.authToken,
      runtimeId: meta.runtimeId || null,
      metaPath,
    };
  } catch {
    return null;
  }
}

export function callOrcaRpc(method, params = {}, { timeoutMs = DEFAULT_RPC_TIMEOUT_MS, metaPath } = {}) {
  const runtime = loadOrcaRuntime(metaPath);
  if (!runtime) {
    return Promise.reject(
      new Error(`Orca runtime metadata not found or invalid (${metaPath || resolveOrcaRuntimePath()}).`)
    );
  }
  return new Promise((resolve, reject) => {
    const sock = net.createConnection(runtime.endpoint);
    let buffer = '';
    let settled = false;

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        sock.destroy();
        reject(new Error(`Orca RPC timeout after ${timeoutMs}ms for ${method}`));
      }
    }, timeoutMs);

    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        sock.end();
      } catch {}
      if (err) reject(err);
      else resolve(value);
    };

    sock.setEncoding('utf8');
    sock.on('connect', () => {
      const payload = {
        id: crypto.randomUUID(),
        authToken: runtime.authToken,
        method,
        ...(params !== undefined ? { params } : {}),
      };
      sock.write(`${JSON.stringify(payload)}\n`);
    });

    sock.on('data', (chunk) => {
      buffer += chunk;
      let idx;
      while ((idx = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (!line) continue;
        let frame;
        try {
          frame = JSON.parse(line);
        } catch {
          finish(new Error(`Invalid JSON frame from Orca runtime for ${method}.`));
          return;
        }
        if (frame._keepalive) {
          timer.refresh();
          continue;
        }
        if (!frame.ok) {
          finish(new Error(`Orca RPC ${method} returned error: ${JSON.stringify(frame.error || frame)}`));
          return;
        }
        finish(null, frame.result);
        return;
      }
    });

    sock.on('error', (err) => {
      finish(new Error(`Orca RPC socket error (${err.code || err.message}) for ${method}`));
    });

    sock.on('close', () => {
      if (!settled) {
        finish(new Error(`Orca runtime closed socket before responding to ${method}.`));
      }
    });
  });
}

export function pickMainGeminiWindow(windows = []) {
  if (!Array.isArray(windows) || windows.length === 0) return null;

  const scored = windows.map((w) => {
    const title = String(w.title || '').trim();
    const width = Number(w.width || 0);
    const height = Number(w.height || 0);
    const area = width * height;
    const isSecondaryTitle = SECONDARY_WINDOW_TITLE_RE.test(title);
    const isSmallDialog = width > 0 && height > 0 && width <= 760 && height <= 680;
    const isGeminiTitle = /^gemini\b/i.test(title);

    let score = 0;
    if (!w.isMinimized) score += 200;
    if (!w.isOffscreen) score += 100;
    if (w.isMain === true) score += 250;
    if (isGeminiTitle) score += 180;
    if (isSecondaryTitle) score -= 500;
    if (isSmallDialog) score -= 220;
    // Prefer largest primary workspace window (e.g. 1800x1130 vs 700x600 settings)
    score += Math.min(300, Math.round(area / 10000));
    return { w, score };
  });

  scored.sort((a, b) => b.score - a.score);
  return scored[0]?.w || null;
}

function isRetryableError(err) {
  const msg = String(err?.message || '').toLowerCase();
  return (
    msg.includes('timeout') ||
    msg.includes('timed out') ||
    msg.includes('etimedout') ||
    msg.includes('econnreset') ||
    msg.includes('closed socket') ||
    msg.includes('epipe')
  );
}

function isStaleWindowError(err) {
  const msg = String(err?.message || '').toLowerCase();
  return (
    msg.includes('window') &&
    (msg.includes('not found') || msg.includes('invalid') || msg.includes('closed') || msg.includes('no matching'))
  );
}

function isBackgroundUnavailableError(err) {
  const msg = String(err?.message || '').toLowerCase();
  return msg.includes('background_unavailable') || msg.includes('on another space');
}

export class OrcaComputerBackend {
  constructor({
    orcaBin = DEFAULT_ORCA_BIN,
    app = DEFAULT_APP,
    windowId = null,
    session = 'gemini-desktop-ctl',
    transport = DEFAULT_TRANSPORT,
    timeoutMs = DEFAULT_RPC_TIMEOUT_MS,
    restoreWindow = process.env.GEMINI_CTL_RESTORE_WINDOW === '1',
  } = {}) {
    this.orcaBin = orcaBin;
    this.app = app;
    this.explicitWindowId = windowId != null ? Number(windowId) : null;
    this.windowId = this.explicitWindowId;
    this.session = session;
    this.timeoutMs = timeoutMs;
    this.restoreWindow = Boolean(restoreWindow);
    this.transport = transport === 'cli' ? 'cli' : (loadOrcaRuntime() ? 'rpc' : 'cli');
  }

  _runCli(subcommand, args = [], { stdin = null, timeoutMs = this.timeoutMs } = {}) {
    const fullArgs = ['computer', subcommand, ...args, '--json'];
    let raw;
    try {
      raw = execFileSync(this.orcaBin, fullArgs, {
        encoding: 'utf8',
        input: stdin ?? undefined,
        timeout: timeoutMs,
        maxBuffer: 16 * 1024 * 1024,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (err) {
      const stderr = err.stderr ? String(err.stderr).trim() : '';
      const stdout = err.stdout ? String(err.stdout).trim() : '';
      throw new Error(`orca computer ${subcommand} failed: ${stderr || stdout || err.message}`);
    }

    const parsed = JSON.parse(raw);
    if (!parsed.ok) {
      throw new Error(`orca computer ${subcommand} returned error: ${JSON.stringify(parsed.error || parsed)}`);
    }
    return parsed.result;
  }

  async _callRpcWithRetry(method, params, { timeoutMs = this.timeoutMs, retries = 2 } = {}) {
    let lastErr;
    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        return await callOrcaRpc(method, params, { timeoutMs });
      } catch (err) {
        lastErr = err;
        if (attempt < retries && isRetryableError(err)) {
          await sleep(400 * (attempt + 1));
          continue;
        }
        throw err;
      }
    }
    throw lastErr;
  }

  async resolveWindowId({ forceRefresh = false } = {}) {
    if (this.explicitWindowId != null) return this.explicitWindowId;
    if (this.windowId != null && !forceRefresh) return this.windowId;
    try {
      const res = await this.listWindows();
      const picked = pickMainGeminiWindow(res?.windows || []);
      if (picked?.id != null) {
        this.windowId = Number(picked.id);
        return this.windowId;
      }
    } catch {}
    return this.windowId;
  }

  async _targetParams({ forceRefreshWindow = false } = {}) {
    const winId = await this.resolveWindowId({ forceRefresh: forceRefreshWindow });
    return {
      app: this.app,
      ...(winId != null ? { windowId: winId } : {}),
      ...(this.session ? { session: this.session } : {}),
    };
  }

  async _targetCliArgs({ forceRefreshWindow = false } = {}) {
    const winId = await this.resolveWindowId({ forceRefresh: forceRefreshWindow });
    const args = ['--app', this.app];
    if (winId != null) {
      args.push('--window-id', String(winId));
    }
    if (this.session) {
      args.push('--session', this.session);
    }
    return args;
  }

  async _withWindowRecovery(fn) {
    try {
      return await fn(false);
    } catch (err) {
      if (this.explicitWindowId == null && isStaleWindowError(err)) {
        this.windowId = null;
        return await fn(true);
      }
      throw err;
    }
  }

  async runtimeStatus() {
    if (this.transport === 'rpc') {
      return this._callRpcWithRetry('status.get', {}, { timeoutMs: 10000, retries: 1 });
    }
    const raw = execFileSync(this.orcaBin, ['status', '--json'], { encoding: 'utf8', timeout: 10000 });
    return JSON.parse(raw).result;
  }

  async capabilities() {
    if (this.transport === 'rpc') {
      return this._callRpcWithRetry('computer.capabilities', {});
    }
    return this._runCli('capabilities');
  }

  async listWindows() {
    if (this.transport === 'rpc') {
      return this._callRpcWithRetry('computer.listWindows', { app: this.app }, { timeoutMs: 15000, retries: 1 });
    }
    return this._runCli('list-windows', ['--app', this.app], { timeoutMs: 15000 });
  }

  async getAppState({ maxElements = 350, query = null } = {}) {
    const stepDownLevels = [maxElements];
    if (maxElements > 180) stepDownLevels.push(180);
    if (maxElements > 90) stepDownLevels.push(90);

    let lastErr;
    for (let i = 0; i < stepDownLevels.length; i++) {
      const limit = stepDownLevels[i];
      try {
        return await this._withWindowRecovery(async (forceRefresh) => {
          if (this.transport === 'rpc') {
            const target = await this._targetParams({ forceRefreshWindow: forceRefresh });
            return this._callRpcWithRetry(
              'computer.getAppState',
              {
                ...target,
                noScreenshot: true,
                maxElements: limit,
                ...(query ? { query } : {}),
              },
              { timeoutMs: this.timeoutMs, retries: i === 0 ? 1 : 0 }
            );
          }
          const args = [
            ...(await this._targetCliArgs({ forceRefreshWindow: forceRefresh })),
            '--no-screenshot',
            '--max-elements',
            String(limit),
          ];
          if (query) args.push('--query', query);
          return this._runCli('get-app-state', args);
        });
      } catch (err) {
        lastErr = err;
        if (i < stepDownLevels.length - 1 && isRetryableError(err)) {
          await sleep(350);
          continue;
        }
        throw err;
      }
    }
    throw lastErr;
  }

  async _withCrossSpaceFallback(actionFn) {
    try {
      return await actionFn(false);
    } catch (err) {
      if (this.restoreWindow && isBackgroundUnavailableError(err)) {
        return await actionFn(true);
      }
      throw err;
    }
  }

  async clickElement(elementIndex) {
    return this._withCrossSpaceFallback((restoreWindow) =>
      this._withWindowRecovery(async (forceRefresh) => {
        if (this.transport === 'rpc') {
          const target = await this._targetParams({ forceRefreshWindow: forceRefresh });
          return this._callRpcWithRetry('computer.click', {
            ...target,
            noScreenshot: true,
            treeDiff: true,
            elementIndex: Number(elementIndex),
            ...(restoreWindow ? { restoreWindow: true } : {}),
          });
        }
        const args = [
          ...(await this._targetCliArgs({ forceRefreshWindow: forceRefresh })),
          '--no-screenshot',
          '--element-index',
          String(elementIndex),
          ...(restoreWindow ? ['--restore-window'] : []),
        ];
        return this._runCli('click', args);
      })
    );
  }

  async setValue(elementIndex, text) {
    return this._withWindowRecovery(async (forceRefresh) => {
      if (this.transport === 'rpc') {
        const target = await this._targetParams({ forceRefreshWindow: forceRefresh });
        return this._callRpcWithRetry('computer.setValue', {
          ...target,
          noScreenshot: true,
          treeDiff: true,
          elementIndex: Number(elementIndex),
          value: String(text),
        });
      }
      const args = [
        ...(await this._targetCliArgs({ forceRefreshWindow: forceRefresh })),
        '--no-screenshot',
        '--element-index',
        String(elementIndex),
        '--value-stdin',
      ];
      return this._runCli('set-value', args, { stdin: text });
    });
  }

  async pasteText(text) {
    return this._withWindowRecovery(async (forceRefresh) => {
      if (this.transport === 'rpc') {
        const target = await this._targetParams({ forceRefreshWindow: forceRefresh });
        return this._callRpcWithRetry('computer.pasteText', {
          ...target,
          noScreenshot: true,
          treeDiff: true,
          text: String(text),
        });
      }
      const args = [
        ...(await this._targetCliArgs({ forceRefreshWindow: forceRefresh })),
        '--no-screenshot',
        '--text-stdin',
      ];
      return this._runCli('paste-text', args, { stdin: text });
    });
  }

  async pressKey(key) {
    return this._withWindowRecovery(async (forceRefresh) => {
      if (this.transport === 'rpc') {
        const target = await this._targetParams({ forceRefreshWindow: forceRefresh });
        return this._callRpcWithRetry('computer.pressKey', {
          ...target,
          noScreenshot: true,
          treeDiff: true,
          key: String(key),
        });
      }
      const args = [
        ...(await this._targetCliArgs({ forceRefreshWindow: forceRefresh })),
        '--no-screenshot',
        '--key',
        key,
      ];
      return this._runCli('press-key', args);
    });
  }

  async hotkey(keyCombo) {
    return this._withWindowRecovery(async (forceRefresh) => {
      if (this.transport === 'rpc') {
        const target = await this._targetParams({ forceRefreshWindow: forceRefresh });
        return this._callRpcWithRetry('computer.hotkey', {
          ...target,
          noScreenshot: true,
          treeDiff: true,
          key: String(keyCombo),
        });
      }
      const args = [
        ...(await this._targetCliArgs({ forceRefreshWindow: forceRefresh })),
        '--no-screenshot',
        '--key',
        keyCombo,
      ];
      return this._runCli('hotkey', args);
    });
  }
}
