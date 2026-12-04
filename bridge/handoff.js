'use strict';
// DSH PRO - handoff.js
// 计划落盘 .dsh-pro/ -> spawn `dsh --profile headless "…"` -> 输出采集 -> runs/<runId>.json 持久真源。
// 串行队列：同时最多 1 个 dsh handoff。扩展通过 GET /handoff/:runId 轮询。

const fs = require('fs');
const path = require('path');
const { randomUUID } = require('crypto');
const { spawn, spawnSync } = require('child_process');
const { ToolError, resolveWorkspace } = require('./guard');
const { statePath, writeState, readState } = require('./state');
const { readFinalEvent } = require('./headless-output');

const STDOUT_MAX = 256 * 1024;   // stdout 内存上限，超限落盘
const STDERR_MAX = 256 * 1024;

// ---------------------------------------------------------------------------
// node / dsh 可执行定位（复用 DeepSeek Harness 桌面壳的策略）
// ---------------------------------------------------------------------------
function resolveNodeExec(config) {
  // 1) 系统 node（与 dsh 原生模块 ABI 一致，桌面壳同款逻辑）
  try {
    const p = spawnSync('node', ['--version'], { encoding: 'utf8', windowsHide: true, timeout: 8000 });
    if (p.status === 0) return { cmd: 'node', env: { ...process.env }, source: 'system node' };
  } catch {}
  // 2) 回退：Electron as node（开发环境 dsh-runtime 同级）
  const electronCandidates = [
    path.join('D:', path.sep, 'DeepSeek Harness', 'harness-desktop', 'node_modules', 'electron', 'dist', 'electron.exe'),
    'C:\\Program Files\\Microsoft\\VS Code\\Code.exe',
  ];
  for (const c of electronCandidates) {
    if (fs.existsSync(c)) {
      return { cmd: c, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, source: 'electron-as-node' };
    }
  }
  return null;
}

function resolveDshBin(config) {
  const candidates = [];
  if (config.dshBin) candidates.push(String(config.dshBin));
  candidates.push(
    path.join('D:', path.sep, 'DeepSeek Harness', 'harness-desktop', 'dsh-runtime', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')
  );
  for (const c of candidates) {
    try {
      if (fs.existsSync(c)) return c;
    } catch {}
  }
  return null;
}

function dshProbe(config) {
  const bin = resolveDshBin(config);
  const node = resolveNodeExec(config);
  return { binFound: Boolean(bin && node), bin, node };
}

// ---------------------------------------------------------------------------
// 状态落盘
// ---------------------------------------------------------------------------
function slugify(text, fallback) {
  const s = String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return s || fallback;
}

function writeStatus(config, run) {
  const lines = [
    '# DSH PRO agent-status',
    '',
    `- status: ${run.status}`,
    `- runId: ${run.runId}`,
    `- planFile: ${run.planFileRel}`,
    `- workspace: ${run.workspace}`,
    `- startedAt: ${run.startedAt}`,
    run.finishedAt ? `- finishedAt: ${run.finishedAt}` : null,
    run.exitCode !== undefined && run.exitCode !== null ? `- exitCode: ${run.exitCode}` : null,
    run.durationMs !== undefined ? `- durationMs: ${run.durationMs}ms` : null,
    run.note ? `- note: ${run.note}` : null,
    '',
  ].filter((x) => x !== null);
  writeState(config, run.workspace, 'agent-status.md', lines.join('\n'));
}

function appendLog(config, workspace, obj) {
  try {
    fs.appendFileSync(statePath(config, workspace, 'execution-log.jsonl'), JSON.stringify(obj) + '\n', 'utf8');
  } catch {}
}

// ---------------------------------------------------------------------------
// Handoff 管理器（单例，由 server.js 持有）
// ---------------------------------------------------------------------------
class HandoffManager {
  constructor(config) {
    this.config = config;
    this.runs = new Map(); // runId -> run（内存真源；完成后持久化到 runs/<runId>.json）
    this.current = null;   // 串行：同时最多 1 个，忙时 E_BUSY
  }

  assertIdle() {
    if (this.current) throw new ToolError('E_BUSY', '已有 handoff 正在执行（串行队列），请稍后再试');
    for (const workspace of this.config.allowedRoots) {
      let active;
      try { active = readState(this.config, workspace, 'active-run.json', 1024); } catch { continue; }
      if (!Number.isInteger(active?.pid) || active.pid <= 0 || active.pid > 0x7fffffff) continue;
      let alive = false;
      try {
        process.kill(active.pid, 0);
        alive = true;
      } catch (err) { alive = err.code !== 'ESRCH'; }
      if (alive) throw new ToolError('E_BUSY', '上次桥接运行的 dsh 进程仍在执行。请等该进程退出后重试。');
    }
  }

  /** 启动一次 handoff（同步返回 runId，异步执行）。 */
  start({ workspace, planText, taskNote, timeoutMs, conversationRunId }) {
    this.assertIdle();
    workspace = resolveWorkspace(this.config, workspace);
    if (typeof planText !== 'string' || !planText.trim()) {
      throw new ToolError('E_ARGS_INVALID', 'planText 必须为非空字符串');
    }
    const t = Math.min(
      Math.max(30000, Number(timeoutMs) || this.config.handoffTimeoutMs),
      this.config.handoffTimeoutMaxMs
    );
    const probe = dshProbe(this.config);
    if (!probe.binFound) {
      throw new ToolError(
        'E_INTERNAL',
        '未找到 dsh 运行时。请检查 DeepSeek Harness 安装或 config.json 中的 dshBin。'
      );
    }

    const runId = conversationRunId || randomUUID();
    const finalOnly = Boolean(conversationRunId);
    if (finalOnly && this.get(runId, workspace)) throw new ToolError('E_BUSY', '此任务已经启动');
    const planName = `${runId}-${slugify(taskNote, 'plan')}.md`;
    writeState(this.config, workspace, `plans/${planName}`, planText);
    if (!finalOnly) writeState(this.config, workspace, 'current-plan.md', planText);

    const run = {
      runId,
      workspace,
      finalOnly,
      planFileRel: `.dsh-pro/plans/${planName}`,
      status: 'running',
      startedAt: new Date().toISOString(),
      timeoutMs: t,
      exitCode: null,
      stdout: '',
      stdoutTruncated: false,
      stdoutFile: null,
      stderrFile: null,
      stderrLines: 0,
      durationMs: null,
      note: taskNote || '',
      child: null,
    };
    writeStatus(this.config, run);
    this.persist(run);
    writeState(this.config, workspace, 'active-run.json', JSON.stringify({ runId, pid: null }));
    this.runs.set(runId, run);
    this.current = run;
    appendLog(this.config, workspace, { ts: run.startedAt, event: 'start', runId, planFile: run.planFileRel, timeoutMs: t });

    // 任务文本：让 dsh 读取计划文件并执行（CWD=workspace 即工作区根）
    const taskText =
      `读取计划文件 ${run.planFileRel.replace(/\\/g, '/')} 并完整执行其中的步骤。` +
      `当前目录就是工作区根目录。` +
      (taskNote ? `任务备注：${taskNote}。` : '') +
      (finalOnly ? '完成后给出面向用户的最终答复。' : '完成后输出：变更文件清单与每处变更的简述。');

    const { bin, node: nodeExec } = probe;
    let child;
    try {
      // dsh 沙箱要求 temp 在 workspace 之外；本机 TMP 可能被项目指到 workspace 内
      // （如 HiSpark 的 D:\HiSpark_Studio\temp），故给 dsh 子进程单独覆盖到系统临时目录，
      // 避免 "Windows ACL temp root must be outside the workspace"
      const env = { ...nodeExec.env, TMP: require('os').tmpdir(), TEMP: require('os').tmpdir() };
      const args = [bin, '--profile', 'headless'];
      if (finalOnly) args.push('--json');
      child = spawn(nodeExec.cmd, [...args, taskText], {
        cwd: workspace,
        env,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      run.status = 'failed';
      run.note = `spawn 失败：${err.message}`;
      run.finishedAt = new Date().toISOString();
      this.finalize(run);
      throw new ToolError('E_INTERNAL', `dsh 启动失败：${err.message}`);
    }
    run.child = child;
    run.pid = child.pid;
    let trackingFailed = false;
    if (child.pid) {
      try {
        writeState(this.config, workspace, 'active-run.json', JSON.stringify({ runId, pid: child.pid }));
      } catch {
        run.note = '任务状态无法落盘，已请求停止进程。';
        trackingFailed = true;
      }
    }

    const finalOutput = finalOnly ? readFinalEvent() : null;
    let stdoutBuf = Buffer.alloc(0);
    let stderrBuf = Buffer.alloc(0);
    child.stdout.on('data', (c) => {
      if (finalOutput) finalOutput.push(c);
      if (stdoutBuf.length < STDOUT_MAX) {
        stdoutBuf = Buffer.concat([stdoutBuf, c]);
        if (stdoutBuf.length > STDOUT_MAX) {
          stdoutBuf = stdoutBuf.slice(0, STDOUT_MAX);
          run.stdoutTruncated = true;
        }
      } else {
        run.stdoutTruncated = true;
      }
      // 实时尾部：仅供扩展面板显示进度，不回传给模型（防误读半截输出）
      if (!finalOnly) run.stdoutLive = stdoutBuf.toString('utf8').slice(-1500);
    });
    child.stderr.on('data', (c) => {
      if (stderrBuf.length < STDERR_MAX) {
        stderrBuf = Buffer.concat([stderrBuf, c]);
        if (stderrBuf.length > STDERR_MAX) stderrBuf = stderrBuf.slice(0, STDERR_MAX);
      }
    });

    run.timer = setTimeout(() => {
      if (run.status === 'running') {
        run.note = `超时（${t}ms），已终止进程`;
        this.kill(run, 'timeout');
      }
    }, t);

    child.on('error', (err) => {
      run.note = `进程错误：${err.message}`;
    });
    child.on('close', (code) => {
      if (code === 0 && run.status === 'running' && finalOutput) run.answer = finalOutput.finish();
      this.finish(run, code, stdoutBuf, stderrBuf);
    });
    if (trackingFailed) this.kill(run, 'failed');

    return { runId, planFile: run.planFileRel, status: run.status, timeoutMs: t };
  }

  kill(run, statusAfter) {
    run.stopReason = statusAfter;
    run.status = 'cancelling';
    if (run.child.pid) {
      const killed = process.platform === 'win32' &&
        spawnSync('taskkill', ['/PID', String(run.child.pid), '/T', '/F'], { windowsHide: true, timeout: 5000 }).status === 0;
      if (!killed) run.child.kill('SIGKILL');
    }
  }

  finish(run, code, stdoutBuf, stderrBuf) {
    if (run._finished) return;
    run._finished = true;
    clearTimeout(run.timer);
    run.exitCode = code;
    run.status = run.stopReason || (code === 0 ? 'done' : 'failed');
    if (run.status === 'done' && run.finalOnly && !run.answer) {
      run.status = 'failed';
      run.note = 'dsh 未返回有效的最终答复。请检查运行时是否支持 headless --json。';
    }
    run.finishedAt = new Date().toISOString();
    run.durationMs = Date.parse(run.finishedAt) - Date.parse(run.startedAt);
    if (!run.finalOnly) run.stdout = stdoutBuf.toString('utf8');

    try {
      if (run.finalOnly || run.stdoutTruncated || stdoutBuf.length > 64 * 1024) {
        const output = `outputs/${run.runId}-stdout.txt`;
        writeState(this.config, run.workspace, output, stdoutBuf);
        run.stdoutFile = '.dsh-pro/' + output;
      }
      if (stderrBuf.length > 0) {
        const output = `outputs/${run.runId}-stderr.txt`;
        writeState(this.config, run.workspace, output, stderrBuf);
        run.stderrFile = '.dsh-pro/' + output;
        run.stderrLines = stderrBuf.toString('utf8').split('\n').filter(Boolean).length;
      }
    } catch {}
    this.finalize(run);
  }

  finalize(run) {
    run.child = null;
    if (this.current === run) this.current = null;
    try {
      this.persist(run);
      writeStatus(this.config, run);
      const active = readState(this.config, run.workspace, 'active-run.json', 1024);
      if (active?.runId === run.runId) writeState(this.config, run.workspace, 'active-run.json', '{}');
    } catch (err) {
      console.error('[DSH PRO] 保存运行状态失败:', err.message);
    }
    appendLog(this.config, run.workspace, {
      ts: run.finishedAt || new Date().toISOString(),
      event: 'end',
      runId: run.runId,
      status: run.status,
      exitCode: run.exitCode,
      durationMs: run.durationMs,
      stdoutBytes: run.stdout ? Buffer.byteLength(run.stdout, 'utf8') : 0,
      note: run.note || undefined,
    });
  }

  persist(run) {
    const { child, timer, stdoutLive, ...data } = run;
    writeState(this.config, run.workspace, `runs/${run.runId}.json`, JSON.stringify(data, null, 2));
  }

  /** 查询：内存优先，桥接重启后回退读各 workspace 的 runs/<runId>.json。 */
  get(runId, workspace) {
    if (typeof runId !== 'string' || !/^[A-Za-z0-9-]{1,80}$/.test(runId)) return null;
    const mem = this.runs.get(runId);
    if (mem) return !workspace || mem.workspace === workspace ? this.serialize(mem) : null;
    for (const root of workspace ? [workspace] : this.config.allowedRoots) {
      try {
        const saved = readState(this.config, root, `runs/${runId}.json`);
        if (!saved) continue;
        if (saved.status === 'running' || saved.status === 'cancelling') saved.status = 'interrupted';
        return this.serialize(saved);
      } catch {}
    }
    return null;
  }

  serialize(run) {
    if (run.finalOnly) {
      const out = { runId: run.runId, status: run.status, timeoutMs: run.timeoutMs, durationMs: run.durationMs };
      if (run.status === 'done') out.answer = run.answer;
      return out;
    }
    const out = {
      runId: run.runId,
      status: run.status,
      workspace: run.workspace,
      planFile: run.planFileRel,
      startedAt: run.startedAt,
      finishedAt: run.finishedAt || null,
      durationMs: run.durationMs ?? null,
      exitCode: run.exitCode ?? null,
      stdout: run.stdout || '',
      stdoutTruncated: Boolean(run.stdoutTruncated),
      stdoutFile: run.stdoutFile || null,
      stderrFile: run.stderrFile || null,
      stderrLines: run.stderrLines || 0,
      note: run.note || '',
      timeoutMs: run.timeoutMs ?? null,
    };
    if (run.status === 'running') {
      out.elapsedMs = Date.now() - Date.parse(run.startedAt);
      out.liveTail = run.stdoutLive || ''; // 面板进度用；模型侧仍只拿终态
      out.stdout = ''; // 运行中不回传半截输出，避免模型误读
    }
    return out;
  }

  cancel(runId) {
    const run = this.runs.get(runId);
    if (!run) {
      const persisted = this.get(runId);
      if (persisted && persisted.status !== 'running') return { ok: true, status: persisted.status, note: '已结束，无需取消' };
      throw new ToolError('E_ARGS_INVALID', `未找到运行中的 handoff：${runId}`);
    }
    if (run.status !== 'running') return { ok: true, status: run.status };
    run.note = '用户取消';
    this.kill(run, 'cancelled');
    return { ok: true, status: run.status };
  }
}

module.exports = { HandoffManager, dshProbe, resolveNodeExec, resolveDshBin };
