import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const DEFAULT_LOCK_PATH =
  process.env.GEMINI_CTL_LOCK ||
  path.join(os.homedir(), '.config', 'gemini-desktop-ctl', 'ui.lock');

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function isPidAlive(pid) {
  if (!pid || typeof pid !== 'number') return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

export async function withUiLock(label, fn, { lockPath = DEFAULT_LOCK_PATH, timeoutMs = 90000, staleMs = 90000 } = {}) {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const deadline = Date.now() + timeoutMs;
  let acquired = false;
  const startedWait = Date.now();

  while (Date.now() < deadline) {
    try {
      const fd = fs.openSync(lockPath, 'wx');
      const payload = JSON.stringify({
        pid: process.pid,
        label,
        acquiredAt: new Date().toISOString(),
      });
      fs.writeFileSync(fd, payload);
      fs.closeSync(fd);
      acquired = true;
      break;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      // Check for stale lock (dead PID or exceeded staleMs)
      try {
        const raw = fs.readFileSync(lockPath, 'utf8');
        const info = JSON.parse(raw);
        const age = Date.now() - Date.parse(info.acquiredAt || 0);
        if (!isPidAlive(info.pid) || age > staleMs) {
          fs.rmSync(lockPath, { force: true });
          continue;
        }
      } catch {
        // Lock file may have just been removed or partially written
      }
      await sleep(150 + Math.floor(Math.random() * 100));
    }
  }

  if (!acquired) {
    throw new Error(`Timed out after ${timeoutMs}ms waiting for UI lock (${lockPath}) for "${label}".`);
  }

  const waitedMs = Date.now() - startedWait;
  try {
    return await fn({ waitedMs });
  } finally {
    try {
      const raw = fs.readFileSync(lockPath, 'utf8');
      const info = JSON.parse(raw);
      if (info.pid === process.pid) {
        fs.rmSync(lockPath, { force: true });
      }
    } catch {}
  }
}
