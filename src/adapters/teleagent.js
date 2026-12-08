/**
 * teleagent.js - 天翼 TeleAgent（星辰超级智能体）adapter
 *
 * 凭据：
 *   userData 位于 `%USERPROFILE%\.local\share\TeleAgent`（Linux 风格路径）。
 *   `app-auth/token.json` 由 Electron safeStorage 加密（DPAPI 派生的 AES-256 密钥 +
 *   AES-256-GCM，v10 前缀），明文形如 `<tenant>:<JWT>`。
 *   `app-auth/device-meta.json` 提供 deviceId / installId。
 *
 * 对话通道：
 *   TeleAgent 的模型调用由内置 Go 内核 `runtimes/super-agent-code/bin/TeleAgent.exe`
 *   完成；内核启动时通过 stdin 读取环境负载（4 字节大端长度 + JSON），并可从
 *   `SUPER_AGENT_AUTH_STATE` 解密出登录 token。因此 adapter 会拉起一个**私有内核实例**：
 *     - 自选随机 `SUPER_AGENT_LOCAL_SESSION_KEY`
 *     - 用该 key 加密 {token, deviceId, installId} 作为 auth state
 *     - 独立端口 / 临时数据目录，不影响正在运行的桌面端
 *   然后通过内核的本地 HTTP API（`/session`、`/session/:id/message`）发起对话。
 *
 * 本地 API 签名（已逆向）：
 *   msg = "local-v1\n<METHOD>\n<path>\n<timestamp_ms>\n<nonce>"
 *   signature = HMAC-SHA256(sessionKey, msg) -> base64url
 *   请求头：X-SA-Timestamp / X-SA-Nonce / X-SA-Signature / X-SA-Sign-Version: local-v1
 */

const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const { unavailableCredits, unknownCredits } = require('./base');
const { messagesToPrompt } = require('./lingxi-rpc');

const API_BASE = 'https://agent.teleai.com.cn/superCowork/sapi/api/v1';
const LOCAL_AUTH_VERSION = 'local-v1';
const APP_VERSION = '3.2.0';

// 兜底模型目录；正常情况下使用桌面端下发的 model-catalog.json（实时、完整）。
const MODELS = [
  { id: 'chat-pro', display_name: 'TeleAgent 智能', model_type: 'chat_model' },
  { id: 'chat-flagship', display_name: 'TeleAgent 旗舰', model_type: 'chat_model' },
  { id: 'chat-flash', display_name: 'TeleAgent 极速', model_type: 'chat_model' },
  { id: 'xing4.1-preview', display_name: 'Xing4.1-Preview', model_type: 'chat_model' },
];

/** 读取桌面端维护的实时模型目录（按分组）。 */
function readModelCatalog() {
  const home = teleagentHome();
  const userDir = readOwnerDir(home);
  const file = path.join(userDir, 'model-catalog.json');
  const stat = fs.statSync(file);
  const data = readJson(file);
  const groups = data?.state?.catalog?.groups || [];
  const models = [];
  for (const group of groups) {
    for (const m of group.models || []) {
      if (!m.modelID) continue;
      models.push({
        id: m.modelID,
        display_name: m.displayName || m.modelID,
        model_type: 'chat_model',
        context_length: m.limits?.context || null,
      });
    }
  }
  return { models, mtime: stat.mtimeMs };
}

function teleagentHome() {
  return path.join(os.homedir(), '.local', 'share', 'TeleAgent');
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

/** 定位内核可执行文件；优先使用当前安装的 super-agent-code。 */
function findKernelExe(home) {
  const direct = path.join(home, 'runtimes', 'super-agent-code', 'bin', 'TeleAgent.exe');
  if (fs.existsSync(direct)) return direct;
  const runtimes = path.join(home, 'runtimes');
  if (!fs.existsSync(runtimes)) return null;
  for (const name of fs.readdirSync(runtimes)) {
    if (!/^super-agent/i.test(name)) continue;
    const exe = path.join(runtimes, name, 'bin', 'TeleAgent.exe');
    if (fs.existsSync(exe)) return exe;
  }
  return null;
}

function readOwnerDir(home) {
  const owner = readJson(path.join(home, 'current-owner.json'));
  if (!owner?.ownerDir) throw new Error('current-owner.json 缺少 ownerDir');
  return path.join(home, 'users', owner.ownerDir);
}

function readDeviceMeta(home) {
  const metaPath = path.join(home, 'app-auth', 'device-meta.json');
  if (fs.existsSync(metaPath)) {
    const meta = readJson(metaPath);
    if (meta.deviceId && meta.installId) return meta;
  }
  // 兜底：老版本只写 desktop-device-id.json，installId 用设备 ID 代替。
  const legacy = readJson(path.join(home, 'desktop-device-id.json'));
  if (legacy?.deviceId) return { deviceId: legacy.deviceId, installId: legacy.deviceId };
  throw new Error('TeleAgent device-meta.json 不存在，请先登录桌面端');
}

function dpapiUnprotect(blob) {
  const b64 = blob.toString('base64');
  const script = `
$ErrorActionPreference='Stop'
Add-Type -AssemblyName System.Security
$b=[Convert]::FromBase64String('${b64}')
$k=[System.Security.Cryptography.ProtectedData]::Unprotect($b,$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser)
[Convert]::ToBase64String($k)
`;
  const out = execFileSync(
    'powershell',
    ['-NoProfile', '-NonInteractive', '-Command', script],
    { encoding: 'utf8', windowsHide: true }
  );
  return Buffer.from(out.trim(), 'base64');
}

/** 读取 Chromium `Local State` 中的 os_crypt 密钥（DPAPI 包裹）。 */
function readOsCryptKey(home) {
  const state = readJson(path.join(home, 'Local State'));
  const encKeyB64 = state?.os_crypt?.encrypted_key;
  if (!encKeyB64) throw new Error('Local State 缺少 os_crypt.encrypted_key');
  const enc = Buffer.from(encKeyB64, 'base64');
  const prefix = enc.slice(0, 5).toString('ascii');
  if (prefix !== 'DPAPI') throw new Error(`不支持的 os_crypt 密钥格式: ${prefix}`);
  const key = dpapiUnprotect(enc.slice(5));
  if (key.length !== 32) throw new Error(`os_crypt 密钥长度异常: ${key.length}`);
  return key;
}

function decryptV10(key, b64, label) {
  const buf = Buffer.from(b64, 'base64');
  const prefix = buf.slice(0, 3).toString('ascii');
  if (prefix !== 'v10' && prefix !== 'v11') {
    throw new Error(`${label} 加密前缀异常: ${prefix}`);
  }
  const nonce = buf.slice(3, 15);
  const tag = buf.slice(buf.length - 16);
  const ct = buf.slice(15, buf.length - 16);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, nonce);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
}

/** 从 token.json 解出 `<tenant>:<JWT>`。 */
function readTeleAgentToken(home) {
  const userDir = readOwnerDir(home);
  const tokenPath = path.join(userDir, 'app-auth', 'token.json');
  if (!fs.existsSync(tokenPath)) throw new Error('token.json 不存在，请先登录 TeleAgent');
  const tokenFile = readJson(tokenPath);
  if (!tokenFile.encryptedToken) throw new Error('token.json 缺少 encryptedToken');
  const key = readOsCryptKey(home);
  const token = decryptV10(key, tokenFile.encryptedToken, 'encryptedToken');
  if (!token || token.length < 20) throw new Error('TeleAgent token 解密结果为空');
  return token;
}

/** 与桌面端 encryptAuthState 保持一致：AES-256-GCM，key = sha256(sessionKey)。 */
function encryptAuthState(state, sessionKey) {
  const key = crypto.createHash('sha256').update(sessionKey).digest();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([cipher.update(JSON.stringify(state), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    version: 'v1',
    iv: iv.toString('base64url'),
    tag: tag.toString('base64url'),
    ciphertext: ct.toString('base64url'),
  };
}

function buildKernelConfig(models) {
  const modelMap = {};
  for (const m of models) modelMap[m.id] = { id: m.id, name: m.display_name || m.id };
  return {
    agent: {},
    provider: {
      NewApi: {
        options: {
          baseURL: API_BASE,
          headers: { 'X-Route-Target': 'ops-gateway' },
          useSuperAgentAuth: true,
        },
        models: modelMap,
      },
    },
    mcp: {},
    command: {},
    keybinds: {},
    autoupdate: false,
    formatter: false,
    lsp: false,
  };
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}

/** 私有内核实例：负责进程生命周期、本地签名与对话调用。 */
class TeleAgentRuntime {
  constructor({ exePath, token, deviceId, installId, models, log }) {
    this.exePath = exePath;
    this.token = token;
    this.deviceId = deviceId;
    this.installId = installId;
    this.models = models && models.length ? models : MODELS;
    this.log = log || (() => {});
    this.child = null;
    this.port = null;
    this.sessionKey = null;
    this.root = null;
    this.startPromise = null;
    this.queue = Promise.resolve();
  }

  async start() {
    if (this.startPromise) return this.startPromise;
    this.startPromise = this._start().catch((err) => {
      this.startPromise = null;
      throw err;
    });
    return this.startPromise;
  }

  async _start() {
    this.port = await getFreePort();
    this.sessionKey = crypto.randomBytes(32).toString('hex');
    this.root = path.join(os.tmpdir(), `dsh-teleagent-${process.pid}-${Date.now()}`);
    const dataDir = path.join(this.root, 'data');
    const configDir = path.join(this.root, 'config');
    const cacheDir = path.join(this.root, 'cache');
    const logDir = path.join(this.root, 'log');
    for (const dir of [dataDir, configDir, cacheDir, logDir]) {
      fs.mkdirSync(dir, { recursive: true });
    }

    const authState = encryptAuthState(
      { token: this.token, deviceId: this.deviceId, installId: this.installId },
      this.sessionKey
    );
    const env = {
      PATH: process.env.PATH,
      Path: process.env.Path || process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      TEMP: process.env.TEMP,
      TMP: process.env.TMP,
      USERPROFILE: process.env.USERPROFILE,
      APPDATA: process.env.APPDATA,
      LOCALAPPDATA: process.env.LOCALAPPDATA,
      SERVER_PORT: String(this.port),
      SUPER_AGENT_LOCAL_SESSION_KEY: this.sessionKey,
      SUPER_AGENT_AUTH_STATE: JSON.stringify(authState),
      TELEAGENT_CONFIG_CONTENT: JSON.stringify(buildKernelConfig(this.models)),
      TELEAGENT_MODELS_EXTRA_CONTENT: '{}',
      TELELEAGENT_TOOLS_PROVIDER_CONTENT: '{}',
      TELEAGENT_DATA_DIR: dataDir,
      TELEAGENT_CONFIG_DIR: configDir,
      XDG_DATA_HOME: dataDir,
      XDG_CONFIG_HOME: configDir,
      XDG_CACHE_HOME: cacheDir,
      SUPER_AGENT_APP_DATA_DIR: dataDir,
      SUPER_AGENT_APP_CONFIG_DIR: configDir,
      SUPER_AGENT_LOG_DIR: logDir,
      USER_AGENT_CONFIG_PATH: path.join(configDir, 'user-agent-config.json'),
      TELEAGENT_CLIENT: 'desktop',
      SUPER_AGENT_APP_VERSION: APP_VERSION,
    };

    const payload = Buffer.from(JSON.stringify(env), 'utf8');
    const header = Buffer.alloc(4);
    header.writeUInt32BE(payload.length, 0);

    this.log(`[teleagent] 启动私有内核端口 ${this.port}`);
    this.child = spawn(this.exePath, [], {
      cwd: dataDir,
      stdio: ['pipe', 'ignore', 'ignore'],
      windowsHide: true,
    });
    this.child.on('error', (err) => {
      this.log(`[teleagent] 内核启动失败: ${err.message}`);
    });
    this.child.on('exit', (code) => {
      this.log(`[teleagent] 内核退出 code=${code}`);
      this.child = null;
      this.startPromise = null;
    });
    process.once('exit', () => this.dispose());
    this.child.stdin.on('error', () => {});
    this.child.stdin.write(Buffer.concat([header, payload]));
    this.child.stdin.end();

    await this._waitReady();
    this.log('[teleagent] 内核就绪');
  }

  async _waitReady(timeoutMs = 30000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (!this.child) throw new Error('TeleAgent 内核进程已退出');
      try {
        const resp = await fetch(`http://127.0.0.1:${this.port}/ready`, { signal: AbortSignal.timeout(1500) });
        if (resp.ok) return;
      } catch {
        // 内核仍在启动
      }
      await new Promise((r) => setTimeout(r, 300));
    }
    throw new Error('TeleAgent 内核启动超时');
  }

  _signHeaders(method, pathname) {
    const ts = String(Date.now());
    const nonce = crypto.randomUUID();
    const msg = [LOCAL_AUTH_VERSION, method, pathname, ts, nonce].join('\n');
    const signature = crypto.createHmac('sha256', this.sessionKey).update(msg).digest('base64url');
    return {
      'X-SA-Timestamp': ts,
      'X-SA-Nonce': nonce,
      'X-SA-Signature': signature,
      'X-SA-Sign-Version': LOCAL_AUTH_VERSION,
      'Content-Type': 'application/json',
    };
  }

  async _call(method, apiPath, body, timeoutMs = 180000) {
    if (!this.child) await this.start();
    const pathname = apiPath.split('?')[0];
    const resp = await fetch(`http://127.0.0.1:${this.port}${apiPath}`, {
      method,
      headers: this._signHeaders(method, pathname),
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await resp.text();
    if (!resp.ok) {
      const err = new Error(`TeleAgent 内核 ${method} ${pathname} -> ${resp.status} ${text.slice(0, 200)}`);
      err.status = resp.status === 401 ? 502 : resp.status;
      throw err;
    }
    let json = null;
    try { json = JSON.parse(text); } catch {}
    if (json && json.code && json.code !== 0) {
      const err = new Error(`TeleAgent 内核错误: ${json.message || json.code}`);
      err.status = 502;
      throw err;
    }
    return json;
  }

  async _createSession() {
    await this.start();
    const workspace = path.join(this.root, 'workspace');
    fs.mkdirSync(workspace, { recursive: true });
    const created = await this._call('POST', '/session', {
      title: 'dsh-trae-api',
      directory: workspace,
    }, 30000);
    if (!created?.id) throw new Error('TeleAgent 创建会话失败');
    return created.id;
  }

  /** 串行执行，避免多个请求共用同一内核时互相打断。 */
  prompt(prompt, modelId) {
    const run = this.queue.then(() => this._prompt(prompt, modelId));
    this.queue = run.catch(() => {});
    return run;
  }

  async _prompt(prompt, modelId) {
    // 每次请求用独立会话：客户端已携带完整历史，复用会话会造成上下文重复。
    const sessionId = await this._createSession();
    let data;
    try {
      data = await this._call('POST', `/session/${sessionId}/message`, {
        parts: [{ type: 'text', text: prompt }],
        model: { providerID: 'NewApi', modelID: modelId },
      });
    } finally {
      this._call('DELETE', `/session/${sessionId}`, null, 15000).catch(() => {});
    }
    const info = data?.data?.info || {};
    const parts = Array.isArray(data?.data?.parts) ? data.data.parts : [];
    let text = parts.filter(p => p.type === 'text').map(p => p.text || '').join('');
    let reasoning = parts.filter(p => p.type === 'reasoning').map(p => p.text || '').join('');

    // 部分模型会把思考内容以 <think>...</think> 形式写进正文，拆出来作为 reasoning。
    const thinks = [];
    text = text.replace(/<think>([\s\S]*?)<\/think>/g, (_, inner) => {
      if (inner.trim()) thinks.push(inner.trim());
      return '';
    }).trim();
    if (thinks.length) reasoning = [reasoning, ...thinks].filter(Boolean).join('\n\n');
    const tokens = info.tokens || {};
    return {
      text,
      reasoning,
      usage: {
        prompt_tokens: tokens.input || 0,
        completion_tokens: tokens.output || 0,
        total_tokens: tokens.total || (tokens.input || 0) + (tokens.output || 0),
      },
    };
  }

  dispose() {
    if (this.child) {
      try { this.child.kill(); } catch {}
      this.child = null;
    }
    this.startPromise = null;
  }
}

function resolveModelId(model, models) {
  const raw = String(model || '').includes('/') ? String(model).split('/').pop() : String(model || '');
  const list = models && models.length ? models : MODELS;
  if (list.some(m => m.id === raw)) return raw;
  return 'chat-pro';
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
          controller.enqueue(encoder.encode(
            `event: token_usage\ndata: ${JSON.stringify(usage)}\n\n`
          ));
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
    headers: { 'Content-Type': 'text/event-stream; charset=utf-8', 'X-TeleAgent-Model': modelLabel },
  });
}

function createTeleAgentAdapter(options = {}) {
  let ready = false;
  let lastError = null;
  let runtime = null;
  let auth = null;
  let exePath = null;
  let catalogCache = null;
  let catalogMtime = 0;

  function init() {
    if (process.platform !== 'win32') {
      lastError = 'TeleAgent 仅支持 Windows';
      return false;
    }
    try {
      const home = options.home || teleagentHome();
      if (!fs.existsSync(home)) throw new Error('未找到 TeleAgent 安装数据，请先启动并登录桌面端');
      exePath = options.exePath || findKernelExe(home);
      if (!exePath) throw new Error('未找到 TeleAgent 内核（runtimes/super-agent-code/bin/TeleAgent.exe）');
      const meta = readDeviceMeta(home);
      const token = options.token || readTeleAgentToken(home);
      auth = { token, deviceId: meta.deviceId, installId: meta.installId };
      ready = true;
      console.log(`[teleagent-adapter] 凭据就绪 deviceId=${meta.deviceId}`);
      return true;
    } catch (err) {
      ready = false;
      lastError = err.message;
      console.log(`[teleagent-adapter] 初始化失败: ${err.message}`);
      return false;
    }
  }

  /** 实时模型目录（桌面端会持续更新 model-catalog.json），按 mtime 失效。 */
  function getCatalogModels() {
    if (!ready) return MODELS;
    try {
      const { models, mtime } = readModelCatalog();
      if (models.length && mtime !== catalogMtime) {
        catalogCache = models;
        catalogMtime = mtime;
        console.log(`[teleagent-adapter] 模型目录已更新: ${models.length} 个`);
      }
      if (catalogCache && catalogCache.length) return catalogCache;
    } catch (err) {
      console.warn(`[teleagent-adapter] 读取模型目录失败: ${err.message}`);
    }
    return MODELS;
  }

  function getRuntime() {
    if (!ready) {
      const err = new Error(lastError || 'TeleAgent 凭据不可用');
      err.status = 503;
      throw err;
    }
    if (!runtime) {
      runtime = new TeleAgentRuntime({ exePath, ...auth, models: getCatalogModels(), log: console.log });
    }
    return runtime;
  }

  async function getModels() {
    return getCatalogModels().map(m => ({ ...m }));
  }

  async function getCredits() {
    if (!ready) return unavailableCredits(lastError || 'TeleAgent 凭据不可用');
    return unknownCredits('TeleAgent 客户端未暴露积分余额接口');
  }

  async function sendChat(messages, model, stream, opts) {
    const rt = getRuntime();
    const prompt = messagesToPrompt(messages);
    if (!prompt) {
      const err = new Error('No text content found in messages');
      err.status = 400;
      throw err;
    }
    const modelId = resolveModelId(model, getCatalogModels());
    const label = `teleagent-${modelId}`;
    const response = buildSseResponse(() => rt.prompt(prompt, modelId), label);
    return { response, model: label };
  }

  function dispose() {
    if (runtime) {
      try { runtime.dispose(); } catch {}
      runtime = null;
    }
  }

  return {
    id: 'teleagent',
    label: 'TeleAgent',
    init,
    ready: () => ready,
    getModels,
    getCredits,
    sendChat,
    dispose,
  };
}

module.exports = {
  createTeleAgentAdapter,
  readTeleAgentToken,
  findKernelExe,
  teleagentHome,
};

