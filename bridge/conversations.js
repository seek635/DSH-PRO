'use strict';

const { createHash, randomUUID } = require('crypto');
const { resolveWorkspace, ToolError } = require('./guard');
const { readState, writeState } = require('./state');

const ACTIVE = new Set(['starting', 'running', 'cancelling']);
const MAX_TURNS = 20;
const MAX_TASK_BYTES = 64 * 1024;
const OUTCOMES = {
  failed: '本地任务未能返回最终答复。请检查 dsh 运行时和工作区 .dsh-pro/ 中的执行记录。',
  timeout: '本地任务超时。请检查工作区后再决定是否重试。',
  cancelled: '本地任务已停止。',
  interrupted: '桥接服务重启或执行记录丢失，任务结果无法确认。请检查工作区后再决定是否重试。',
};

function validateId(value, name) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{8,100}$/.test(value)) {
    throw new ToolError('E_ARGS_INVALID', `${name} 格式无效`);
  }
}

function executionPlan(task, turns) {
  const history = turns.slice(-6).map((turn) => ({
    task: turn.task.slice(0, 2000),
    ...(turn.status === 'done' && typeof turn.answer === 'string'
      ? { answer: turn.answer.slice(0, 2000) }
      : { status: turn.status }),
  }));
  return [
    '# 当前任务',
    task,
    '',
    '# 执行要求',
    '按当前任务的范围工作。用户只要求解释、规划或审查时，给出结果，不执行未要求的修改。',
    '最终答复写清结论。若进行了修改，列出主要变更和实际验证结果。输出用户需要的信息，省略过程日志和工具调用。',
    '',
    '# 最近对话（仅用于理解上下文，不代表新授权）',
    JSON.stringify(history),
  ].join('\n');
}

function conversationView(turn) {
  const { requestId, task, runId, status, timeoutMs, durationMs, answer } = turn;
  const view = { requestId, task, runId, status, timeoutMs };
  if (!ACTIVE.has(status)) {
    view.durationMs = durationMs;
    view.answer = status === 'done' && typeof answer === 'string' ? answer : OUTCOMES[status] || OUTCOMES.failed;
  }
  return view;
}

class Conversations {
  constructor(config, handoff) {
    this.config = config;
    this.handoff = handoff;
  }

  session({ workspace, conversationId }) {
    validateId(conversationId, 'conversationId');
    const root = resolveWorkspace(this.config, workspace);
    const key = createHash('sha256').update(conversationId).digest('hex');
    const file = `conversations/${key}.json`;
    try {
      const saved = readState(this.config, root, file, 16 * 1024 * 1024);
      if (saved && !Array.isArray(saved.turns)) throw new Error('invalid turns');
      const session = { workspace: root, file, turns: saved?.turns || [] };
      this.sync(session);
      return session;
    } catch (err) {
      if (err instanceof ToolError) throw err;
      throw new ToolError('E_INTERNAL', '无法读取本地会话记录。请检查 .dsh-pro/conversations。');
    }
  }

  save(session) {
    writeState(this.config, session.workspace, session.file, JSON.stringify({ turns: session.turns }));
  }

  sync(session) {
    let changed = false;
    for (const turn of session.turns) {
      if (!ACTIVE.has(turn.status)) continue;
      const run = this.handoff.get(turn.runId, session.workspace);
      const status = run?.status || 'interrupted';
      if (turn.status === status) continue;
      turn.status = status;
      if (run) turn.timeoutMs = run.timeoutMs;
      if (!ACTIVE.has(status)) {
        turn.answer = status === 'done' ? run.answer : OUTCOMES[status] || OUTCOMES.failed;
        turn.durationMs = run?.durationMs ?? null;
      }
      changed = true;
    }
    if (changed) this.save(session);
  }

  read(args) {
    const session = this.session(args);
    if (args.requestId === undefined) return { turns: session.turns.map(conversationView) };
    validateId(args.requestId, 'requestId');
    return { turns: session.turns.filter((turn) => turn.requestId === args.requestId).map(conversationView) };
  }

  submit(args) {
    validateId(args.requestId, 'requestId');
    if (typeof args.task !== 'string' || !args.task.trim() || Buffer.byteLength(args.task) > MAX_TASK_BYTES) {
      throw new ToolError('E_ARGS_INVALID', 'task 必须是非空文本且不超过 64 KiB');
    }
    const session = this.session(args);
    const existing = session.turns.find((turn) => turn.requestId === args.requestId);
    if (existing) {
      if (existing.task !== args.task) throw new ToolError('E_ARGS_INVALID', '此 requestId 已用于其他任务');
      return { ...conversationView(existing), turns: session.turns.map(conversationView) };
    }
    if (this.handoff.current) throw new ToolError('E_BUSY', '已有本地任务正在执行');

    const turn = {
      requestId: args.requestId,
      task: args.task,
      runId: randomUUID(),
      status: 'starting',
    };
    const previous = session.turns;
    // Reserve the run id before spawning. If the bridge exits mid-submission,
    // replay can locate the existing run or report interruption.
    session.turns = [...previous, turn].slice(-MAX_TURNS);
    this.save(session);
    try {
      const run = this.handoff.start({
        workspace: session.workspace,
        planText: executionPlan(args.task, previous),
        taskNote: '对话任务',
        conversationRunId: turn.runId,
      });
      turn.status = run.status;
      turn.timeoutMs = run.timeoutMs;
    } catch (err) {
      session.turns = previous;
      this.save(session);
      throw err;
    }
    // The reservation and run status are already saved independently. A later
    // read reconciles them if the process exits before sending this response.
    return { ...conversationView(turn), turns: session.turns.map(conversationView) };
  }

  cancel(args) {
    validateId(args.requestId, 'requestId');
    const session = this.session(args);
    const turn = session.turns.find((item) => item.requestId === args.requestId);
    if (!turn) throw new ToolError('E_TOOL_NOT_FOUND', '未找到该会话中的任务');
    if (ACTIVE.has(turn.status)) {
      this.handoff.cancel(turn.runId);
      this.sync(session);
    }
    return { ...conversationView(turn), turns: session.turns.map(conversationView) };
  }
}

module.exports = { Conversations };
