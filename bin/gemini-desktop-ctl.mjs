#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  OrcaComputerBackend,
  pickMainGeminiWindow,
  resolveOrcaRuntimePath,
} from '../src/backends/orca-computer.mjs';
import {
  parseTree,
  findNewChatButton,
  findModeButton,
  findInputBox,
  findSendButton,
  findModelButton,
  extractModelOptions,
  isGenerating,
  detectApprovalPrompt,
  detectSessionError,
  extractSidebarChats,
  extractConversationTurns,
  extractFirstUserHeading,
  extractLastReply,
} from '../src/tree-parser.mjs';
import { loadRegistry, saveRegistry, upsertAgent, listAgents, getAgent, clearAgents } from '../src/registry.mjs';
import { withUiLock } from '../src/lock.mjs';
import { requestTelegramConfirmation } from '../src/telegram-confirm.mjs';
import { discoverPlugins, resolvePlugin, execPlugin } from '../src/plugins.mjs';

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

const BOOLEAN_FLAGS = new Set([
  'json',
  'wait',
  'new-chat',
  'chat',
  'return-to-prev',
  'all',
  'all-namespaces',
  'sync',
  'read',
  'notify-approval',
  'tg-confirm',
  'notify-done',
  'no-auto-retry',
  'completed-only',
  'yes',
  'restore-window',
  'with-history',
  'help',
  'h',
]);

function parseArgs(argv) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') {
      positional.push(...argv.slice(i + 1));
      break;
    }
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const eqIdx = key.indexOf('=');
      if (eqIdx !== -1) {
        flags[key.slice(0, eqIdx)] = key.slice(eqIdx + 1);
        continue;
      }
      if (BOOLEAN_FLAGS.has(key)) {
        flags[key] = true;
        continue;
      }
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) {
        flags[key] = true;
      } else {
        flags[key] = next;
        i++;
      }
    } else {
      positional.push(a);
    }
  }
  return { command: positional[0] || 'help', args: positional.slice(1), flags };
}

function sendTgNotify(msg, topic = 'Reports & General') {
  const tgNotify = process.env.TG_NOTIFY_BIN || path.join(os.homedir(), '.local', 'bin', 'tg-notify');
  try {
    execFileSync(tgNotify, ['--topic', topic, msg], { stdio: 'ignore', timeout: 15000 });
    return true;
  } catch {
    return false;
  }
}

function notifyApproval(windowTitle, buttons, topic = 'Reports & General') {
  const labels = buttons.map((b) => b.label).join(', ');
  const msg = `Gemini Desktop menunggu persetujuan di "${windowTitle}": [${labels}]. Silakan review dan klik manual.`;
  return sendTgNotify(msg, topic);
}

function notifyError(windowTitle, message, retries, topic = 'Reports & General') {
  const msg = `Gemini Desktop session error di "${windowTitle}" setelah ${retries}x retry: ${message}`;
  return sendTgNotify(msg, topic);
}

function notifyDone(summary, topic = 'Reports & General') {
  return sendTgNotify(summary, topic);
}

function createBackend(flags) {
  const backendName = flags.backend || process.env.GEMINI_CTL_BACKEND || 'orca';
  if (backendName !== 'orca') {
    throw new Error(`Unsupported backend "${backendName}". Available: orca`);
  }
  return new OrcaComputerBackend({
    windowId: flags['window-id'] ? Number(flags['window-id']) : null,
    transport: flags.transport || process.env.GEMINI_CTL_TRANSPORT || 'rpc',
    timeoutMs: flags['rpc-timeout'] ? Number(flags['rpc-timeout']) : undefined,
    restoreWindow: Boolean(flags['restore-window'] || process.env.GEMINI_CTL_RESTORE_WINDOW === '1'),
  });
}

async function getSnapshot(backend, maxElements = 350) {
  const res = await backend.getAppState({ maxElements });
  const snap = res.snapshot;
  const nodes = parseTree(snap.treeText || '');
  return { snap, nodes };
}

function out(data, asJson) {
  if (asJson) {
    console.log(JSON.stringify(data, null, 2));
  } else if (typeof data === 'string') {
    console.log(data);
  } else {
    console.log(JSON.stringify(data, null, 2));
  }
}

function inspectGeminiProcess() {
  try {
    const raw = execFileSync('ps', ['-eo', 'pid,pcpu,pmem,etime,comm'], { encoding: 'utf8', timeout: 5000 });
    const lines = raw.split('\n');
    for (const line of lines) {
      if (line.includes('/Applications/Gemini.app/Contents/MacOS/Gemini')) {
        const parts = line.trim().split(/\s+/);
        const pid = Number(parts[0]);
        const cpuPct = Number(parts[1]);
        const memPct = Number(parts[2]);
        const elapsed = parts[3];
        return { running: true, pid, cpuPct, memPct, elapsed, highCpuWarning: cpuPct >= 80 };
      }
    }
    return { running: false };
  } catch (err) {
    return { running: null, error: err.message };
  }
}

function inspectLockFile() {
  const lockPath =
    process.env.GEMINI_CTL_LOCK ||
    path.join(os.homedir(), '.config', 'gemini-desktop-ctl', 'ui.lock');
  if (!fs.existsSync(lockPath)) return { present: false, path: lockPath };
  try {
    const info = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    const ageMs = Date.now() - Date.parse(info.acquiredAt || 0);
    let pidAlive = false;
    try {
      process.kill(info.pid, 0);
      pidAlive = true;
    } catch (e) {
      pidAlive = e.code === 'EPERM';
    }
    return { present: true, path: lockPath, ...info, ageMs, pidAlive };
  } catch (err) {
    return { present: true, path: lockPath, parseError: err.message };
  }
}

async function openModelPopoverWithRetry(backend) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const before = await getSnapshot(backend, 400);
    const modelBtn = findModelButton(before.nodes);
    if (!modelBtn) {
      await sleep(400);
      continue;
    }
    await backend.clickElement(modelBtn.index);
    await sleep(700);
    const after = await getSnapshot(backend, 400);
    const options = extractModelOptions(after.nodes, before.nodes);
    if (options.length > 0) {
      return { modelBtn, options };
    }
    try { await backend.pressKey('Escape'); } catch {}
    await sleep(400);
  }
  return { modelBtn: findModelButton((await getSnapshot(backend, 400)).nodes), options: [] };
}

async function listModelsInternal(backend) {
  const { modelBtn, options } = await openModelPopoverWithRetry(backend);
  if (!modelBtn) throw new Error('Could not find "Choose model" button in Gemini Desktop.');
  try { await backend.pressKey('Escape'); } catch {}
  await sleep(200);
  return { currentModel: modelBtn.currentModel, models: options };
}

async function setModelInternal(backend, query) {
  const q = String(query || '').trim().toLowerCase();
  if (!q) throw new Error('Model name is required.');
  const initialBtn = findModelButton((await getSnapshot(backend, 400)).nodes);
  if (!initialBtn) throw new Error('Could not find "Choose model" button in Gemini Desktop.');
  if (initialBtn.currentModel.toLowerCase() === q) {
    return { changed: false, previousModel: initialBtn.currentModel, currentModel: initialBtn.currentModel };
  }

  const { modelBtn, options } = await openModelPopoverWithRetry(backend);
  const match =
    options.find((o) => o.name.toLowerCase() === q) ||
    options.find((o) => o.name.toLowerCase().includes(q) || o.description.toLowerCase().includes(q)) ||
    null;

  if (!match) {
    try { await backend.pressKey('Escape'); } catch {}
    const avail = options.map((o) => o.name).join(', ') || '(none detected)';
    throw new Error(`No model matched "${query}". Available: ${avail}`);
  }

  await backend.clickElement(match.index);
  await sleep(600);
  const verify = await getSnapshot(backend, 350);
  const afterBtn = findModelButton(verify.nodes);
  return {
    changed: (modelBtn?.currentModel || initialBtn.currentModel) !== (afterBtn?.currentModel || match.name),
    previousModel: modelBtn?.currentModel || initialBtn.currentModel,
    currentModel: afterBtn?.currentModel || match.name,
    selectedOption: match,
  };
}

function isStaleElementError(err) {
  return /stale|element_not_found|element_not_clickable/i.test(String(err?.message || err || ''));
}

async function ensureNewChatMode(backend, mode = 'task') {
  const targetMode = String(mode || 'task').trim().toLowerCase() === 'chat' ? 'chat' : 'task';
  for (let attempt = 0; attempt < 2; attempt++) {
    const { nodes } = await getSnapshot(backend, 350);
    const modeBtn = findModeButton(nodes, targetMode);
    if (!modeBtn) {
      return { mode: targetMode, found: false, changed: false };
    }
    if (modeBtn.selected) {
      return { mode: targetMode, found: true, changed: false, elementIndex: modeBtn.index };
    }
    try {
      await backend.clickElement(modeBtn.index);
      await sleep(350);
      return { mode: targetMode, found: true, changed: true, elementIndex: modeBtn.index };
    } catch (err) {
      if (attempt === 0 && isStaleElementError(err)) {
        await sleep(250);
        continue;
      }
      throw err;
    }
  }
  return { mode: targetMode, found: false, changed: false };
}

async function switchToChatTitle(backend, query, preferredIndex = null) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const { nodes } = await getSnapshot(backend, 120);
    const chats = extractSidebarChats(nodes);
    let match = null;
    if (query) {
      const q = query.toLowerCase();
      match =
        chats.find((c) => c.title.toLowerCase() === q) ||
        chats.find((c) => c.title.toLowerCase().includes(q)) ||
        null;
    }
    if (!match && preferredIndex != null) {
      match = chats.find((c) => c.index === preferredIndex) || null;
    }
    if (!match) {
      throw new Error(`No sidebar chat matched "${query}" (index: ${preferredIndex}).`);
    }
    if (!match.selected) {
      try {
        await backend.clickElement(match.index);
        await sleep(550);
      } catch (err) {
        if (attempt === 0 && isStaleElementError(err)) {
          await sleep(250);
          continue;
        }
        throw err;
      }
    }
    return match;
  }
}

async function fillAndSubmitPrompt(backend, inputNode, prompt) {
  let currentInput = inputNode;
  let filled = false;
  if (currentInput.flags.some((f) => f.toLowerCase() === 'settable')) {
    try {
      await backend.setValue(currentInput.index, prompt);
      await sleep(200);
      filled = true;
    } catch {
      // Failed setValue can invalidate Orca's snapshot element indices; refresh before clicking.
      await sleep(200);
      const refreshed = await getSnapshot(backend, 350);
      currentInput = findInputBox(refreshed.nodes) || currentInput;
    }
  }
  if (!filled) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await backend.clickElement(currentInput.index);
        break;
      } catch (err) {
        if (attempt === 0 && isStaleElementError(err)) {
          await sleep(250);
          const refreshed = await getSnapshot(backend, 350);
          const nextInput = findInputBox(refreshed.nodes);
          if (!nextInput) throw err;
          currentInput = nextInput;
          continue;
        }
        throw err;
      }
    }
    await sleep(200);
    await backend.pasteText(prompt);
    await sleep(250);
  }

  for (let attempt = 0; attempt < 2; attempt++) {
    const afterFill = await getSnapshot(backend, 250);
    const sendBtn = findSendButton(afterFill.nodes);
    try {
      if (sendBtn) {
        await backend.clickElement(sendBtn.index);
      } else {
        const freshInput = findInputBox(afterFill.nodes);
        if (freshInput) await backend.clickElement(freshInput.index);
        await sleep(100);
        await backend.pressKey('Return');
      }
      return;
    } catch (err) {
      if (attempt === 0 && isStaleElementError(err)) {
        await sleep(250);
        continue;
      }
      throw err;
    }
  }
}

function normalizeForMatch(s) {
  return String(s || '').toLowerCase().replace(/\s+/g, ' ').trim();
}

function syncRegistryWithSidebar(chats, { namespace = 'default', allNamespaces = false } = {}) {
  const reg = loadRegistry();
  const now = new Date().toISOString();
  const claimedIndices = new Set();
  const matchedAgentKeys = new Set();

  const targetAgents = reg.agents.filter((a) => allNamespaces || (a.namespace || 'default') === namespace);
  const allAgents = reg.agents;

  for (const agent of allAgents) {
    const key = `${agent.namespace || 'default'}/${agent.id}`;
    let match = null;
    for (const titleCand of [agent.chatTitle, agent.initialTitle].filter(Boolean)) {
      if (titleCand.startsWith('(pending:')) continue;
      const q = titleCand.toLowerCase();
      match = chats.find((c) => !claimedIndices.has(c.index) && c.title.toLowerCase() === q) || null;
      if (match) break;
    }
    if (match) {
      claimedIndices.add(match.index);
      matchedAgentKeys.add(key);
      if (allNamespaces || (agent.namespace || 'default') === namespace) {
        agent.chatTitle = match.title;
        agent.sidebarIndex = match.index;
        agent.selected = match.selected;
        agent.status = match.inProgress ? 'running' : (agent.status === 'running' || agent.status === 'spawning' || agent.status === 'missing' ? 'completed' : agent.status);
        agent.updatedAt = now;
      }
    }
  }

  for (const agent of targetAgents) {
    const key = `${agent.namespace || 'default'}/${agent.id}`;
    if (matchedAgentKeys.has(key)) continue;
    const preSet = new Set((agent.preExistingTitles || []).map((t) => t.toLowerCase()));
    let match = null;
    if (agent.sidebarIndex != null) {
      const byIdx = chats.find((c) => c.index === agent.sidebarIndex && !claimedIndices.has(c.index)) || null;
      if (byIdx && !preSet.has(byIdx.title.toLowerCase())) {
        match = byIdx;
      }
    }
    if (match) {
      claimedIndices.add(match.index);
      matchedAgentKeys.add(key);
      agent.chatTitle = match.title;
      agent.sidebarIndex = match.index;
      agent.selected = match.selected;
      agent.status = match.inProgress ? 'running' : (agent.status === 'running' || agent.status === 'spawning' || agent.status === 'missing' ? 'completed' : agent.status);
      agent.updatedAt = now;
    }
  }

  const unmatched = targetAgents.filter((a) => !matchedAgentKeys.has(`${a.namespace || 'default'}/${a.id}`));
  if (unmatched.length === 1) {
    const agent = unmatched[0];
    const preSet = new Set((agent.preExistingTitles || []).map((t) => t.toLowerCase()));
    const unownedNew = chats.filter((c) => !claimedIndices.has(c.index) && !preSet.has(c.title.toLowerCase()));
    if (unownedNew.length === 1) {
      const match = unownedNew[0];
      claimedIndices.add(match.index);
      matchedAgentKeys.add(`${agent.namespace || 'default'}/${agent.id}`);
      agent.chatTitle = match.title;
      agent.sidebarIndex = match.index;
      agent.selected = match.selected;
      agent.status = match.inProgress ? 'running' : 'completed';
      agent.updatedAt = now;
    }
  }

  const stillMissing = [];
  for (const agent of targetAgents) {
    const key = `${agent.namespace || 'default'}/${agent.id}`;
    if (!matchedAgentKeys.has(key)) {
      if (agent.status === 'running' || agent.status === 'spawning') agent.status = 'missing';
      stillMissing.push(agent);
    }
  }

  saveRegistry(reg);
  return {
    agents: allNamespaces ? reg.agents : reg.agents.filter((a) => (a.namespace || 'default') === namespace),
    missingAgents: stillMissing,
    claimedIndices,
  };
}

async function healMissingAgents(backend, { namespace = 'default', allNamespaces = false } = {}) {
  const { nodes } = await getSnapshot(backend, 350);
  const chats = extractSidebarChats(nodes);
  const syncRes = syncRegistryWithSidebar(chats, { namespace, allNamespaces });
  if (syncRes.missingAgents.length === 0) return syncRes.agents;

  const prevSelected = chats.find((c) => c.selected)?.title || null;
  const reg = loadRegistry();
  const missingKeys = new Set(syncRes.missingAgents.map((a) => `${a.namespace || 'default'}/${a.id}`));
  const targets = reg.agents.filter((a) => missingKeys.has(`${a.namespace || 'default'}/${a.id}`));

  const candidates = chats
    .slice(0, 12)
    .filter((c) => !syncRes.claimedIndices.has(c.index));

  for (const cand of candidates) {
    if (targets.every((t) => t._healed)) break;
    const remaining = targets.filter((t) => !t._healed);
    if (remaining.every((t) => (t.preExistingTitles || []).some((p) => p.toLowerCase() === cand.title.toLowerCase()))) {
      continue;
    }
    try {
      await backend.clickElement(cand.index);
      await sleep(500);
      const snap = await getSnapshot(backend, 350);
      const userHeading = normalizeForMatch(extractFirstUserHeading(snap.nodes));
      if (!userHeading) continue;
      for (const t of remaining) {
        const preview = normalizeForMatch(t.promptPreview);
        if (preview && (userHeading.includes(preview.slice(0, 35)) || preview.includes(userHeading.slice(0, 35)))) {
          t.chatTitle = cand.title;
          t.sidebarIndex = cand.index;
          t.status = cand.inProgress || isGenerating(snap.nodes) ? 'running' : 'completed';
          t.updatedAt = new Date().toISOString();
          t._healed = true;
          break;
        }
      }
    } catch {}
  }

  for (const t of targets) delete t._healed;
  saveRegistry(reg);

  if (prevSelected) {
    try { await switchToChatTitle(backend, prevSelected); } catch {}
  }

  return allNamespaces ? reg.agents : reg.agents.filter((a) => (a.namespace || 'default') === namespace);
}

async function handleApprovalGate(backend, snap, approval, { notify = false, tgConfirm = false, topic = 'Reports & General' } = {}) {
  if (tgConfirm) {
    const res = await requestTelegramConfirmation({
      windowTitle: snap.window?.title || 'Gemini',
      buttons: approval.buttons,
      topic,
    });
    if (res.decision === 'approve' && approval.buttons[0]) {
      return withUiLock('tg-confirm-click', async () => {
        const fresh = await getSnapshot(backend, 300);
        const freshApproval = detectApprovalPrompt(fresh.nodes);
        const target = freshApproval.buttons[0];
        if (target) {
          await backend.clickElement(target.index);
          await sleep(500);
          return { resolved: true, decision: 'approve', reqId: res.reqId };
        }
        return { resolved: false, decision: 'button_gone', reqId: res.reqId };
      });
    }
    return { resolved: false, decision: res.decision, reqId: res.reqId };
  }
  const notified = notify ? notifyApproval(snap.window?.title || 'Gemini', approval.buttons, topic) : false;
  return { resolved: false, decision: 'pending', notified };
}

async function waitUntilDone(
  backend,
  { timeoutMs = 120000, pollMs = 1500, notify = false, tgConfirm = false, notifyDone: shouldNotifyDone = false, topic = 'Reports & General', maxRetries = 2 } = {}
) {
  const deadline = Date.now() + timeoutMs;
  let sawGenerating = false;
  let retries = 0;

  while (Date.now() < deadline) {
    const { snap, nodes } = await getSnapshot(backend, 350);

    const approval = detectApprovalPrompt(nodes);
    if (approval.pending) {
      const gate = await handleApprovalGate(backend, snap, approval, { notify, tgConfirm, topic });
      if (gate.resolved) continue;
      return {
        status: 'awaiting_approval',
        windowTitle: snap.window?.title || '',
        approval,
        retries,
        ...gate,
      };
    }

    const sessionErr = detectSessionError(nodes);
    if (sessionErr.hasError) {
      if (retries < maxRetries && sessionErr.retryButton) {
        retries += 1;
        await withUiLock(`auto-retry:${retries}`, async () => {
          const fresh = await getSnapshot(backend, 350);
          const freshErr = detectSessionError(fresh.nodes);
          if (freshErr.retryButton) {
            await backend.clickElement(freshErr.retryButton.index);
          }
        });
        sawGenerating = false;
        await sleep(1500 * retries);
        continue;
      }
      const notified = notify ? notifyError(snap.window?.title || 'Gemini', sessionErr.message || 'Session failed', retries, topic) : false;
      return {
        status: 'failed',
        windowTitle: snap.window?.title || '',
        retries,
        sessionError: sessionErr,
        notified,
      };
    }

    const busy = isGenerating(nodes);
    if (busy) {
      sawGenerating = true;
    } else if (sawGenerating || Date.now() > deadline - timeoutMs + 3000) {
      const reply = extractLastReply(nodes);
      const winTitle = snap.window?.title || 'Gemini';
      const notifiedDone = shouldNotifyDone
        ? notifyDone(`Gemini Desktop selesai di "${winTitle}".`, topic)
        : false;
      return {
        status: 'completed',
        windowTitle: winTitle,
        retries,
        notifiedDone,
        reply: reply ? reply.text : null,
      };
    }
    await sleep(pollMs);
  }

  const notifiedDone = shouldNotifyDone
    ? notifyDone(`Gemini Desktop wait timeout setelah ${Math.round(timeoutMs / 1000)}s.`, topic)
    : false;
  return { status: 'timeout', retries, notifiedDone };
}

async function main() {
  const { command, args, flags } = parseArgs(process.argv.slice(2));
  const asJson = Boolean(flags.json);
  const namespace = flags.namespace || process.env.GEMINI_CTL_NAMESPACE || 'default';
  const allNamespaces = Boolean(flags['all-namespaces']);
  const maxRetries = flags['no-auto-retry'] ? 0 : (flags['max-retries'] != null ? Number(flags['max-retries']) : 2);
  const notifyTopic = flags.topic || process.env.GEMINI_CTL_NOTIFY_TOPIC || 'Reports & General';

  if (command === 'help' || command === '-h' || command === '--help' || flags.help || flags.h) {
    console.log(`gemini-desktop-ctl — Concurrency-Safe High-Level CLI & Multi-Agent Tracker for Gemini Desktop

Diagnostics & Single-Chat Commands:
  gemini-desktop-ctl doctor [--json]
  gemini-desktop-ctl status [--window-id <id>] [--transport rpc|cli] [--rpc-timeout <ms>] [--json]
  gemini-desktop-ctl list-models [--json]
  gemini-desktop-ctl set-model <helium|neon|carbon|...> [--json]
  gemini-desktop-ctl list-chats [--json]
  gemini-desktop-ctl switch-chat "<query>" [--json]
  gemini-desktop-ctl new-chat [--json]
  gemini-desktop-ctl send "<prompt>" [--new-chat] [--model <name>] [--wait] [--timeout <ms>] [--notify-approval | --tg-confirm] [--notify-done] [--topic "<name>"] [--max-retries <n> | --no-auto-retry] [--json]
  gemini-desktop-ctl wait [--timeout <ms>] [--notify-approval | --tg-confirm] [--notify-done] [--topic "<name>"] [--max-retries <n> | --no-auto-retry] [--json]
  gemini-desktop-ctl read-reply [--json]
  gemini-desktop-ctl retry [--json]

Multi-Agent Orchestration Commands (Concurrency-Safe via UI Lock + Namespace Isolation + Self-Healing Tracker):
  gemini-desktop-ctl spawn [--namespace <ns>] [--name <id>] [--model <name>] "<prompt>" [--return-to-prev] [--json]
  gemini-desktop-ctl agents [--namespace <ns> | --all-namespaces] [--sync] [--json]
  gemini-desktop-ctl rename-agent <old-id> <new-id> [--namespace <ns>] [--json]
  gemini-desktop-ctl poll [<id> | --all] [--namespace <ns>] [--timeout <ms>] [--read] [--notify-approval | --tg-confirm] [--notify-done] [--topic "<name>"] [--return-to "<title>"] [--json]
  gemini-desktop-ctl read <id> [--namespace <ns>] [--return-to "<title>"] [--json]
  gemini-desktop-ctl clear-agents [--namespace <ns> | --all-namespaces] [--completed-only] [--json]`);
    process.exit(0);
  }

  const backend = createBackend(flags);

  if (command === 'doctor') {
    const warnings = [];
    const geminiProc = inspectGeminiProcess();
    if (!geminiProc.running) warnings.push('Gemini.app is not running.');
    if (geminiProc.highCpuWarning) {
      warnings.push(`Gemini.app CPU is very high (${geminiProc.cpuPct}%) — restart Gemini Desktop (Cmd+Q) if AX calls time out.`);
    }
    const lock = inspectLockFile();
    if (lock.present && !lock.pidAlive) {
      warnings.push(`Stale ui.lock detected (dead PID ${lock.pid}); next command will auto-clean it.`);
    }

    const t0 = Date.now();
    let orcaStatus = null;
    let orcaErr = null;
    try {
      orcaStatus = await backend.runtimeStatus();
    } catch (e) {
      orcaErr = e.message;
      warnings.push(`Orca runtime check failed: ${e.message}`);
    }
    const orcaLatencyMs = Date.now() - t0;

    let windows = [];
    let selectedWindow = null;
    let windowErr = null;
    try {
      const wRes = await backend.listWindows();
      windows = wRes?.windows || [];
      selectedWindow = pickMainGeminiWindow(windows);
      if (windows.length > 1) {
        warnings.push(`Multiple Gemini windows open (${windows.length}); auto-selecting main window #${selectedWindow?.id} (${selectedWindow?.width}x${selectedWindow?.height}).`);
      }
    } catch (e) {
      windowErr = e.message;
      warnings.push(`listWindows failed: ${e.message}`);
    }

    let probe = null;
    const t1 = Date.now();
    try {
      const { snap, nodes } = await getSnapshot(backend, 250);
      probe = {
        ok: true,
        latencyMs: Date.now() - t1,
        windowId: snap.window?.id,
        windowTitle: snap.window?.title,
        elementCount: snap.elementCount,
        hasInputBox: Boolean(findInputBox(nodes)),
        hasNewChatButton: Boolean(findNewChatButton(nodes)),
        sidebarChatCount: extractSidebarChats(nodes).length,
      };
    } catch (e) {
      probe = { ok: false, latencyMs: Date.now() - t1, error: e.message };
      warnings.push(`getAppState probe failed: ${e.message}`);
    }

    const report = {
      ok: Boolean(!orcaErr && !windowErr && probe?.ok && !geminiProc.highCpuWarning),
      transport: backend.transport,
      orcaRuntimePath: resolveOrcaRuntimePath(),
      orca: orcaErr ? { ok: false, error: orcaErr } : { ok: true, latencyMs: orcaLatencyMs, appVersion: orcaStatus?.appVersion },
      geminiProcess: geminiProc,
      uiLock: lock,
      windows: windows.map((w) => ({ id: w.id, title: w.title, width: w.width, height: w.height, isMinimized: w.isMinimized })),
      selectedMainWindowId: selectedWindow?.id ?? null,
      probe,
      warnings,
    };
    out(report, asJson);
    if (!report.ok) process.exit(1);
    return;
  }

  if (command === 'status') {
    const { snap, nodes } = await getSnapshot(backend, 350);
    const chats = extractSidebarChats(nodes);
    const activeChat = chats.find((c) => c.selected) || null;
    const approval = detectApprovalPrompt(nodes);
    const modelBtn = findModelButton(nodes);
    const payload = {
      ok: true,
      backend: 'orca',
      transport: backend.transport,
      resolvedWindowId: backend.windowId,
      window: {
        id: snap.window?.id,
        title: snap.window?.title,
        width: snap.window?.width,
        height: snap.window?.height,
      },
      activeChat,
      currentModel: modelBtn?.currentModel || null,
      generating: isGenerating(nodes),
      approvalPending: approval.pending,
      approvalButtons: approval.buttons,
      sessionError: detectSessionError(nodes),
      elementCount: snap.elementCount,
      hasInputBox: Boolean(findInputBox(nodes)),
      hasNewChatButton: Boolean(findNewChatButton(nodes)),
    };
    if (flags['with-history']) {
      payload.chats = chats;
      payload.turns = extractConversationTurns(nodes);
    }
    out(payload, asJson);
    return;
  }

  if (command === 'retry') {
    const res = await withUiLock('retry', async ({ waitedMs }) => {
      const { snap, nodes } = await getSnapshot(backend, 350);
      const err = detectSessionError(nodes);
      if (!err.retryButton) {
        return { ok: false, action: 'retry', error: 'No "Try again" button detected.', sessionError: err, windowTitle: snap.window?.title || '', waitedMs };
      }
      await backend.clickElement(err.retryButton.index);
      await sleep(600);
      return { ok: true, action: 'retry', clickedElement: err.retryButton.index, windowTitle: snap.window?.title || '', waitedMs };
    });
    out(res, asJson);
    if (!res.ok) process.exit(1);
    return;
  }

  if (command === 'approve') {
    const chatQuery = flags.chat && typeof flags.chat === 'string' ? flags.chat : (args.join(' ').trim() || null);
    const tgConfirm = Boolean(flags['tg-confirm']);
    const directYes = Boolean(flags.yes);
    const returnTo = flags['return-to'] || null;

    const res = await withUiLock(`approve:${chatQuery || 'active'}`, async ({ waitedMs }) => {
      let prevChat = null;
      if (chatQuery) {
        const before = await getSnapshot(backend, 350);
        prevChat = extractSidebarChats(before.nodes).find((c) => c.selected)?.title || null;
        await switchToChatTitle(backend, chatQuery);
      }

      const { snap, nodes } = await getSnapshot(backend, 350);
      const approval = detectApprovalPrompt(nodes);
      const windowTitle = snap.window?.title || '';

      if (!approval.pending) {
        if (returnTo || (flags['return-to-prev'] && prevChat)) {
          try { await switchToChatTitle(backend, returnTo || prevChat); } catch {}
        }
        return { ok: false, action: 'approve', status: 'no_approval_pending', windowTitle, waitedMs };
      }

      if (directYes) {
        let clicked = null;
        for (let attempt = 0; attempt < 2; attempt++) {
          const cur = attempt === 0 ? { nodes } : await getSnapshot(backend, 350);
          const curAp = detectApprovalPrompt(cur.nodes);
          const target = curAp.buttons[0];
          if (!target) break;
          try {
            await backend.clickElement(target.index);
            await sleep(600);
            clicked = target;
            break;
          } catch (err) {
            if (attempt === 0 && isStaleElementError(err)) {
              await sleep(250);
              continue;
            }
            throw err;
          }
        }
        if (returnTo || (flags['return-to-prev'] && prevChat)) {
          try { await switchToChatTitle(backend, returnTo || prevChat); } catch {}
        }
        return { ok: Boolean(clicked), action: 'approve', decision: 'approve', clicked, windowTitle, waitedMs };
      }

      if (tgConfirm) {
        const gate = await requestTelegramConfirmation({
          windowTitle,
          buttons: approval.buttons,
          topic: notifyTopic,
        });
        let clicked = null;
        if (gate.decision === 'approve') {
          const fresh = await getSnapshot(backend, 350);
          const freshAp = detectApprovalPrompt(fresh.nodes);
          if (freshAp.buttons[0]) {
            await backend.clickElement(freshAp.buttons[0].index);
            await sleep(600);
            clicked = freshAp.buttons[0];
          }
        }
        if (returnTo || (flags['return-to-prev'] && prevChat)) {
          try { await switchToChatTitle(backend, returnTo || prevChat); } catch {}
        }
        return { ok: gate.decision === 'approve' && Boolean(clicked), action: 'approve', ...gate, clicked, windowTitle, waitedMs };
      }

      if (returnTo || (flags['return-to-prev'] && prevChat)) {
        try { await switchToChatTitle(backend, returnTo || prevChat); } catch {}
      }
      return { ok: true, action: 'approve', status: 'awaiting_confirmation', buttons: approval.buttons, windowTitle, waitedMs };
    });

    out(res, asJson);
    if (!res.ok) process.exit(1);
    return;
  }

  if (command === 'list-models') {
    const res = await withUiLock('list-models', async ({ waitedMs }) => {
      const data = await listModelsInternal(backend);
      return { ok: true, ...data, waitedMs };
    });
    if (asJson) {
      out(res, true);
    } else {
      console.log(`Current model: ${res.currentModel}`);
      for (const m of res.models) {
        console.log(`${m.selected ? '*' : ' '} ${m.name} — ${m.description}`);
      }
    }
    return;
  }

  if (command === 'set-model') {
    const target = args.join(' ').trim();
    if (!target) throw new Error('Usage: gemini-desktop-ctl set-model <helium|neon|carbon|...>');
    const res = await withUiLock(`set-model:${target}`, async ({ waitedMs }) => {
      const data = await setModelInternal(backend, target);
      return { ok: true, ...data, waitedMs };
    });
    out(res, asJson);
    return;
  }

  if (command === 'list-chats') {
    const { nodes } = await getSnapshot(backend, 350);
    const chats = extractSidebarChats(nodes);
    if (asJson) {
      out({ ok: true, count: chats.length, chats }, true);
    } else {
      for (const c of chats) {
        const mark = c.selected ? '*' : ' ';
        const state = c.inProgress ? ' [In progress]' : '';
        console.log(`${mark} [#${c.index}] ${c.title}${state}`);
      }
    }
    return;
  }

  if (command === 'switch-chat') {
    const query = args.join(' ').trim();
    if (!query) throw new Error('Usage: gemini-desktop-ctl switch-chat "<query>"');
    const result = await withUiLock(`switch-chat:${query}`, async ({ waitedMs }) => {
      const match = await switchToChatTitle(backend, query);
      const outObj = { ok: true, switchedTo: match.title, elementIndex: match.index, waitedMs };
      if (flags['with-history']) {
        await sleep(300);
        const { snap, nodes } = await getSnapshot(backend, 350);
        const chats = extractSidebarChats(nodes);
        const modelBtn = findModelButton(nodes);
        outObj.windowTitle = snap.window?.title || '';
        outObj.activeChat = chats.find((c) => c.selected) || { title: match.title, selected: true };
        outObj.currentModel = modelBtn?.currentModel || null;
        outObj.generating = isGenerating(nodes);
        outObj.approvalPending = detectApprovalPrompt(nodes).pending;
        outObj.chats = chats;
        outObj.turns = extractConversationTurns(nodes);
      }
      return outObj;
    });
    out(result, asJson);
    return;
  }

  if (command === 'new-chat') {
    const result = await withUiLock('new-chat', async ({ waitedMs }) => {
      const { nodes } = await getSnapshot(backend, 350);
      const btn = findNewChatButton(nodes);
      if (!btn) throw new Error('Could not find "New chat" button in Gemini Desktop.');
      await backend.clickElement(btn.index);
      await sleep(500);
      const modeRes = await ensureNewChatMode(backend, flags.chat ? 'chat' : 'task');
      return { ok: true, action: 'new-chat', mode: modeRes.mode, modeChanged: modeRes.changed, clickedElement: btn.index, waitedMs };
    });
    out(result, asJson);
    return;
  }

  if (command === 'rename-agent') {
    const [oldId, newId] = args;
    if (!oldId || !newId) throw new Error('Usage: gemini-desktop-ctl rename-agent <old-id> <new-id> [--namespace <ns>]');
    const res = await withUiLock(`rename-agent:${namespace}:${oldId}`, async () => {
      const reg = loadRegistry();
      const target = reg.agents.find((a) => a.id === oldId && (a.namespace || 'default') === namespace);
      if (!target) throw new Error(`Tracked agent "${namespace}/${oldId}" not found.`);
      if (reg.agents.some((a) => a.id === newId && (a.namespace || 'default') === namespace)) {
        throw new Error(`Agent "${namespace}/${newId}" already exists.`);
      }
      target.id = newId;
      target.updatedAt = new Date().toISOString();
      saveRegistry(reg);
      return { ok: true, namespace, oldId, newId, agent: target };
    });
    out(res, asJson);
    return;
  }

  if (command === 'spawn') {
    const prompt = args.join(' ').trim();
    if (!prompt) throw new Error('Usage: gemini-desktop-ctl spawn [--namespace <ns>] [--name <id>] [--model <name>] "<prompt>"');

    const result = await withUiLock(`spawn:${namespace}:${flags.name || 'auto'}`, async ({ waitedMs }) => {
      const before = await getSnapshot(backend, 350);
      const beforeChats = extractSidebarChats(before.nodes);
      const prevChat = beforeChats.find((c) => c.selected)?.title || null;
      const preExistingTitles = beforeChats.slice(0, 25).map((c) => c.title);
      const beforeTitleSet = new Set(beforeChats.map((c) => c.title));
      const beforeIndexSet = new Set(beforeChats.map((c) => c.index));

      const existing = listAgents({ namespace });
      const id = flags.name || `sub-${existing.length + 1}`;

      const newBtn = findNewChatButton(before.nodes);
      if (!newBtn) throw new Error('Could not find "New chat" button in Gemini Desktop.');
      await backend.clickElement(newBtn.index);
      await sleep(600);
      await ensureNewChatMode(backend, flags.chat ? 'chat' : 'task');

      let modelUsed = null;
      if (flags.model) {
        const mRes = await setModelInternal(backend, flags.model);
        modelUsed = mRes.currentModel;
      } else {
        const freshM = findModelButton((await getSnapshot(backend, 250)).nodes);
        modelUsed = freshM?.currentModel || null;
      }

      const fresh = await getSnapshot(backend, 350);
      const input = findInputBox(fresh.nodes);
      if (!input) throw new Error('Could not find text entry area after clicking New chat.');
      await fillAndSubmitPrompt(backend, input, prompt);

      let resolvedTitle = null;
      let resolvedIndex = null;
      let resolvedInProgress = true;
      const titleDeadline = Date.now() + 8000;
      while (Date.now() < titleDeadline) {
        await sleep(800);
        const cur = await getSnapshot(backend, 350);
        const curChats = extractSidebarChats(cur.nodes);
        const brandNewByTitle = curChats.find((c) => !beforeTitleSet.has(c.title));
        const brandNewByIdx = curChats.find((c) => !beforeIndexSet.has(c.index));
        const selected = curChats.find((c) => c.selected && !beforeTitleSet.has(c.title));
        const candidate = brandNewByTitle || selected || brandNewByIdx;
        if (candidate && candidate.title && !/^new chat$/i.test(candidate.title)) {
          resolvedTitle = candidate.title;
          resolvedIndex = candidate.index;
          resolvedInProgress = candidate.inProgress || isGenerating(cur.nodes);
          break;
        }
      }

      const record = upsertAgent(
        {
          id,
          namespace,
          model: modelUsed,
          sidebarIndex: resolvedIndex,
          initialTitle: resolvedTitle,
          chatTitle: resolvedTitle || `(pending:${id})`,
          preExistingTitles,
          promptPreview: prompt.slice(0, 140),
          status: resolvedInProgress ? 'running' : 'completed',
          reply: null,
        },
        { namespace }
      );

      if (flags['return-to-prev'] && prevChat) {
        try {
          await switchToChatTitle(backend, prevChat);
        } catch {}
      }

      return { ok: true, agent: record, waitedMs, returnedTo: flags['return-to-prev'] ? prevChat : null };
    });

    out(result, asJson);
    return;
  }

  if (command === 'agents') {
    let agents;
    if (flags.sync) {
      agents = await withUiLock(`sync:${namespace}`, async () =>
        healMissingAgents(backend, { namespace, allNamespaces })
      );
    } else {
      agents = listAgents({ namespace, allNamespaces });
    }

    if (asJson) {
      out({ ok: true, namespace: allNamespaces ? '*' : namespace, count: agents.length, agents }, true);
    } else if (agents.length === 0) {
      console.log('(no tracked subagents)');
    } else {
      for (const a of agents) {
        const rep = a.reply ? ` (reply: ${a.reply.length} chars)` : '';
        const mod = a.model ? ` [${a.model}]` : '';
        console.log(`- [${a.namespace || 'default'}/${a.id}]${mod} ${a.status.toUpperCase()} | #${a.sidebarIndex ?? '?'} "${a.chatTitle}"${rep}`);
      }
    }
    return;
  }

  if (command === 'poll') {
    const targetId = flags.all ? null : args[0];
    if (!flags.all && !targetId) {
      throw new Error('Usage: gemini-desktop-ctl poll (<id> | --all) [--namespace <ns>] [--timeout <ms>] [--read] [--return-to "<title>"]');
    }

    const timeoutMs = flags.timeout ? Number(flags.timeout) : 120000;
    const deadline = Date.now() + timeoutMs;

    while (Date.now() < deadline) {
      const agents = await withUiLock(`poll-sync:${namespace}`, async () =>
        healMissingAgents(backend, { namespace })
      );

      const tracked = targetId ? agents.filter((a) => a.id === targetId) : agents;
      if (tracked.length === 0) {
        throw new Error(targetId ? `Tracked agent "${namespace}/${targetId}" not found.` : `No tracked agents in namespace "${namespace}".`);
      }

      const stillRunning = tracked.filter((a) => a.status === 'running' || a.status === 'spawning');
      if (stillRunning.length === 0) {
        let anyReopened = false;
        let anyAwaitingApproval = false;
        const shouldInspect = Boolean(flags.read || flags['notify-approval'] || flags['tg-confirm']);
        if (shouldInspect) {
          for (const a of tracked) {
            if (a.sidebarIndex != null || (a.chatTitle && !a.chatTitle.startsWith('(pending:'))) {
              try {
                let matched = null;
                let reply = null;
                let retries = a.retryCount || 0;
                let finalStatus = 'completed';
                let lastError = null;
                let pendingApproval = null;

                await withUiLock(`poll-inspect:${namespace}:${a.id}`, async () => {
                  matched = await switchToChatTitle(backend, a.chatTitle, a.sidebarIndex);
                  for (let attempt = 0; attempt < 12; attempt++) {
                    const snapRes = await getSnapshot(backend, 350);
                    const approval = detectApprovalPrompt(snapRes.nodes);
                    if (approval.pending) {
                      pendingApproval = { snap: snapRes.snap, approval };
                      finalStatus = 'awaiting_approval';
                      break;
                    }
                    const sErr = detectSessionError(snapRes.nodes);
                    if (sErr.hasError) {
                      if (retries < maxRetries && sErr.retryButton) {
                        retries += 1;
                        await backend.clickElement(sErr.retryButton.index);
                        await sleep(1500 * retries);
                        continue;
                      }
                      finalStatus = 'failed';
                      lastError = sErr.message || 'Session ended unexpectedly';
                      break;
                    }
                    reply = extractLastReply(snapRes.nodes);
                    if (reply && !isGenerating(snapRes.nodes)) break;
                    await sleep(800);
                  }
                });

                if (pendingApproval) {
                  const gate = await handleApprovalGate(
                    backend,
                    pendingApproval.snap,
                    pendingApproval.approval,
                    { notify: Boolean(flags['notify-approval']), tgConfirm: Boolean(flags['tg-confirm']), topic: notifyTopic }
                  );
                  if (gate.resolved) {
                    finalStatus = 'running';
                    anyReopened = true;
                  } else {
                    anyAwaitingApproval = true;
                  }
                }

                upsertAgent(
                  {
                    id: a.id,
                    namespace,
                    chatTitle: matched ? matched.title : a.chatTitle,
                    sidebarIndex: matched ? matched.index : a.sidebarIndex,
                    reply: finalStatus === 'completed' ? (reply?.text || null) : null,
                    retryCount: retries,
                    lastError,
                    status: finalStatus,
                  },
                  { namespace }
                );
              } catch (e) {
                upsertAgent({ id: a.id, namespace, readError: e.message }, { namespace });
              }
            }
          }
          if (flags['return-to']) {
            await withUiLock(`poll-return:${namespace}`, async () => {
              try {
                await switchToChatTitle(backend, flags['return-to']);
              } catch {}
            });
          }
        }

        if (anyReopened) {
          await sleep(1500);
          continue;
        }

        const finalAgents = targetId ? [getAgent(targetId, { namespace })] : listAgents({ namespace });
        if (anyAwaitingApproval) {
          out({ ok: false, namespace, status: 'awaiting_approval', agents: finalAgents }, asJson);
          process.exit(2);
        }
        const summary = finalAgents.map((a) => `${a.id}=${a.status}`).join(', ');
        const notifiedDone = flags['notify-done']
          ? notifyDone(`Gemini Desktop poll [${namespace}] selesai: ${summary}`, notifyTopic)
          : false;
        out({ ok: true, namespace, status: 'completed', notifiedDone, agents: finalAgents }, asJson);
        return;
      }

      await sleep(1500);
    }

    const finalAgents = targetId ? [getAgent(targetId, { namespace })] : listAgents({ namespace });
    const summary = finalAgents.map((a) => `${a.id}=${a.status}`).join(', ');
    const notifiedDone = flags['notify-done']
      ? notifyDone(`Gemini Desktop poll [${namespace}] timeout (${Math.round(timeoutMs / 1000)}s): ${summary}`, notifyTopic)
      : false;
    out({ ok: false, namespace, status: 'timeout', notifiedDone, agents: finalAgents }, asJson);
    process.exit(124);
  }

  if (command === 'read') {
    const id = args[0];
    if (!id) throw new Error('Usage: gemini-desktop-ctl read <id> [--namespace <ns>] [--return-to "<title>"]');
    let agent = getAgent(id, { namespace });
    if (!agent) throw new Error(`Tracked agent "${namespace}/${id}" not found.`);

    const res = await withUiLock(`read:${namespace}:${id}`, async ({ waitedMs }) => {
      await healMissingAgents(backend, { namespace });
      agent = getAgent(id, { namespace });
      const matched = await switchToChatTitle(backend, agent.chatTitle, agent.sidebarIndex);
      let reply = null;
      let snap = null;
      let nodes = [];
      let retries = agent.retryCount || 0;
      let finalStatus = null;
      let lastError = null;
      for (let attempt = 0; attempt < 10; attempt++) {
        const s = await getSnapshot(backend, 350);
        snap = s.snap;
        nodes = s.nodes;
        const sErr = detectSessionError(nodes);
        if (sErr.hasError) {
          if (retries < maxRetries && sErr.retryButton) {
            retries += 1;
            await backend.clickElement(sErr.retryButton.index);
            await sleep(1500 * retries);
            continue;
          }
          finalStatus = 'failed';
          lastError = sErr.message || 'Session ended unexpectedly';
          break;
        }
        reply = extractLastReply(nodes);
        if (reply && !isGenerating(nodes)) break;
        await sleep(700);
      }
      const updated = upsertAgent(
        {
          id: agent.id,
          namespace,
          chatTitle: matched.title,
          sidebarIndex: matched.index,
          reply: finalStatus === 'failed' ? null : (reply?.text || null),
          retryCount: retries,
          lastError,
          status: finalStatus || (isGenerating(nodes) ? 'running' : 'completed'),
        },
        { namespace }
      );
      if (flags['return-to']) {
        try {
          await switchToChatTitle(backend, flags['return-to']);
        } catch {}
      }
      return { ok: Boolean(reply), agent: updated, waitedMs, windowTitle: snap?.window?.title || '' };
    });

    if (asJson) {
      out(res, true);
    } else {
      console.log(res.agent?.reply || '(no reply found)');
    }
    return;
  }

  if (command === 'clear-agents') {
    const res = await withUiLock(`clear:${namespace}`, async () =>
      clearAgents({ namespace, allNamespaces, completedOnly: Boolean(flags['completed-only']) })
    );
    out({ ok: true, namespace: allNamespaces ? '*' : namespace, ...res }, asJson);
    return;
  }

  if (command === 'send') {
    const prompt = args.join(' ').trim();
    if (!prompt) throw new Error('Usage: gemini-desktop-ctl send "<prompt>" [--new-chat] [--model <name>] [--wait]');

    const sent = await withUiLock('send', async ({ waitedMs }) => {
      if (flags['new-chat']) {
        const { nodes } = await getSnapshot(backend, 350);
        const btn = findNewChatButton(nodes);
        if (!btn) throw new Error('Could not find "New chat" button in Gemini Desktop.');
        await backend.clickElement(btn.index);
        await sleep(600);
        await ensureNewChatMode(backend, flags.chat ? 'chat' : 'task');
      }

      if (flags.model) {
        await setModelInternal(backend, flags.model);
      }

      const { nodes } = await getSnapshot(backend, 350);
      const input = findInputBox(nodes);
      if (!input) throw new Error('Could not find text entry area in Gemini Desktop.');
      await fillAndSubmitPrompt(backend, input, prompt);
      return { ok: true, action: 'sent', newChat: Boolean(flags['new-chat']), model: flags.model || null, promptLength: prompt.length, waitedMs };
    });

    if (!flags.wait) {
      out(sent, asJson);
      return;
    }

    await sleep(800);
    const waitResult = await waitUntilDone(backend, {
      timeoutMs: flags.timeout ? Number(flags.timeout) : 120000,
      notify: Boolean(flags['notify-approval']),
      tgConfirm: Boolean(flags['tg-confirm']),
      notifyDone: Boolean(flags['notify-done']),
      topic: notifyTopic,
      maxRetries,
    });
    out({ ok: waitResult.status === 'completed', ...waitResult }, asJson);
    if (waitResult.status === 'awaiting_approval') process.exit(2);
    if (waitResult.status === 'failed') process.exit(3);
    if (waitResult.status === 'timeout') process.exit(124);
    return;
  }

  if (command === 'wait') {
    const waitResult = await waitUntilDone(backend, {
      timeoutMs: flags.timeout ? Number(flags.timeout) : 120000,
      notify: Boolean(flags['notify-approval']),
      tgConfirm: Boolean(flags['tg-confirm']),
      notifyDone: Boolean(flags['notify-done']),
      topic: notifyTopic,
      maxRetries,
    });
    out({ ok: waitResult.status === 'completed', ...waitResult }, asJson);
    if (waitResult.status === 'awaiting_approval') process.exit(2);
    if (waitResult.status === 'failed') process.exit(3);
    if (waitResult.status === 'timeout') process.exit(124);
    return;
  }

  if (command === 'read-reply') {
    const { snap, nodes } = await getSnapshot(backend, 350);
    const reply = extractLastReply(nodes);
    if (asJson) {
      out({ ok: Boolean(reply), windowTitle: snap.window?.title || '', reply }, true);
    } else {
      console.log(reply ? reply.text : '(no assistant reply found)');
    }
    return;
  }

  if (command === 'plugins') {
    const plugins = discoverPlugins();
    if (asJson) {
      out({ ok: true, count: plugins.length, plugins }, true);
    } else if (plugins.length === 0) {
      console.log('(no external plugins found in ~/.config/gemini-desktop-ctl/plugins or PATH)');
    } else {
      for (const p of plugins) {
        console.log(`- ${p.name} (${p.path})`);
      }
    }
    return;
  }

  const plugin = resolvePlugin(command);
  if (plugin) {
    const rawRest = process.argv.slice(3);
    const exitCode = execPlugin(plugin, rawRest, process.argv[1]);
    process.exit(exitCode);
  }

  throw new Error(`Unknown command "${command}". Run "gemini-desktop-ctl --help".`);
}

main().catch((err) => {
  console.error(JSON.stringify({ ok: false, error: err.message }));
  process.exit(1);
});
