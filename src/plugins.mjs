import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const PLUGIN_PREFIX = 'gemini-desktop-ctl-';
export const DEFAULT_PLUGIN_DIR = path.join(os.homedir(), '.config', 'gemini-desktop-ctl', 'plugins');

function isExecutableFile(filePath) {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile()) return false;
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function getPluginSearchDirs() {
  const dirs = [];
  if (process.env.GEMINI_CTL_PLUGIN_DIR) {
    dirs.push(process.env.GEMINI_CTL_PLUGIN_DIR);
  }
  dirs.push(DEFAULT_PLUGIN_DIR);
  dirs.push(path.join(os.homedir(), '.local', 'bin'));
  for (const dir of String(process.env.PATH || '').split(path.delimiter)) {
    if (dir && !dirs.includes(dir)) dirs.push(dir);
  }
  return dirs;
}

export function discoverPlugins() {
  const found = new Map();
  for (const dir of getPluginSearchDirs()) {
    if (!dir || !fs.existsSync(dir)) continue;
    let entries = [];
    try {
      entries = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.startsWith(PLUGIN_PREFIX)) continue;
      const name = entry.slice(PLUGIN_PREFIX.length);
      if (!name || found.has(name)) continue;
      const fullPath = path.join(dir, entry);
      if (isExecutableFile(fullPath)) {
        found.set(name, { name, command: entry, path: fullPath });
      }
    }
  }
  return Array.from(found.values()).sort((a, b) => a.name.localeCompare(b.name));
}

export function resolvePlugin(name) {
  if (!name || !/^[a-zA-Z0-9_-]+$/.test(name)) return null;
  const binName = `${PLUGIN_PREFIX}${name}`;
  for (const dir of getPluginSearchDirs()) {
    const fullPath = path.join(dir, binName);
    if (isExecutableFile(fullPath)) {
      return { name, command: binName, path: fullPath };
    }
  }
  return null;
}

export function execPlugin(plugin, rawArgs = [], coreBinPath = '') {
  const res = spawnSync(plugin.path, rawArgs, {
    stdio: 'inherit',
    env: {
      ...process.env,
      GEMINI_CTL_BIN: coreBinPath || process.argv[1] || 'gemini-desktop-ctl',
    },
  });
  if (res.error) {
    throw res.error;
  }
  return res.status ?? 0;
}
