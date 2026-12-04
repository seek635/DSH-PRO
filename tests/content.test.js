'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const extension = path.join(__dirname, '..', 'extension');
const frameOrigin = 'chrome-extension://dshpro-test';
const panelUrl = `${frameOrigin}/panel.html`;

function runScript(file, globals) {
  vm.runInNewContext(fs.readFileSync(path.join(extension, file), 'utf8'), globals, { filename: file });
}

test('the host page only mounts the extension panel and ignores foreign resize messages', () => {
  const subscriptions = [];
  const mounts = [];
  const frame = { style: {}, contentWindow: {} };
  const shadow = { append(value) { assert.equal(value, frame); } };
  const host = { attachShadow({ mode }) { assert.equal(mode, 'closed'); return shadow; } };
  const track = (surface) => (type, handler) => subscriptions.push({ surface, type, handler });

  runScript('content.js', {
    chrome: { runtime: { getURL(file) { assert.equal(file, 'panel.html'); return panelUrl; } } },
    document: {
      createElement(tag) { return tag === 'iframe' ? frame : host; },
      documentElement: { append(value) { mounts.push(value); } },
      addEventListener: track('document'),
    },
    window: { addEventListener: track('window') },
  });

  assert.deepEqual(mounts, [host]);
  assert.equal(frame.src, panelUrl);
  assert.deepEqual(subscriptions.map(({ surface, type }) => [surface, type]), [['window', 'message']]);
  const onMessage = subscriptions[0].handler;
  const collapsedHeight = frame.style.height;
  const resize = { origin: frameOrigin, source: frame.contentWindow, data: { type: 'dshpro-panel-size', expanded: true } };

  onMessage({ ...resize, origin: 'https://chat.deepseek.com' });
  onMessage({ ...resize, source: {} });
  assert.equal(frame.style.height, collapsedHeight);
  onMessage(resize);
  assert.notEqual(frame.style.height, collapsedHeight);
});

class PanelElement {
  constructor() {
    this.listeners = new Map();
    this.children = [];
    this.label = '';
    this.value = '';
    this.clientHeight = this.scrollHeight = this.scrollTop = 0;
  }

  get textContent() { return this.label + this.children.map((child) => child.textContent).join(''); }
  set textContent(text) { this.label = String(text); this.children = []; }
  set innerHTML(_) { throw new Error('Task or answer must be rendered as text'); }
  append(child) { this.children.push(child); }
  replaceChildren(...children) { this.children = children; }
  setAttribute() {}
  focus() {}
  addEventListener(type, handler) { this.listeners.set(type, handler); }
  requestSubmit() { return this.fire('submit'); }

  fire(type, fields = {}) {
    const event = { ...fields, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
    this.listeners.get(type)?.(event);
    return event;
  }
}

const flush = () => new Promise(setImmediate);
const workspace = 'D:\\fixture';
const draftKey = `dshpro.draft:${workspace}`;
const pendingKey = `dshpro.pending:${workspace}:local-default`;
const health = { ok: true, status: 200, json: {
  allowedRoots: [workspace], dsh: { binFound: true }, capabilities: ['final-only-conversations'],
} };
const conversation = (turns) => ({ ok: true, status: 200, json: { turns } });

async function openPanel(storage, respond) {
  const html = fs.readFileSync(path.join(extension, 'panel.html'), 'utf8');
  const elements = Object.fromEntries([...html.matchAll(/id="dshpro-([a-z]+)"/g)]
    .map(([, id]) => [id, new PanelElement()]));
  const calls = [];
  let timerId = 0;
  const timers = new Map();
  runScript('panel.js', {
    document: {
      getElementById(id) { return elements[id.slice('dshpro-'.length)]; },
      createElement() { return new PanelElement(); },
    },
    window: { parent: { postMessage() {} } },
    chrome: { storage: { local: {
      async get(keys) {
        return Object.fromEntries([keys].flat().map((key) => [key, storage[key]]));
      },
      async set(values) { Object.assign(storage, values); },
    } }, runtime: {
      async sendMessage(call) { calls.push(call); return respond(call); },
    } },
    crypto: { randomUUID: () => 'kept-request-id' },
    setTimeout(handler) { timers.set(++timerId, handler); return timerId; },
    clearTimeout(id) { timers.delete(id); },
  });
  await flush();
  return { elements, calls, async poll() {
    assert.equal(timers.size, 1, 'an active turn schedules one poll');
    const [id, handler] = timers.entries().next().value;
    timers.delete(id);
    await handler();
    await flush();
  } };
}

test('offline and busy submissions keep drafts while the panel shows only final answers', async () => {
  const storage = { workspace, [draftKey]: '分析入口文件' };
  let online = false;
  let turns = [];
  const panel = await openPanel(storage, (call) => {
    if (call.path === '/health') return online ? health : { ok: false, status: 0 };
    if (call.method === 'POST') {
      const { requestId, task } = call.body;
      turns = [{ requestId, task, status: 'running', answer: '隐藏中间内容', liveTail: '隐藏日志' }];
    }
    return conversation(turns);
  });
  const { elements, calls } = panel;

  assert.equal(elements.task.value, '分析入口文件');
  assert.equal(elements.send.disabled, true);
  assert.equal(elements.task.fire('keydown', { key: 'Enter' }).defaultPrevented, true);
  assert.equal(elements.compose.fire('submit').defaultPrevented, true);
  await flush();
  assert.equal(calls.filter((call) => call.method === 'POST').length, 0);
  assert.equal(storage[draftKey], '分析入口文件');

  online = true;
  elements.connect.fire('submit');
  await flush();
  assert.equal(elements.send.disabled, false);
  assert.equal(elements.task.fire('keydown', { key: 'Enter', shiftKey: true }).defaultPrevented, false);
  assert.equal(elements.task.fire('keydown', { key: 'Enter', isComposing: true }).defaultPrevented, false);
  elements.task.fire('keydown', { key: 'Enter' });
  await flush();
  assert.equal(elements.messages.textContent, '分析入口文件');
  assert.equal(elements.task.value, '');

  elements.task.value = '下一条草稿';
  elements.task.fire('input');
  assert.equal(elements.send.disabled, true);
  elements.compose.fire('submit');
  elements.task.fire('keydown', { key: 'Enter' });
  await flush();
  assert.equal(calls.filter((call) => call.method === 'POST').length, 1);
  assert.equal(storage[draftKey], '下一条草稿');

  turns = [{ ...turns[0], status: 'done', answer: '<img src=x> 最终答复' }];
  await panel.poll();
  assert.equal(elements.messages.textContent, '分析入口文件<img src=x> 最终答复');
  assert.equal(elements.send.disabled, false);
  assert.equal(elements.task.value, '下一条草稿');
});

test('a reload matches a pending request to the running turn without resubmitting', async () => {
  const request = { requestId: 'accepted-before-reload', task: '恢复任务' };
  const storage = { workspace, [draftKey]: request.task, [pendingKey]: request };
  let turn = { ...request, status: 'running' };
  const { elements, calls, poll } = await openPanel(storage, (call) => (
    call.path === '/health' ? health : conversation([turn])
  ));

  assert.equal(elements.messages.textContent, request.task);
  assert.equal(elements.messages.children.length, 1);
  assert.equal(elements.task.value, '');
  assert.equal(storage[pendingKey], null);
  assert.equal(elements.stop.hidden, false);

  turn = { ...turn, status: 'done', answer: '已恢复最终答复。' };
  await poll();
  assert.equal(elements.messages.textContent, '恢复任务已恢复最终答复。');
  assert.equal(elements.messages.children.length, 1);
  assert.equal(elements.stop.hidden, true);
  assert.equal(calls.some((call) => call.method === 'POST'), false);
});

test('a retry keeps the same request ID after the submit response is lost', async () => {
  const task = '检查工作区';
  const storage = { workspace, [draftKey]: task };
  let attempts = 0;
  const { elements, calls } = await openPanel(storage, (call) => {
    if (call.path === '/health') return health;
    if (call.method === 'POST') {
      attempts++;
      if (attempts === 1) return { ok: false, status: 0 };
      if (attempts === 2) return { ok: false, status: 409 };
      return conversation([{ ...call.body, status: 'done', answer: '检查完成。' }]);
    }
    return conversation([]);
  });
  elements.compose.fire('submit');
  await flush();
  assert.equal(elements.task.value, task);
  const pendingId = storage[pendingKey].requestId;

  elements.task.value = '下一条草稿';
  elements.task.fire('input');
  elements.retry.fire('click');
  await flush();
  assert.equal(storage[pendingKey].requestId, pendingId);
  elements.retry.fire('click');
  await flush();
  assert.deepEqual(calls.filter((call) => call.method === 'POST').map((call) => call.body.requestId), [pendingId, pendingId, pendingId]);
  assert.equal(storage[pendingKey], null);
  assert.equal(elements.task.value, '下一条草稿');
  assert.equal(elements.messages.textContent, '检查工作区检查完成。');
});

test('bridge requests come only from the extension panel and reach only conversation routes', async () => {
  const id = 'dshpro-test';
  const sender = { id, url: panelUrl };
  const fetched = [];
  let receive;
  runScript('background.js', {
    URL, AbortSignal,
    chrome: {
      runtime: { id, getURL: () => panelUrl, onMessage: { addListener(handler) { receive = handler; } } },
      storage: { local: { async get() { return { token: 'fixture-token' }; } } },
    },
    async fetch(url, options) {
      fetched.push({ url, options });
      return { ok: true, status: 200, json: async () => ({ turns: [] }) };
    },
  });

  const healthRequest = { type: 'bridge', method: 'GET', path: '/health' };
  assert.equal(receive(healthRequest, { ...sender, url: 'https://chat.deepseek.com/' }, assert.fail), false);
  async function request(message) {
    return new Promise((resolve) => assert.equal(receive(message, sender, resolve), true));
  }
  assert.equal((await request({ type: 'bridge', method: 'POST', path: '/tool' })).status, 400);
  assert.equal((await request({ ...healthRequest, path: 'https://example.invalid/health' })).status, 400);
  assert.equal(fetched.length, 0);

  const body = { conversationId: 'local-default', requestId: 'bridge-fixture', workspace, task: '检查' };
  const accepted = await request({ type: 'bridge', method: 'POST', path: '/conversation', body });
  assert.equal(accepted.status, 200);
  assert.equal(fetched.length, 1);
  assert.equal(fetched[0].url.href, 'http://127.0.0.1:8765/conversation');
  assert.equal(fetched[0].options.headers.Authorization, 'Bearer fixture-token');
  assert.equal(fetched[0].options.redirect, 'error');
  assert.deepEqual(JSON.parse(fetched[0].options.body), body);
});
