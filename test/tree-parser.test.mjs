import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { ROOT } from './helpers.mjs';

const p = await import(path.join(ROOT, 'src', 'tree-parser.mjs'));
// A real window's structure with every title, name and message replaced.
const nodes = p.parseTree(fs.readFileSync(path.join(import.meta.dirname, 'fixtures', 'long-chat.txt'), 'utf8'));
const tree = (...lines) => p.parseTree(lines.map((l, i) => `${i} ${l}`).join('\n'));

test('recorded window: controls', () => {
  assert.equal(nodes.length, 336);
  assert.equal(p.findNewChatButton(nodes).index, 5);
  assert.equal(p.findInputBox(nodes).index, 110);
  assert.equal(p.findModelButton(nodes).currentModel, 'Neon');
  assert.equal(p.isGenerating(nodes), false);
  assert.equal(p.detectSessionError(nodes).hasError, false);
});

test('recorded window: sidebar rows carry a title and a state', () => {
  const chats = p.extractSidebarChats(nodes);
  assert.equal(chats.length, 23);
  assert.equal(chats.filter((c) => c.selected).length, 1);
  assert.deepEqual(chats.filter((c) => c.state).map((c) => c.state), ['in_progress', 'in_progress', 'needs_attention']);
  assert.ok(chats.every((c) => !/in progress|needs attention/i.test(c.title)));
});

test('an approval keeps its texts apart and whole, so a rule can check all of them', () => {
  const long = `echo ${'x'.repeat(300)}; rm -rf ~`;
  const a = p.detectApprovalPrompt(p.parseTree(['0 text Run Command', `1 text ${long}`, '2 button Allow once', '3 button Don’t allow'].join('\n')));
  assert.deepEqual(a.parts, ['Run Command', long]);
});

test('all three sidebar badges are split from the title', () => {
  const chats = p.extractSidebarChats(
    p.parseTree(['0 list Sidebar', '\t1 button All', '\t2 button One, In progress', '\t3 button Two, Needs attention', '\t4 button Three, Ready', '\t5 button Four, five'].join('\n'))
  );
  assert.deepEqual(chats.map((c) => [c.title, c.state]), [['One', 'in_progress'], ['Two', 'needs_attention'], ['Three', 'ready'], ['Four, five', null]]);
});

test('recorded window: the transcript alternates between user and answer', () => {
  const turns = p.extractConversationTurns(nodes);
  assert.equal(turns.filter((t) => t.role === 'user').length, 9);
  assert.equal(turns.at(-1).role, 'assistant');
});

test('recorded window: nothing in it is an approval', () => {
  assert.equal(p.detectApprovalPrompt(nodes).pending, false);
});

test('an approval needs a refusing button next to it', () => {
  assert.equal(p.detectApprovalPrompt(tree('text Allow access to notes?', 'button Allow')).pending, false);
  const card = p.detectApprovalPrompt(tree('text Allow access to notes?', 'button Cancel', 'button Allow'));
  assert.equal(card.pending, true);
  assert.equal(card.context, 'Allow access to notes?');
  assert.deepEqual(card.denyButtons.map((b) => b.label), ['Cancel']);
});

test('the request id follows what is asked, not where it sits', () => {
  const ask = (what, ...before) => p.detectApprovalPrompt(tree(...before, `text Allow access to ${what}?`, 'button Don’t allow', 'button Allow once')).id;
  assert.equal(ask('notes'), ask('notes', 'button Search'));
  assert.notEqual(ask('notes'), ask('everything'));
  const long = 'x'.repeat(300);
  assert.notEqual(ask(long + 'a'), ask(long + 'b'), 'the shown text is cut, the id is not');
});

test('the narrowest approving button wins', () => {
  const pick = (...labels) => p.pickApproveButton(labels.map((label, index) => ({ index, label }))).label;
  assert.equal(pick('Always allow', 'Allow for this chat', 'Allow once'), 'Allow once');
  assert.equal(pick('Always allow', 'Allow'), 'Allow');
  assert.equal(pick('Always allow'), 'Always allow');
});

test('an answer that mentions a rate limit is not an error', () => {
  assert.equal(p.detectSessionError(tree(`text ${'How a rate limit works in detail. '.repeat(10)}`)).hasError, false);
  assert.equal(p.detectSessionError(tree('text Something went wrong', 'button Try again')).hasError, true);
});

test('a card with Malay buttons is a permission card, and the smallest grant is picked', () => {
  const card = p.detectApprovalPrompt(
    p.parseTree(
      [
        '0 container Let Gemini run this task on a remote computer with network access?',
        '\t1 heading Let Gemini run this task on a remote computer with network access?',
        '\t2 text python3 a.py',
        '\t3 button Jangan benarkan',
        '\t4 button Benarkan untuk sembang ini',
        '\t5 button Benarkan satu kali',
      ].join('\n')
    )
  );
  assert.equal(card.pending, true);
  assert.equal(p.pickApproveButton(card.buttons).label, 'Benarkan satu kali');
  assert.equal(card.denyButtons[0].label, 'Jangan benarkan');
});
