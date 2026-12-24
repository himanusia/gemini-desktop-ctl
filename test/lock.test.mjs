import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { ROOT, sleep, until } from './helpers.mjs';

const { withUiLock } = await import(path.join(ROOT, 'src', 'lock.mjs'));
const tmp = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gdc-lock-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, 'ui.lock');
};
const deadPid = () => Number(execFileSync(process.execPath, ['-p', 'process.pid'], { encoding: 'utf8' }));
const ago = (ms) => new Date(Date.now() - ms).toISOString();

test('a slow but living owner keeps the lock', async (t) => {
  const lockPath = tmp(t);
  const owner = spawn('/bin/sleep', ['30']);
  t.after(() => owner.kill());
  await sleep(1100);
  fs.writeFileSync(lockPath, JSON.stringify({ pid: owner.pid, label: 'spawn', acquiredAt: ago(0) }));
  await assert.rejects(withUiLock('x', async () => {}, { lockPath, timeoutMs: 800, staleMs: 1 }), /Timed out/);
  assert.equal(JSON.parse(fs.readFileSync(lockPath, 'utf8')).pid, owner.pid);
});

test('a dead owner loses the lock', async (t) => {
  const lockPath = tmp(t);
  fs.writeFileSync(lockPath, JSON.stringify({ pid: deadPid(), acquiredAt: ago(1000) }));
  assert.equal(await withUiLock('x', async () => 'ran', { lockPath, timeoutMs: 3000 }), 'ran');
  assert.equal(fs.existsSync(lockPath), false);
});

test('a recycled PID does not keep a dead lock alive', async (t) => {
  const lockPath = tmp(t);
  // This very process is alive but started long after the lock was taken.
  fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, acquiredAt: ago(3600_000), token: 'old' }));
  assert.equal(await withUiLock('x', async () => 'ran', { lockPath, timeoutMs: 3000, staleMs: Infinity }), 'ran');
});

test('many processes stealing one dead lock still run one at a time', async (t) => {
  const lockPath = tmp(t);
  const trace = lockPath + '.trace';
  fs.writeFileSync(trace, '');
  fs.writeFileSync(lockPath, JSON.stringify({ pid: deadPid(), acquiredAt: ago(1000) }));
  const code = `import fs from 'node:fs';
    const { withUiLock } = await import(${JSON.stringify(path.join(ROOT, 'src', 'lock.mjs'))});
    await withUiLock('w', async () => {
      fs.appendFileSync(${JSON.stringify(trace)}, '<');
      await new Promise((r) => setTimeout(r, 40));
      fs.appendFileSync(${JSON.stringify(trace)}, '>');
    }, { lockPath: ${JSON.stringify(lockPath)} });`;
  const done = Array.from({ length: 12 }, () => new Promise((r) => spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: 'inherit' }).on('exit', r)));
  assert.deepEqual(await Promise.all(done), Array(12).fill(0));
  assert.equal(fs.readFileSync(trace, 'utf8'), '<>'.repeat(12));
});
