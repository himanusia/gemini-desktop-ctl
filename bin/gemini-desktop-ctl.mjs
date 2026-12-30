#!/usr/bin/env node
import { execFileSync, spawn as spawnProcess } from 'node:child_process';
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
  pickApproveButton,
  detectInteractiveQuestion,
  detectSessionError,
  extractSidebarChats,
  extractConversationTurns,
  extractFirstUserHeading,
  extractLastReply,
} from '../src/tree-parser.mjs';
import { loadRegistry, saveRegistry, upsertAgent, listAgents, getAgent, clearAgents } from '../src/registry.mjs';
import { withUiLock, isLockOwnerAlive } from '../src/lock.mjs';
import { requestTelegramConfirmation } from '../src/telegram-confirm.mjs';
import { waitForUser, isWindowUnavailable } from '../src/user-activity.mjs';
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
        // `--folder` may be given more than once.
        flags[key] = key === 'folder' && flags.folder ? [flags.folder, next].flat() : next;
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

function notifyApproval(chatTitle, approval, topic = 'Reports & General') {
  const asked = [approval.context, approval.buttons.map((b) => b.label).join(', ')].filter(Boolean).join(' | ');
  const msg = `Gemini Desktop menunggu persetujuan di "${chatTitle}"${asked ? `: ${asked}` : ''}. Silakan review dan klik manual.`;
  return sendTgNotify(msg, topic);
}

function notifyError(windowTitle, message, retries, topic = 'Reports & General') {
  const msg = `Gemini Desktop session error di "${windowTitle}" setelah ${retries}x retry: ${message}`;
  return sendTgNotify(msg, topic);
}

function notifyDone(summary, topic = 'Reports & General') {
  return sendTgNotify(summary, topic);
}

// Element indexes belong to an RPC session. Commands that hold the UI lock share one, so the next command can
// reuse its indexes; the others get their own, so they never renumber elements under a command that is clicking.
const LOCKED_SESSION = 'gemini-desktop-ctl-ui';
const UNLOCKED_COMMANDS = new Set(['doctor', 'status', 'read-reply']);

function createBackend(flags, command) {
  const backendName = flags.backend || process.env.GEMINI_CTL_BACKEND || 'orca';
  if (backendName !== 'orca') {
    throw new Error(`Unsupported backend "${backendName}". Available: orca`);
  }
  return new OrcaComputerBackend({
    session: UNLOCKED_COMMANDS.has(command) ? `gemini-desktop-ctl-${process.pid}` : LOCKED_SESSION,
    windowId: flags['window-id'] ? Number(flags['window-id']) : null,
    transport: flags.transport || process.env.GEMINI_CTL_TRANSPORT || 'rpc',
    timeoutMs: flags['rpc-timeout'] ? Number(flags['rpc-timeout']) : undefined,
    restoreWindow: Boolean(flags['restore-window'] || process.env.GEMINI_CTL_RESTORE_WINDOW === '1'),
  });
}

// Where these elements sit in a fresh read. Only a hint: every use checks what it actually found there.
const HINTS = { sidebar: 7, newChat: 5 };

async function getSnapshot(backend, { rootIndex = null } = {}) {
  const { snapshot: snap } = await backend.getAppState({ rootIndex });
  return parseWindow(snap);
}

function parseWindow(snap) {
  const nodes = parseTree(snap?.treeText || '');
  HINTS.sidebar = findSidebar(nodes)?.index ?? HINTS.sidebar;
  HINTS.newChat = findNewChatButton(nodes)?.index ?? HINTS.newChat;
  return { snap: snap || {}, nodes };
}

/** Clicks an element. Like every action, it returns the window as it looked right after, which can save a read. */
async function click(backend, index) {
  return parseWindow((await backend.clickElement(index)).snapshot);
}

function findSidebar(nodes) {
  return nodes.find((n) => n.role === 'list' && /sidebar/i.test(n.label)) || null;
}

/** Reads one part of the window. Falls back to the whole window when the hint is stale. */
async function readPart(backend, hint, find) {
  try {
    const part = await getSnapshot(backend, { rootIndex: hint });
    if (find(part.nodes)) return part;
  } catch (err) {
    if (!isStaleElementError(err)) throw err;
  }
  return getSnapshot(backend);
}

/** The chat list, without paying for the transcript of the open chat. */
async function readSidebar(backend) {
  const { snap, nodes } = await readPart(backend, HINTS.sidebar, findSidebar);
  const chats = extractSidebarChats(nodes);
  return { chats, openTitle: openChatTitle(snap, chats) };
}

function openChatTitle(snap, chats) {
  const selected = chats.find((c) => c.selected);
  if (selected) return selected.title;
  const title = String(snap.window?.title || '').replace(/^Gemini(\s+[—-]\s+|$)/i, '').trim();
  return title || null;
}

function out(data, asJson) {
  if (strandedFrom && data && typeof data === 'object') {
    data.warning = `Could not switch back to "${strandedFrom}"; another chat is open in Gemini now.`;
  }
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
    return { present: true, path: lockPath, ...info, ageMs, pidAlive: isLockOwnerAlive(info) };
  } catch (err) {
    return { present: true, path: lockPath, parseError: err.message };
  }
}

async function openModelPopover(backend, before) {
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) before = await getSnapshot(backend);
    const modelBtn = findModelButton(before.nodes);
    if (!modelBtn) {
      await sleep(400);
      continue;
    }
    await click(backend, modelBtn.index);
    await sleep(700);
    const after = await getSnapshot(backend);
    const options = extractModelOptions(after.nodes, before.nodes);
    if (options.length > 0) return { modelBtn, options };
    try { await backend.pressKey('Escape'); } catch {}
    await sleep(400);
  }
  return { modelBtn: findModelButton((await getSnapshot(backend)).nodes), options: [] };
}

async function listModelsInternal(backend) {
  const { modelBtn, options } = await openModelPopover(backend, await getSnapshot(backend));
  if (!modelBtn) throw new Error('Could not find "Choose model" button in Gemini Desktop.');
  try { await backend.pressKey('Escape'); } catch {}
  await sleep(200);
  return { currentModel: modelBtn.currentModel, models: options };
}

async function setModelInternal(backend, query) {
  const q = String(query || '').trim().toLowerCase();
  if (!q) throw new Error('Model name is required.');
  const before = await getSnapshot(backend);
  const previousModel = findModelButton(before.nodes)?.currentModel;
  if (!previousModel) throw new Error('Could not find "Choose model" button in Gemini Desktop.');
  if (previousModel.toLowerCase() === q) return { changed: false, previousModel, currentModel: previousModel };
  await waitForUser();

  const { options } = await openModelPopover(backend, before);
  const match =
    options.find((o) => o.name.toLowerCase() === q) ||
    options.find((o) => o.name.toLowerCase().includes(q) || o.description.toLowerCase().includes(q)) ||
    null;

  if (!match) {
    try { await backend.pressKey('Escape'); } catch {}
    const avail = options.map((o) => o.name).join(', ') || '(none detected)';
    throw new Error(`No model matched "${query}". Available: ${avail}`);
  }

  await click(backend, match.index);
  await sleep(600);
  const currentModel = findModelButton((await getSnapshot(backend)).nodes)?.currentModel || match.name;
  return { changed: previousModel !== currentModel, previousModel, currentModel, selectedOption: match };
}

function isStaleElementError(err) {
  return /stale|element_not_found|element_not_clickable|no longer in this window|changed since the last snapshot/i.test(String(err?.message || err || ''));
}

async function ensureNewChatMode(backend, mode = 'task') {
  const targetMode = String(mode || 'task').trim().toLowerCase() === 'chat' ? 'chat' : 'task';
  for (let attempt = 0; attempt < 2; attempt++) {
    const { nodes } = await getSnapshot(backend);
    const modeBtn = findModeButton(nodes, targetMode);
    if (!modeBtn) {
      return { mode: targetMode, found: false, changed: false };
    }
    if (modeBtn.selected) {
      return { mode: targetMode, found: true, changed: false, elementIndex: modeBtn.index };
    }
    try {
      await click(backend, modeBtn.index);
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

function sameTitle(a, b) {
  return normalizeForMatch(a) === normalizeForMatch(b);
}

/** "Title#2" names the second chat from the top with exactly that title; null when it names no such chat. */
function pickTwin(chats, query) {
  const [, title, n] = String(query).match(/^(.+)#(\d+)$/) || [];
  if (!title || chats.some((c) => sameTitle(c.title, query))) return null;
  const nth = Number(n) - 1;
  const row = chats.filter((c) => sameTitle(c.title, title))[nth];
  return row ? { row, nth } : null;
}

/** Exactly one chat, or an error. Guessing between two would put a message or an approval in the wrong one. */
function findChat(chats, query, { exact = false } = {}) {
  let hits = chats.filter((c) => sameTitle(c.title, query));
  if (hits.length === 0 && !exact) {
    hits = chats.filter((c) => normalizeForMatch(c.title).includes(normalizeForMatch(query)));
  }
  if (hits.length === 0) throw new Error(`No sidebar chat matched "${query}".`);
  if (hits.length > 1) {
    throw new Error(`"${query}" is ambiguous, ${hits.length} chats match: ${hits.map((c) => `"${c.title}"`).join(', ')}. Nothing was clicked. For equal titles use "Title#1" (top one), "Title#2".`);
  }
  return hits[0];
}

const transcriptKey = (nodes) => JSON.stringify(extractConversationTurns(nodes).map((t) => [t.role, t.text]));

/**
 * Clicks one sidebar row and waits until Gemini shows it as the open chat. The transcript follows a moment
 * after the sidebar, so callers that go on to read it pass `settle` to wait until the old one is gone.
 */
async function openRow(backend, row, { settle = false, nth = 0, goingBack = false } = {}) {
  if (row.selected) return row;
  // Look the row up again right before the click: every wait and read in between can change the elements.
  if (!goingBack) {
    const { chats } = await leaveChat(backend);
    if (!settle) row = findChat(chats, row.title, { exact: true });
  }
  let before = null;
  if (settle) {
    before = (await getSnapshot(backend)).nodes;
    // That read renumbered the elements. `nth` counts among chats with the same title.
    const fresh = extractSidebarChats(before).filter((c) => sameTitle(c.title, row.title))[nth];
    if (!fresh) throw new Error(`"${row.title}" is no longer in the sidebar.`);
    row = fresh;
  }
  const { nodes: after } = await click(backend, row.index);
  for (let attempt = 0; attempt < 6; attempt++) {
    await sleep(400);
    const now = (await readSidebar(backend)).chats.find((c) => c.selected);
    if (!now || !sameTitle(now.title, row.title)) continue;
    if (settle) await waitForTranscript(backend, before, after);
    return now;
  }
  throw new Error(`Clicked "${row.title}" but Gemini did not open it.`);
}

async function waitForTranscript(backend, before, nodes) {
  const oldFirst = extractFirstUserHeading(before);
  const oldKey = transcriptKey(before);
  for (let attempt = 0; ; attempt++) {
    const first = extractFirstUserHeading(nodes);
    if (first && first !== oldFirst) return;
    if (attempt === 8) break;
    await sleep(600);
    nodes = (await getSnapshot(backend)).nodes;
  }
  // Two chats can start with the same message, but they are not the same all the way down.
  if (transcriptKey(nodes) === oldKey) throw new Error('Gemini still shows the previous chat. Nothing was done.');
}

async function switchToChat(backend, query, opts = {}) {
  for (let attempt = 0; ; attempt++) {
    const { chats } = await readSidebar(backend);
    try {
      const twin = pickTwin(chats, query);
      if (twin) return await openRow(backend, twin.row, { ...opts, settle: true, nth: twin.nth });
      return await openRow(backend, findChat(chats, query, opts), opts);
    } catch (err) {
      if (attempt > 0 || !isStaleElementError(err)) throw err;
      await sleep(250);
    }
  }
}

let strandedFrom = null;
let leftChat = null;

/** Before the first switch: waits for the user to stop typing and remembers what they had open. Returns the sidebar. */
async function leaveChat(backend) {
  await waitForUser();
  const sidebar = await readSidebar(backend);
  leftChat ??= { backend, title: sidebar.openTitle };
  return sidebar;
}

/** Puts the user's chat back and returns its title. Failing does not undo the command, but `out` reports it. */
async function returnTo(backend, title) {
  if (!title) return null;
  for (let attempt = 0; attempt < 6; attempt++) {
    if (attempt > 0) await sleep(1000 * attempt);
    try {
      await switchToChat(backend, title, { exact: true, goingBack: true });
      strandedFrom = null;
      return title;
    } catch (err) {
      if (/^No sidebar chat matched|is ambiguous/.test(err.message)) break; // trying again will not help
    }
  }
  strandedFrom = title;
  return null;
}

/** Whether a user message in the transcript is this prompt. Gemini may drop its line breaks and markdown. */
function isPrompt(text, prompt) {
  const key = (s) => (normalizeForMatch(s).match(/[\p{L}\p{N}]+/gu) || []).join('') || normalizeForMatch(s);
  const [short, long] = [key(text), key(prompt)].sort((a, b) => a.length - b.length);
  return short === long || (short.length >= 30 && long.startsWith(short));
}

function userTurns(nodes) {
  return extractConversationTurns(nodes).filter((t) => t.role === 'user');
}

/**
 * A pin names the one chat a command is about: { title, firstMessage }. The first message tells chats with
 * equal titles apart and recognises a chat that Gemini renamed.
 */
function matchesPin(pin, { title, chats, nodes }) {
  const first = extractFirstUserHeading(nodes);
  const sameStart = Boolean(first && pin.firstMessage && isPrompt(first, pin.firstMessage));
  const twins = chats.filter((c) => sameTitle(c.title, pin.title)).length;
  const ok = sameTitle(title, pin.title) ? twins < 2 || !pin.firstMessage || sameStart : twins === 0 && sameStart;
  if (!ok) return false;
  pin.title = title;
  pin.firstMessage ||= first;
  return true;
}

/** Reads the open chat in full, or returns null unless it is the pinned one from start to end of the read. */
async function readPinned(backend, pin) {
  const { snap, nodes } = await getSnapshot(backend);
  const chats = extractSidebarChats(nodes);
  const title = openChatTitle(snap, chats);
  if (!matchesPin(pin, { title, chats, nodes })) return null;
  // A long transcript takes seconds to read, enough for the user to switch chats halfway.
  if (!sameTitle((await readSidebar(backend)).openTitle, title)) return null;
  return { snap, nodes, row: chats.find((c) => c.selected) || null };
}

/** Like readPinned, but opens the chat first if needed. The caller puts the previous chat back. */
async function openPinned(backend, pin) {
  const { chats, openTitle } = await readSidebar(backend);
  if (pin.nth !== undefined && !pin.firstMessage) {
    await openRow(backend, chats.filter((c) => sameTitle(c.title, pin.title))[pin.nth], { settle: true, nth: pin.nth });
    return readPinned(backend, pin);
  }
  if (sameTitle(openTitle, pin.title) || !chats.some((c) => sameTitle(c.title, pin.title))) return readPinned(backend, pin);
  await switchToChat(backend, pin.title, { exact: true, settle: true });
  return readPinned(backend, pin);
}

/**
 * A new chat is first named after its prompt and renamed later, so a caller may hold a title that is gone.
 * If it belongs to one tracked agent, returns the chat's current title. `stay` leaves that chat open.
 */
async function currentTitle(backend, query, { stay = false } = {}) {
  const { chats } = await readSidebar(backend);
  if (chats.some((c) => normalizeForMatch(c.title).includes(normalizeForMatch(query)))) return query;
  const known = loadRegistry().agents.filter((a) =>
    [a.initialTitle, a.chatTitle, `(pending:${a.id})`].some((title) => title && sameTitle(title, query))
  );
  if (known.length !== 1) return query;
  const { id, namespace = 'default' } = known[0];
  const agents = await syncAgents(backend, { namespace, find: (a) => a.id === id, stay });
  return agents.find((a) => a.id === id).chatTitle;
}

/** Pins the chat that matches `query`, or the open one. */
async function pinChat(backend, query = null, { waiting = false } = {}) {
  const picked = query && pickTwin((await readSidebar(backend)).chats, query);
  if (picked) return { title: picked.row.title, firstMessage: null, nth: picked.nth };
  if (query) query = await currentTitle(backend, query);
  const { chats, openTitle } = await readSidebar(backend);
  // Of several chats with this title, `waiting` means the only one that waits for the user.
  const twins = waiting && query ? chats.filter((c) => sameTitle(c.title, query)) : [];
  const flagged = twins.filter((c) => c.state === 'needs_attention');
  if (twins.length > 1 && flagged.length === 1) return { title: flagged[0].title, firstMessage: null, nth: twins.indexOf(flagged[0]) };
  const title = query ? findChat(chats, query).title : openTitle;
  if (!title) throw new Error('No chat is open in Gemini Desktop.');
  return { title, firstMessage: null };
}

async function openNewChat(backend, mode) {
  await leaveChat(backend);
  const { openTitle: previous } = await readSidebar(backend);
  const { nodes } = await readPart(backend, HINTS.newChat, findNewChatButton);
  const btn = findNewChatButton(nodes);
  if (!btn) throw new Error('Could not find "New chat" button in Gemini Desktop.');
  await click(backend, btn.index);
  for (let attempt = 0; previous; attempt++) {
    await sleep(400);
    if (!sameTitle((await readSidebar(backend)).openTitle, previous)) break;
    if (attempt === 5) throw new Error(`Clicked "New chat" but "${previous}" is still open.`);
  }
  return { ...(await ensureNewChatMode(backend, mode)), clickedElement: btn.index };
}

/** Clicks something that opens a menu. The click itself is not answered while the menu is open. */
async function clickMenuButton(backend, index) {
  await click(backend, index).catch((err) => {
    if (!/action_timeout/.test(err.message)) throw err;
  });
  await sleep(400);
  return getSnapshot(backend);
}

/** Closes the open menu without a key press, which Orca refuses while the app is in front. */
async function closeMenu(backend) {
  const open = async () => (await getSnapshot(backend)).nodes.some((n) => n.role === 'menu' && /^item\b/.test(n.label));
  if (!(await open())) return;
  const script = `with timeout of 20 seconds
tell application "System Events" to tell process "Gemini"
set g to value of attribute "AXFocusedUIElement"
repeat 8 times
if role of g is "AXMenu" then
perform action "AXCancel" of g
return
end if
set g to value of attribute "AXParent" of g
end repeat
end tell
end timeout`;
  try {
    execFileSync('osascript', ['-e', script], { stdio: 'pipe', timeout: 25000 });
  } catch {}
  await sleep(300);
  if (await open()) await backend.pressKey('Escape');
}

const expandHome = (p) => path.resolve(p.replace(/^~(?=\/|$)/, os.homedir()));

/**
 * Connects folders to the new chat that is open, before its first message, so Gemini does not have to ask. Only
 * folders the user has connected before are in Gemini's menu; the others are returned, and Gemini asks for those.
 */
async function connectFolders(backend, folders) {
  const missing = [];
  for (const folder of folders.map(expandHome)) {
    const { nodes } = await getSnapshot(backend);
    // "Folders" while there are none, else the name of the first one, right after its "Remove".
    const removeAt = nodes.findIndex((n, i) => n.role === 'button' && /^remove\b/i.test(n.label) && nodes[i + 1]?.role === 'button');
    const button = nodes.find((n) => n.role === 'button' && /^folders\b/i.test(n.label)) || nodes[removeAt + 1];
    if (!button || (removeAt === -1 && !/^folders\b/i.test(button.label))) throw new Error('Could not find the "Folders" button of the new chat. Nothing was sent.');
    const menu = await clickMenuButton(backend, button.index);
    const item = menu.nodes.find((n) => n.role === 'menu' && expandHome(n.label.match(/, Value: ([~/][^\n]*?)(, Secondary Actions:.*)?$/)?.[1] || '/') === folder);
    if (item) await clickMenuButton(backend, item.index);
    else missing.push(folder);
    await closeMenu(backend);
  }
  return missing;
}

const MENU_SCRIPT = (body) => `with timeout of 20 seconds
tell application "System Events" to tell process "Gemini"
set b to first UI element of toolbar 1 of window 1 whose description is "More actions"
${body}
end tell
end timeout`;

/** Gives the pinned chat a new title through its "More actions" menu, which only macOS accessibility can reach. */
async function renameChat(backend, pin, title) {
  const osascript = (body) => ['-e', MENU_SCRIPT(body)];
  if (!(await openPinned(backend, pin))) throw new Error(`"${pin.title}" is not open. Nothing was renamed.`);
  await waitForUser();
  // Opening the menu is only answered once it closes again.
  spawnProcess('osascript', osascript('perform action "AXPress" of b'), { stdio: 'ignore' }).on('error', () => {});
  let sheet = null;
  try {
    for (let attempt = 0; ; attempt++) {
      await sleep(500);
      try {
        execFileSync('osascript', osascript('perform action "AXPress" of (menu item "Rename" of menu 1 of b)'), { stdio: 'pipe', timeout: 25000 });
        break;
      } catch (err) {
        if (attempt === 4) throw new Error(`Could not choose "Rename": ${String(err.stderr || err.message).trim().slice(0, 200)}`);
      }
    }
    const field = (nodes) => nodes.find((n) => n.role === 'text field' && /^rename this chat/i.test(n.label));
    const value = (node) => node?.label.replace(/^.*?Value: ?/, '').replace(/, Secondary Actions:.*$/, '');
    for (let attempt = 0; attempt < 8 && !sheet; attempt++) {
      await sleep(400);
      sheet = field((await getSnapshot(backend)).nodes);
    }
    if (!sheet) throw new Error('The rename box did not open.');
    // A long first title is cut in the sidebar and a little later in the box.
    const [shown, full] = [pin.title.replace(/…$/, ''), value(sheet)].map(normalizeForMatch);
    if (pin.title.endsWith('…') ? !full.startsWith(shown) : full !== shown) throw new Error(`The rename box is for "${value(sheet)}", not "${pin.title}".`);
    const { nodes } = parseWindow((await backend.setValue(sheet.index, title)).snapshot);
    if (!sameTitle(value(field(nodes)), title)) throw new Error('The new title did not get into the rename box.');
    await click(backend, nodes.find((n) => n.role === 'button' && /^confirm\b/i.test(n.label)).index);
  } catch (err) {
    // Escape closes the menu, but not the box.
    const { nodes } = await getSnapshot(backend).catch(() => ({ nodes: [] }));
    const cancel = nodes.find((n) => /^rename this chat/i.test(n.label)) && nodes.find((n) => n.role === 'button' && /^cancel\b/i.test(n.label));
    await (cancel ? click(backend, cancel.index) : backend.pressKey('Escape')).catch(() => {});
    throw err;
  }
  for (let attempt = 0; attempt < 10; attempt++) {
    await sleep(500);
    if (sameTitle((await readSidebar(backend)).openTitle, title)) return title;
  }
  throw new Error(`Gemini did not take the new title "${title}".`);
}

/** What Gemini shows in an empty message box. */
const PLACEHOLDER_RE = /^(what[’']s next\?|(describe|assign) (a|your) task|ask gemini)?$/i;

/**
 * Submits a prompt to the open chat, which must be `expectedTitle` (null: a new chat), and waits until the
 * message is in the transcript. Returns that chat's pin.
 */
async function submitPrompt(backend, prompt, expectedTitle) {
  const assertOpen = (title) => {
    const ok = expectedTitle ? sameTitle(title, expectedTitle) : !title || /^new chat$/i.test(title);
    if (!ok) throw new Error(`"${title}" is open instead of "${expectedTitle || 'a new chat'}". Nothing was sent.`);
  };
  const before = await getSnapshot(backend);
  assertOpen(openChatTitle(before.snap, extractSidebarChats(before.nodes)));
  const input = findInputBox(before.nodes);
  if (!input) throw new Error('Could not find text entry area in Gemini Desktop.');
  const typed = input.label.replace(/^.*?Value:\s*/i, '');
  if (findSendButton(before.nodes) && !PLACEHOLDER_RE.test(typed) && !isPrompt(typed, prompt)) {
    throw new Error('There is unsent text in the message box. Nothing was sent; send or clear it first.');
  }
  await waitForUser();
  const count = (nodes) => userTurns(nodes).filter((t) => isPrompt(t.text, prompt)).length;
  const already = count(before.nodes);

  let seen = await fillAndSubmitPrompt(backend, input, prompt, async () => assertOpen((await readSidebar(backend)).openTitle));
  const deadline = Date.now() + Number(process.env.GEMINI_CTL_CONFIRM_MS || 20000);
  while (count(seen.nodes) <= already) {
    if (Date.now() > deadline) {
      throw new Error(`Message not confirmed in "${expectedTitle || 'new chat'}": it did not show up in the chat. It may still be in the text box; check before sending again.`);
    }
    await sleep(500);
    seen = await getSnapshot(backend);
  }
  return { title: openChatTitle(seen.snap, extractSidebarChats(seen.nodes)), firstMessage: extractFirstUserHeading(seen.nodes) };
}

/** Types the prompt and sends it. `assertOpen` runs right before sending. Returns the window right after. */
async function fillAndSubmitPrompt(backend, input, prompt, assertOpen) {
  let filled = null;
  if (input.flags.some((f) => f.toLowerCase() === 'settable')) {
    try {
      filled = parseWindow((await backend.setValue(input.index, prompt)).snapshot);
    } catch {
      // It may have worked anyway, and pasting on top would send the prompt twice in one message.
      filled = await getSnapshot(backend);
      const now = findInputBox(filled.nodes);
      if (!now || !isPrompt(now.label.replace(/^.*?Value:\s*/i, ''), prompt)) {
        filled = null;
        input = now || input;
      }
    }
  }
  if (!filled) {
    await click(backend, input.index);
    await sleep(200);
    filled = parseWindow((await backend.pasteText(prompt)).snapshot);
  }

  for (let attempt = 0; ; attempt++) {
    if (!findSendButton(filled.nodes)) {
      await sleep(300);
      filled = await getSnapshot(backend);
    }
    await assertOpen();
    try {
      const sendBtn = findSendButton(filled.nodes);
      if (sendBtn) return await click(backend, sendBtn.index);
      const freshInput = findInputBox(filled.nodes);
      if (freshInput) await click(backend, freshInput.index);
      await sleep(100);
      return parseWindow((await backend.pressKey('Return')).snapshot);
    } catch (err) {
      if (attempt > 0 || !isStaleElementError(err)) throw err;
      filled = await getSnapshot(backend);
    }
  }
}

function normalizeForMatch(s) {
  return String(s || '').toLowerCase().replace(/\s+/g, ' ').trim();
}

const inScope = (agent, { namespace, allNamespaces }) => allNamespaces || (agent.namespace || 'default') === namespace;
const isActive = (agent) => ['running', 'spawning', 'awaiting_approval'].includes(agent.status);

function applyRow(agent, row) {
  agent.chatTitle = row.title;
  agent.sidebarIndex = row.index;
  agent.selected = row.selected;
  if (row.state === 'in_progress') agent.status = 'running';
  else if (row.state === 'needs_attention') agent.status = 'awaiting_approval';
  else if (isActive(agent) || agent.status === 'missing') agent.status = 'completed';
  agent.updatedAt = new Date().toISOString();
}

/**
 * Brings tracked agents up to date with the sidebar. An active agent whose title is not there, or is there
 * twice, is looked up by opening the unclaimed chats and comparing their first message with its prompt.
 * If that does not settle it the agent becomes "missing", so nothing stays "running" forever.
 */
async function syncAgents(backend, { namespace = 'default', allNamespaces = false, find = isActive, stay = false } = {}) {
  const scope = { namespace, allNamespaces };
  const reg = loadRegistry();
  const { chats, openTitle } = await readSidebar(backend);
  const rowsNamed = (title) => chats.filter((c) => sameTitle(c.title, title));
  const rowsOf = (agent) => rowsNamed(agent.chatTitle);

  const lost = [];
  for (const agent of reg.agents.filter((a) => inScope(a, scope))) {
    const rows = rowsOf(agent);
    if (rows.length === 1) applyRow(agent, rows[0]);
    else if (find(agent)) lost.push(agent);
  }

  if (lost.length > 0) {
    const claimed = new Set(reg.agents.filter((a) => !lost.includes(a) && rowsOf(a).length === 1).map((a) => normalizeForMatch(a.chatTitle)));
    const couldBe = (agent, row) =>
      sameTitle(row.title, agent.chatTitle) || !(agent.preExistingTitles || []).some((t) => sameTitle(t, row.title));
    const candidates = chats
      .filter((c) => !claimed.has(normalizeForMatch(c.title)) && lost.some((a) => couldBe(a, c)))
      .slice(0, 8);
    const found = new Map(lost.map((a) => [a, []]));
    let unread = null;
    for (const row of candidates) {
      try {
        await openRow(backend, row, { settle: true, nth: rowsNamed(row.title).indexOf(row) });
        const first = extractFirstUserHeading((await getSnapshot(backend)).nodes);
        for (const agent of lost) {
          if (first && agent.promptPreview && isPrompt(first, agent.promptPreview)) found.get(agent).push(row);
        }
      } catch (err) {
        if (isWindowUnavailable(err)) unread = err;
      }
    }
    for (const [agent, rows] of found) {
      if (rows.length === 1) applyRow(agent, rows[0]);
      else if (rows.length === 0 && unread) agent.lastError = unread.message;
      else if (isActive(agent)) {
        agent.status = 'missing';
        agent.lastError = rows.length ? 'Several chats start with this prompt.' : 'Its chat is not in the sidebar.';
        agent.updatedAt = new Date().toISOString();
      }
    }
    if (candidates.length > 0 && !stay) await returnTo(backend, openTitle);
  }

  saveRegistry(reg);
  return reg.agents.filter((a) => inScope(a, scope));
}

/** Opens a tracked agent's chat and reports what it shows. Runs under the UI lock. */
async function inspectAgent(backend, agent, { maxRetries }) {
  const pin = { title: agent.chatTitle, firstMessage: agent.promptPreview || null };
  let retries = agent.retryCount || 0;
  let mismatches = 0;
  for (let attempt = 0; attempt < 10; attempt++) {
    if (attempt > 0) await sleep(700);
    const seen = await openPinned(backend, pin);
    if (!seen) continue;
    const first = extractFirstUserHeading(seen.nodes);
    if (first && agent.promptPreview && !isPrompt(first, agent.promptPreview)) {
      if (++mismatches < 3) continue;
      throw new Error(`"${pin.title}" does not start with the prompt of agent "${agent.id}".`);
    }
    const base = { pin, row: seen.row, retryCount: retries, lastError: null, reply: null };
    const approval = detectApprovalPrompt(seen.nodes);
    if (approval.pending) return { ...base, status: 'awaiting_approval', approval };
    const error = detectSessionError(seen.nodes);
    if (error.hasError) {
      if (retries >= maxRetries || !error.retryButton) return { ...base, status: 'failed', lastError: error.message };
      retries += 1;
      await click(backend, error.retryButton.index);
      await sleep(1500 * retries);
      continue;
    }
    if (seen.row?.state === 'needs_attention') return { ...base, status: 'awaiting_approval', approval };
    const reply = answerTo(seen.nodes);
    if (isBusy(seen)) return { ...base, status: 'running', reply };
    if (reply) return { ...base, status: 'completed', reply };
  }
  return { pin, row: null, retryCount: retries, lastError: 'No answer found in the chat.', reply: null, status: 'failed' };
}

function isBusy({ nodes, row }) {
  return isGenerating(nodes) || row?.state === 'in_progress';
}

/** The answer to the last message, or null while there is none yet. */
function answerTo(nodes) {
  const last = extractConversationTurns(nodes).at(-1);
  return last?.role === 'assistant' ? last.text : null;
}

/** Clicks the approving button, but only if the pinned chat still asks for exactly this request. Runs under the UI lock. */
async function clickApproval(backend, pin, requestId) {
  const seen = await openPinned(backend, pin);
  if (!seen) return { clicked: null, status: 'chat_not_open' };
  const approval = detectApprovalPrompt(seen.nodes);
  if (!approval.pending) return { clicked: null, status: 'no_approval_pending' };
  if (requestId && approval.id !== requestId) return { clicked: null, status: 'request_changed' };
  let clicked = pickApproveButton(approval.buttons);
  await click(backend, clicked.index);
  // Gemini sometimes swallows the click, so "approved" is only said once the card is gone.
  for (let attempt = 0; attempt < 6; attempt++) {
    await sleep(attempt === 0 ? 600 : 1200);
    const now = await readPinned(backend, pin);
    const left = now && detectApprovalPrompt(now.nodes);
    if (!left?.pending || left.id !== approval.id) return { clicked, status: 'approved' };
    if (attempt === 2) {
      clicked = pickApproveButton(left.buttons);
      await click(backend, clicked.index);
    }
  }
  return { clicked: null, status: 'click_ignored' };
}

/** Asks the owner on Telegram, without holding the UI lock, then clicks what they were shown. */
async function confirmOnTelegram(backend, pin, approval, topic) {
  const res = await requestTelegramConfirmation({
    chatTitle: pin.title,
    button: pickApproveButton(approval.buttons).label,
    contextText: approval.context,
    topic,
  });
  if (res.decision !== 'approve') return { ...res, clicked: null };
  return withUiLock('tg-confirm-click', async () => {
    const { openTitle } = await readSidebar(backend);
    const { clicked, status } = await clickApproval(backend, pin, approval.id);
    if (!sameTitle(openTitle, pin.title)) await returnTo(backend, openTitle);
    return { ...res, decision: clicked ? 'approve' : status, clicked };
  });
}

const FULL_READ_EVERY_MS = 30000;

/** Waits for the pinned chat to finish. The user may open other chats meanwhile. */
async function waitUntilDone(
  backend,
  pin,
  { timeoutMs = 120000, pollMs = 1500, notify = false, tgConfirm = false, notifyDone: shouldNotifyDone = false, topic = 'Reports & General', maxRetries = 2 } = {}
) {
  const deadline = Date.now() + timeoutMs;
  let retries = 0;
  let nextFullRead = 0;
  let idleSince = null;
  let notFound = 0;
  const result = (status, extra = {}) => ({ status, chatTitle: pin.title, windowTitle: `Gemini — ${pin.title}`, retries, ...extra });

  const look = async () => {
    const { chats, openTitle } = await readSidebar(backend);
    const rows = chats.filter((c) => sameTitle(c.title, pin.title));
    const isOpen = sameTitle(openTitle, pin.title);
    // The sidebar is cheap to read and shows when a task is done, so leave the transcript alone until then.
    if (rows.length === 1 && rows[0].state === 'in_progress' && !(isOpen && Date.now() >= nextFullRead)) return { busy: true };
    if (rows.length === 1 && rows[0].state === 'needs_attention' && !isOpen && !tgConfirm) {
      return { approval: { pending: true, id: null, context: '', buttons: [], denyButtons: [] } };
    }
    const seen = await openPinned(backend, pin);
    try {
      if (!seen) {
        if (rows.length === 0 && ++notFound >= 5) throw new Error(`"${pin.title}" is no longer in the sidebar.`);
        return { busy: true };
      }
      notFound = 0;
      nextFullRead = Date.now() + FULL_READ_EVERY_MS;
      const approval = detectApprovalPrompt(seen.nodes);
      if (approval.pending || seen.row?.state === 'needs_attention') return { approval, question: detectInteractiveQuestion(seen.nodes) };
      const error = detectSessionError(seen.nodes);
      if (error.hasError) {
        if (retries >= maxRetries || !error.retryButton) return { error };
        retries += 1;
        await click(backend, error.retryButton.index);
        return { retried: true };
      }
      return { busy: isBusy(seen), reply: answerTo(seen.nodes) };
    } finally {
      if (!isOpen && !sameTitle(openTitle, pin.title)) await returnTo(backend, openTitle);
    }
  };

  while (Date.now() < deadline) {
    let seen;
    try {
      seen = await withUiLock('wait', look);
    } catch (err) {
      if (!isWindowUnavailable(err)) throw err;
      seen = { busy: true };
    }
    if (seen.approval) {
      const { approval, question } = seen;
      if (tgConfirm && approval.pending && approval.buttons.length) {
        const gate = await confirmOnTelegram(backend, pin, approval, topic);
        if (gate.clicked) continue;
        return result('awaiting_approval', { approval, ...gate });
      }
      const notified = notify ? notifyApproval(pin.title, approval, topic) : false;
      return result('awaiting_approval', { approval, ...(question?.pending ? { question } : {}), decision: 'pending', notified });
    }
    if (seen.error) {
      const notified = notify ? notifyError(pin.title, seen.error.message || 'Session failed', retries, topic) : false;
      return result('failed', { sessionError: seen.error, notified });
    }
    if (seen.retried) {
      await sleep(1500 * retries);
      continue;
    }
    if (seen.busy) {
      idleSince = null;
    } else {
      idleSince ??= Date.now();
      // An answer can be an image or a file with no text to read; do not wait for one forever.
      if (seen.reply || Date.now() - idleSince > 20000) {
        // Callers use the title to come back to this chat, so give Gemini a moment to name it.
        for (let i = 0; i < 8 && /^new chat$/i.test(pin.title); i++) {
          await sleep(1000);
          await withUiLock('wait', () => readPinned(backend, pin));
        }
        const notifiedDone = shouldNotifyDone ? notifyDone(`Gemini Desktop selesai di "${pin.title}".`, topic) : false;
        return result('completed', { notifiedDone, reply: seen.reply });
      }
    }
    await sleep(pollMs);
  }

  const notifiedDone = shouldNotifyDone
    ? notifyDone(`Gemini Desktop wait timeout di "${pin.title}" setelah ${Math.round(timeoutMs / 1000)}s.`, topic)
    : false;
  return result('timeout', { notifiedDone });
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
  gemini-desktop-ctl send "<prompt>" [--to "<title>" | --new-chat] [--model <name>] [--wait] [--timeout <ms>] [--notify-approval | --tg-confirm] [--notify-done] [--topic "<name>"] [--max-retries <n> | --no-auto-retry] [--json]
  gemini-desktop-ctl wait ["<title>"] [--timeout <ms>] [--notify-approval | --tg-confirm] [--notify-done] [--topic "<name>"] [--max-retries <n> | --no-auto-retry] [--json]
  gemini-desktop-ctl read-reply [--json]
  gemini-desktop-ctl retry [--json]
  gemini-desktop-ctl approve ["<title>"] [--yes [--request <id>] | --tg-confirm] [--return-to "<title>" | --return-to-prev] [--json]

Multi-Agent Orchestration Commands (Concurrency-Safe via UI Lock + Namespace Isolation + Self-Healing Tracker):
  gemini-desktop-ctl spawn [--namespace <ns>] [--name <id>] [--title "<title>"] [--folder <path>]... [--model <name>] "<prompt>" [--return-to-prev] [--json]
  gemini-desktop-ctl rename-chat "<title>" "<new title>" [--return-to-prev] [--json]
  gemini-desktop-ctl agents [--namespace <ns> | --all-namespaces] [--sync] [--json]
  gemini-desktop-ctl rename-agent <old-id> <new-id> [--namespace <ns>] [--json]
  gemini-desktop-ctl poll [<id> | --all] [--namespace <ns>] [--timeout <ms>] [--read] [--notify-approval | --tg-confirm] [--notify-done] [--topic "<name>"] [--return-to "<title>"] [--json]
  gemini-desktop-ctl read <id> [--namespace <ns>] [--return-to "<title>"] [--json]
  gemini-desktop-ctl clear-agents [--namespace <ns> | --all-namespaces] [--completed-only] [--json]`);
    process.exit(0);
  }

  const backend = createBackend(flags, command);

  const finishWait = async (pin) => {
    const res = await waitUntilDone(backend, pin, {
      timeoutMs: flags.timeout ? Number(flags.timeout) : 120000,
      notify: Boolean(flags['notify-approval']),
      tgConfirm: Boolean(flags['tg-confirm']),
      notifyDone: Boolean(flags['notify-done']),
      topic: notifyTopic,
      maxRetries,
    });
    out({ ok: res.status === 'completed', ...res }, asJson);
    if (res.status !== 'completed') process.exit({ awaiting_approval: 2, failed: 3, timeout: 124 }[res.status]);
  };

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
      const { snap, nodes } = await getSnapshot(backend);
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
    const { snap, nodes } = await getSnapshot(backend);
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
      approvalRequest: approval.pending ? { id: approval.id, context: approval.context, parts: approval.parts } : null,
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
      const { snap, nodes } = await getSnapshot(backend);
      const err = detectSessionError(nodes);
      if (!err.retryButton) {
        return { ok: false, action: 'retry', error: 'No "Try again" button detected.', sessionError: err, windowTitle: snap.window?.title || '', waitedMs };
      }
      await click(backend, err.retryButton.index);
      await sleep(600);
      return { ok: true, action: 'retry', clickedElement: err.retryButton.index, windowTitle: snap.window?.title || '', waitedMs };
    });
    out(res, asJson);
    if (!res.ok) process.exit(1);
    return;
  }

  if (command === 'approve') {
    const chatQuery = typeof flags.chat === 'string' ? flags.chat : (args.join(' ').trim() || null);
    let userChat = null;
    let pin = null;

    const goBack = async () => {
      const back = flags['return-to'] || (flags['return-to-prev'] && userChat);
      return back ? withUiLock('approve-return', () => returnTo(backend, back)) : null;
    };
    const seen = await withUiLock(`approve:${chatQuery || 'active'}`, async ({ waitedMs }) => {
      userChat = (await readSidebar(backend)).openTitle;
      pin = await pinChat(backend, chatQuery, { waiting: true });
      if (flags.yes) {
        const { clicked, status } = await clickApproval(backend, pin, flags.request);
        return { ok: Boolean(clicked), action: 'approve', ...(clicked ? { decision: 'approve' } : {}), status, clicked, waitedMs };
      }
      const chat = await openPinned(backend, pin);
      const approval = chat && detectApprovalPrompt(chat.nodes);
      if (!approval?.pending) {
        const broken = chat && detectSessionError(chat.nodes);
        if (broken?.hasError) return { ok: false, action: 'approve', status: 'session_error', error: broken.message, waitedMs };
        return { ok: false, action: 'approve', status: chat ? 'no_approval_pending' : 'chat_not_open', waitedMs };
      }
      return { ok: true, action: 'approve', status: 'awaiting_confirmation', approval, waitedMs };
    }).catch(async (err) => {
      await goBack();
      throw err;
    });

    const { approval, ...res } = seen;
    if (approval && flags['tg-confirm']) {
      const gate = await confirmOnTelegram(backend, pin, approval, notifyTopic);
      Object.assign(res, gate, { ok: Boolean(gate.clicked), status: gate.clicked ? 'approved' : gate.decision });
    } else if (approval) {
      Object.assign(res, { buttons: approval.buttons, context: approval.context, parts: approval.parts, request: approval.id });
    }

    const returnedTo = await goBack();
    out({ ...res, returnedTo, chatTitle: pin.title, windowTitle: `Gemini — ${pin.title}` }, asJson);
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
    const { chats } = await withUiLock('list-chats', () => readSidebar(backend));
    if (asJson) {
      out({ ok: true, count: chats.length, chats }, true);
    } else {
      for (const c of chats) {
        const mark = c.selected ? '*' : ' ';
        const state = c.state ? ` [${c.state.replace('_', ' ')}]` : '';
        console.log(`${mark} [#${c.index}] ${c.title}${state}`);
      }
    }
    return;
  }

  if (command === 'switch-chat') {
    const query = args.join(' ').trim();
    if (!query) throw new Error('Usage: gemini-desktop-ctl switch-chat "<query>"');
    const result = await withUiLock(`switch-chat:${query}`, async ({ waitedMs }) => {
      const match = await switchToChat(backend, await currentTitle(backend, query, { stay: true }));
      const outObj = { ok: true, switchedTo: match.title, elementIndex: match.index, waitedMs };
      if (flags['with-history']) {
        await sleep(300);
        const { snap, nodes } = await getSnapshot(backend);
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
      const res = await openNewChat(backend, flags.chat ? 'chat' : 'task');
      return { ok: true, action: 'new-chat', mode: res.mode, modeChanged: res.changed, clickedElement: res.clickedElement, waitedMs };
    });
    out(result, asJson);
    return;
  }

  if (command === 'rename-chat') {
    const [query, title] = args;
    if (!query || !title) throw new Error('Usage: gemini-desktop-ctl rename-chat "<title>" "<new title>" [--return-to-prev]');
    const res = await withUiLock(`rename-chat:${query}`, async ({ waitedMs }) => {
      const { openTitle, chats } = await readSidebar(backend);
      if (chats.some((c) => sameTitle(c.title, title))) throw new Error(`There already is a chat "${title}".`);
      const pin = await pinChat(backend, query);
      const from = pin.title;
      try {
        await renameChat(backend, pin, title);
      } finally {
        if (flags['return-to-prev'] && !sameTitle(openTitle, from)) await returnTo(backend, openTitle);
      }
      const reg = loadRegistry();
      const mine = reg.agents.filter((a) => sameTitle(a.chatTitle, from));
      if (mine.length === 1) {
        mine[0].chatTitle = title;
        saveRegistry(reg);
      }
      return { from, title, waitedMs };
    });
    out({ ok: true, action: 'rename-chat', ...res }, asJson);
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
      const existing = listAgents({ namespace });
      let n = existing.length + 1;
      while (existing.some((a) => a.id === `sub-${n}`)) n++;
      const id = flags.name || `sub-${n}`;

      const { chats: beforeChats, openTitle: prevChat } = await readSidebar(backend);
      const countTitle = (chats, title) => chats.filter((c) => sameTitle(c.title, title)).length;

      await openNewChat(backend, flags.chat ? 'chat' : 'task');
      const modelUsed = flags.model
        ? (await setModelInternal(backend, flags.model)).currentModel
        : findModelButton((await getSnapshot(backend)).nodes)?.currentModel || null;
      const missingFolders = flags.folder ? await connectFolders(backend, [flags.folder].flat()) : [];
      let { title } = await submitPrompt(backend, prompt, null);

      // The message is in the new chat. Gemini names it a little later; without a name the next sync finds it by prompt.
      let row = null;
      const titleDeadline = Date.now() + 20000;
      while (Date.now() < titleDeadline) {
        const cur = await readSidebar(backend);
        const isNew = cur.openTitle && !/^new chat$/i.test(cur.openTitle) &&
          (countTitle(cur.chats, cur.openTitle) || 1) > countTitle(beforeChats, cur.openTitle);
        title = isNew ? cur.openTitle : null;
        row = cur.chats.find((c) => c.selected) || null;
        if (title) break;
        await sleep(800);
      }

      // The task already runs, so a title that did not work out is reported and no reason to fail.
      const initialTitle = title;
      let renameError;
      if (flags.title && title) {
        try {
          title = await renameChat(backend, { title, firstMessage: prompt }, flags.title).catch(async (err) => {
            // Gemini may give the chat its own name just before the box opens. The first message still tells whose chat it is.
            const { openTitle } = await readSidebar(backend);
            if (!openTitle || sameTitle(openTitle, title)) throw err;
            return renameChat(backend, { title: openTitle, firstMessage: prompt }, flags.title);
          });
          row = (await readSidebar(backend)).chats.find((c) => c.selected) || row;
        } catch (err) {
          renameError = err.message;
        }
      }

      const record = upsertAgent(
        {
          id,
          namespace,
          model: modelUsed,
          sidebarIndex: title ? row?.index ?? null : null,
          initialTitle,
          chatTitle: title || `(pending:${id})`,
          preExistingTitles: beforeChats.map((c) => c.title),
          promptPreview: prompt.slice(0, 400),
          status: 'running',
          reply: null,
          retryCount: 0,
          lastError: null,
        },
        { namespace }
      );

      const returnedTo = flags['return-to-prev'] ? await returnTo(backend, prevChat) : null;
      return { ok: true, agent: record, waitedMs, returnedTo, ...(missingFolders.length && { missingFolders }), ...(renameError && { renameError }) };
    });

    out(result, asJson);
    return;
  }

  if (command === 'agents') {
    let agents;
    if (flags.sync) {
      agents = await withUiLock(`sync:${namespace}`, async () =>
        syncAgents(backend, { namespace, allNamespaces })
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

    const inspect = Boolean(flags.read || flags['notify-approval'] || flags['tg-confirm']);
    const refused = new Set();
    let tracked = [];

    /** Opens one settled agent's chat, handles its approval, and stores the outcome. */
    const settle = async (agent) => {
      const seen = await withUiLock(`poll-inspect:${namespace}:${agent.id}`, async () => {
        const { openTitle } = await readSidebar(backend);
        let found;
        try {
          found = await inspectAgent(backend, agent, { maxRetries });
        } catch (e) {
          found = { status: isWindowUnavailable(e) ? 'running' : 'failed', lastError: e.message, reply: null };
        }
        await returnTo(backend, openTitle);
        return found;
      });
      const { approval, pin } = seen;
      if (seen.status === 'awaiting_approval') {
        if (flags['tg-confirm'] && approval.pending && !refused.has(agent.id)) {
          const gate = await confirmOnTelegram(backend, pin, approval, notifyTopic);
          if (gate.clicked) seen.status = 'running';
          else refused.add(agent.id);
        } else if (flags['notify-approval']) notifyApproval(pin.title, approval, notifyTopic);
      }
      const { status, lastError, reply, retryCount = agent.retryCount || 0 } = seen;
      return withUiLock('poll-store', async () =>
        upsertAgent({ id: agent.id, namespace, chatTitle: pin?.title || agent.chatTitle, status, lastError, reply, retryCount }, { namespace })
      );
    };

    let timedOut = true;
    while (Date.now() < deadline) {
      const agents = await withUiLock(`poll-sync:${namespace}`, async () => syncAgents(backend, { namespace }));
      tracked = targetId ? agents.filter((a) => a.id === targetId) : agents;
      if (tracked.length === 0) {
        throw new Error(targetId ? `Tracked agent "${namespace}/${targetId}" not found.` : `No tracked agents in namespace "${namespace}".`);
      }

      const allSettled = !tracked.some((a) => a.status === 'running' || a.status === 'spawning');
      if (inspect) {
        // An approval should not wait for the other agents to finish.
        const urgent = (a) => flags['tg-confirm'] && a.status === 'awaiting_approval' && !refused.has(a.id);
        for (const [i, a] of tracked.entries()) {
          if (allSettled ? a.status !== 'missing' : urgent(a)) tracked[i] = await settle(a);
        }
      }
      if (!tracked.some((a) => a.status === 'running' || a.status === 'spawning')) {
        timedOut = false;
        break;
      }
      await sleep(1500);
    }

    if (flags['return-to']) await withUiLock(`poll-return:${namespace}`, () => returnTo(backend, flags['return-to']));

    const bad = tracked.filter((a) => a.status !== 'completed');
    const status = timedOut ? 'timeout' : bad.some((a) => a.status === 'awaiting_approval') ? 'awaiting_approval' : bad.length ? 'failed' : 'completed';
    const summary = tracked.map((a) => `${a.id}=${a.status}`).join(', ');
    const notifiedDone = flags['notify-done'] && status !== 'awaiting_approval'
      ? notifyDone(`Gemini Desktop poll [${namespace}] ${timedOut ? `timeout (${Math.round(timeoutMs / 1000)}s)` : 'selesai'}: ${summary}`, notifyTopic)
      : false;
    out(
      {
        ok: status === 'completed',
        namespace,
        status,
        ...(status === 'completed' ? {} : { error: bad.map((a) => `${a.id}: ${a.status}${a.lastError ? ` (${a.lastError})` : ''}`).join('; ') }),
        notifiedDone,
        agents: tracked,
      },
      asJson
    );
    if (status !== 'completed') process.exit({ awaiting_approval: 2, failed: 3, timeout: 124 }[status]);
    return;
  }

  if (command === 'read') {
    const id = args[0];
    if (!id) throw new Error('Usage: gemini-desktop-ctl read <id> [--namespace <ns>] [--return-to "<title>"]');
    let agent = getAgent(id, { namespace });
    if (!agent) throw new Error(`Tracked agent "${namespace}/${id}" not found.`);

    const res = await withUiLock(`read:${namespace}:${id}`, async ({ waitedMs }) => {
      const { openTitle } = await readSidebar(backend);
      // Someone asked for this agent, so look for its chat even if an earlier sync gave up on it.
      agent = (await syncAgents(backend, { namespace, find: (a) => a.id === id })).find((a) => a.id === id);
      const { pin, status, lastError, reply, retryCount } = await inspectAgent(backend, agent, { maxRetries });
      const updated = upsertAgent({ id, namespace, chatTitle: pin.title, status, lastError, reply, retryCount }, { namespace });
      await returnTo(backend, flags['return-to'] || openTitle);
      return { ok: Boolean(reply), agent: updated, waitedMs, windowTitle: `Gemini — ${pin.title}` };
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

    if (flags.to && flags['new-chat']) throw new Error('Use either --to or --new-chat.');
    let pin = null;
    const sent = await withUiLock('send', async ({ waitedMs }) => {
      let target = null;
      if (flags['new-chat']) await openNewChat(backend, flags.chat ? 'chat' : 'task');
      else if (flags.to) target = (await switchToChat(backend, await currentTitle(backend, flags.to, { stay: true }), { settle: true })).title;
      else target = (await readSidebar(backend)).openTitle;
      if (flags.model) await setModelInternal(backend, flags.model);
      pin = await submitPrompt(backend, prompt, target);
      return { ok: true, action: 'sent', chatTitle: pin.title, newChat: Boolean(flags['new-chat']), model: flags.model || null, promptLength: prompt.length, waitedMs };
    });

    if (!flags.wait) {
      out(sent, asJson);
      return;
    }
    await finishWait(pin);
    return;
  }

  if (command === 'wait') {
    await finishWait(await withUiLock('wait', () => pinChat(backend, args.join(' ').trim() || null)));
    return;
  }

  if (command === 'read-reply') {
    const { snap, nodes } = await getSnapshot(backend);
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

main().catch(async (err) => {
  // A command that worked may leave its chat open on purpose. One that failed has no reason to.
  if (leftChat) await withUiLock('return-after-error', () => returnTo(leftChat.backend, leftChat.title)).catch(() => {});
  const warning = strandedFrom ? { warning: `Could not switch back to "${strandedFrom}"; another chat is open in Gemini now.` } : {};
  console.error(JSON.stringify({ ok: false, error: err.message, ...warning }));
  process.exit(1);
});
