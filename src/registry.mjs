import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const DEFAULT_PATH =
  process.env.GEMINI_CTL_REGISTRY ||
  path.join(os.homedir(), '.config', 'gemini-desktop-ctl', 'agents.json');

/** Throws on an unreadable file: treating it as empty would make the next save wipe it. */
export function loadRegistry(filePath = DEFAULT_PATH) {
  let raw;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return { agents: [] };
    throw e;
  }
  let agents;
  try {
    agents = JSON.parse(raw).agents;
  } catch {}
  if (!Array.isArray(agents)) {
    throw new Error(`Agent registry ${filePath} is unreadable. Fix it or move it away; nothing was changed.`);
  }
  return { agents };
}

export function saveRegistry(data, filePath = DEFAULT_PATH) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2) + '\n');
  fs.renameSync(tmpPath, filePath);
}

export function upsertAgent(agent, { namespace = 'default', filePath = DEFAULT_PATH } = {}) {
  const reg = loadRegistry(filePath);
  const ns = agent.namespace || namespace || 'default';
  const idx = reg.agents.findIndex((a) => a.id === agent.id && (a.namespace || 'default') === ns);
  const now = new Date().toISOString();
  if (idx >= 0) {
    reg.agents[idx] = { ...reg.agents[idx], ...agent, namespace: ns, updatedAt: now };
  } else {
    reg.agents.push({ namespace: ns, createdAt: now, updatedAt: now, ...agent });
  }
  saveRegistry(reg, filePath);
  return reg.agents.find((a) => a.id === agent.id && (a.namespace || 'default') === ns);
}

export function listAgents({ namespace = 'default', allNamespaces = false, filePath = DEFAULT_PATH } = {}) {
  const reg = loadRegistry(filePath);
  if (allNamespaces) return reg.agents;
  return reg.agents.filter((a) => (a.namespace || 'default') === namespace);
}

export function getAgent(id, { namespace = 'default', filePath = DEFAULT_PATH } = {}) {
  const reg = loadRegistry(filePath);
  return reg.agents.find((a) => a.id === id && (a.namespace || 'default') === namespace) || null;
}

export function clearAgents({ namespace = 'default', allNamespaces = false, completedOnly = false, filePath = DEFAULT_PATH } = {}) {
  const reg = loadRegistry(filePath);
  const before = reg.agents.length;
  reg.agents = reg.agents.filter((a) => {
    const inScope = allNamespaces || (a.namespace || 'default') === namespace;
    if (!inScope) return true;
    if (completedOnly && a.status !== 'completed') return true;
    return false;
  });
  saveRegistry(reg, filePath);
  return { removed: before - reg.agents.length, remaining: reg.agents.length };
}
