/**
 * In-memory stand-in for Gemini Desktop behind Orca's computer-use RPC socket.
 * It keeps the behaviours the CLI depends on:
 *  - a full read renumbers every element, separately for each RPC session;
 *  - `rootElementIndex` reads one subtree and keeps the known indexes;
 *  - an action needs an index from that session and fails if the element changed.
 */
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

const PID = 4242;
const WINDOW_ID = 7;

export class FakeGemini {
  constructor({ chats = [], open = null, replyAfterMs = 600, renameAfterMs = 200, reply = 'Done.', transcriptLagMs = 0 } = {}) {
    this.transcriptLagMs = transcriptLagMs;
    this.lagging = null;
    this.nextId = 1;
    this.chats = chats.map((c) => this.chat(c));
    this.openId = this.chats.find((c) => c.title === open)?.id ?? null;
    this.composer = '';
    this.mode = 'task';
    this.model = 'Neon';
    this.popover = false;
    this.sendWorks = true;
    this.clickOpensChat = true;
    this.replyAfterMs = replyAfterMs;
    this.renameAfterMs = renameAfterMs;
    this.reply = reply;
    this.clicks = [];
    this.approved = [];
    this.calls = [];
    this.nodesRead = 0;
    this.onCall = null;
    this.sessions = new Map();
    this.known = []; // folders in the Folders menu
    this.folders = [];
    this.folderMenu = false;
    this.renaming = null; // what is in the rename box
  }

  chat({ title, state = null, turns = [], approval = null, error = null, extra = [] }) {
    return { id: this.nextId++, title, state, turns: [...turns], approval, error, extra };
  }

  get open() {
    return this.chats.find((c) => c.id === this.openId) || null;
  }

  /** After a click on another chat the sidebar changes at once, the transcript a moment later. */
  get shownChat() {
    return this.lagging && Date.now() < this.lagging.until ? this.lagging.chat : this.open;
  }

  find(title) {
    return this.chats.find((c) => c.title === title);
  }

  show(title) {
    this.openId = title == null ? null : this.find(title).id;
  }

  elements() {
    const out = [];
    const add = (depth, role, label, key, flags = []) => out.push({ depth, role, label, key: key || `${role}:${label}`, flags });
    const open = this.open;
    add(0, 'standard window', open ? `Gemini — ${open.title}` : 'Gemini', 'window');
    add(1, 'split group', '', 'split');
    add(2, 'button', 'Search');
    add(2, 'button', 'Toggle Sidebar');
    add(2, 'button', 'Account, Secondary Actions: account_settings');
    add(2, 'button', 'New chat');
    add(2, 'scroll area', '', 'sidebar-scroll');
    add(3, 'list', 'Sidebar', 'sidebar');
    const row = (label, key, flags) => {
      add(4, 'outline row', '', `${key}:row`);
      add(5, 'cell', '', `${key}:cell`);
      add(6, 'button', label, key, flags);
    };
    row('Library', 'nav:library');
    row('All, Value: expanded', 'nav:all');
    add(6, 'button', 'Filter chats by task state, All');
    for (const c of this.chats) {
      row(c.title + (c.state ? `, ${c.state}` : ''), `chat:${c.id}`, c.id === this.openId ? ['selected'] : []);
    }
    add(2, 'text entry area', this.composer || 'What’s next?', 'composer', ['settable']);
    if (!open) {
      for (const m of ['Chat', 'Task']) add(2, 'button', m, `mode:${m}`, this.mode === m.toLowerCase() ? ['selected'] : []);
    }
    if (this.folders.length) add(2, 'button', 'Remove, Secondary Actions: Remove', 'unfolder');
    if (!open || this.folders.length) add(2, 'button', this.folders.length ? path.basename(this.folders[0]) : 'Folders', 'folders');
    add(2, 'button', `${this.model}, Choose model`, 'model');
    if (this.folderMenu) for (const f of this.known) add(3, 'menu item', `${path.basename(f)}, Value: ${f}`, `folder:${f}`);
    if (this.composer) add(2, 'button', 'Send');
    if (open?.state === 'In progress') add(2, 'button', 'Stop response');
    add(2, 'scroll area', '', 'transcript');
    const shown = this.shownChat;
    (shown?.turns || []).forEach((t, i) => {
      const k = `turn:${shown.id}:${i}`;
      add(3, 'table row', '', k);
      add(4, 'cell', '', `${k}:cell`);
      if (t.role === 'user') add(5, 'heading', t.text, `${k}:text`);
      else {
        add(5, 'text', t.text, `${k}:text`);
        add(5, 'button', 'Copy response', `${k}:copy`);
      }
    });
    for (const [role, label] of shown?.extra || []) add(3, role, label, `extra:${shown.id}:${label}`);
    if (shown?.approval) {
      const k = `approval:${shown.id}:${shown.approval.context}`;
      add(3, 'text', shown.approval.context, `${k}:text`);
      for (const b of shown.approval.buttons || ['Allow once', 'Always allow', 'Don’t allow']) add(3, 'button', b, `${k}|${b}`);
    }
    if (shown?.error) {
      add(3, 'text', shown.error, `error:${shown.id}`);
      add(3, 'button', 'Try again', `retry:${shown.id}`);
    }
    if (this.renaming !== null) {
      add(1, 'sheet', '', 'sheet');
      add(2, 'text field', `Rename this chat, Value: ${this.renaming}`, 'rename', ['settable']);
      add(2, 'button', 'Cancel');
      add(2, 'button', 'Confirm');
    }
    if (this.popover) {
      add(1, 'container', 'popover', 'popover');
      for (const m of ['Helium', 'Neon', 'Carbon']) add(2, 'button', `About ${m}, ${m}`, `pick:${m}`, m === this.model ? ['selected'] : []);
    }
    return out;
  }

  read(session, rootIndex) {
    const all = this.elements();
    let map = this.sessions.get(session);
    let shown = all;
    if (rootIndex != null) {
      const root = map?.find((e) => e.index === rootIndex);
      const at = root ? all.findIndex((e) => e.key === root.key) : -1;
      if (at === -1) throw { code: 'element_not_found', message: `element ${rootIndex} is not in the current cached snapshot; run get-app-state again and use a fresh element index` };
      let end = at + 1;
      while (end < all.length && all[end].depth > all[at].depth) end++;
      let next = Math.max(...map.map((e) => e.index)) + 1;
      shown = all.slice(at, end).map((e) => ({ ...e, depth: e.depth - all[at].depth, index: map.find((m) => m.key === e.key)?.index ?? next++ }));
      const seen = new Set(shown.map((e) => e.index));
      this.sessions.set(session, [...map.filter((e) => !seen.has(e.index)), ...shown]);
    } else {
      shown = all.map((e, index) => ({ ...e, index }));
      this.sessions.set(session, shown);
    }
    this.nodesRead += shown.length;
    const title = all[0].label;
    const lines = shown.map((e) => `${'\t'.repeat(e.depth)}${e.index} ${e.role}${e.flags.length ? ` (${e.flags.join(', ')})` : ''} ${e.label}`.trimEnd());
    return {
      snapshot: {
        id: String(this.calls.length),
        window: { id: WINDOW_ID, title, width: 1800, height: 1130 },
        elementCount: shown.length,
        treeText: `App=com.google.GeminiMacOS (pid ${PID})\nWindow: "${title}", App: Gemini.\n\n${lines.join('\n')}`,
      },
    };
  }

  target(session, index) {
    const known = this.sessions.get(session)?.find((e) => e.index === index);
    const now = known && this.elements().find((e) => e.key === known.key);
    if (!now) throw { code: 'element_not_found', message: `element ${index} is no longer in this window; run get-app-state again and use a fresh element index` };
    return now;
  }

  click(el) {
    this.clicks.push(el.label);
    const [kind, id] = el.key.split(':');
    if (kind === 'chat' && this.refuseChat && this.find(this.refuseChat).id === Number(id)) {
      throw { code: 'background_unavailable', message: 'window 7 of Gemini is on another Space; nothing was sent.' };
    }
    if (kind === 'chat') {
      if (this.transcriptLagMs) this.lagging = { chat: this.shownChat, until: Date.now() + this.transcriptLagMs };
      if (this.clickOpensChat) this.openId = Number(id);
      if (this.open?.state === 'Ready') this.open.state = null;
    } else if (el.label === 'New chat') this.openId = null;
    else if (kind === 'mode') this.mode = id.toLowerCase();
    else if (kind === 'folders') {
      this.folderMenu = true;
      throw { code: 'action_timeout', message: 'the app did not answer' };
    } else if (kind === 'folder') {
      this.folders.push(id);
      this.folderMenu = false;
    } else if (el.label === 'Cancel') this.renaming = null;
    else if (el.label === 'Confirm') {
      this.open.title = this.renaming;
      this.renaming = null;
    } else if (kind === 'model') this.popover = !this.popover;
    else if (kind === 'pick') {
      this.model = id;
      this.popover = false;
    } else if (el.label === 'Send') this.submit();
    else if (kind === 'approval') {
      const c = this.shownChat;
      this.approved.push({ chat: c.title, context: c.approval.context, button: el.label });
      c.approval = null;
      c.state = null;
      c.turns.push({ role: 'assistant', text: 'Approved work finished.' });
    } else if (kind === 'retry') {
      this.open.error = null;
      this.open.turns.push({ role: 'assistant', text: 'Recovered.' });
    }
  }

  submit() {
    if (!this.sendWorks) return;
    const text = this.composer;
    this.composer = '';
    let chat = this.open;
    if (!chat) {
      chat = this.chat({ title: 'New chat' });
      this.chats.unshift(chat);
      this.openId = chat.id;
      setTimeout(() => (chat.title = this.newTitle || `About ${text.split(' ').slice(0, 3).join(' ')}`), this.renameAfterMs).unref();
    }
    chat.turns.push({ role: 'user', text });
    chat.state = 'In progress';
    setTimeout(() => {
      if (chat.approvalOnReply) {
        chat.approval = chat.approvalOnReply;
        chat.state = 'Needs attention';
        return;
      }
      // A result the user has not looked at yet gets a badge.
      chat.state = this.openId === chat.id ? null : 'Ready';
      chat.turns.push({ role: 'assistant', text: this.reply });
    }, this.replyAfterMs).unref();
  }

  async handle(method, p) {
    this.calls.push({ method, root: p?.rootElementIndex ?? null });
    await this.onCall?.(method, p, this.calls.length);
    if (method === 'test.rename' && this.namedLate) [this.open.title, this.namedLate] = [this.namedLate, null];
    if (method === 'test.rename') return void (this.renaming = this.renameShows || this.open.title);
    if (method === 'status.get') return { appVersion: 'test' };
    if (method === 'computer.listWindows') return { windows: [{ id: WINDOW_ID, title: 'Gemini', width: 1800, height: 1130 }] };
    if (method === 'computer.getAppState') return this.read(p.session, p.rootElementIndex);
    if (method === 'computer.click') this.click(this.target(p.session, p.elementIndex));
    else if (method === 'computer.setValue') {
      if (this.target(p.session, p.elementIndex).key === 'rename') this.renaming = p.value;
      else this.composer = p.value;
    } else if (method === 'computer.pasteText') this.composer += p.text;
    else if (method === 'computer.pressKey') {
      if (p.key === 'Escape') Object.assign(this, { popover: false, folderMenu: false });
      if (p.key === 'Return') this.submit();
    } else throw { code: 'unsupported', message: method };
    return this.read(p.session);
  }

  count(method, full) {
    return this.calls.filter((c) => c.method === method && (full === undefined || (c.root === null) === full)).length;
  }

  async listen(dir) {
    const endpoint = path.join(dir, 'orca.sock');
    this.server = net.createServer((sock) => {
      let buf = '';
      sock.on('error', () => {});
      sock.on('data', async (d) => {
        buf += d;
        const nl = buf.indexOf('\n');
        if (nl === -1) return;
        const msg = JSON.parse(buf.slice(0, nl));
        buf = buf.slice(nl + 1);
        let frame;
        try {
          frame = { id: msg.id, ok: true, result: await this.handle(msg.method, msg.params) };
        } catch (error) {
          frame = { id: msg.id, ok: false, error: { code: error.code, message: error.message } };
        }
        if (!sock.destroyed) sock.write(JSON.stringify(frame) + '\n');
      });
    });
    await new Promise((r) => this.server.listen(endpoint, r));
    const meta = path.join(dir, 'orca-runtime.json');
    fs.writeFileSync(meta, JSON.stringify({ authToken: 'test', transports: [{ kind: 'unix', endpoint }] }));
    return meta;
  }

  close() {
    this.server?.close();
  }
}
