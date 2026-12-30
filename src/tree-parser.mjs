import { createHash } from 'node:crypto';

/**
 * Parses Orca computer-use accessibility treeText into structured nodes.
 * Line format: "<tabs><index> <role> [(flags)] <rest>"
 */
const ROLE_PREFIXES = [
  'standard window',
  'text entry area',
  'menu button',
  'split group',
  'scroll area',
  'outline row',
  'table row',
  'static text',
  'radio button',
  'check box',
  'combo box',
  'pop up button',
  'text field',
  'toolbar',
  'container',
  'splitter',
  'heading',
  'button',
  'group',
  'list',
  'cell',
  'text',
  'link',
  'image',
  'table',
  'menu',
];

const APPROVAL_BUTTON_RE = /^(accept|approve|approve & continue|allow|allow once|allow always|always allow|allow for (this )?(chat|thread)|allow access|confirm|connect|grant access|connect folder|run command|yes, allow|izinkan|izinkan (satu kali|sekali|selalu)|selalu izinkan|izinkan untuk (chat|percakapan) ini|benarkan|benarkan (satu kali|sekali)|sentiasa benarkan|benarkan untuk (sembang|perbualan) ini|setujui|jalankan|hubungkan|konfirmasi)$/i;
const ALLOW_ONCE_RE = /\b(once|sekali|satu kali)\b/i;
const ALLOW_FOREVER_RE = /\b(always|selalu|sentiasa|for (this )?(chat|thread)|untuk (chat|percakapan|sembang|perbualan) ini)\b/i;

export function parseTree(treeText = '') {
  const nodes = [];
  const lines = String(treeText).split('\n');

  for (const rawLine of lines) {
    const m = rawLine.match(/^(\t*)(\d+)\s+(.*)$/);
    if (!m) continue;

    const depth = m[1].length;
    const index = Number(m[2]);
    let rest = m[3];

    let role = 'unknown';
    for (const candidate of ROLE_PREFIXES) {
      if (rest === candidate || rest.startsWith(candidate + ' ') || rest.startsWith(candidate + ',')) {
        role = candidate;
        rest = rest.slice(candidate.length).trim();
        break;
      }
    }

    const flags = [];
    while (rest.startsWith('(')) {
      const closeIdx = rest.indexOf(')');
      if (closeIdx === -1) break;
      flags.push(rest.slice(1, closeIdx).trim());
      rest = rest.slice(closeIdx + 1).trim();
    }

    const label = rest.replace(/^,\s*/, '').trim();
    nodes.push({ index, depth, role, flags, label, raw: rawLine });
  }

  return nodes;
}

export function findNewChatButton(nodes) {
  return nodes.find((n) => n.role === 'button' && /^new chat$/i.test(n.label)) || null;
}

export function findModeButton(nodes, mode = 'task') {
  const target = String(mode || 'task').trim().toLowerCase();
  const re = target === 'chat' ? /^chat$/i : /^task$/i;
  const btn =
    nodes.find((n) => n.role === 'button' && re.test(n.label.split(',')[0].trim())) || null;
  if (!btn) return null;
  const selected = btn.flags.some((f) => f.toLowerCase() === 'selected');
  return { ...btn, mode: target, selected };
}

export function findInputBox(nodes) {
  const settable = nodes.find(
    (n) => n.role === 'text entry area' && n.flags.some((f) => f.toLowerCase() === 'settable')
  );
  if (settable) return settable;
  return nodes.find((n) => n.role === 'text entry area') || null;
}

export function findSendButton(nodes) {
  return (
    nodes.find(
      (n) =>
        n.role === 'button' &&
        /^(send|send message|submit)$/i.test(n.label.split(',')[0].trim())
    ) || null
  );
}

export function findModelButton(nodes) {
  const btn = nodes.find((n) => n.role === 'button' && /choose model/i.test(n.label)) || null;
  if (!btn) return null;
  const currentModel = btn.label.split(',')[0].trim();
  return { ...btn, currentModel };
}

export function extractModelOptions(nodes, prevNodes = []) {
  const isToolbarNoise = (label) =>
    /remove from toolbar|more actions|overview panel|share conversation|copy table|copy response|good response|bad response|view backups|thinking it through|thinking level|^open$|^completed$/i.test(
      label
    );
  const popoverIdx = nodes.findIndex((n) => /popover/i.test(n.label));
  let candidates = [];
  if (popoverIdx !== -1) {
    for (let i = popoverIdx + 1; i < nodes.length; i++) {
      const n = nodes[i];
      if (n.role !== 'button') {
        if (candidates.length > 0) break;
        continue;
      }
      if (isToolbarNoise(n.label)) continue;
      candidates.push(n);
    }
  }
  if (candidates.length === 0 && prevNodes.length > 0) {
    const prevSet = new Set(prevNodes.map((n) => `${n.role}|${n.label}`));
    candidates = nodes.filter(
      (n) =>
        n.role === 'button' &&
        !prevSet.has(`${n.role}|${n.label}`) &&
        !isToolbarNoise(n.label) &&
        (n.label.includes(',') || /\b(helium|neon|carbon|flash|pro|ultra|gemini)\b/i.test(n.label))
    );
  }
  return candidates.map((n) => {
    const parts = n.label.split(',').map((s) => s.trim()).filter(Boolean);
    const name = parts[parts.length - 1] || n.label;
    const description = parts.slice(0, -1).join(', ');
    const selected = n.flags.some((f) => f.toLowerCase() === 'selected');
    return { index: n.index, name, description, selected, rawLabel: n.label };
  });
}

export function findStopButton(nodes) {
  const btn =
    nodes.find(
      (n) => n.role === 'button' && /^stop response$/i.test(n.label.split(',')[0].trim())
    ) || null;
  return btn ? { index: btn.index, label: btn.label } : null;
}

export function isGenerating(nodes) {
  return Boolean(findStopButton(nodes));
}

const SESSION_ERROR_TEXT_RE = /(couldn[’']t continue this session|session ended unexpectedly|something went wrong|restart the conversation from an earlier message|rate limit|quota exceeded)/i;
const RETRY_BUTTON_RE = /^(try again|retry)$/i;
const GO_BACK_BUTTON_RE = /^go back$/i;
const DENY_BUTTON_RE = /^(deny|reject|decline|cancel|not now|don['’]t allow|do not allow|dismiss|tolak|batal|jangan izinkan|jangan benarkan)$/i;
const CHROME_BUTTON_RE = /^(new chat|chat|task|send|send message|submit|stop response|try again|retry|go back|all|filter chats|more actions|share conversation|overview panel|remove from toolbar|copy|good response|bad response|regenerate|edit|close|back|next|previous|settings|preferences|help|attach|upload|add files|microphone|voice|choose model)/i;

export function detectSessionError(nodes) {
  const retryBtn = nodes.find(
    (n) => n.role === 'button' && RETRY_BUTTON_RE.test(n.label.split(',')[0].trim())
  ) || null;
  const goBackBtn = nodes.find(
    (n) => n.role === 'button' && GO_BACK_BUTTON_RE.test(n.label.split(',')[0].trim())
  ) || null;
  const errorNode = nodes.find(
    (n) =>
      (n.role === 'text' || n.role === 'static text' || n.role === 'container' || n.role === 'heading') &&
      // An error card is a short notice; a long answer may just mention a rate limit.
      n.label.length <= 160 &&
      SESSION_ERROR_TEXT_RE.test(n.label)
  ) || null;

  const hasError = Boolean(errorNode || retryBtn);
  return {
    hasError,
    message: errorNode ? errorNode.label.replace(/,\s*Secondary Actions:.*$/i, '').trim() : (retryBtn ? 'Session error (Try again button detected)' : null),
    retryButton: retryBtn ? { index: retryBtn.index, label: retryBtn.label } : null,
    goBackButton: goBackBtn ? { index: goBackBtn.index, label: goBackBtn.label } : null,
  };
}

function getSidebarIndexRange(nodes) {
  const sidebarIdx = nodes.findIndex((n) => n.role === 'list' && /sidebar/i.test(n.label));
  if (sidebarIdx === -1) return { start: -1, end: -1 };
  const sidebarDepth = nodes[sidebarIdx].depth;
  let end = nodes.length - 1;
  for (let i = sidebarIdx + 1; i < nodes.length; i++) {
    if (nodes[i].depth <= sidebarDepth) {
      end = i - 1;
      break;
    }
  }
  return { start: sidebarIdx, end };
}

/** A sidebar row reads "<title>, <badge>" while its task runs, waits for the user, or has an unseen result. */
const CHAT_STATES = { 'in progress': 'in_progress', 'needs attention': 'needs_attention', ready: 'ready' };

/** How far apart, in elements, the buttons of one permission card can be. */
const CARD_SPAN = 8;

/**
 * Finds a permission card: an approving button with a refusing one next to it. Every Gemini card has both,
 * and the pair is what tells it from a lone "Connect" or "Allow" elsewhere in the window.
 * `id` identifies what is being asked, so a later click can check it is still the same request.
 */
export function detectApprovalPrompt(nodes) {
  const sidebar = getSidebarIndexRange(nodes);
  const buttons = [];
  if (nodes.some((n) => n.role === 'heading' && /^rename this chat$/i.test(n.label))) nodes = []; // its Confirm and Cancel are no request
  nodes.forEach((n, pos) => {
    if (n.role !== 'button' || (sidebar.start !== -1 && pos >= sidebar.start && pos <= sidebar.end)) return;
    const label = n.label.split(',')[0].trim();
    if (APPROVAL_BUTTON_RE.test(label)) buttons.push({ pos, label, node: n, allow: true });
    else if (DENY_BUTTON_RE.test(label)) buttons.push({ pos, label, node: n, allow: false });
  });

  const near = (a, b) => Math.abs(a.pos - b.pos) <= CARD_SPAN;
  const first = buttons.find((b) => b.allow && buttons.some((d) => !d.allow && near(b, d)));
  if (!first) return { pending: false, id: null, context: '', parts: [], buttons: [], denyButtons: [] };

  const card = buttons.filter((b) => near(b, first));
  const start = card[0].pos;
  const snippets = [];
  // Text above the buttons, but not the finished answer before the card, which ends in "Copy response" etc.
  const answerEnd = nodes.findLastIndex((n, i) => i < start && n.role === 'button' && /^(good|bad|copy) response$|^more actions$/i.test(n.label));
  for (let i = Math.max(0, start - 10, answerEnd + 1); i < start; i++) {
    const n = nodes[i];
    if (i <= sidebar.end || !['text', 'static text', 'heading', 'container'].includes(n.role)) continue;
    const text = n.label.replace(/,\s*Secondary Actions:.*$/i, '').trim();
    if (text.length >= 4 && !CONTAINER_CHROME_RE.test(text) && !snippets.includes(text)) snippets.push(text);
  }
  const asked = snippets.slice(-3);
  const pick = (allow) =>
    card.filter((b) => b.allow === allow).map((b) => ({ index: b.node.index, label: b.label, rawLabel: b.node.label }));
  return {
    pending: true,
    id: createHash('sha256').update(JSON.stringify([asked, card.map((b) => b.label)])).digest('hex').slice(0, 12),
    context: asked.map((s) => (s.length > 200 ? `${s.slice(0, 200)}…` : s)).join(' — '),
    parts: asked,
    buttons: pick(true),
    denyButtons: pick(false),
  };
}

/** The approving button that grants the least. */
export function pickApproveButton(buttons) {
  return (
    buttons.find((b) => ALLOW_ONCE_RE.test(b.label)) || buttons.find((b) => !ALLOW_FOREVER_RE.test(b.label)) || buttons[0] || null
  );
}

export function detectInteractiveQuestion(nodes) {
  const sidebar = getSidebarIndexRange(nodes);
  const inSidebar = (pos) => sidebar.start !== -1 && pos >= sidebar.start && pos <= sidebar.end;

  // 1) Primary pattern observed in Gemini Desktop macOS AX tree:
  // container "Clarifying questions. Select an option or type an answer."
  //   heading "<Question>, <Opt1>, <Opt2>, ..."
  //   button "Close, Secondary Actions: Close"
  //   scroll area
  //     button "1, Coffee, Value: Not selected"
  //   text field (settable) Add something else
  //   button "Submit"
  const cardIdx = nodes.findIndex(
    (n, i) => !inSidebar(i) && n.role === 'container' && /clarifying questions/i.test(n.label)
  );
  if (cardIdx !== -1) {
    const cardDepth = nodes[cardIdx].depth;
    let question = null;
    const options = [];
    let submitButton = null;
    let freeTextField = null;
    let closeButton = null;

    for (let i = cardIdx + 1; i < nodes.length; i++) {
      const n = nodes[i];
      if (n.depth <= cardDepth) break;
      if (n.role === 'heading' && n.label && !question) {
        question = n.label.replace(/,\s*Secondary Actions:.*$/i, '').trim().slice(0, 220);
        continue;
      }
      if (n.role === 'text field' && /add something else|other|type an answer/i.test(n.label)) {
        freeTextField = { index: n.index, label: n.label };
        continue;
      }
      if (n.role === 'button') {
        const primary = n.label.split(',')[0].trim();
        if (/^close$/i.test(primary)) {
          closeButton = { index: n.index, label: primary };
          continue;
        }
        if (/^(submit|continue|confirm|next|done|kirim|lanjut)$/i.test(primary)) {
          submitButton = { index: n.index, label: primary };
          continue;
        }
        const optMatch = n.label.match(/^\d+,\s*(.+?)(?:,\s*Value:\s*(Selected|Not selected|Checked|Unchecked))?(?:,\s*Secondary Actions:.*)?$/i);
        if (optMatch) {
          options.push({
            index: n.index,
            label: optMatch[1].trim(),
            selected: optMatch[2] ? /^(selected|checked)$/i.test(optMatch[2]) : n.flags.some((f) => /^(selected|checked)$/i.test(f)),
          });
        } else if (!CHROME_BUTTON_RE.test(primary) && primary) {
          options.push({
            index: n.index,
            label: primary,
            selected: /,\s*Value:\s*(Selected|Checked)\b/i.test(n.label) || n.flags.some((f) => /^(selected|checked)$/i.test(f)),
          });
        }
      }
    }

    if (options.length >= 2) {
      return {
        pending: true,
        question: question || 'Gemini is asking a question:',
        multiSelect: false,
        options: options.slice(0, 8),
        submitButton,
        freeTextField,
        closeButton,
      };
    }
  }

  // 2) Fallback: radio buttons or check boxes outside sidebar/toolbar
  const choiceNodes = [];
  let firstChoicePos = -1;
  let multiSelect = false;

  for (let i = 0; i < nodes.length; i++) {
    if (inSidebar(i)) continue;
    const n = nodes[i];
    if (n.role === 'radio button' || n.role === 'check box') {
      const lbl = n.label.split(',')[0].trim();
      if (!lbl || CHROME_BUTTON_RE.test(lbl)) continue;
      if (firstChoicePos === -1) firstChoicePos = i;
      if (n.role === 'check box') multiSelect = true;
      choiceNodes.push({
        index: n.index,
        label: lbl,
        selected: n.flags.some((f) => /^(selected|checked)$/i.test(f)),
      });
    }
  }

  if (choiceNodes.length < 2) {
    return { pending: false, question: null, multiSelect: false, options: [], submitButton: null };
  }

  let question = null;
  for (let i = firstChoicePos - 1; i >= Math.max(0, firstChoicePos - 8); i--) {
    if (inSidebar(i)) continue;
    const n = nodes[i];
    if ((n.role === 'text' || n.role === 'static text' || n.role === 'heading') && n.label) {
      const cleaned = n.label.replace(/,\s*Secondary Actions:.*$/i, '').trim();
      if (cleaned.length >= 6) {
        question = cleaned.slice(0, 220);
        break;
      }
    }
  }

  let submitButton = null;
  const lastChoiceIdx = choiceNodes[choiceNodes.length - 1].index;
  for (let i = firstChoicePos; i < Math.min(nodes.length, firstChoicePos + choiceNodes.length + 8); i++) {
    const n = nodes[i];
    if (n.role === 'button' && n.index > lastChoiceIdx) {
      const primary = n.label.split(',')[0].trim();
      if (/^(submit|continue|confirm|next|done|kirim|lanjut)$/i.test(primary)) {
        submitButton = { index: n.index, label: primary };
        break;
      }
    }
  }

  return {
    pending: true,
    question: question || 'Gemini is asking a question:',
    multiSelect,
    options: choiceNodes.slice(0, 8),
    submitButton,
  };
}

export function extractSidebarChats(nodes) {
  const sidebarIdx = nodes.findIndex((n) => n.role === 'list' && /sidebar/i.test(n.label));
  if (sidebarIdx === -1) return [];

  const sidebarDepth = nodes[sidebarIdx].depth;
  const chats = [];
  let passedAllHeader = false;

  for (let i = sidebarIdx + 1; i < nodes.length; i++) {
    const n = nodes[i];
    if (n.depth <= sidebarDepth) break;
    if (n.role !== 'button') continue;

    const cleanLabel = n.label.replace(/,\s*Value:.*$/i, '').trim();
    if (/^All$/i.test(cleanLabel)) {
      passedAllHeader = true;
      continue;
    }
    if (!passedAllHeader) continue;
    if (/^Filter chats/i.test(cleanLabel)) continue;

    const [, title, suffix] = cleanLabel.match(/^(.*?)(?:,\s*(In progress|Needs attention|Ready))?$/i);
    const state = CHAT_STATES[suffix?.toLowerCase()] || null;
    const selected = n.flags.some((f) => f.toLowerCase() === 'selected');

    if (title) {
      chats.push({ index: n.index, title, selected, state, inProgress: state === 'in_progress' });
    }
  }

  return chats;
}

export function cleanAssistantText(raw) {
  let text = String(raw || '')
    .replace(/,\s*Secondary Actions:.*$/i, '')
    .replace(/\ufffc+/g, ' ')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();

  // Deduplicate exact repeated halves (e.g. "391 391" or "Rome Rome" from macOS AX markdown+plain duplication)
  const dupMatch = text.match(/^([\s\S]+?)\s+\1$/);
  if (dupMatch && dupMatch[1].trim().length > 0) {
    text = dupMatch[1].trim();
  } else if (text.length > 120) {
    const probe = text.slice(0, 40).replace(/[*#`_]/g, '').trim();
    if (probe.length >= 20) {
      const dupAt = text.indexOf(probe, Math.floor(text.length * 0.35));
      if (dupAt > 40) {
        text = text.slice(0, dupAt).trim();
      }
    }
  }
  return text;
}

const CONTAINER_CHROME_RE = /^(chat turn navigation|popover|sidebar|toolbar|secondary actions:|gemini is ai and can make mistakes\.?|gemini can make mistakes|text:\s*memeriksa|view backups)/i;
const FOOTER_DISCLAIMER_RE = /^(gemini is ai and can make mistakes\.?|gemini can make mistakes[\s\S]*|info|view backups|files in your connected folders are backed up[\s\S]*|thinking it through|completed)$/i;
const TIMESTAMP_ONLY_RE = /^\d{1,2}\s+[A-Za-z]{3,9}\s+at\s+\d{1,2}[.:]\d{2}\s*(AM|PM)?$/i;

export function extractConversationTurns(nodes) {
  const sidebar = getSidebarIndexRange(nodes);
  const inSidebar = (pos) => sidebar.start !== -1 && pos >= sidebar.start && pos <= sidebar.end;

  const rawBlocks = [];
  for (let i = 0; i < nodes.length; i++) {
    if (inSidebar(i)) continue;
    const n = nodes[i];
    if (n.role === 'heading' && n.label) {
      const text = n.label.replace(/\ufffc+/g, '').trim();
      if (text && !FOOTER_DISCLAIMER_RE.test(text)) {
        rawBlocks.push({ role: 'user', index: n.index, text });
      }
    } else if (n.role === 'image' && n.label) {
      const lbl = cleanAssistantText(n.label);
      if (lbl && !/^(avatar|icon|logo|profile)$/i.test(lbl)) {
        rawBlocks.push({ role: 'assistant', index: n.index, text: `![Image: ${lbl}]` });
      }
    } else if (n.role === 'link' && n.label) {
      const lbl = cleanAssistantText(n.label);
      if (lbl && !FOOTER_DISCLAIMER_RE.test(lbl)) {
        rawBlocks.push({ role: 'assistant', index: n.index, text: `🔗 ${lbl}`, isLink: true });
      }
    } else if (n.role === 'text' && n.label && n.label.length > 0) {
      const text = cleanAssistantText(n.label);
      if (!text || FOOTER_DISCLAIMER_RE.test(text) || TIMESTAMP_ONLY_RE.test(text)) continue;
      // Detect file attachment chip (filename followed by timestamp or "Open" button within next 2 nodes)
      const next1 = nodes[i + 1];
      const next2 = nodes[i + 2];
      const isFileChip =
        text.length <= 80 &&
        /\.[a-z0-9]{1,8}$/i.test(text) &&
        ((next1?.role === 'button' && /^open$/i.test(next1.label)) ||
          (next2?.role === 'button' && /^open$/i.test(next2.label)));
      rawBlocks.push({
        role: 'assistant',
        index: n.index,
        text: isFileChip ? `📎 ${text}` : text,
      });
    } else if (n.role === 'container' && n.label && !CONTAINER_CHROME_RE.test(n.label)) {
      const text = cleanAssistantText(n.label);
      if (text && text.length >= 20 && !FOOTER_DISCLAIMER_RE.test(text) && !/^Text:\s*/i.test(text)) {
        rawBlocks.push({ role: 'assistant', index: n.index, text });
      }
    }
  }

  // Group consecutive assistant blocks into a single turn with paragraph breaks while deduplicating overlaps
  const turns = [];
  for (const b of rawBlocks) {
    const prev = turns[turns.length - 1];
    if (prev && prev.role === 'assistant' && b.role === 'assistant') {
      if (prev.text === b.text || prev.text.includes(b.text)) continue;
      if (b.isLink && prev.text.includes(b.text.replace(/^🔗\s*/, ''))) continue;
      if (b.text.includes(prev.text)) {
        prev.text = b.text;
        prev.index = b.index;
        continue;
      }
      prev.text = `${prev.text}\n\n${b.text}`;
      prev.index = b.index;
      continue;
    }
    if (prev && prev.role === 'user' && b.role === 'user' && prev.text === b.text) continue;
    turns.push({ role: b.role, index: b.index, text: b.text });
  }
  return turns;
}

export function extractFirstUserHeading(nodes) {
  const turns = extractConversationTurns(nodes);
  const firstUser = turns.find((t) => t.role === 'user');
  return firstUser ? firstUser.text : null;
}

export function extractLastReply(nodes) {
  const turns = extractConversationTurns(nodes);
  for (let i = turns.length - 1; i >= 0; i--) {
    if (turns[i].role === 'assistant') {
      return turns[i];
    }
  }
  return null;
}
