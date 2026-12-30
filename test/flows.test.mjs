import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setup, sleep, until, approvalId } from './helpers.mjs';

const said = (...pairs) => pairs.map(([role, text]) => ({ role, text }));
const ALPHA = { title: 'Alpha', turns: said(['user', 'alpha question'], ['assistant', 'alpha answer']) };
const BETA = { title: 'Beta', turns: said(['user', 'beta question'], ['assistant', 'beta answer']) };
const agent = (o) => ({ namespace: 'default', status: 'running', preExistingTitles: [], ...o });

// --- sharing the app with its user ----------------------------------------

test('chats are not switched under a user who is typing in Gemini', async (t) => {
  const env = await setup(t, { chats: [ALPHA, BETA], open: 'Alpha' });
  env.setUser({ front: 'com.google.GeminiMacOS', idle: 1 });
  for (const args of [['switch-chat', 'Beta'], ['send', '--to', 'Beta', 'hi'], ['spawn', 'hi'], ['send', 'hi']]) {
    const res = await env.ctl(...args);
    assert.equal(res.code, 1, args.join(' '));
    assert.match(res.json.error, /using Gemini/);
  }
  assert.deepEqual(env.app.clicks, []);
  assert.equal(env.app.composer, '');

  env.setUser({ front: 'com.google.GeminiMacOS', idle: 60 });
  assert.equal((await env.ctl('switch-chat', 'Beta')).code, 0);
});

test('a moment without an answer from Gemini does not fail a read or strand the user', async (t) => {
  const env = await setup(t, { chats: [ALPHA, { ...BETA, approval: { context: 'Allow access to notes?' } }], open: 'Alpha' });
  const busy = { code: 'action_timeout', message: "'Gemini' is not answering accessibility requests (no reply within 3.0 s); it may be busy or hung." };
  let reads = 0;
  let clicksHome = 0;
  env.app.onCall = (method, p) => {
    if (method === 'computer.getAppState' && ++reads % 4 === 1) throw busy;
    if (method === 'computer.click' && env.app.open?.title === 'Beta' && ++clicksHome <= 3) throw busy;
  };
  const { json } = await env.ctl('approve', 'Beta', '--return-to-prev');
  assert.equal(json.status, 'awaiting_confirmation');
  assert.equal(json.returnedTo, 'Alpha');
});

test('a command that fails halfway puts the user back', async (t) => {
  const env = await setup(t, { chats: [ALPHA, BETA], open: 'Alpha' });
  env.app.sendWorks = false;
  for (const args of [['send', '--to', 'Beta', 'hi'], ['spawn', 'hi']]) {
    env.app.composer = '';
    const res = await env.ctl(...args);
    assert.equal(res.code, 1);
    assert.equal(env.app.open?.title, 'Alpha', args[0]);
  }
});

test('send does not overwrite a message the user has not sent yet', async (t) => {
  const env = await setup(t, { chats: [ALPHA], open: 'Alpha' });
  env.app.composer = 'half a thought';
  const res = await env.ctl('send', 'my prompt');
  assert.equal(res.code, 1);
  assert.match(res.json.error, /unsent/);
  assert.equal(env.app.composer, 'half a thought');
});

test('a chat that could not be put back is reported', async (t) => {
  const env = await setup(t, { chats: [ALPHA, { ...BETA, approval: { context: 'Allow access to notes?' } }], open: 'Alpha' });
  const peek = await env.ctl('approve', 'Beta', '--return-to-prev');
  assert.equal(peek.json.returnedTo, 'Alpha');
  assert.deepEqual(peek.json.parts, ['Allow access to notes?']);
  assert.deepEqual(env.app.approved, []);

  env.app.refuseChat = 'Alpha'; // e.g. the user moved to another Space meanwhile
  const stuck = await env.ctl('approve', 'Beta', '--return-to-prev');
  assert.equal(stuck.json.returnedTo, null);
  assert.match(stuck.json.warning, /"Alpha"/);
});

// --- the right chat -------------------------------------------------------

test('switch-chat refuses a title that matches more than one chat', async (t) => {
  const env = await setup(t, { chats: [ALPHA, { title: 'Report May' }, { title: 'Report June' }, { title: 'Twin' }, { title: 'Twin' }], open: 'Alpha' });
  for (const query of ['Report', 'Twin']) {
    const res = await env.ctl('switch-chat', query);
    assert.equal(res.code, 1);
    assert.match(res.json.error, /ambiguous/);
  }
  assert.deepEqual(env.app.clicks, []);
  assert.equal(env.app.open.title, 'Alpha');

  const ok = await env.ctl('switch-chat', 'june');
  assert.equal(ok.json.switchedTo, 'Report June');
  assert.equal(env.app.open.title, 'Report June');
});

test('approve opens the twin that waits, and only when one of them does', async (t) => {
  const waiting = { title: 'Twin', state: 'Needs attention', approval: { context: 'Allow access to notes?' } };
  const env = await setup(t, { chats: [ALPHA, { title: 'Twin' }, waiting], open: 'Alpha' });
  const peek = await env.ctl('approve', 'Twin');
  assert.equal(peek.json.status, 'awaiting_confirmation');
  assert.deepEqual(peek.json.parts, ['Allow access to notes?']);
  const yes = await env.ctl('approve', 'Twin', '--yes', '--request', peek.json.request);
  assert.equal(yes.json.status, 'approved');

  const both = await setup(t, { chats: [ALPHA, waiting, { ...waiting }], open: 'Alpha' });
  assert.match((await both.ctl('approve', 'Twin')).json.error, /ambiguous/);
});

test('"Title#2" picks one of several chats with the same title', async (t) => {
  const twin = (note) => ({ title: 'Twin', state: 'Needs attention', approval: { context: `Allow access to ${note}?` }, turns: [{ role: 'user', text: note }] });
  const env = await setup(t, { chats: [ALPHA, twin('first'), twin('second')], open: 'Alpha' });
  assert.match((await env.ctl('approve', 'Twin')).json.error, /ambiguous/);
  const peek = await env.ctl('approve', 'Twin#2');
  assert.equal(peek.json.parts.at(-1), 'Allow access to second?');
  const other = await env.ctl('approve', 'Twin#1');
  assert.equal(other.json.parts.at(-1), 'Allow access to first?');
  assert.match((await env.ctl('switch-chat', 'Twin#3')).json.error, /No sidebar chat matched/);
});

test('switch-chat fails when Gemini does not actually open the chat', async (t) => {
  const env = await setup(t, { chats: [ALPHA, BETA], open: 'Alpha' });
  env.app.clickOpensChat = false;
  const res = await env.ctl('switch-chat', 'Beta');
  assert.equal(res.code, 1);
});

test('a chat that needs attention keeps its real title', async (t) => {
  const env = await setup(t, { chats: [ALPHA, { ...BETA, state: 'Needs attention' }], open: 'Alpha' });
  const { json } = await env.ctl('list-chats');
  assert.deepEqual(json.chats.map((c) => [c.title, c.state, c.inProgress]), [['Alpha', null, false], ['Beta', 'needs_attention', false]]);
});

test('wait reports the chat it started on, not the one the user opened meanwhile', async (t) => {
  const env = await setup(t, { chats: [{ ...ALPHA, state: 'In progress', turns: ALPHA.turns.slice(0, 1) }, BETA], open: 'Alpha' });
  const waiting = env.ctl('wait', '--timeout', '20000');
  await until(() => env.app.calls.length >= 2, 'wait to look at Alpha');
  await sleep(300);
  env.app.show('Beta');
  await sleep(1500);
  const alpha = env.app.find('Alpha');
  alpha.state = null;
  alpha.turns.push({ role: 'assistant', text: 'late alpha answer' });
  const res = await waiting;
  assert.equal(res.json.reply, 'late alpha answer');
  assert.match(res.json.windowTitle, /Alpha/);
  assert.equal(env.app.open.title, 'Beta', 'the user gets their chat back');
});

test('wait follows its chat through Gemini renaming it', async (t) => {
  const env = await setup(t, { chats: [{ ...ALPHA, state: 'In progress', turns: ALPHA.turns.slice(0, 1) }, BETA], open: 'Alpha' });
  const waiting = env.ctl('wait', '--timeout', '20000');
  await until(() => env.app.calls.length >= 2, 'wait to look at Alpha');
  await sleep(500);
  const chat = env.app.open;
  chat.title = 'A Better Name';
  await sleep(1500);
  chat.state = null;
  chat.turns.push({ role: 'assistant', text: 'renamed answer' });
  const res = await waiting;
  assert.equal(res.json.reply, 'renamed answer');
  assert.equal(res.json.chatTitle, 'A Better Name');
});

test('wait does not hand back an old answer while the last message is unanswered', async (t) => {
  const env = await setup(t, { chats: [{ ...ALPHA, turns: [...ALPHA.turns, { role: 'user', text: 'second question' }] }], open: 'Alpha' });
  const waiting = env.ctl('wait', '--timeout', '20000');
  await sleep(6000);
  env.app.open.turns.push({ role: 'assistant', text: 'second answer' });
  assert.equal((await waiting).json.reply, 'second answer');
});

// --- the right approval ---------------------------------------------------

const SAFE = { context: 'Allow access to notes?' };
const RISKY = { context: 'Run command: delete everything?' };

for (const command of [['approve', '--tg-confirm'], ['wait', '--tg-confirm', '--timeout', '15000']]) {
  test(`${command[0]}: a Telegram yes does not approve a prompt that replaced the shown one`, async (t) => {
    const env = await setup(t, { chats: [{ ...ALPHA, approval: SAFE, state: 'Needs attention' }], open: 'Alpha' });
    const running = env.ctl(...command);
    const id = await approvalId(env);
    env.app.open.approval = RISKY;
    env.telegram.tap(`va:a:${id}`);
    const res = await running;
    assert.deepEqual(env.app.approved, []);
    assert.equal(res.json.ok, false);
    assert.equal(res.json.decision, 'request_changed');
  });

  test(`${command[0]}: a Telegram yes goes to the shown chat after the user moved on`, async (t) => {
    const env = await setup(t, {
      chats: [{ ...ALPHA, approval: SAFE, state: 'Needs attention' }, { ...BETA, approval: RISKY, state: 'Needs attention' }],
      open: 'Alpha',
    });
    const running = env.ctl(...command);
    const id = await approvalId(env);
    env.app.show('Beta');
    env.telegram.tap(`va:a:${id}`);
    const res = await running;
    assert.deepEqual(env.app.approved, [{ chat: 'Alpha', context: SAFE.context, button: 'Allow once' }]);
    assert.equal(res.json.ok, true);
    assert.equal(env.app.open.title, 'Beta', 'the user gets their chat back');
  });
}

test('the Telegram request names the chat, the prompt and the button', async (t) => {
  const env = await setup(t, { chats: [{ ...ALPHA, approval: { ...SAFE, buttons: ['Always allow', 'Allow once', 'Deny'] } }], open: 'Alpha' });
  const running = env.ctl('approve', '--tg-confirm');
  const id = await approvalId(env);
  const message = env.notifications()[0].join(' ');
  for (const part of ['Alpha', SAFE.context, 'Allow once']) assert.ok(message.includes(part), part);
  env.telegram.tap(`va:a:${id}`);
  await running;
  assert.equal(env.app.approved[0].button, 'Allow once', 'the narrowest permission wins');
});

test('the UI lock is free while waiting for the Telegram answer', async (t) => {
  const env = await setup(t, { chats: [{ ...ALPHA, approval: SAFE }, BETA], open: 'Alpha' });
  const running = env.ctl('approve', '--tg-confirm');
  const id = await approvalId(env);
  const other = await Promise.race([env.ctl('switch-chat', 'Beta'), sleep(8000).then(() => null)]);
  assert.ok(other, 'another command had to wait for the owner to answer');
  env.telegram.tap(`va:r:${id}`);
  assert.equal((await running).json.decision, 'reject');
  assert.deepEqual(env.app.approved, []);
});

test('approve --yes --request only accepts the request that was shown', async (t) => {
  const env = await setup(t, { chats: [{ ...ALPHA, approval: SAFE }, BETA], open: 'Alpha' });
  const { json: status } = await env.ctl('status');
  assert.equal(status.approvalRequest.context, SAFE.context);
  env.app.open.approval = RISKY;
  const stale = await env.ctl('approve', 'Alpha', '--yes', '--request', status.approvalRequest.id);
  assert.equal(stale.code, 1);
  assert.equal(stale.json.status, 'request_changed');
  assert.deepEqual(env.app.approved, []);

  env.app.open.approval = SAFE;
  env.app.show('Beta');
  const ok = await env.ctl('approve', 'Alpha', '--yes', '--request', status.approvalRequest.id, '--return-to-prev');
  assert.equal(ok.json.ok, true);
  assert.equal(env.app.approved[0].context, SAFE.context);
  assert.equal(env.app.open.title, 'Beta');
});

test('approve needs one exact chat', async (t) => {
  const env = await setup(t, { chats: [{ ...ALPHA, title: 'Twin', approval: SAFE }, { ...BETA, title: 'Twin', approval: RISKY }], open: null });
  const res = await env.ctl('approve', 'Twin', '--yes');
  assert.equal(res.code, 1);
  assert.deepEqual(env.app.approved, []);
});

test('a lone Connect, Confirm or Allow button is not an approval', async (t) => {
  const env = await setup(t, {
    chats: [{ ...ALPHA, extra: [['text', 'Connect your calendar to see events'], ['button', 'Connect'], ['button', 'Confirm'], ['button', 'Allow']] }],
    open: 'Alpha',
  });
  assert.equal((await env.ctl('status')).json.approvalPending, false);
  assert.equal((await env.ctl('approve', '--yes')).json.status, 'no_approval_pending');
  assert.equal((await env.ctl('wait', '--timeout', '15000')).json.status, 'completed');
  assert.deepEqual(env.app.clicks, []);
});

// --- send and spawn -------------------------------------------------------

test('send fails when the message never shows up in the chat', async (t) => {
  const env = await setup(t, { chats: [ALPHA], open: 'Alpha' });
  env.app.sendWorks = false;
  const res = await env.ctl('send', 'hello there');
  assert.equal(res.code, 1);
  assert.equal(res.json.ok, false);
  assert.match(res.json.error, /not confirmed/);
});

test('send does not take an identical older message as proof', async (t) => {
  const env = await setup(t, { chats: [ALPHA], open: 'Alpha' });
  env.app.sendWorks = false;
  assert.equal((await env.ctl('send', 'alpha question')).code, 1);
});

test('send --to writes to that chat and waits for that answer', async (t) => {
  const env = await setup(t, { chats: [ALPHA, BETA], open: 'Alpha', reply: 'fresh answer' });
  const { json } = await env.ctl('send', '--to', 'Beta', '--wait', '--timeout', '15000', 'new question');
  assert.equal(json.reply, 'fresh answer');
  assert.equal(json.chatTitle, 'Beta');
  assert.equal(env.app.find('Alpha').turns.length, 2);
});

test('send --new-chat never falls back to the open chat', async (t) => {
  const env = await setup(t, { chats: [ALPHA], open: 'Alpha' });
  const click = env.app.click.bind(env.app);
  env.app.click = (el) => el.label !== 'New chat' && click(el);
  assert.equal((await env.ctl('send', '--new-chat', 'secret plan')).code, 1);
  assert.equal(env.app.find('Alpha').turns.length, 2);
  assert.equal(env.app.composer, '');
});

test('a click that timed out is not sent twice', async (t) => {
  const env = await setup(t, { chats: [ALPHA], open: 'Alpha' });
  const click = env.app.click.bind(env.app);
  let sends = 0;
  env.app.click = (el) => {
    if (el.label !== 'Send') return click(el);
    sends++;
    throw { code: 'action_timeout', message: 'native macOS provider click timed out' };
  };
  assert.equal((await env.ctl('send', 'hello there')).code, 1);
  assert.equal(sends, 1);
});

test('send --new-chat --wait returns the final title even when the answer comes first', async (t) => {
  const env = await setup(t, { chats: [ALPHA], open: 'Alpha', replyAfterMs: 300, renameAfterMs: 6000 });
  const { json } = await env.ctl('send', '--new-chat', '--wait', '--timeout', '20000', 'count to three');
  assert.equal(json.reply, 'Done.');
  assert.equal(json.chatTitle, 'About count to three');
});

test('spawn waits for a slow title and tracks the right chat', async (t) => {
  const env = await setup(t, { chats: [ALPHA, BETA], open: 'Alpha', renameAfterMs: 11000, replyAfterMs: 14000 });
  const { json } = await env.ctl('spawn', '--name', 'w1', 'count to three', '--return-to-prev');
  assert.equal(json.agent.chatTitle, 'About count to three');
  assert.equal(json.agent.status, 'running');
  assert.equal(env.app.open.title, 'Alpha');
});

test('spawn then poll --read returns the answer, and the agent ends completed', async (t) => {
  const env = await setup(t, { chats: [ALPHA], open: 'Alpha', reply: 'one two three', replyAfterMs: 4000 });
  await env.ctl('spawn', '--name', 'w1', 'count to three', '--return-to-prev');
  const { json } = await env.ctl('poll', 'w1', '--read', '--return-to', 'Alpha', '--timeout', '20000');
  assert.equal(json.ok, true);
  assert.equal(json.agents[0].reply, 'one two three');
  assert.equal(json.agents[0].status, 'completed');
  assert.equal(env.app.open.title, 'Alpha');
});

test('a chat named by a title it no longer has is followed through its tracked agent', async (t) => {
  const env = await setup(t, {
    chats: [ALPHA, { title: 'Final Name', turns: said(['user', 'count to three'], ['assistant', '1 2 3']) }],
    open: 'Alpha',
  });
  env.saveRegistry([agent({ id: 'w1', chatTitle: 'count to three', initialTitle: 'count to three', promptPreview: 'count to three', preExistingTitles: ['Alpha'] })]);
  const first = await env.ctl('send', '--to', 'count to three', 'and to five');
  assert.equal(first.json.chatTitle, 'Final Name');
  env.app.show('Alpha');
  env.saveRegistry([agent({ id: 'w1', chatTitle: 'count to three', initialTitle: 'count to three', promptPreview: 'count to three', preExistingTitles: ['Alpha'] })]);
  env.app.clicks = [];
  const again = await env.ctl('switch-chat', 'count to three');
  assert.equal(env.app.clicks.length, 1, 'the chat was opened more than once');
  assert.equal(again.json.switchedTo, 'Final Name');
  const pending = await env.ctl('switch-chat', '(pending:w1)');
  assert.equal(pending.json.switchedTo, 'Final Name');
  assert.equal((await env.ctl('switch-chat', 'something else')).code, 1);
});

test('a tracked chat is found even when the transcript appears after the sidebar changed', async (t) => {
  const env = await setup(t, {
    chats: [ALPHA, { title: 'Final Name', turns: said(['user', 'count to three'], ['assistant', '1 2 3']) }],
    open: 'Alpha',
    transcriptLagMs: 2500,
  });
  env.saveRegistry([agent({ id: 'w1', chatTitle: 'count to three', initialTitle: 'count to three', promptPreview: 'count to three', preExistingTitles: ['Alpha'] })]);
  const { json } = await env.ctl('switch-chat', 'count to three');
  assert.equal(json.switchedTo, 'Final Name');
});

test('a tracked chat is told apart from another chat with the same title', async (t) => {
  const twin = (q) => ({ title: 'Twin', turns: said(['user', q], ['assistant', 'ok']) });
  const env = await setup(t, { chats: [ALPHA, twin('something else'), twin('count to three')], open: 'Alpha', transcriptLagMs: 1200 });
  env.saveRegistry([agent({ id: 'w1', chatTitle: 'Twin', promptPreview: 'count to three', preExistingTitles: ['Alpha'], status: 'running' })]);
  const { json } = await env.ctl('agents', '--sync');
  assert.equal(json.agents[0].status, 'completed');
  assert.equal(json.agents[0].lastError ?? null, null);
});

test('approve never takes the previous chat’s card for that of the chat it just opened', async (t) => {
  const env = await setup(t, {
    chats: [{ ...ALPHA, approval: { context: 'Run command: delete everything?' } }, { ...BETA, approval: { context: 'Allow access to notes?' } }],
    open: 'Alpha',
    transcriptLagMs: 2500,
  });
  await env.ctl('approve', 'Beta', '--yes');
  assert.deepEqual(env.app.approved.map((a) => [a.chat, a.context]), [['Beta', 'Allow access to notes?']]);
});

test('wait and send read the chat they opened, not the one still on screen', async (t) => {
  const env = await setup(t, {
    chats: [ALPHA, { ...BETA, turns: said(['user', 'beta question'], ['assistant', 'beta answer']) }],
    open: 'Alpha',
    transcriptLagMs: 2500,
  });
  const waited = await env.ctl('wait', 'Beta', '--timeout', '15000');
  assert.equal(waited.json.reply, 'beta answer');
  env.app.show('Alpha');
  env.app.sendWorks = false;
  const sent = await env.ctl('send', '--to', 'Beta', 'beta question');
  assert.equal(sent.code, 1, 'the older identical message was taken as proof');
});

test('a pending agent is found by its prompt, never by position', async (t) => {
  const env = await setup(t, {
    chats: [ALPHA, { title: 'Owner New Chat', turns: said(['user', 'private stuff']) }, { title: 'Mine', turns: said(['user', 'count to three'], ['assistant', '1 2 3']) }],
    open: 'Alpha',
  });
  env.saveRegistry([agent({ id: 'w1', chatTitle: '(pending:w1)', promptPreview: 'count to three', preExistingTitles: ['Alpha'], sidebarIndex: 17 })]);
  const { json } = await env.ctl('agents', '--sync');
  assert.equal(json.agents[0].chatTitle, 'Mine');
  assert.equal(json.agents[0].status, 'completed');
  assert.equal(env.app.open.title, 'Alpha');
});

test('an agent whose chat is gone ends as missing and poll says so', async (t) => {
  const env = await setup(t, { chats: [ALPHA, { title: 'Someone Else', turns: said(['user', 'other work']) }], open: 'Alpha' });
  env.saveRegistry([agent({ id: 'w1', chatTitle: '(pending:w1)', promptPreview: 'count to three', preExistingTitles: ['Alpha'] })]);
  const res = await env.ctl('poll', 'w1', '--read', '--timeout', '15000');
  assert.equal(res.json.agents[0].status, 'missing');
  assert.equal(res.json.ok, false);
  assert.notEqual(res.code, 0);
  assert.equal(env.app.open.title, 'Alpha');
});

test('poll reports an agent that needs approval', async (t) => {
  const env = await setup(t, { chats: [ALPHA, { ...BETA, state: 'Needs attention', approval: SAFE }], open: 'Alpha' });
  env.saveRegistry([agent({ id: 'w1', chatTitle: 'Beta', promptPreview: 'beta question' })]);
  const res = await env.ctl('poll', 'w1', '--timeout', '10000');
  assert.equal(res.code, 2);
  assert.equal(res.json.agents[0].status, 'awaiting_approval');
  assert.deepEqual(env.app.approved, []);
});

test('poll --tg-confirm approves the tracked chat only', async (t) => {
  const env = await setup(t, { chats: [{ ...ALPHA, approval: RISKY }, { ...BETA, state: 'Needs attention', approval: SAFE }], open: 'Alpha' });
  env.saveRegistry([agent({ id: 'w1', chatTitle: 'Beta', promptPreview: 'beta question' })]);
  const running = env.ctl('poll', 'w1', '--read', '--tg-confirm', '--return-to', 'Alpha', '--timeout', '20000');
  env.telegram.tap(`va:a:${await approvalId(env)}`);
  const { json } = await running;
  assert.deepEqual(env.app.approved.map((a) => a.chat), ['Beta']);
  assert.match(json.agents[0].reply, /Approved work finished/);
});

test('read refuses a chat that does not hold the tracked prompt', async (t) => {
  const env = await setup(t, { chats: [ALPHA, BETA], open: 'Alpha' });
  env.saveRegistry([agent({ id: 'w1', chatTitle: 'Beta', promptPreview: 'a different task' })]);
  const res = await env.ctl('read', 'w1');
  assert.equal(res.code, 1);
  assert.notEqual(env.registry()[0].reply, 'beta answer');
});

test('an unreadable registry is reported and left alone', async (t) => {
  const env = await setup(t, { chats: [ALPHA], open: 'Alpha' });
  const fs = await import('node:fs');
  fs.writeFileSync(env.env.GEMINI_CTL_REGISTRY, '{"agents":[{"id":"precious"');
  const res = await env.ctl('spawn', '--name', 'w1', 'hello there');
  assert.equal(res.code, 1);
  assert.match(res.json.error, /agents\.json/);
  assert.match(fs.readFileSync(env.env.GEMINI_CTL_REGISTRY, 'utf8'), /precious/);
  assert.deepEqual(env.app.clicks, [], 'fails before a chat is created');
});

// --- cost -----------------------------------------------------------------

test('a read that waits in Orca’s queue is not sent again', async (t) => {
  const env = await setup(t, { chats: [ALPHA], open: 'Alpha' });
  env.app.onCall = (method) => (method === 'computer.getAppState' ? sleep(1500) : null);
  const res = await env.ctlWith({ GEMINI_CTL_RPC_TIMEOUT_MS: '1000' }, 'list-chats');
  assert.equal(res.code, 1);
  assert.match(res.json.error, /timeout/i);
  assert.equal(env.app.count('computer.getAppState'), 1);
});

test('watching a long chat reads the sidebar, not the transcript', async (t) => {
  const long = { ...ALPHA, state: 'In progress', turns: Array.from({ length: 200 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', text: `turn ${i}` })) };
  const env = await setup(t, { chats: [long, BETA], open: 'Alpha' });
  setTimeout(() => (env.app.find('Alpha').state = null), 8000).unref();
  await env.ctl('wait', '--timeout', '20000');
  assert.ok(env.app.count('computer.getAppState', true) <= 3, `full reads: ${env.app.count('computer.getAppState', true)}`);

  env.app.calls = [];
  await env.ctl('list-chats');
  assert.equal(env.app.count('computer.getAppState', true), 0, 'the index cache carries over between commands');
});

test('spawn connects known folders before the message and gives the chat its own title', async (t) => {
  const env = await setup(t, { chats: [ALPHA], open: 'Alpha', replyAfterMs: 4000 });
  env.app.known = ['~/work/other', '~/work/a', '/opt/b'];
  const { json } = await env.ctl('spawn', '--name', 'w1', '--title', 'unit 3', '--folder', '~/work/a', '--folder', '/opt/b', '--folder', '/opt/new', 'count to three', '--return-to-prev');
  assert.deepEqual(env.app.folders, ['~/work/a', '/opt/b']);
  assert.deepEqual(json.missingFolders, ['/opt/new']);
  assert.equal(json.agent.chatTitle, 'unit 3', json.renameError);
  assert.equal(json.agent.status, 'running');
  assert.ok(env.app.find('unit 3'));
  assert.equal(env.app.open.title, 'Alpha');
});

test('spawn keeps its title when Gemini names the chat at the same moment', async (t) => {
  const env = await setup(t, { chats: [ALPHA], open: 'Alpha', replyAfterMs: 4000 });
  env.app.namedLate = 'Counting numbers';
  const { json } = await env.ctl('spawn', '--name', 'w1', '--title', 'unit 3', 'count to three');
  assert.equal(json.agent.chatTitle, 'unit 3', json.renameError);
  assert.equal(json.renameError, undefined);
});

test('rename-chat refuses a taken title and leaves the box closed when it fails', async (t) => {
  const env = await setup(t, { chats: [ALPHA, BETA], open: 'Alpha' });
  assert.equal((await env.ctl('rename-chat', 'Beta', 'Alpha')).code, 1);
  assert.equal((await env.ctl('rename-chat', 'Beta', 'Gamma', '--return-to-prev')).json.title, 'Gamma');
  env.app.renameShows = 'Someone else';
  assert.match((await env.ctl('rename-chat', 'Gamma', 'Delta', '--return-to-prev')).json.error, /Someone else/);
  assert.equal(env.app.renaming, null);
  assert.deepEqual(env.app.chats.map((c) => c.title), ['Alpha', 'Gamma']);
  assert.equal(env.app.open.title, 'Alpha');
});
