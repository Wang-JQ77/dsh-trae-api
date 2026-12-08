/**
 * lingxi-rpc.js - Minimal client for the WPS 灵犀 app-server (lingxi.exe)
 *
 * 灵犀 has no REST chat API: conversation is driven through the bundled Go
 * binary `lingxi.exe` over newline-delimited JSON-RPC 2.0 on stdio.
 *
 * Verified handshake (protocol 2026-08-13, app-server v68):
 *   1. request  initialize { protocol_version, client_info, capabilities, device_id, device_name }
 *   2. notify   initialized                       <- mandatory, requests fail without it
 *   3. (auth is picked up from -auth-file, emitting `account/updated logged_in:true`)
 *   4. request  session/start { client_type, session_type, workspace_dir, *_skills_dir, env }
 *   5. request  run/start { session_id, agent_input:{text}, model:{provider,model_name} }
 *
 * Streaming notifications during a run:
 *   stream.start -> run.start -> component.start/content/end -> turn.end -> run.end -> stream.end
 * Text deltas arrive as `component.content` with type "c_text" and a `delta`.
 */

const { spawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const PROTOCOL_VERSION = '2026-08-13';
const CLIENT_NAME = 'wps-lingxi-desktop';
const CLIENT_VERSION = '1.3.59';

const INIT_TIMEOUT_MS = 20000;
const SESSION_TIMEOUT_MS = 20000;
const RUN_TIMEOUT_MS = 180000;

const DEFAULT_MODEL = { provider: 'lingxi', model_name: 'max' };
const MODEL_ALIASES = {
  '': DEFAULT_MODEL,
  auto: DEFAULT_MODEL,
  max: { provider: 'lingxi', model_name: 'max' },
  pro: { provider: 'lingxi', model_name: 'pro' },
  'lingxi/max': { provider: 'lingxi', model_name: 'max' },
  'lingxi/pro': { provider: 'lingxi', model_name: 'pro' },
  plan_max: { provider: 'lingxi', model_name: 'max' },
  plan_pro: { provider: 'lingxi', model_name: 'pro' },
  lingxi_v2: { provider: 'lingxi', model_name: 'pro' },
  lingxi_v2_thinking: { provider: 'lingxi', model_name: 'max' },
};

function resolveModel(requested) {
  if (!requested) return DEFAULT_MODEL;
  const key = String(requested).trim();
  const alias = MODEL_ALIASES[key] || MODEL_ALIASES[key.toLowerCase()];
  if (alias) return alias;
  // model/list 会下发新的模型名（deepseek-v4.1-flash、qwen4_max 等），原样透传。
  return { provider: 'lingxi', model_name: key };
}

class LingxiRuntime {
  /**
   * @param {object} opts
   * @param {string} opts.exePath  absolute path to lingxi.exe
   * @param {string} opts.wpsSid   wps_sid cookie value
   * @param {string} [opts.workDir] data dir for the app-server
   */
  constructor(opts) {
    this.exePath = opts.exePath;
    this.wpsSid = opts.wpsSid;
    this.workDir = opts.workDir || path.join(os.tmpdir(), `lingxi-gateway-${process.pid}`);
    this.child = null;
    this.ready = false;
    this.pending = new Map();
    this.notifyHandlers = new Set();
    this.seq = 1;
    this.buffer = '';
    this.queue = Promise.resolve();
    this.sessionId = null;
  }

  _prepareDirs() {
    const ws = path.join(this.workDir, 'workspace');
    const sk = path.join(this.workDir, 'skills');
    fs.mkdirSync(ws, { recursive: true });
    fs.mkdirSync(sk, { recursive: true });
    const authFile = path.join(this.workDir, 'auth.json');
    fs.writeFileSync(
      authFile,
      JSON.stringify({ auth_mode: 'wps_sid', wps_sid: { value: this.wpsSid } }, null, 2),
      'utf8'
    );
    return { ws, sk, authFile };
  }

  async start() {
    if (this.ready) return;
    if (!fs.existsSync(this.exePath)) {
      throw new Error(`lingxi app-server not found at: ${this.exePath}`);
    }
    const { ws, sk, authFile } = this._prepareDirs();

    this.child = spawn(
      this.exePath,
      ['-stdin', '-auth-storage', 'file', '-auth-file', authFile, '-data-dir', this.workDir],
      { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }
    );

    this.child.stdout.on('data', d => this._onData(d));
    this.child.stderr.on('data', () => {});
    this.child.on('exit', () => {
      this.ready = false;
      for (const [, p] of this.pending) p.reject(new Error('lingxi app-server exited'));
      this.pending.clear();
    });

    const initResult = await this.request(
      'initialize',
      {
        protocol_version: PROTOCOL_VERSION,
        client_info: { name: CLIENT_NAME, version: CLIENT_VERSION },
        capabilities: { bash_approval: false, skill_management: false, timer_task: true, auth_refresh: true },
        device_id: crypto.randomBytes(32).toString('hex'),
        device_name: os.hostname(),
      },
      INIT_TIMEOUT_MS
    );

    // Mandatory: without this notification every later request is rejected.
    this.notify('initialized', {});

    this.ready = true;
    this.supportedApiFormats = initResult?.capabilities?.supported_api_formats || [];
    this.sessionDirs = { ws, sk };
  }

  _onData(chunk) {
    this.buffer += chunk.toString();
    let idx;
    while ((idx = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, idx).trim();
      this.buffer = this.buffer.slice(idx + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      if (msg.id !== undefined && this.pending.has(msg.id)) {
        const entry = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.error) {
          const detail = msg.error.data?.result || msg.error.data?.msg || msg.error.message;
          const err = new Error(`lingxi ${entry.method} failed: ${detail}`);
          err.code = msg.error.code;
          err.data = msg.error.data;
          entry.reject(err);
        } else {
          entry.resolve(msg.result);
        }
      } else if (msg.method) {
        for (const h of this.notifyHandlers) {
          try { h(msg); } catch {}
        }
      }
    }
  }

  notify(method, params) {
    if (!this.child || this.child.killed) return;
    this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
  }

  request(method, params, timeoutMs = 30000) {
    if (!this.child || this.child.killed) {
      return Promise.reject(new Error('lingxi app-server is not running'));
    }
    const id = `desktop_${this.seq++}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`lingxi ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer, method });
      this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }

  async ensureSession() {
    if (this.sessionId) return this.sessionId;
    await this.start();
    const result = await this.request(
      'session/start',
      {
        client_type: 'desktop',
        session_type: 'cowork_client',
        workspace_dir: this.sessionDirs.ws,
        official_skills_dir: this.sessionDirs.sk,
        user_skills_dir: this.sessionDirs.sk,
        target_skills_dir: this.sessionDirs.sk,
        env: {},
      },
      SESSION_TIMEOUT_MS
    );
    this.sessionId = result?.session_id;
    if (!this.sessionId) throw new Error('lingxi session/start returned no session_id');
    return this.sessionId;
  }

  /**
   * Run one prompt and yield incremental events.
   * Yields { type:'text', text } | { type:'reasoning', text } | { type:'end', usage }.
   */
  async *run(prompt, modelId, reasoningEffort) {
    const sessionId = await this.ensureSession();
    const model = { ...resolveModel(modelId) };
    if (reasoningEffort) model.reasoning_effort = reasoningEffort;

    const events = [];
    let wake = null;
    let finished = false;
    let runId = null;

    const handler = msg => {
      const m = msg.method || '';
      const p = msg.params || {};
      if (m === 'stream.end' || m === 'run.end' || m === 'error') {
        events.push({ m, p });
        finished = true;
      } else if (m === 'component.content' || m === 'component.start' || m === 'component.end'
                 || m === 'run.start' || m === 'stream.start') {
        events.push({ m, p });
      } else {
        return;
      }
      if (wake) { const w = wake; wake = null; w(); }
    };

    this.notifyHandlers.add(handler);
    try {
      const started = await this.request(
        'run/start',
        { session_id: sessionId, agent_input: { text: prompt }, model },
        RUN_TIMEOUT_MS
      );
      runId = started?.run_id || started?.group_id || null;
      yield { type: 'started', runId };

      const deadline = Date.now() + RUN_TIMEOUT_MS;
      while (true) {
        while (events.length > 0) {
          const { m, p } = events.shift();
          if (runId && p.run_id && p.run_id !== runId) continue;
          if (m === 'component.content' && typeof p.delta === 'string' && p.delta) {
            if (p.type === 'c_text') yield { type: 'text', text: p.delta };
            else if (p.type === 'c_reasoning') yield { type: 'reasoning', text: p.delta };
          } else if (m === 'error') {
            const detail = p.msg || p.result || p.hint || JSON.stringify(p).slice(0, 200);
            throw new Error(`lingxi run error: ${detail}`);
          } else if (m === 'run.end') {
            yield { type: 'end', usage: { credit_consumed: p.credit_consumed, agent_time: p.agent_time } };
            return;
          } else if (m === 'stream.end') {
            yield { type: 'end', usage: {} };
            return;
          }
        }
        if (finished && events.length === 0) return;
        if (Date.now() > deadline) throw new Error('lingxi run timed out');
        await new Promise(r => { wake = r; setTimeout(() => { if (wake === r) { wake = null; r(); } }, 500); });
      }
    } finally {
      this.notifyHandlers.delete(handler);
    }
  }

  dispose() {
    this.ready = false;
    this.sessionId = null;
    if (this.child && !this.child.killed) {
      try { this.child.stdin.end(); } catch {}
      try { this.child.kill(); } catch {}
    }
    this.child = null;
  }

  /** Serialise runs so a single app-server process handles one at a time. */
  runExclusive(prompt, modelId, reasoningEffort) {
    const run = this.queue.then(() => this._collect(prompt, modelId, reasoningEffort));
    this.queue = run.catch(() => {});
    return run;
  }

  async _collect(prompt, modelId, reasoningEffort) {
    let text = '';
    let reasoning = '';
    let usage = {};
    for await (const ev of this.run(prompt, modelId, reasoningEffort)) {
      if (ev.type === 'text') text += ev.text;
      else if (ev.type === 'reasoning') reasoning += ev.text;
      else if (ev.type === 'end') usage = ev.usage || {};
    }
    return { text, reasoning, usage };
  }
}

/** Flatten chat messages into a single prompt string for the agent. */
function messagesToPrompt(messages) {
  if (!Array.isArray(messages) || messages.length === 0) return '';
  if (messages.length === 1 && messages[0].role === 'user') {
    const c = messages[0].content;
    if (typeof c === 'string') return c;
    if (Array.isArray(c)) return c.map(b => (typeof b === 'string' ? b : b.text || '')).join('\n');
  }
  return messages.map(m => {
    let content = '';
    if (typeof m.content === 'string') content = m.content;
    else if (Array.isArray(m.content)) {
      content = m.content.map(b => (typeof b === 'string' ? b : b.text || b.content || '')).join('\n');
    }
    const label = m.role === 'system' ? 'System' : m.role === 'assistant' ? 'Assistant' : 'User';
    return `${label}: ${content}`;
  }).join('\n\n');
}

/** Build an SSE Response in the format the gateway's formatters already parse. */
function buildSseResponse(getResult, modelLabel) {
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      try {
        const { text, reasoning } = await getResult();
        if (reasoning) {
          controller.enqueue(encoder.encode(
            `event: output\ndata: ${JSON.stringify({ response: '', reasoning_content: reasoning })}\n\n`
          ));
        }
        controller.enqueue(encoder.encode(
          `event: output\ndata: ${JSON.stringify({ response: text, reasoning_content: null })}\n\n`
        ));
        controller.enqueue(encoder.encode(`event: done\ndata: ${JSON.stringify({ finish_reason: 'stop' })}\n\n`));
      } catch (err) {
        controller.enqueue(encoder.encode(
          `event: error\ndata: ${JSON.stringify({ message: err.message })}\n\n`
        ));
      } finally {
        controller.close();
      }
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream; charset=utf-8', 'X-Lingxi-Model': modelLabel },
  });
}

module.exports = { LingxiRuntime, messagesToPrompt, buildSseResponse, resolveModel };
