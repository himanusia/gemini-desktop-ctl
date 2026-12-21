#!/opt/homebrew/bin/node
import { execFileSync } from 'node:child_process';
import { OrcaComputerBackend } from '../src/backends/orca-computer.mjs';
import {
  parseTree,
  findNewChatButton,
  findInputBox,
  findSendButton,
  isGenerating,
  detectApprovalPrompt,
  extractSidebarChats,
  extractLastReply,
} from '../src/tree-parser.mjs';

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function parseArgs(argv) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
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

function notifyApproval(windowTitle, buttons) {
  const tgNotify = process.env.TG_NOTIFY_BIN || '/Users/mac/.local/bin/tg-notify';
  const labels = buttons.map((b) => b.label).join(', ');
  const msg = `Gemini Desktop menunggu persetujuan di "${windowTitle}": [${labels}]. Silakan review dan klik manual.`;
  try {
    execFileSync(tgNotify, ['--topic', 'Reports & General', msg], { stdio: 'ignore', timeout: 15000 });
    return true;
  } catch {
    return false;
  }
}

function createBackend(flags) {
  const backendName = flags.backend || process.env.GEMINI_CTL_BACKEND || 'orca';
  if (backendName !== 'orca') {
    throw new Error(`Unsupported backend "${backendName}". Available: orca`);
  }
  return new OrcaComputerBackend({
    windowId: flags['window-id'] ? Number(flags['window-id']) : null,
  });
}

function getSnapshot(backend, maxElements = 300) {
  const res = backend.getAppState({ maxElements });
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

async function waitUntilDone(backend, { timeoutMs = 120000, pollMs = 1500, notify = false } = {}) {
  const deadline = Date.now() + timeoutMs;
  let sawGenerating = false;

  while (Date.now() < deadline) {
    const { snap, nodes } = getSnapshot(backend, 300);
    const approval = detectApprovalPrompt(nodes);
    if (approval.pending) {
      const notified = notify ? notifyApproval(snap.window?.title || 'Gemini', approval.buttons) : false;
      return {
        status: 'awaiting_approval',
        windowTitle: snap.window?.title || '',
        approval,
        notified,
      };
    }

    const busy = isGenerating(nodes);
    if (busy) {
      sawGenerating = true;
    } else if (sawGenerating || Date.now() > deadline - timeoutMs + 3000) {
      const reply = extractLastReply(nodes);
      return {
        status: 'completed',
        windowTitle: snap.window?.title || '',
        reply: reply ? reply.text : null,
      };
    }
    await sleep(pollMs);
  }

  return { status: 'timeout' };
}

async function main() {
  const { command, args, flags } = parseArgs(process.argv.slice(2));
  const asJson = Boolean(flags.json);

  if (command === 'help' || command === '-h' || command === '--help') {
    console.log(`gemini-desktop-ctl — High-level CLI for Gemini Desktop (macOS)

Usage:
  gemini-desktop-ctl status [--json]
  gemini-desktop-ctl list-chats [--json]
  gemini-desktop-ctl switch-chat "<query>" [--json]
  gemini-desktop-ctl new-chat [--json]
  gemini-desktop-ctl send "<prompt>" [--new-chat] [--wait] [--timeout <ms>] [--notify-approval] [--json]
  gemini-desktop-ctl wait [--timeout <ms>] [--notify-approval] [--json]
  gemini-desktop-ctl read-reply [--json]

Safety:
  Never auto-clicks Accept/Approve/Allow confirmation prompts. When an approval
  prompt appears during --wait or wait, exits with code 2 (status: awaiting_approval)
  and optionally sends a Telegram alert with --notify-approval.`);
    process.exit(0);
  }

  const backend = createBackend(flags);

  if (command === 'status') {
    const { snap, nodes } = getSnapshot(backend, 300);
    const chats = extractSidebarChats(nodes);
    const activeChat = chats.find((c) => c.selected) || null;
    const approval = detectApprovalPrompt(nodes);
    const payload = {
      ok: true,
      backend: 'orca',
      window: {
        id: snap.window?.id,
        title: snap.window?.title,
        width: snap.window?.width,
        height: snap.window?.height,
      },
      activeChat,
      generating: isGenerating(nodes),
      approvalPending: approval.pending,
      approvalButtons: approval.buttons,
      elementCount: snap.elementCount,
      hasInputBox: Boolean(findInputBox(nodes)),
      hasNewChatButton: Boolean(findNewChatButton(nodes)),
    };
    out(payload, asJson);
    return;
  }

  if (command === 'list-chats') {
    const { nodes } = getSnapshot(backend, 300);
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
    const { snap, nodes } = getSnapshot(backend, 300);
    const chats = extractSidebarChats(nodes);
    const match = chats.find((c) => c.title.toLowerCase().includes(query.toLowerCase()));
    if (!match) {
      throw new Error(`No sidebar chat matched "${query}". Available: ${chats.slice(0, 8).map((c) => c.title).join(', ')}`);
    }
    backend.clickElement(match.index, { snapshotId: snap.id });
    await sleep(400);
    out({ ok: true, switchedTo: match.title, elementIndex: match.index }, asJson);
    return;
  }

  if (command === 'new-chat') {
    const { snap, nodes } = getSnapshot(backend, 300);
    const btn = findNewChatButton(nodes);
    if (!btn) throw new Error('Could not find "New chat" button in Gemini Desktop.');
    backend.clickElement(btn.index, { snapshotId: snap.id });
    await sleep(500);
    out({ ok: true, action: 'new-chat', clickedElement: btn.index }, asJson);
    return;
  }

  if (command === 'send') {
    const prompt = args.join(' ').trim();
    if (!prompt) throw new Error('Usage: gemini-desktop-ctl send "<prompt>" [--new-chat] [--wait]');

    if (flags['new-chat']) {
      const { snap, nodes } = getSnapshot(backend, 300);
      const btn = findNewChatButton(nodes);
      if (!btn) throw new Error('Could not find "New chat" button in Gemini Desktop.');
      backend.clickElement(btn.index, { snapshotId: snap.id });
      await sleep(600);
    }

    const { snap, nodes } = getSnapshot(backend, 300);
    const input = findInputBox(nodes);
    if (!input) throw new Error('Could not find text entry area in Gemini Desktop.');

    backend.clickElement(input.index, { snapshotId: snap.id });
    await sleep(200);
    backend.pasteText(prompt);
    await sleep(250);

    // Prefer clicking explicit Send button if visible, else press Return
    const afterPaste = getSnapshot(backend, 250);
    const sendBtn = findSendButton(afterPaste.nodes);
    if (sendBtn) {
      backend.clickElement(sendBtn.index, { snapshotId: afterPaste.snap.id });
    } else {
      backend.pressKey('Return');
    }

    if (!flags.wait) {
      out({ ok: true, action: 'sent', newChat: Boolean(flags['new-chat']), promptLength: prompt.length }, asJson);
      return;
    }

    await sleep(800);
    const waitResult = await waitUntilDone(backend, {
      timeoutMs: flags.timeout ? Number(flags.timeout) : 120000,
      notify: Boolean(flags['notify-approval']),
    });
    out({ ok: waitResult.status === 'completed', ...waitResult }, asJson);
    if (waitResult.status === 'awaiting_approval') process.exit(2);
    if (waitResult.status === 'timeout') process.exit(124);
    return;
  }

  if (command === 'wait') {
    const waitResult = await waitUntilDone(backend, {
      timeoutMs: flags.timeout ? Number(flags.timeout) : 120000,
      notify: Boolean(flags['notify-approval']),
    });
    out({ ok: waitResult.status === 'completed', ...waitResult }, asJson);
    if (waitResult.status === 'awaiting_approval') process.exit(2);
    if (waitResult.status === 'timeout') process.exit(124);
    return;
  }

  if (command === 'read-reply') {
    const { snap, nodes } = getSnapshot(backend, 300);
    const reply = extractLastReply(nodes);
    if (asJson) {
      out({ ok: Boolean(reply), windowTitle: snap.window?.title || '', reply: reply?.text || null }, true);
    } else {
      console.log(reply ? reply.text : '(no assistant reply found in current viewport)');
    }
    return;
  }

  throw new Error(`Unknown command: ${command}. Run "gemini-desktop-ctl help".`);
}

main().catch((err) => {
  console.error(err.message || err);
  process.exit(1);
});
