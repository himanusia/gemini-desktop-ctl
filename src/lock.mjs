import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const DEFAULT_LOCK_PATH =
  process.env.GEMINI_CTL_LOCK ||
  path.join(os.homedir(), '.config', 'gemini-desktop-ctl', 'ui.lock');

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/** True while the process that took the lock still runs. A newer process that got the same PID does not count. */
export function isLockOwnerAlive({ pid, acquiredAt } = {}) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
  } catch (e) {
    if (e.code !== 'EPERM') return false;
  }
  try {
    const started = Date.parse(
      execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' }, timeout: 5000 })
    );
    // lstart has whole seconds.
    if (started > Date.parse(acquiredAt) + 1000) return false;
  } catch {}
  return true;
}

function readLock(lockPath) {
  try {
    return fs.readFileSync(lockPath, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
}

function isDead(raw) {
  try {
    return !isLockOwnerAlive(JSON.parse(raw));
  } catch {
    return true;
  }
}

/** Creates `file` with its content in one step, so nobody can see it half written. */
function createExclusive(file, content) {
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmp, content);
  try {
    fs.linkSync(tmp, file);
    return true;
  } catch (e) {
    if (e.code === 'EEXIST') return false;
    throw e;
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

/** Removes a dead owner's lock. The guard file stops two waiters from removing each other's fresh lock. */
function removeDeadLock(lockPath) {
  const guard = `${lockPath}.steal`;
  if (!createExclusive(guard, '')) {
    try {
      if (Date.now() - fs.statSync(guard).mtimeMs > 10000) fs.rmSync(guard, { force: true });
    } catch {}
    return;
  }
  try {
    const raw = readLock(lockPath);
    if (raw !== null && isDead(raw)) fs.rmSync(lockPath, { force: true });
  } finally {
    fs.rmSync(guard, { force: true });
  }
}

/** Runs `fn` while holding the cross-process UI lock. A living owner is never pushed out, however slow it is. */
export async function withUiLock(label, fn, { lockPath = DEFAULT_LOCK_PATH, timeoutMs = 240000 } = {}) {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const startedWait = Date.now();
  const token = crypto.randomUUID();
  let mine;
  const tryAcquire = () => {
    mine = JSON.stringify({ pid: process.pid, label, acquiredAt: new Date().toISOString(), token });
    return createExclusive(lockPath, mine);
  };

  let checked = null;
  while (!tryAcquire()) {
    const raw = readLock(lockPath);
    if (raw !== null && raw !== checked) {
      if (isDead(raw)) {
        removeDeadLock(lockPath);
        continue;
      }
      checked = raw;
    } else if (raw !== null) {
      // Same owner as last time: a PID probe is enough, no need to run ps again.
      try {
        process.kill(JSON.parse(raw).pid, 0);
      } catch (e) {
        if (e.code !== 'EPERM') checked = null;
      }
    }
    if (Date.now() - startedWait > timeoutMs) {
      throw new Error(`Timed out after ${timeoutMs}ms waiting for UI lock (${lockPath}) for "${label}". Held by ${raw}.`);
    }
    await sleep(150 + Math.floor(Math.random() * 100));
  }

  try {
    return await fn({ waitedMs: Date.now() - startedWait });
  } finally {
    if (readLock(lockPath) === mine) fs.rmSync(lockPath, { force: true });
  }
}
