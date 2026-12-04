'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const net = require('node:net');
const { once } = require('node:events');
const { spawn } = require('node:child_process');
const { setTimeout: wait } = require('node:timers/promises');
const { Conversations } = require('../bridge/conversations');
const { HandoffManager } = require('../bridge/handoff');
const { readFinalEvent } = require('../bridge/headless-output');

const CONVERSATION = { conversationId: 'conversation-fixture' };

function fixture(t, source) {
  const temp = fs.realpathSync(os.tmpdir());
  const workspace = fs.mkdtempSync(path.join(temp, 'dsh-pro-conversation-test-'));
  const dshBin = path.join(workspace, 'fixture.cjs');
  fs.writeFileSync(dshBin, source, 'utf8');
  const config = { allowedRoots: [workspace], dshBin, handoffTimeoutMs: 30000, handoffTimeoutMaxMs: 30000 };
  const handoff = new HandoffManager(config);
  const conversations = new Conversations(config, handoff);
  t.after(async () => {
    if (handoff.current) {
      handoff.cancel(handoff.current.runId);
      await waitForRun(handoff);
    }
    assert.equal(path.dirname(fs.realpathSync(workspace)), temp);
    assert.match(path.basename(workspace), /^dsh-pro-conversation-test-/);
    fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 3 });
  });
  return { workspace, config, handoff, conversations };
}

async function waitForRun(handoff) {
  const deadline = Date.now() + 10000;
  while (handoff.current && Date.now() < deadline) await wait(25);
  assert.equal(handoff.current, null, 'fixture executor finished');
}

test('headless parser supports split UTF-8 and long streams of intermediate events', () => {
  const output = readFinalEvent();
  output.push(Buffer.from('startup diagnostic\n{"type":"session","sessionId":"test"}\n'));
  output.push(Buffer.from('x'.repeat(1024 * 1024 + 1)));
  const tail = Buffer.from('\n{"type":"tool_result","result":"PRIVATE"}\n{"type":"final","text":"完成🎉"}\n{"type":"runtime_summary","detail":"extra diagnostic"}\n');
  const split = tail.indexOf(Buffer.from('🎉')) + 2;
  output.push(tail.subarray(0, split));
  output.push(tail.subarray(split));
  assert.equal(output.finish(), '完成🎉');
});

test('conversation frames filter diagnostics, resume after restart, and preserve manual plans', async (t) => {
  const { workspace, config, handoff, conversations } = fixture(t, `
    if (!process.argv.includes('--json')) {
      console.log('manual handoff text');
    } else {
      console.log('startup diagnostic');
      console.log(JSON.stringify({ type: 'session', sessionId: 'example' }));
      for (let i = 0; i < 40; i++) console.log(JSON.stringify({ type: 'tool_result', result: 'PRIVATE'.repeat(1200) }));
      console.error('internal reasoning');
      console.log(JSON.stringify({ type: 'final', text: '交付结果' }));
    }
  `);
  const manual = handoff.start({ workspace, planText: '计划原文' });
  await waitForRun(handoff);
  assert.equal(handoff.get(manual.runId).stdout.trim(), 'manual handoff text');

  const args = { ...CONVERSATION, requestId: 'request-fixture-1', task: '只检查文件' };
  const submitted = conversations.submit(args);
  assert.equal(submitted.status, 'running');
  assert.equal(conversations.submit(args).runId, submitted.runId);
  assert.throws(() => conversations.submit({ ...args, task: '另一条任务' }), { code: 'E_ARGS_INVALID' });
  assert.throws(() => conversations.submit({ ...args, requestId: 'different-request' }), { code: 'E_BUSY' });
  assert.equal(conversations.read(args).turns[0].answer, undefined);
  assert.equal(handoff.get(submitted.runId).liveTail, undefined);

  await waitForRun(handoff);
  const recovered = new Conversations(config, new HandoffManager(config));
  const { turns } = recovered.read(args);
  assert.equal(turns.length, 1);
  assert.equal(turns[0].status, 'done');
  assert.equal(turns[0].answer, '交付结果');
  assert.equal(recovered.submit(args).runId, submitted.runId);
  assert.match(fs.readFileSync(path.join(workspace, '.dsh-pro', 'outputs', `${submitted.runId}-stdout.txt`), 'utf8'), /PRIVATE/);
  assert.equal(fs.readFileSync(path.join(workspace, '.dsh-pro/current-plan.md'), 'utf8'), '计划原文');

  const next = conversations.submit({ ...args, requestId: 'request-fixture-2', task: '继续' });
  await waitForRun(handoff);
  const plan = fs.readFileSync(path.join(workspace, '.dsh-pro/plans', `${next.runId}-对话任务.md`), 'utf8');
  assert.match(plan, /只检查文件.*交付结果/);
});

test('unframed or failed executions expose no raw output', async (t) => {
  const { handoff, conversations } = fixture(t, `
    console.log('unframed diagnostic');
    console.log(JSON.stringify({ type: 'session', sessionId: 'example' }));
    if (require('node:fs').existsSync('fail-after-final')) {
      console.log(JSON.stringify({ type: 'final', text: 'must stay local' }));
      process.exitCode = 1;
    }
  `);
  const args = { ...CONVERSATION, requestId: 'request-fixture-1', task: '检查文件' };
  conversations.submit(args);
  await waitForRun(handoff);
  assert.equal(conversations.read(args).turns[0].status, 'failed');
  fs.writeFileSync(path.join(handoff.config.allowedRoots[0], 'fail-after-final'), '');
  const second = { ...args, requestId: 'request-fixture-2' };
  conversations.submit(second);
  await waitForRun(handoff);
  const { turns } = conversations.read(second);
  assert.equal(turns[0].status, 'failed');
  assert.doesNotMatch(JSON.stringify(turns), /unframed diagnostic|must stay local/);
});

test('pending runs report interrupted after restart and cancellation holds the slot until close', async (t) => {
  const { config, handoff, conversations } = fixture(t, 'setTimeout(() => process.exit(0), 15000)');
  const args = { ...CONVERSATION, requestId: 'request-fixture-1', task: '等待任务' };
  const submitted = conversations.submit(args);
  const recovered = new Conversations(config, new HandoffManager(config));
  assert.equal(recovered.submit(args).status, 'interrupted');
  assert.equal(recovered.submit(args).runId, submitted.runId);
  assert.throws(() => recovered.submit({ ...args, requestId: 'different-request' }), { code: 'E_BUSY' });
  const stop = conversations.cancel({ ...args });
  assert.equal(stop.status, 'interrupted');
  // The old manager still owns the child until it closes.
  assert.equal(handoff.cancel(submitted.runId).status, 'cancelling');
  assert.throws(() => conversations.submit({ ...args, requestId: 'request-fixture-2' }), { code: 'E_BUSY' });
  await waitForRun(handoff);
  assert.equal(handoff.get(submitted.runId).status, 'cancelled');
  assert.doesNotThrow(() => handoff.assertIdle());
});

test('conversation endpoints require authentication and serve the projected final reply', async (t) => {
  const socket = net.createServer().listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const port = socket.address().port;
  await new Promise((resolve) => socket.close(resolve));

  const { workspace, config } = fixture(t, `
    console.log('launcher log');
    console.log(JSON.stringify({ type: 'session', sessionId: 'example' }));
    console.log(JSON.stringify({ type: 'final', text: 'HTTP 任务完成' }));
  `);
  for (const file of ['server.js', 'guard.js', 'tools.js', 'handoff.js', 'headless-output.js', 'state.js', 'conversations.js']) {
    fs.copyFileSync(path.join(__dirname, '../bridge', file), path.join(workspace, file));
  }
  const token = 'fixture-only-token'.repeat(3);
  fs.writeFileSync(path.join(workspace, 'config.json'), JSON.stringify({ ...config, port, token }));
  const child = spawn(process.execPath, ['server.js'], { cwd: workspace, windowsHide: true, stdio: 'ignore' });
  const closed = once(child, 'close');
  const base = `http://127.0.0.1:${port}`;
  const request = (route, body, auth = true) => fetch(base + route, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'Content-Type': 'application/json', ...(auth ? { Authorization: 'Bearer ' + token } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(3000),
  });
  try {
    let health;
    for (let attempts = 0; attempts < 50; attempts++) {
      try { health = await (await request('/health')).json(); break; } catch { await wait(50); }
    }
    assert.ok(health?.capabilities.includes('final-only-conversations'));
    const args = { ...CONVERSATION, requestId: 'request-http-test', task: '验证 HTTP 调用', workspace };
    assert.equal((await request('/conversation', args, false)).status, 401);
    assert.equal((await request('/conversation', { ...args, workspace: path.dirname(workspace) })).status, 403);
    const accepted = await (await request('/conversation', args)).json();
    assert.equal(accepted.status, 'running');
    const url = `/conversation/${args.conversationId}?` + new URLSearchParams({ workspace, requestId: args.requestId });
    let turn;
    for (let attempts = 0; attempts < 40; attempts++) {
      ({ turns: [turn] } = await (await request(url)).json());
      if (turn.status === 'done') break;
      await wait(50);
    }
    assert.equal(turn.answer, 'HTTP 任务完成');
    assert.doesNotMatch(JSON.stringify(turn), /launcher log/);
  } finally {
    if (child.exitCode === null) child.kill();
    await closed;
  }
});
