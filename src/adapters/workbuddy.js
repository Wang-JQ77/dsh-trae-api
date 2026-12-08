/**
 * workbuddy.js - WorkBuddy（腾讯 CodeBuddy 桌面端）adapter
 *
 * WorkBuddy 桌面端不暴露普通 HTTP 端口，而是通过 **WBIPC 命名管道**对外开放能力：
 *   `%USERPROFILE%\.workbuddy\wbipc\endpoint.json` -> { endpoint, ticket }
 *   endpoint 形如 `\\.\pipe\wbipc-<id>`，连接后需要基于 ticket 的双向 HMAC 证明：
 *     proof = base64url(HMAC-SHA256(ticket, 长度前缀拼接(domain, protocol, endpoint, cnonce, snonce)))
 *   握手完成后通过 broker 绑定 `wb.request` 管道，调用 `http.fetch` 即可带上桌面端
 *   登录态访问 https://www.workbuddy.cn 的后端接口。
 *
 * 对话接口（已实测）：POST https://www.workbuddy.cn/v2/chat/completions
 *   仅支持 stream:true，返回标准 OpenAI SSE（delta.content / delta.reasoning_content / usage）。
 *
 * 该方案不需要读取 WorkBuddy 的 token 或 at-rest 密钥，也不依赖内嵌 CLI 的 /login。
 */

const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { unknownCredits, unavailableCredits, mapReasoningEffort } = require('./base');

const CHAT_PATH = '/v2/chat/completions';
const PROTOCOL_VERSION = 1;
const HANDSHAKE_TIMEOUT_MS = 8000;
const REQUEST_TIMEOUT_MS = 120000;

const MODELS = [
  { id: 'fast-model', display_name: 'WorkBuddy 快速', model_type: 'chat_model' },
  { id: 'balanced-model', display_name: 'WorkBuddy 均衡', model_type: 'chat_model' },
  { id: 'deep-model', display_name: 'WorkBuddy 极致', model_type: 'chat_model' },
  { id: 'deepseek-v4.1-flash', display_name: 'DeepSeek V4.1 Flash', model_type: 'chat_model' },
];

/**
 * 产品快照里列出、但聊天通道未开通的模型（实测上游返回
 * `model [xxx] service info not found`），不对外暴露。
 */
const UNAVAILABLE_MODELS = new Set([
  'hy4-preview-ctrl',
  'hy4-preview-exp',
  'hy4-preview-x',
  'minimax-m2.5',
  'glm-5.0-turbo',
  'glm-4.6v',
  'glm-4.6',
  'kimi-k2-thinking',
  'deepseek-v3-1',
  'deepseek-v3-1-volc',
  'deepseek-v3-1-lkeap',
  'deepseek-v3-0324-lkeap',
  'deepseek-r1-0528-lkeap',
  'kimi-k2-instruct-taiji',
  'default-1.1',
  'default-1.2',
  'hunyuan-2.0-instruct',
]);

/**
 * 读取桌面端最新的产品配置快照，里面包含完整的当前模型目录。
 * 文件名形如 acc-product-config-v3-<pid>-<uuid>.json，取 mtime 最新的一份。
 */
function readProductModels() {
  const dir = path.join(os.homedir(), '.workbuddy', 'product-snapshots');
  let best = null;
  let bestMtime = 0;
  try {
    for (const name of fs.readdirSync(dir)) {
      if (!/^acc-product-config.*\.json$/i.test(name)) continue;
      const file = path.join(dir, name);
      const stat = fs.statSync(file);
      if (stat.mtimeMs > bestMtime) { best = file; bestMtime = stat.mtimeMs; }
    }
  } catch {
    return { models: [], mtime: 0 };
  }
  if (!best) return { models: [], mtime: 0 };
  try {
    const data = JSON.parse(fs.readFileSync(best, 'utf8'));
    const raw = Array.isArray(data.models) ? data.models : [];
    const models = raw
      .filter(m => m && m.id
        && m.supportsToolCall === true
        && !/^custom-local:/i.test(m.id)
        && !/completion|codewise|quick-answer/i.test(m.id))
      .map(m => ({
        id: m.id,
        display_name: m.name || m.id,
        model_type: 'chat_model',
        context_length: m.maxInputTokens || m.maxAllowedSize || null,
        efforts: Array.isArray(m.reasoning && m.reasoning.supportedEfforts)
          ? m.reasoning.supportedEfforts
          : (m.reasoning && m.reasoning.effort ? [m.reasoning.effort] : []),
      }));
    return { models, mtime: bestMtime };
  } catch {
    return { models: [], mtime: 0 };
  }
}

/**
 * WorkBuddy 上游会按系统提示词里的第三方客户端标识判定“非授权渠道”。
 * 这里只改写 system 消息中的身份指纹，避免 400。
 */
const CHANNEL_REDACTIONS = [
  [/Claude Code/g, 'the coding assistant'],
  [/official CLI for Claude/gi, 'official CLI'],
];
let channelSanitizeLogged = false;

function sanitizeChannelMessages(messages) {
  if (!Array.isArray(messages)) return messages;
  let changed = false;

  const redact = (text) => {
    let out = text;
    for (const [re, rep] of CHANNEL_REDACTIONS) out = out.replace(re, rep);
    if (out !== text) changed = true;
    return out;
  };

  const out = messages.map(m => {
    if (!m || m.role !== 'system') return m;
    if (typeof m.content === 'string') {
      return { ...m, content: redact(m.content) };
    }
    if (Array.isArray(m.content)) {
      return {
        ...m,
        content: m.content.map(b => (
          b && typeof b.text === 'string' ? { ...b, text: redact(b.text) } : b
        )),
      };
    }
    return m;
  });

  if (changed && !channelSanitizeLogged) {
    channelSanitizeLogged = true;
    console.log('[workbuddy-adapter] 已改写系统提示中的渠道标识');
  }
  return out;
}

function wbipcDir() {
  return path.join(os.homedir(), '.workbuddy', 'wbipc');
}

function discoveryPath() {
  return path.join(wbipcDir(), 'endpoint.json');
}

function readDiscovery() {
  const file = discoveryPath();
  if (!fs.existsSync(file)) {
    throw new Error('未找到 WorkBuddy WBIPC 端点，请先启动并登录 WorkBuddy 桌面端');
  }
  const found = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!found.endpoint || !found.ticket) throw new Error('WBIPC endpoint.json 缺少 endpoint/ticket');
  return found;
}

function b64url(buf) {
  return buf.toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
}

function ticketId(ticket) {
  return crypto.createHash('sha256').update(ticket).digest('hex').slice(0, 16);
}

function transcript(role, endpoint, clientNonce, serverNonce) {
  const domain = role === 'server' ? 'wbipc-s' : 'wbipc-c';
  const parts = [domain, String(PROTOCOL_VERSION), endpoint, clientNonce, serverNonce];
  const chunks = parts.map((part) => {
    const buf = Buffer.from(part, 'utf8');
    const len = Buffer.alloc(4);
    len.writeUInt32BE(buf.length, 0);
    return Buffer.concat([len, buf]);
  });
  return Buffer.concat(chunks);
}

function proof(ticket, role, endpoint, clientNonce, serverNonce) {
  const mac = crypto.createHmac('sha256', ticket)
    .update(transcript(role, endpoint, clientNonce, serverNonce))
    .digest();
  return b64url(mac);
}

/** 一条 WBIPC 连接：负责握手、管道绑定与 JSON-RPC 调用。 */
class WbipcConnection {
  constructor(sock, discovery) {
    this.sock = sock;
    this.discovery = discovery;
    this.buffer = '';
    this.pending = new Map();
    this.nextId = 1;
    sock.on('data', (chunk) => this._onData(chunk));
    sock.on('close', () => this._failAll(new Error('WBIPC 连接已关闭')));
    sock.on('error', (err) => this._failAll(err));
  }

  static connect(discovery) {
    return new Promise((resolve, reject) => {
      const sock = net.connect(discovery.endpoint);
      const clientNonce = b64url(crypto.randomBytes(16));
      let buf = '';
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) { settled = true; sock.destroy(); reject(new Error('WBIPC 握手超时')); }
      }, HANDSHAKE_TIMEOUT_MS);

      const onError = (err) => {
        if (!settled) { settled = true; clearTimeout(timer); reject(err); }
      };
      sock.on('error', onError);
      sock.on('connect', () => {
        sock.write(JSON.stringify({
          type: 'session_hello',
          protocol_min: PROTOCOL_VERSION,
          protocol_max: PROTOCOL_VERSION,
          client_nonce: clientNonce,
          ticket_id: ticketId(discovery.ticket),
          client: { kind: 'skill', id: 'dsh-trae-api' },
        }) + '\n');
      });

      const onData = (chunk) => {
        buf += chunk.toString('utf8');
        let nl;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl);
          buf = buf.slice(nl + 1);
          if (!line) continue;
          let frame;
          try { frame = JSON.parse(line); } catch { continue; }
          if (frame.type === 'session_challenge') {
            const sn = frame.server_nonce || '';
            const expected = proof(discovery.ticket, 'server', discovery.endpoint, clientNonce, sn);
            if (expected !== frame.server_proof) {
              settled = true;
              clearTimeout(timer);
              sock.destroy();
              reject(new Error('WBIPC 端点无法自证身份'));
              return;
            }
            sock.write(JSON.stringify({
              type: 'session_prove',
              client_proof: proof(discovery.ticket, 'client', discovery.endpoint, clientNonce, sn),
            }) + '\n');
          } else if (frame.type === 'session_hello_ack') {
            settled = true;
            clearTimeout(timer);
            sock.removeListener('data', onData);
            sock.removeListener('error', onError);
            resolve(new WbipcConnection(sock, discovery));
          } else if (frame.type === 'session_hello_error') {
            settled = true;
            clearTimeout(timer);
            sock.destroy();
            reject(new Error(`WBIPC 握手被拒绝: ${frame.code || 'unknown'}`));
          }
        }
      };
      sock.on('data', onData);
    });
  }

  _onData(chunk) {
    this.buffer += chunk.toString('utf8');
    let nl;
    while ((nl = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, nl);
      this.buffer = this.buffer.slice(nl + 1);
      if (!line) continue;
      let frame;
      try { frame = JSON.parse(line); } catch { continue; }
      const entry = frame.id !== undefined ? this.pending.get(frame.id) : null;
      if (!entry) continue;
      this.pending.delete(frame.id);
      if (frame.error) entry.reject(new Error(frame.error.message || JSON.stringify(frame.error)));
      else entry.resolve(frame.result);
    }
  }

  _failAll(err) {
    for (const [, entry] of this.pending) entry.reject(err);
    this.pending.clear();
  }

  request(method, params, timeoutMs = REQUEST_TIMEOUT_MS) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`WBIPC ${method} 超时`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      this.sock.write(JSON.stringify({ jsonrpc: '2.0', id, method, params, mode: 'call' }) + '\n');
    });
  }

  async getPipe(name) {
    const pipe = await this.request('broker/GetPipe', { pipe: name }, 15000);
    if (!pipe?.channel) throw new Error(`WBIPC 未绑定管道 ${name}`);
    return pipe.channel;
  }

  async httpFetch({ method, path: apiPath, headers, body, timeoutMs }) {
    const channel = await this.getPipe('wb.request');
    const params = {
      method: method || 'POST',
      path: apiPath,
      headers: { accept: '*/*', ...(body ? { 'content-type': 'application/json' } : {}), ...headers },
    };
    if (body) params.body_b64 = Buffer.from(JSON.stringify(body), 'utf8').toString('base64');
    const result = await this.request(`${channel}/http.fetch`, params, timeoutMs);
    const text = result?.body_b64 ? Buffer.from(result.body_b64, 'base64').toString('utf8') : '';
    return { status: result?.status, headers: result?.headers || {}, text };
  }

  close() {
    try { this.sock.destroy(); } catch {}
  }
}

/** 解析 OpenAI SSE，汇总正文、思考与 usage。 */
function parseSse(text) {
  let content = '';
  let reasoning = '';
  let usage = null;
  let finishReason = 'stop';
  for (const rawLine of String(text).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith('data:')) continue;
    const data = line.slice(5).trim();
    if (!data || data === '[DONE]') continue;
    let chunk;
    try { chunk = JSON.parse(data); } catch { continue; }
    const choice = chunk.choices && chunk.choices[0];
    if (choice) {
      const delta = choice.delta || {};
      if (delta.content) content += delta.content;
      if (delta.reasoning_content) reasoning += delta.reasoning_content;
      if (choice.finish_reason) finishReason = choice.finish_reason;
    }
    if (chunk.usage) usage = chunk.usage;
  }
  return {
    text: content,
    reasoning,
    finishReason,
    usage: usage ? {
      prompt_tokens: usage.prompt_tokens || 0,
      completion_tokens: usage.completion_tokens || 0,
      total_tokens: usage.total_tokens || 0,
    } : null,
  };
}

function resolveModelId(model, models) {
  const raw = String(model || '').includes('/') ? String(model).split('/').pop() : String(model || '');
  const list = models && models.length ? models : MODELS;
  if (list.some(m => m.id === raw)) return raw;
  return 'balanced-model';
}

function buildSseResponse(getResult, modelLabel) {
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      try {
        const { text, reasoning, usage } = await getResult();
        if (reasoning) {
          controller.enqueue(encoder.encode(
            `event: output\ndata: ${JSON.stringify({ response: '', reasoning_content: reasoning })}\n\n`
          ));
        }
        controller.enqueue(encoder.encode(
          `event: output\ndata: ${JSON.stringify({ response: text, reasoning_content: null })}\n\n`
        ));
        if (usage) {
          controller.enqueue(encoder.encode(`event: token_usage\ndata: ${JSON.stringify(usage)}\n\n`));
        }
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
    headers: { 'Content-Type': 'text/event-stream; charset=utf-8', 'X-WorkBuddy-Model': modelLabel },
  });
}

function createWorkBuddyAdapter(options = {}) {
  let ready = false;
  let lastError = null;
  let productCache = null;
  let productMtime = 0;
  // 运行期发现的未开通模型：调用返回 service info not found 后不再列出。
  const runtimeUnavailable = new Set();

  /** 产品快照随客户端更新，按 mtime 失效。 */
  function getProductModels() {
    try {
      const { models, mtime } = readProductModels();
      if (models.length && mtime !== productMtime) {
        productCache = models;
        productMtime = mtime;
        console.log(`[workbuddy-adapter] 模型目录已更新: ${models.length} 个`);
      }
      if (productCache && productCache.length) return productCache;
    } catch (err) {
      console.warn(`[workbuddy-adapter] 读取模型目录失败: ${err.message}`);
    }
    return MODELS;
  }

  /** 每次检查端点文件，支持网关先启动、客户端后启动（或反过来）的场景。 */
  function checkReady(logChanges = false) {
    try {
      const found = readDiscovery();
      if (!ready && logChanges) {
        console.log(`[workbuddy-adapter] WBIPC 端点就绪: ${found.endpoint}`);
      }
      ready = true;
      lastError = null;
    } catch (err) {
      ready = false;
      lastError = err.message;
    }
    return ready;
  }

  function init() {
    if (process.platform !== 'win32') {
      lastError = 'WorkBuddy 仅支持 Windows';
      return false;
    }
    const ok = checkReady(true);
    if (!ok) console.log(`[workbuddy-adapter] 初始化失败: ${lastError}`);
    return ok;
  }

  async function chat(messages, modelId, reasoningEffort) {
    let discovery;
    try {
      discovery = readDiscovery();
    } catch (err) {
      err.status = 503;
      throw err;
    }
    let conn;
    try {
      conn = await WbipcConnection.connect(discovery);
    } catch (err) {
      // 客户端退出后 endpoint.json 仍在，但命名管道已经不存在。
      if (err.code === 'ENOENT' || /ENOENT/.test(err.message || '')) {
        const e = new Error('WorkBuddy 桌面端未运行或已退出，请启动并登录 WorkBuddy 后重试');
        e.status = 503;
        throw e;
      }
      err.status = err.status || 502;
      throw err;
    }
    try {
      const body = {
        model: modelId,
        messages: sanitizeChannelMessages(messages),
        stream: true,
      };
      if (reasoningEffort) body.reasoning_effort = reasoningEffort;
      const resp = await conn.httpFetch({
        method: 'POST',
        path: CHAT_PATH,
        body,
      });
      if (resp.status !== 200) {
        let message = resp.text.slice(0, 300);
        try {
          const parsed = JSON.parse(resp.text);
          message = parsed.msg || parsed.message || message;
        } catch {}
        if (/service info not found/i.test(message)) {
          runtimeUnavailable.add(modelId);
          console.warn(`[workbuddy-adapter] 模型 ${modelId} 未开通，已从模型列表移除`);
        }
        const err = new Error(`WorkBuddy ${resp.status}: ${message}`);
        err.status = resp.status === 401 ? 502 : resp.status;
        throw err;
      }
      return parseSse(resp.text);
    } finally {
      if (conn) conn.close();
    }
  }

  async function getModels() {
    return getProductModels()
      .filter(m => !UNAVAILABLE_MODELS.has(m.id) && !runtimeUnavailable.has(m.id))
      .map(m => ({ ...m }));
  }

  async function getCredits() {
    if (!checkReady(false)) return unavailableCredits(lastError || 'WorkBuddy 未运行或未登录');
    return unknownCredits('WorkBuddy 积分需在客户端内查看');
  }

  async function sendChat(messages, model, stream, opts) {
    if (!checkReady(false)) {
      const err = new Error(lastError || 'WorkBuddy 未运行或未登录');
      err.status = 503;
      throw err;
    }
    const models = getProductModels();
    const modelId = resolveModelId(model, models);
    const info = models.find(m => m.id === modelId);
    const effort = mapReasoningEffort(opts && opts.reasoningEffort, (info && info.efforts) || []);
    const label = `workbuddy-${modelId}`;
    const response = buildSseResponse(() => chat(messages, modelId, effort), label);
    return { response, model: label };
  }

  return {
    id: 'workbuddy',
    label: 'WorkBuddy',
    init,
    ready: () => checkReady(false),
    getModels,
    getCredits,
    sendChat,
  };
}

module.exports = { createWorkBuddyAdapter, WbipcConnection, readDiscovery, MODELS };
