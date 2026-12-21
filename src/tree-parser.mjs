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

const APPROVAL_BUTTON_RE = /^(accept|approve|allow|allow once|allow always|confirm|grant access|connect folder|run command|yes, allow)$/i;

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

export function isGenerating(nodes) {
  return nodes.some(
    (n) => n.role === 'button' && /^stop response$/i.test(n.label.split(',')[0].trim())
  );
}

/**
 * Human-in-the-loop safety guard: detects approval/confirmation buttons
 * so the wrapper pauses and alerts the user instead of auto-clicking them.
 */
export function detectApprovalPrompt(nodes) {
  const matches = nodes.filter((n) => {
    if (n.role !== 'button') return false;
    const primary = n.label.split(',')[0].trim();
    return APPROVAL_BUTTON_RE.test(primary);
  });
  return {
    pending: matches.length > 0,
    buttons: matches.map((m) => ({ index: m.index, label: m.label })),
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

    const inProgress = /,?\s*In progress$/i.test(cleanLabel);
    const title = cleanLabel.replace(/,?\s*In progress$/i, '').trim();
    const selected = n.flags.some((f) => f.toLowerCase() === 'selected');

    if (title) {
      chats.push({ index: n.index, title, selected, inProgress });
    }
  }

  return chats;
}

export function extractConversationTurns(nodes) {
  // Collect user headings and assistant text blocks inside the transcript table rows
  const turns = [];
  for (const n of nodes) {
    if (n.role === 'heading' && n.label) {
      turns.push({ role: 'user', index: n.index, text: n.label });
    } else if (n.role === 'text' && n.label && n.label.length > 0) {
      let text = n.label.replace(/,\s*Secondary Actions:.*$/i, '').trim();
      // macOS AX for Gemini Desktop often duplicates markdown + plain text side-by-side.
      // If the first 40 chars reappear later in the string, keep the first (markdown) half.
      if (text.length > 120) {
        const probe = text.slice(0, 40).replace(/[*#`_]/g, '').trim();
        if (probe.length >= 20) {
          const dupAt = text.indexOf(probe, Math.floor(text.length * 0.35));
          if (dupAt > 40) {
            text = text.slice(0, dupAt).trim();
          }
        }
      }
      turns.push({ role: 'assistant', index: n.index, text });
    }
  }
  return turns;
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
