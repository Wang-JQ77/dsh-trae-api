/**
 * trae-client.js - Trae API client
 *
 * Chat endpoint: POST /api/ide/v1/llm_raw_chat (current protocol, Trae 3.4.x)
 * Legacy fallback: /api/agent/v3/llm_utils_chat (Trae 3.3.x and older)
 *
 * Important: upstream requires every message content to be an ARRAY of
 * {type:'text', text} blocks — a plain string returns 400.
 */

const crypto = require('crypto');
const { v4: uuidv4 } = require('uuid');
const auth = require('./auth');

const IDE_VERSION_CN = '3.4.30';
const IDE_VERSION_CODE_CN = '20250325';

const MODEL_MAP = {
  'claude-opus-4-7': 'glm-5.2',
  'claude-opus-4-6': 'glm-5.2',
  'claude-opus-4-5': 'glm-5.2',
  'claude-sonnet-4-6': 'glm-5.2',
  'claude-sonnet-4-5': 'glm-5.2',
  'claude-sonnet-4': 'glm-5.2',
  'claude-3.5-sonnet': 'glm-5.2',
  'claude-3.7-sonnet': 'glm-5.2',
  'claude-haiku-4-5': 'glm-5.1',
  'mimo-v2.5-pro': 'glm-5.2',
  'mimo-v2.5': 'glm-5.2',
  'gpt-4o': 'DeepSeek-V4-Pro',
  'gpt-4o-mini': 'DeepSeek-V4-Flash',
  'gpt-4.1': 'DeepSeek-V4-Pro',
  'auto': 'glm-5.2',
};

const MODEL_TIERS = {
  T1: ['glm-5.2'],
  T2: ['glm-5.1', 'qwen-3.7-plus', 'kimi-k2.6', 'DeepSeek-V4-Pro'],
  T3: ['glm-5', 'qwen-3.6-plus', 'minimax-m3', 'DeepSeek-V4-Flash'],
  T4: ['glm-4.7', 'kimi-k2', 'qwen3-coder', 'minimax-m2.7'],
  T5: ['glm-4.6', 'minimax-m2.1'],
};

function getTier(model) {
  for (const [tier, models] of Object.entries(MODEL_TIERS)) {
    if (models.includes(model)) return tier;
  }
  return null;
}

function hashDeviceId(machineId) {
  return crypto.createHash('sha256').update(machineId).digest('hex').substring(0, 32);
}

function generateMachineId() {
  return crypto.randomBytes(32).toString('hex');
}

function buildHeaders(token, userId) {
  const machineId = generateMachineId();
  const requestId = crypto.randomUUID();
  return {
    'Authorization': `Cloud-IDE-JWT ${token}`,
    'X-Cloudide-Token': token,
    'x-uid': userId || '',
    'x-app-id': '6eefa01c-1036-4c7e-9ca5-d891f63bfcd8',
    'x-device-id': hashDeviceId(machineId),
    'x-machine-id': machineId,
    'x-request-id': requestId,
    'x-ide-version': IDE_VERSION_CN,
    'x-ide-version-code': IDE_VERSION_CODE_CN,
    'x-device-type': 'windows',
    'x-os-version': 'Windows 10',
    'Content-Type': 'application/json',
    'Accept': 'text/event-stream',
  };
}

// ---------------------------------------------------------------------------
// Fusion models (Trae 3.4.x+ / SOLO)
//
// 旧协议 llm_raw_chat 只认 model_list 里的 5 个历史模型。模型选择器里的新模型
// （Doubao-Seed-2.1、glm-5.x、qwen4-max ...）由 batch_get_detail_param 下发，
// 对话走 /api/agent/v3/llm_utils_chat：每个请求带 function（模型所属场景）、
// config_name、model_name（列表里的 __dev 名字）与 messages，返回同样的
// `event: output` SSE（openai-format.js 已能解析）。
// ---------------------------------------------------------------------------

const FUSION_FUNCTIONS = [
  'chat_v3',
  'solo_work_lite',
  'solo_agent',
  'solo_agent_lite',
  'solo_coder',
  'builder_v3',
  'builder',
];

// 模型宿主按 SOLO CN 客户端版本下发新模型，旧 IDE 版本号会被过滤。
const FUSION_CLIENT_VERSION = '0.1.69';
const FUSION_CLIENT_VERSION_CODE = '20260917';

function buildFusionHeaders(token, userId, accept) {
  const machineId = generateMachineId();
  return {
    'Authorization': `Cloud-IDE-JWT ${token}`,
    'X-Cloudide-Token': token,
    'x-ide-token': token,
    'x-uid': userId || '',
    'x-app-id': '6eefa01c-1036-4c7e-9ca5-d891f63bfcd8',
    'x-device-id': hashDeviceId(machineId),
    'x-machine-id': machineId,
    'x-request-id': crypto.randomUUID(),
    'x-app-version': FUSION_CLIENT_VERSION,
    'x-app-version-code': FUSION_CLIENT_VERSION_CODE,
    'x-ide-version': FUSION_CLIENT_VERSION,
    'x-ide-version-code': FUSION_CLIENT_VERSION_CODE,
    'x-ide-version-type': 'stable',
    'x-device-cpu': 'AMD',
    'x-device-type': 'windows',
    'x-os-version': 'Windows 10',
    'x-system-type': 'Windows',
    'Content-Type': 'application/json',
    'Accept': accept,
  };
}

// 模型目录里混着“添加自定义模型”的模板与内部小模型，不对外暴露。
function isInternalModel(name) {
  return /^custom_model/i.test(name)
    || /^(summary|deepsearch|intent|title_generation|input_optimization|fast_apply)/i.test(name)
    || /subagent|search_agent|browser_use|computer_use/i.test(name);
}

/**
 * display_contact_config 里的 identity_list 是可用人群：
 * 不含 0 的模型（glm-5.4、qwen4-max、kimi-k3.1-pro ...）要更高订阅，
 * 调用会返回 code 1005 {"plan":5}，这里直接不对外列出。
 */
function accessAllows(raw) {
  try {
    const cfg = typeof raw === 'string' ? JSON.parse(raw) : raw;
    const access = cfg && cfg.access;
    if (!access) return true;
    if (access.enable === false) return false;
    const list = access.data && access.data.identity_list;
    if (!Array.isArray(list) || list.length === 0) return true;
    return list.includes(0);
  } catch {
    return true;
  }
}

/**
 * 拉取当前账号真实可见的模型目录。
 * POST /api/ide/v1/batch_get_detail_param
 * 返回条目含调用所需的 function / config_name / model_name。
 */
async function fetchFusionCatalog(baseUrl) {
  const token = auth.getToken();
  const userId = auth.getUserId();
  if (!token) throw new Error('No auth token available');

  const body = {
    functions: FUSION_FUNCTIONS,
    agent_type: '',
    current_config_info: { config_name: '', is_custom_model: false },
    mode_type: 0,
    access_type: 1,
    ab_force_vids: '',
    ab_autotest_advanced_mode: 0,
  };

  const resp = await fetch(`${baseUrl}/api/ide/v1/batch_get_detail_param`, {
    method: 'POST',
    headers: buildFusionHeaders(token, userId, 'application/json'),
    body: JSON.stringify(body),
  });
  if (!resp.ok) {
    const text = await resp.text();
    throw new Error(`batch_get_detail_param ${resp.status}: ${text.substring(0, 300)}`);
  }

  const data = await resp.json();
  const catalog = [];
  const seen = new Set();

  for (const group of data.function_configs || []) {
    for (const cfg of group.config_info_list || []) {
      const name = cfg.config_name;
      if (!name || seen.has(name)) continue;
      if (cfg.config_switch === false || cfg.is_invisible_to_user === true) continue;
      if (isInternalModel(name)) continue;
      const display = cfg.display_config || {};
      if (display.is_custom_model) continue;

      const details = cfg.model_detail_list || [];
      const detail = details.find(d => /__dev$/i.test(d.model_name || '')) || details[0];
      if (!detail || !detail.model_name) continue;

      seen.add(name);
      catalog.push({
        id: name,
        display_name: display.display_name || name,
        model_type: 'chat_model',
        multimodal: !!display.multimodal,
        context_length: detail.prompt_max_tokens || (cfg.context_window_tokens && (cfg.context_window_tokens.dev || cfg.context_window_tokens.max)) || null,
        is_default: !!cfg.is_default,
        efforts: Array.isArray(cfg.reasoning_effort_config && cfg.reasoning_effort_config.options)
          ? cfg.reasoning_effort_config.options
          : [],
        default_effort: (cfg.reasoning_effort_config && cfg.reasoning_effort_config.default_level) || null,
        function: group.function,
        config_name: name,
        model_name: detail.model_name,
        max_tokens: Number(detail.max_tokens) || 0,
      });
    }
  }

  return catalog;
}

/**
 * 用融合模型协议发起一次对话。
 * 返回上游 SSE Response，交给 openai-format.js 转换。
 */
async function sendFusionChatRequest(messages, model, stream, baseUrl, options) {
  const token = auth.getToken();
  const userId = auth.getUserId();
  if (!token) {
    const err = new Error('No auth token available');
    err.status = 401;
    throw err;
  }

  const body = {
    messages: messages.map(m => ({
      role: m.role === 'developer' ? 'system' : m.role,
      content: toTextContent(m.content),
    })),
    function: model.function,
    config_name: model.config_name,
    model: model.config_name,
    model_name: model.model_name,
    stream: true, // 上游只支持流式，非流式由网关聚合
    request_id: uuidv4(),
    session_id: uuidv4(),
  };

  const asked = options && options.maxTokens;
  if (model.max_tokens > 0) {
    body.max_tokens = asked > 0 ? Math.min(Math.floor(asked), model.max_tokens) : model.max_tokens;
  } else if (asked > 0) {
    body.max_tokens = Math.floor(asked);
  }
  if (options && options.reasoningEffort) {
    body.reasoning_effort = options.reasoningEffort;
  }

  const resp = await fetch(`${baseUrl}/api/agent/v3/llm_utils_chat`, {
    method: 'POST',
    headers: buildFusionHeaders(token, userId, 'text/event-stream'),
    body: JSON.stringify(body),
  });

  if (!resp.ok) {
    const text = await resp.text();
    const err = new Error(`llm_utils_chat ${resp.status}: ${text.substring(0, 300)}`);
    err.status = resp.status;
    throw err;
  }

  return { response: resp, model: model.id };
}

function mapModel(requestedModel) {
  const mapped = MODEL_MAP[requestedModel];
  if (mapped) return mapped;
  return requestedModel;
}

function estimateTokens(text) {
  if (!text) return 0;
  let tokens = 0;
  for (const ch of text) {
    const code = ch.charCodeAt(0);
    if (code > 0x2000) {
      tokens += 1.5;
    } else {
      tokens += 0.25;
    }
  }
  return Math.ceil(tokens);
}

function getMessageContent(msg) {
  if (typeof msg.content === 'string') return msg.content;
  if (Array.isArray(msg.content)) {
    return msg.content.map(b => b.text || b.content || '').join(' ');
  }
  return '';
}

function truncateMessages(messages, maxTokens) {
  if (!maxTokens) {
    maxTokens = parseInt(process.env.MAX_CONTEXT_TOKENS || '200000', 10);
  }
  if (messages.length === 0) return messages;

  let totalTokens = 0;
  for (const m of messages) {
    totalTokens += estimateTokens(getMessageContent(m));
  }

  if (totalTokens <= maxTokens) return messages;

  console.log(`[trae-client] Context truncation: ${totalTokens} est. tokens > ${maxTokens} limit`);

  const result = [];
  let startIdx = 0;

  if (messages[0] && messages[0].role === 'system') {
    result.push(messages[0]);
    startIdx = 1;
    totalTokens = estimateTokens(getMessageContent(messages[0]));
  }

  const recentMessages = [];
  for (let i = messages.length - 1; i >= startIdx; i--) {
    const msgTokens = estimateTokens(getMessageContent(messages[i]));
    if (totalTokens + msgTokens > maxTokens && recentMessages.length > 0) {
      console.log(`[trae-client] Truncated: kept ${result.length + recentMessages.length}/${messages.length} messages`);
      break;
    }
    recentMessages.unshift(messages[i]);
    totalTokens += msgTokens;
  }

  if (recentMessages.length < messages.length - startIdx) {
    const dropped = messages.length - startIdx - recentMessages.length;
    result.push({
      role: 'system',
      content: `[Note: ${dropped} earlier messages were truncated to fit context window]`,
    });
  }

  result.push(...recentMessages);
  console.log(`[trae-client] Final messages: ${result.length}, ~${totalTokens} tokens`);
  return result;
}

function toTextContent(content) {
  if (typeof content === 'string') return [{ type: 'text', text: content }];
  if (Array.isArray(content)) {
    const blocks = content.map(b => {
      if (typeof b === 'string') return { type: 'text', text: b };
      if (b && b.type === 'text') return { type: 'text', text: b.text || '' };
      if (b && typeof b.text === 'string') return { type: 'text', text: b.text };
      return null;
    }).filter(Boolean);
    return blocks.length > 0 ? blocks : [{ type: 'text', text: '' }];
  }
  return [{ type: 'text', text: '' }];
}

function extractUserInput(messages) {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role !== 'user') continue;
    const content = messages[i].content;
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
      const text = content
        .map(b => (typeof b === 'string' ? b : (b && (b.text || b.content)) || ''))
        .join('\n')
        .trim();
      if (text) return text;
    }
  }
  return '';
}

function buildChatBody(messages, model, stream, options) {
  const truncated = truncateMessages(messages);
  const sessionId = crypto.randomUUID();

  const body = {
    // Current protocol expects `model_name`; upstream rejects `model`.
    model_name: model,
    messages: truncated.map(m => ({
      role: m.role,
      // Must be an array of content blocks — a plain string yields HTTP 400.
      content: toTextContent(m.content),
    })),
    session_id: sessionId,
    conversation_id: '',
    user_input: extractUserInput(truncated),
    metadata: {},
    stream: stream !== false,
  };

  const maxTokens = options && options.maxTokens;
  if (maxTokens && typeof maxTokens === 'number' && maxTokens > 0) {
    body.max_tokens = maxTokens;
  }

  return body;
}

async function sendChatRequest(messages, model, stream, baseUrl, options) {
  const token = auth.getToken();
  const userId = auth.getUserId();

  if (!token) {
    const err = new Error('No auth token available');
    err.status = 401;
    throw err;
  }

  if (auth.needsRefresh()) {
    await auth.refreshToken();
  }

  const traeModel = mapModel(model);
  const body = buildChatBody(messages, traeModel, stream, options);
  const headers = buildHeaders(auth.getToken(), userId);

  const endpoints = [
    '/api/ide/v1/llm_raw_chat',
    '/api/agent/v3/llm_utils_chat',
  ];

  let lastError = null;
  let lastStatus = 502;

  for (const endpoint of endpoints) {
    const url = `${baseUrl}${endpoint}`;
    console.log(`[trae-client] Trying endpoint: ${endpoint} (model: ${traeModel})`);

    try {
      const resp = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
      });

      if (resp.ok) {
        console.log(`[trae-client] Success with endpoint: ${endpoint}`);
        return { response: resp, model: traeModel, endpoint };
      }

      const text = await resp.text();
      console.warn(`[trae-client] Endpoint ${endpoint} returned ${resp.status}: ${text.substring(0, 500)}`);
      const err = new Error(`${endpoint}: ${resp.status} ${text.substring(0, 500)}`);
      err.status = resp.status;
      err.endpoint = endpoint;
      lastError = err;
      lastStatus = resp.status;
    } catch (err) {
      console.warn(`[trae-client] Endpoint ${endpoint} error: ${err.message}`);
      err.status = err.status || 502;
      lastError = err;
      lastStatus = err.status;
    }
  }

  if (lastError) {
    lastError.status = lastStatus;
    throw lastError;
  }
  throw new Error('All endpoints failed');
}

async function getModels(baseUrl) {
  const allModels = [];
  for (const [tier, models] of Object.entries(MODEL_TIERS)) {
    for (const m of models) {
      if (!allModels.find(x => x.id === m)) {
        allModels.push({
          id: m,
          object: 'model',
          created: Math.floor(Date.now() / 1000),
          owned_by: 'trae',
          tier: tier,
        });
      }
    }
  }
  return allModels;
}

/**
 * Fetch the account's real model list from the Trae backend.
 * GET /api/ide/v1/model_list?type=chat
 * Falls back to the hardcoded MODEL_TIERS list if the call fails.
 */
async function fetchModelList(baseUrl, options) {
  const token = auth.getToken();
  const userId = auth.getUserId();
  if (!token) throw new Error('No auth token available');

  const type = (options && options.type) || 'chat';
  const url = `${baseUrl}/api/ide/v1/model_list?type=${encodeURIComponent(type)}`;
  const headers = buildHeaders(token, userId);
  headers.Accept = 'application/json';

  const resp = await fetch(url, { method: 'GET', headers });
  if (!resp.ok) {
    const text = await resp.text();
    throw new Error(`model_list ${resp.status}: ${text.substring(0, 300)}`);
  }

  const data = await resp.json();
  const configs = data.model_configs || [];
  return configs
    .filter(c => c.status !== false)
    .map(c => ({
      id: c.name,
      display_name: c.display_name || c.name,
      model_type: c.model_type || 'chat_model',
      multimodal: !!c.multimodal,
      is_default: !!c.is_default,
    }));
}

/**
 * Fetch credit balance from the Trae payment service.
 * GET {creditsHost}/trae/api/v2/pay/ide_user_ent_usage
 */
async function fetchCredits(creditsHost) {
  const token = auth.getToken();
  const userId = auth.getUserId();
  if (!token) throw new Error('No auth token available');

  const url = `${creditsHost}/trae/api/v2/pay/ide_user_ent_usage`;
  const headers = buildHeaders(token, userId);
  headers.Accept = 'application/json';

  const resp = await fetch(url, { method: 'GET', headers });
  if (!resp.ok) {
    const text = await resp.text();
    throw new Error(`ide_user_ent_usage ${resp.status}: ${text.substring(0, 300)}`);
  }

  const data = await resp.json();
  const usage = data.usage_summary || {};
  const packs = (data.user_entitlement_pack_list || []).map(p => ({
    name: p.display_desc,
    group: p.group_name,
    expire_time: p.expire_time,
    usage: p.usage,
  }));

  return {
    balance: typeof data.total_balance === 'number' ? data.total_balance : null,
    consumed: typeof usage.consumed_amount === 'number' ? usage.consumed_amount : null,
    total: typeof usage.total_amount === 'number' ? usage.total_amount : null,
    used_ratio: typeof usage.consumption_ratio === 'number' ? usage.consumption_ratio : null,
    is_credits_billing: !!data.is_credits_billing,
    packs,
  };
}

module.exports = {
  sendChatRequest,
  sendFusionChatRequest,
  fetchFusionCatalog,
  getModels,
  mapModel,
  MODEL_MAP,
  MODEL_TIERS,
  fetchModelList,
  fetchCredits,
};