'use strict';

const ACTIVE = new Set(['starting', 'running', 'cancelling']);
const POLL_MS = 5000;
const controls = Object.fromEntries(
  ['panel', 'open', 'close', 'new', 'workspace', 'settings', 'connect', 'token',
    'messages', 'status', 'compose', 'task', 'retry', 'stop', 'send'].map(
    (id) => [id, document.getElementById('dshpro-' + id)],
  ),
);
const state = {
  workspace: '',
  conversationId: '',
  ready: false,
  runtimeFound: false,
  connected: false,
  loading: true,
  submitting: false,
  cancelling: false,
  turns: [],
  pending: null,
  pollTimer: null,
  readVersion: 0,
  lastRendered: null,
};

const storage = chrome.storage.local;
const draftKey = (workspace) => 'dshpro.draft:' + workspace;
const sessionKey = (workspace) => 'dshpro.session:' + workspace;
const pendingKey = () => 'dshpro.pending:' + state.workspace + ':' + state.conversationId;
const activeTurn = () => state.turns.find((turn) => ACTIVE.has(turn.status));
const conversationPath = () => '/conversation/' + encodeURIComponent(state.conversationId);

async function bridge(method, path, body) {
  try {
    return await chrome.runtime.sendMessage({ type: 'bridge', method, path, body }) ||
      { ok: false, status: 0 };
  } catch {
    return { ok: false, status: 0 };
  }
}

function setStatus(text) {
  controls.status.textContent = text;
}

function syncControls() {
  const active = activeTurn();
  const busy = state.loading || state.submitting || state.cancelling;
  controls.task.disabled = !state.workspace || state.loading;
  controls.send.disabled = !state.ready || busy || Boolean(active) || !controls.task.value.trim();
  controls.new.disabled = !state.ready || busy || Boolean(active) || Boolean(state.pending);
  controls.workspace.disabled = !state.connected || busy || Boolean(active);
  controls.retry.hidden = !state.pending;
  controls.retry.disabled = !state.runtimeFound || busy || Boolean(active);
  controls.stop.hidden = !active;
  controls.stop.disabled = !active || !state.connected || busy || active.status === 'cancelling';
}

function renderTurns() {
  const visible = state.turns.map(({ requestId, task, status, answer }) =>
    [requestId, task, ACTIVE.has(status) ? null : answer || null]);
  const snapshot = JSON.stringify(visible);
  if (snapshot === state.lastRendered) return;
  const list = controls.messages;
  const atEnd = state.lastRendered === null || list.scrollHeight - list.scrollTop - list.clientHeight < 80;
  state.lastRendered = snapshot;
  list.replaceChildren(...visible.map(([, task, answer]) => {
    const turn = document.createElement('article');
    turn.className = 'turn';
    const request = document.createElement('div');
    request.className = 'task';
    request.setAttribute('aria-label', '用户任务');
    request.textContent = task;
    turn.append(request);
    if (answer) {
      const result = document.createElement('div');
      result.className = 'answer';
      result.setAttribute('aria-label', '最终答复');
      result.textContent = answer;
      turn.append(result);
    }
    return turn;
  }));
  if (atEnd) list.scrollTop = list.scrollHeight;
}

async function loadWorkspace(workspace) {
  clearTimeout(state.pollTimer);
  state.readVersion++;
  const session = sessionKey(workspace);
  const draft = draftKey(workspace);
  const saved = await storage.get([session, draft]);
  state.workspace = workspace;
  state.conversationId = saved[session] || 'local-default';
  const pending = pendingKey();
  state.pending = (await storage.get(pending))[pending] || null;
  state.turns = [];
  state.lastRendered = null;
  controls.task.value = saved[draft] || state.pending?.task || '';
  renderTurns();
}

async function applyTurns(turns) {
  state.turns = turns;
  renderTurns();
  const pending = state.pending;
  if (pending && turns.some((turn) => turn.requestId === pending.requestId)) {
    const updates = { [pendingKey()]: null };
    if (controls.task.value.trim() === pending.task) {
      controls.task.value = '';
      updates[draftKey(state.workspace)] = '';
    }
    state.pending = null;
    await storage.set(updates);
  }
}

function schedulePoll() {
  clearTimeout(state.pollTimer);
  const turn = activeTurn();
  if (turn) state.pollTimer = setTimeout(() => refresh(turn.requestId).catch(localError), POLL_MS);
}

async function refresh(requestId) {
  if (!state.workspace || !state.conversationId) return false;
  clearTimeout(state.pollTimer);
  const readVersion = ++state.readVersion;
  const query = '?workspace=' + encodeURIComponent(state.workspace) +
    (requestId ? '&requestId=' + encodeURIComponent(requestId) : '');
  const response = await bridge('GET', conversationPath() + query);
  if (readVersion !== state.readVersion) return false;
  if (response.ok && Array.isArray(response.json?.turns)) {
    const turns = response.json.turns;
    if (requestId) {
      const updated = turns.find((turn) => turn.requestId === requestId);
      if (!updated) return refresh();
      await applyTurns(state.turns.map((turn) => turn.requestId === requestId ? updated : turn));
    } else {
      await applyTurns(turns);
    }
    state.ready = state.runtimeFound;
    const active = activeTurn();
    if (active) setStatus(active.status === 'cancelling' ? '正在停止任务…' : '本地任务执行中…');
    else if (state.pending) setStatus('发送结果未确认。点击「确认上次提交」可重试同一任务。');
    else if (state.ready) setStatus('就绪');
  } else {
    state.ready = false;
    setStatus(activeTurn() ? '暂时无法取得任务状态，正在重试…' : '无法读取本地对话。请在桥接设置中重新连接。');
  }
  syncControls();
  schedulePoll();
  return response.ok && Array.isArray(response.json?.turns);
}

async function connect() {
  if (state.submitting || state.cancelling) return;
  clearTimeout(state.pollTimer);
  state.readVersion++;
  state.loading = true;
  state.ready = false;
  state.runtimeFound = false;
  state.connected = false;
  syncControls();
  try {
    const response = await bridge('GET', '/health');
    const health = response.json;
    if (!response.ok || !health?.capabilities?.includes('final-only-conversations')) {
      controls.settings.open = true;
      setStatus(response.status === 401
        ? '桥接 Token 不正确。请在设置中更新。'
        : response.ok ? '请重启桥接服务以加载新版本。' : '桥接未连接。启动本地桥接后点击连接。');
      return;
    }
    const roots = health.allowedRoots;
    if (!Array.isArray(roots) || !roots.length) {
      setStatus('桥接没有配置工作区。');
      return;
    }
    state.connected = true;
    controls.workspace.replaceChildren(...roots.map((root) => {
      const option = document.createElement('option');
      option.value = root;
      option.textContent = root;
      return option;
    }));
    const workspace = roots.includes(state.workspace) ? state.workspace : roots[0];
    if (workspace !== state.workspace) await loadWorkspace(workspace);
    controls.workspace.value = workspace;
    await storage.set({ workspace });
    state.runtimeFound = Boolean(health.dsh?.binFound);
    state.ready = state.runtimeFound;
    const synced = await refresh();
    if (!synced) state.ready = false;
    else if (!state.ready && !activeTurn()) setStatus('未找到 DeepSeek Harness。请检查桥接配置。');
    else controls.settings.open = false;
  } finally {
    state.loading = false;
    syncControls();
  }
}

async function submitTask(retry = false) {
  const task = retry ? state.pending?.task : controls.task.value.trim();
  if (!task || !state.runtimeFound || !state.connected || (!retry && !state.ready) ||
      state.loading || state.submitting || state.cancelling || activeTurn()) return;
  if (state.pending && state.pending.task !== task) {
    setStatus('请先点击「确认上次提交」。当前草稿会保留。');
    return;
  }
  clearTimeout(state.pollTimer);
  state.readVersion++;
  state.submitting = true;
  syncControls();
  setStatus('正在提交任务…');
  try {
    const recovering = Boolean(state.pending);
    const request = state.pending || { requestId: crypto.randomUUID(), task };
    state.pending = request;
    await storage.set({ [pendingKey()]: request, [draftKey(state.workspace)]: controls.task.value });
    const response = await bridge('POST', '/conversation', {
      ...request, conversationId: state.conversationId, workspace: state.workspace,
    });
    if (response.ok && Array.isArray(response.json?.turns)) {
      await applyTurns(response.json.turns);
      if (activeTurn()) setStatus('本地任务执行中…');
      else setStatus('就绪');
      return;
    }
    if (response.status >= 400 && response.status < 500) {
      // A rejection before the conversation handler (e.g. rate limiting)
      // cannot resolve whether an earlier attempt was accepted.
      if (!recovering) {
        state.pending = null;
        await storage.set({ [pendingKey()]: null });
      }
      if (recovering) setStatus('桥接暂未能确认上次提交。草稿和任务标识已保留。');
      else if (response.status === 409) setStatus('本地桥接繁忙。草稿已保留，请稍后发送。');
      else setStatus('桥接拒绝了任务。草稿已保留，请检查连接和工作区。');
      return;
    }
    await refresh();
    if (state.pending) setStatus('发送结果未确认。点击「确认上次提交」可重试同一任务。');
  } finally {
    state.submitting = false;
    syncControls();
    schedulePoll();
  }
}

async function stopTask() {
  const turn = activeTurn();
  if (!turn || state.cancelling || turn.status === 'cancelling') return;
  clearTimeout(state.pollTimer);
  state.readVersion++;
  state.cancelling = true;
  syncControls();
  try {
    const response = await bridge('POST', conversationPath() + '/cancel', {
      requestId: turn.requestId, workspace: state.workspace,
    });
    if (response.ok) await refresh();
    else setStatus('停止请求未确认。任务状态仍会更新。');
  } finally {
    state.cancelling = false;
    syncControls();
    schedulePoll();
  }
}

function showPanel(expanded) {
  controls.panel.hidden = !expanded;
  controls.open.hidden = expanded;
  controls.open.setAttribute('aria-expanded', String(expanded));
  window.parent.postMessage({ type: 'dshpro-panel-size', expanded }, 'https://chat.deepseek.com');
  if (expanded && !controls.task.disabled) controls.task.focus();
  if (expanded && state.connected && !state.loading && !state.submitting && !state.cancelling && !activeTurn()) {
    refresh().catch(localError);
  }
  if (!expanded) controls.open.focus();
}

function localError() {
  setStatus('无法读取或保存本地状态。请重新连接。');
}

controls.open.addEventListener('click', () => showPanel(true));
controls.close.addEventListener('click', () => showPanel(false));
controls.connect.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (state.loading || state.submitting || state.cancelling) return;
  try {
    const token = controls.token.value.trim();
    if (token) await storage.set({ token });
    controls.token.value = '';
    await connect();
  } catch { localError(); }
});
controls.task.addEventListener('input', () => {
  if (state.workspace) storage.set({ [draftKey(state.workspace)]: controls.task.value }).catch(localError);
  syncControls();
});
controls.task.addEventListener('keydown', (event) => {
  if (event.key !== 'Enter' || event.shiftKey || event.isComposing || event.keyCode === 229) return;
  event.preventDefault();
  if (!controls.send.disabled) controls.compose.requestSubmit();
});
controls.compose.addEventListener('submit', (event) => {
  event.preventDefault();
  submitTask().catch(localError);
});
controls.stop.addEventListener('click', () => stopTask().catch(localError));
controls.retry.addEventListener('click', () => submitTask(true).catch(localError));
controls.workspace.addEventListener('change', async () => {
  if (controls.workspace.disabled) return;
  state.loading = true;
  syncControls();
  try {
    const workspace = controls.workspace.value;
    await loadWorkspace(workspace);
    await storage.set({ workspace });
    state.ready = state.runtimeFound;
    if (!await refresh()) state.ready = false;
  } catch { localError(); }
  finally {
    state.loading = false;
    syncControls();
  }
});
controls.new.addEventListener('click', async () => {
  if (controls.new.disabled) return;
  state.loading = true;
  syncControls();
  try {
    await storage.set({ [sessionKey(state.workspace)]: crypto.randomUUID() });
    await loadWorkspace(state.workspace);
    setStatus('新对话已就绪');
  } catch { localError(); }
  finally {
    state.loading = false;
    syncControls();
    controls.task.focus();
  }
});

async function init() {
  const { workspace } = await storage.get('workspace');
  if (workspace) await loadWorkspace(workspace);
  await connect();
}

init().catch(() => {
  state.loading = false;
  syncControls();
  localError();
});
