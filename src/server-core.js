/**
 * server-core.js - Multi-provider API gateway
 *
 * One OpenAI/Anthropic-compatible surface in front of several upstream
 * providers. Each upstream is an adapter (see src/adapters/); model ids are
 * namespaced by adapter id, e.g. "trae/seed_m8".
 *
 * Exposes startServer(options) so the same gateway can be launched either
 * standalone (src/server.js) or as a DSH plugin (lib/index.js).
 */

const path = require('path');

require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const express = require('express');
const { v4: uuidv4 } = require('uuid');
const pkg = require('../package.json');
const { handleOpenAIResponse } = require('./openai-format');
const { handleAnthropicResponse, estimateTokens } = require('./anthropic-format');
const { AdapterRegistry } = require('./adapters/registry');
const { createTraeAdapter, DEFAULT_BASE_URLS } = require('./adapters/trae');
const { createLingxiAdapter } = require('./adapters/lingxi');
const { createTeleAgentAdapter } = require('./adapters/teleagent');
const { createWorkBuddyAdapter } = require('./adapters/workbuddy');
const { createPendingAdapter } = require('./adapters/base');
const auth = require('./auth');

function buildAnthropicError(type, message) {
  return { type: 'error', error: { type, message } };
}

function mapUpstreamStatus(status) {
  if (status === 401 || status === 403) return { status: 401, type: 'authentication_error' };
  if (status === 404) return { status: 404, type: 'not_found_error' };
  if (status === 400) return { status: 400, type: 'invalid_request_error' };
  if (status === 429) return { status: 429, type: 'rate_limit_error' };
  if (status === 501) return { status: 501, type: 'not_implemented' };
  if (status === 503) return { status: 503, type: 'service_unavailable' };
  if (status === 529) return { status: 529, type: 'overloaded_error' };
  return { status: 502, type: 'api_error' };
}

function sendAnthropicError(res, httpStatus, errorType, message) {
  return res.status(httpStatus).json(buildAnthropicError(errorType, message));
}

function extractTextFromBlocks(blocks) {
  const parts = [];
  for (const block of blocks) {
    if (block.type === 'text' && block.text) parts.push(block.text);
    else if (block.type === 'image') parts.push('[Image]');
  }
  return parts.join('\n');
}

function extractToolResultText(block) {
  if (typeof block.content === 'string') return block.content || '(empty)';
  if (Array.isArray(block.content)) {
    const parts = [];
    for (const c of block.content) {
      if (c.type === 'text' && c.text) parts.push(c.text);
      else if (c.type === 'image') parts.push('[Image]');
    }
    return parts.join('\n') || '(empty)';
  }
  return '(empty)';
}

const CLEAN_PATTERNS = [
  /<system-reminder>[\s\S]*?<\/system-reminder>/g,
  /<system-reminder>[\s\S]*?(?=<\/[a-z]|$)/g,
  /<local-command-caveat>[\s\S]*?<\/local-command-caveat>/g,
  /<local-command-caveat>[\s\S]*?(?=<\/[a-z]|$)/g,
  /<local-command-stdout>[\s\S]*?<\/local-command-stdout>/g,
  /<command-name>[\s\S]*?<\/command-name>/g,
  /<command-message>[\s\S]*?<\/command-message>/g,
  /<command-args>[\s\S]*?<\/command-args>/g,
  /<\/?session>/g,
  /\[SUGGESTION MODE:[\s\S]*?\]/g,
  /The following deferred tools are now available[\s\S]*?(?:\n\n\n|\n(?=[A-Z#]))/g,
  /## Available Tools[\s\S]*?(?=\n## [A-Z]|\n# [A-Z]|\n---|\n\*\*)/g,
];

function cleanContent(text) {
  if (!text) return '';
  for (const pattern of CLEAN_PATTERNS) {
    text = text.replace(pattern, '');
  }
  text = text.replace(/\n{3,}/g, '\n\n').trim();
  return text;
}

function toolsToSystemPrompt(tools) {
  if (!tools || !Array.isArray(tools) || tools.length === 0) return '';
  const lines = ['You have access to the following tools. To use a tool, output EXACTLY this format:', '',
    '<tool_call>', '{"name": "tool_name", "arguments": {"param": "value"}}', '</tool_call>', '',
    'Available tools:'];

  for (const tool of tools) {
    const name = tool.name || tool.function?.name || 'unknown';
    const desc = tool.description || tool.function?.description || '';
    lines.push(`\n### ${name}`);
    if (desc) lines.push(desc);
    const params = tool.input_schema || tool.parameters || tool.function?.parameters;
    if (params && params.properties) {
      lines.push('Parameters:');
      for (const [key, val] of Object.entries(params.properties)) {
        const required = params.required?.includes(key) ? ' (required)' : '';
        lines.push(`- ${key}: ${val.type || 'any'}${required} - ${val.description || ''}`);
      }
    }
  }

  return lines.join('\n');
}

/**
 * 从 OpenAI / Anthropic / Responses 请求中提取思考等级。
 * 支持 reasoning_effort、reasoning.effort、Anthropic thinking.budget_tokens。
 */
function extractReasoningEffort(body) {
  if (!body || typeof body !== 'object') return null;

  const direct = body.reasoning_effort ?? body.reasoningEffort;
  if (typeof direct === 'string' && direct.trim()) return direct.trim().toLowerCase();

  const reasoning = body.reasoning;
  if (typeof reasoning === 'string' && reasoning.trim()) return reasoning.trim().toLowerCase();
  if (reasoning && typeof reasoning === 'object' && typeof reasoning.effort === 'string') {
    return reasoning.effort.trim().toLowerCase();
  }

  const thinking = body.thinking;
  if (thinking && typeof thinking === 'object' && thinking.type === 'enabled') {
    const budget = Number(thinking.budget_tokens) || 0;
    if (budget > 0 && budget <= 2048) return 'low';
    if (budget <= 8192) return 'medium';
    if (budget <= 16384) return 'high';
    return 'max';
  }
  return null;
}

function convertAnthropicMessages(messages, systemPrompt, tools) {
  const systemParts = [];

  if (systemPrompt) {
    const sysContent = typeof systemPrompt === 'string' ? systemPrompt :
      Array.isArray(systemPrompt) ? extractTextFromBlocks(systemPrompt) : '';
    const cleaned = cleanContent(sysContent);
    if (cleaned) systemParts.push(cleaned);
  }

  const toolPrompt = toolsToSystemPrompt(tools);
  if (toolPrompt) systemParts.push(toolPrompt);

  for (const m of messages) {
    if (m.role === 'system') {
      const text = typeof m.content === 'string' ? m.content :
        Array.isArray(m.content) ? extractTextFromBlocks(m.content) : '';
      const cleaned = cleanContent(text);
      if (cleaned) systemParts.push(cleaned);
    }
  }

  const result = [];
  if (systemParts.length > 0) {
    result.push({ role: 'system', content: systemParts.join('\n\n') });
  }

  let i = 0;
  while (i < messages.length) {
    const m = messages[i];
    if (m.role === 'system') { i++; continue; }

    if (typeof m.content === 'string') {
      const cleaned = cleanContent(m.content);
      if (cleaned) result.push({ role: m.role, content: cleaned });
      i++; continue;
    }

    if (!Array.isArray(m.content)) { i++; continue; }

    if (m.role === 'assistant') {
      const textPart = extractTextFromBlocks(m.content);
      const toolUses = m.content.filter(b => b.type === 'tool_use');

      if (toolUses.length === 0) {
        if (textPart.trim()) result.push({ role: 'assistant', content: textPart });
        i++; continue;
      }

      let combinedText = textPart || '';

      if (i + 1 < messages.length && messages[i + 1].role === 'user') {
        const nextBlocks = Array.isArray(messages[i + 1].content) ? messages[i + 1].content : [];
        const toolResults = nextBlocks.filter(b => b.type === 'tool_result');
        const nextText = extractTextFromBlocks(nextBlocks);

        if (toolResults.length > 0) {
          const toolLines = toolUses.map(tu => {
            const inputStr = typeof tu.input === 'object' ? JSON.stringify(tu.input, null, 2) : String(tu.input);
            return `[Called tool: ${tu.name}]\n${inputStr}`;
          });
          const resultLines = toolResults.map(tr => {
            const prefix = tr.is_error ? '[Tool Error]' : '[Tool Result]';
            return `${prefix}\n${extractToolResultText(tr)}`;
          });

          const parts = [];
          if (combinedText.trim()) parts.push(combinedText);
          parts.push(toolLines.join('\n\n'));
          parts.push(resultLines.join('\n\n'));
          result.push({ role: 'assistant', content: parts.join('\n\n') });

          const cleanedNext = cleanContent(nextText);
          if (cleanedNext) result.push({ role: 'user', content: cleanedNext });

          i += 2; continue;
        }
      }

      const toolLines = toolUses.map(tu => {
        const inputStr = typeof tu.input === 'object' ? JSON.stringify(tu.input, null, 2) : String(tu.input);
        return `[Called tool: ${tu.name}]\n${inputStr}`;
      });
      if (combinedText.trim()) combinedText += '\n\n';
      combinedText += toolLines.join('\n\n');
      if (combinedText.trim()) result.push({ role: 'assistant', content: combinedText });
      i++;

    } else if (m.role === 'user') {
      const textPart = extractTextFromBlocks(m.content);
      const toolResults = m.content.filter(b => b.type === 'tool_result');
      const cleanedText = cleanContent(textPart);

      if (cleanedText) {
        result.push({ role: 'user', content: cleanedText });
      } else if (toolResults.length > 0) {
        const resultText = toolResults.map(tr => {
          const prefix = tr.is_error ? '[Tool Error]' : '[Tool Result]';
          return `${prefix}\n${extractToolResultText(tr)}`;
        }).join('\n\n');
        result.push({ role: 'user', content: resultText });
      }
      i++;
    } else {
      const textPart = extractTextFromBlocks(m.content);
      const cleaned = cleanContent(textPart);
      if (cleaned) result.push({ role: m.role, content: cleaned });
      i++;
    }
  }

  let firstSys = -1;
  for (let j = 0; j < result.length; j++) {
    if (result[j] && result[j].role === 'system') {
      if (firstSys === -1) { firstSys = j; }
      else { result[firstSys].content += '\n\n' + result[j].content; result[j] = null; }
    }
  }

  return result.filter(Boolean);
}

function convertOpenAIMessages(messages, tools) {
  const systemParts = [];

  const toolPrompt = toolsToSystemPrompt(tools);
  if (toolPrompt) systemParts.push(toolPrompt);

  for (const m of messages) {
    if (m.role === 'system') {
      const text = typeof m.content === 'string' ? m.content :
        Array.isArray(m.content) ? m.content.map(c => c.text || c.content || '').join('\n') : '';
      const cleaned = cleanContent(text);
      if (cleaned) systemParts.push(cleaned);
    }
  }

  const result = [];
  if (systemParts.length > 0) {
    result.push({ role: 'system', content: systemParts.join('\n\n') });
  }

  for (const m of messages) {
    if (m.role === 'system') continue;

    let raw = '';
    if (typeof m.content === 'string') raw = m.content;
    else if (Array.isArray(m.content)) raw = m.content.map(c => c.text || c.content || '').join('\n');

    // 工具结果与助手工具调用折成纯文本，让不支持原生 tools 的上游也能续答。
    if (m.role === 'tool') {
      const cleaned = cleanContent(raw);
      if (cleaned) result.push({ role: 'user', content: `[Tool Result]\n${cleaned}` });
      continue;
    }

    if (m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length > 0) {
      const calls = m.tool_calls.map(tc => {
        const fn = tc.function || tc;
        const name = fn.name || 'unknown';
        const args = typeof fn.arguments === 'string' ? fn.arguments : JSON.stringify(fn.arguments || {});
        return `[Called tool: ${name}]\n${args}`;
      });
      const combined = [cleanContent(raw), ...calls].filter(Boolean).join('\n\n');
      if (combined) result.push({ role: 'assistant', content: combined });
      continue;
    }

    const cleaned = cleanContent(raw);
    if (cleaned) result.push({ role: m.role, content: cleaned });
  }

  let firstSys = -1;
  for (let j = 0; j < result.length; j++) {
    if (result[j] && result[j].role === 'system') {
      if (firstSys === -1) { firstSys = j; }
      else { result[firstSys].content += '\n\n' + result[j].content; result[j] = null; }
    }
  }

  return result.filter(Boolean);
}

function estimateInputTokens(system, messages, tools) {
  let totalText = '';
  if (system) {
    if (typeof system === 'string') totalText += system;
    else if (Array.isArray(system)) {
      for (const b of system) totalText += b.text || '';
    }
  }
  if (Array.isArray(messages)) {
    for (const m of messages) {
      if (typeof m.content === 'string') totalText += m.content;
      else if (Array.isArray(m.content)) {
        for (const b of m.content) {
          totalText += b.text || '';
          if (b.input) totalText += JSON.stringify(b.input);
          if (b.content) {
            if (typeof b.content === 'string') totalText += b.content;
            else if (Array.isArray(b.content)) {
              for (const c of b.content) totalText += c.text || '';
            }
          }
        }
      }
    }
  }
  if (Array.isArray(tools)) {
    totalText += JSON.stringify(tools);
  }
  return estimateTokens(totalText);
}

function convertResponsesInput(input, instructions) {
  const messages = [];

  if (instructions) {
    const text = typeof instructions === 'string'
      ? instructions
      : (Array.isArray(instructions) ? extractTextFromBlocks(instructions) : JSON.stringify(instructions));
    const cleaned = cleanContent(text);
    if (cleaned) messages.push({ role: 'system', content: cleaned });
  }

  if (typeof input === 'string') {
    if (input.trim()) messages.push({ role: 'user', content: cleanContent(input) });
    return messages;
  }

  if (!Array.isArray(input)) return messages;

  for (const item of input) {
    if (typeof item === 'string') {
      if (item.trim()) messages.push({ role: 'user', content: cleanContent(item) });
      continue;
    }
    if (!item || typeof item !== 'object') continue;

    if (item.type === 'message' || item.role) {
      const role = item.role || 'user';
      let content = '';
      if (typeof item.content === 'string') content = item.content;
      else if (Array.isArray(item.content)) {
        content = item.content.map(c => (c && (c.text || c.content)) || '').join('\n');
      }
      const cleaned = cleanContent(content);
      if (cleaned) messages.push({ role, content: cleaned });
    }
    else if (item.type === 'function_call') {
      const name = item.name || 'unknown';
      const args = typeof item.arguments === 'object' ? JSON.stringify(item.arguments) : String(item.arguments || '');
      messages.push({ role: 'assistant', content: `[Called tool: ${name}]\n${args}` });
    }
    else if (item.type === 'function_call_output') {
      const output = typeof item.output === 'string' ? item.output : JSON.stringify(item.output || '');
      messages.push({ role: 'user', content: `[Tool Result]\n${cleanContent(output)}` });
    }
  }

  return messages;
}

function toResponsesFormat(chatResult, model) {
  const text = chatResult.choices?.[0]?.message?.content || '';
  const msgId = `msg_${uuidv4()}`;
  return {
    id: `resp_${uuidv4()}`,
    object: 'response',
    created_at: Math.floor(Date.now() / 1000),
    status: 'completed',
    model: chatResult.model || model,
    output: [{
      id: msgId,
      type: 'message',
      status: 'completed',
      role: 'assistant',
      content: [{ type: 'output_text', text }],
    }],
    usage: chatResult.usage || { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
  };
}

function safeJSON(str) {
  try { return JSON.parse(str); } catch { return null; }
}

async function writeResponsesStream(chatStream, model, res) {
  const respId = `resp_${uuidv4()}`;
  const itemId = `msg_${uuidv4()}`;
  const created = Math.floor(Date.now() / 1000);

  const send = (event, data) => {
    res.write(`event: ${event}\n`);
    res.write(`data: ${JSON.stringify(data)}\n\n`);
  };

  const baseResponse = (status) => ({
    id: respId, object: 'response', created_at: created, status,
    model, output: [],
  });

  send('response.created', { type: 'response.created', response: baseResponse('in_progress') });
  send('response.in_progress', { type: 'response.in_progress', response: baseResponse('in_progress') });
  send('response.output_item.added', {
    type: 'response.output_item.added',
    output_index: 0,
    item: { id: itemId, type: 'message', status: 'in_progress', role: 'assistant', content: [] },
  });
  send('response.content_part.added', {
    type: 'response.content_part.added',
    item_id: itemId, output_index: 0, content_index: 0,
    part: { type: 'output_text', text: '' },
  });

  let accumulated = '';

  for await (const chunkLine of chatStream) {
    const line = chunkLine.trim();
    const m = line.match(/^data: (.+)$/);
    if (!m) continue;
    const payload = safeJSON(m[1]);
    if (!payload) continue;

    // 上游错误必须显式下发 response.failed，否则客户端只会看到“已完成、无内容”。
    if (payload.error) {
      const err = payload.error;
      const message = typeof err === 'string' ? err : (err.message || JSON.stringify(err));
      send('response.failed', {
        type: 'response.failed',
        response: {
          ...baseResponse('failed'),
          error: { code: (err && err.type) || 'api_error', message },
        },
      });
      return;
    }

    if (!payload.choices || !payload.choices[0]) continue;

    const delta = payload.choices[0].delta || {};
    if (delta.content) {
      accumulated += delta.content;
      send('response.output_text.delta', {
        type: 'response.output_text.delta',
        item_id: itemId, output_index: 0, content_index: 0,
        delta: delta.content,
      });
    }
  }

  send('response.output_text.done', {
    type: 'response.output_text.done',
    item_id: itemId, output_index: 0, content_index: 0,
    text: accumulated,
  });
  send('response.content_part.done', {
    type: 'response.content_part.done',
    item_id: itemId, output_index: 0, content_index: 0,
    part: { type: 'output_text', text: accumulated },
  });
  send('response.output_item.done', {
    type: 'response.output_item.done',
    output_index: 0,
    item: {
      id: itemId, type: 'message', status: 'completed', role: 'assistant',
      content: [{ type: 'output_text', text: accumulated }],
    },
  });

  const finalResponse = {
    ...baseResponse('completed'),
    output: [{
      id: itemId, type: 'message', status: 'completed', role: 'assistant',
      content: [{ type: 'output_text', text: accumulated }],
    }],
    usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
  };
  send('response.completed', { type: 'response.completed', response: finalResponse });
  send('response.done', { type: 'response.done', response: finalResponse });
}

/**
 * Start the Trae -> OpenAI/Anthropic proxy server.
 *
 * @param {object} [options] - Overrides for env-based config
 * @param {number} [options.port] - Listen port (default: env PORT or 9220)
 * @param {string} [options.apiKey] - API key required by clients (default: env API_KEY)
 * @param {string} [options.edition] - Trae edition: cn/solo/sg/solo-sg (default: env TRAE_EDITION or cn)
 * @param {string} [options.manualToken] - Manual token fallback (default: env TRAE_MANUAL_TOKEN)
 * @param {string} [options.baseUrl] - Upstream API base URL (default: auto by edition)
 * @param {boolean} [options.quiet] - Suppress banner logs
 * @returns {{app: object, server: object, port: number, edition: string, baseUrl: string, authOk: boolean}}
 */
function startServer(options = {}) {
  const app = express();
  app.use(express.json({ limit: '10mb' }));

  const PORT = parseInt(options.port || process.env.PORT || '9220', 10);
  const HOST = process.env.HOST || '127.0.0.1';
  const rawApiKey = options.apiKey !== undefined ? options.apiKey : (process.env.API_KEY ?? '');
  const API_KEY = rawApiKey === '' ? 'trae-local-api' : rawApiKey;
  const AUTH_ENABLED = String(API_KEY).toLowerCase() !== 'none';

  // ---- Adapter wiring ------------------------------------------------------
  // Trae is always registered. Other providers can be enabled once their
  // credentials are extractable; they stay listed as "pending" so /v1/credits
  // shows why they are not usable yet.
  const registry = new AdapterRegistry();
  const traeAdapter = createTraeAdapter({
    edition: options.edition,
    baseUrl: options.baseUrl,
    manualToken: options.manualToken,
  });
  registry.register(traeAdapter);

  // WPS 灵犀: real credits, no chat (see adapters/lingxi.js).
  if (String(process.env.ENABLE_LINGXI || 'true').toLowerCase() !== 'false') {
    registry.register(createLingxiAdapter());
  }

  // TeleAgent: 通过私有内核实例对话（见 adapters/teleagent.js）。
  if (String(process.env.ENABLE_TELEAGENT || 'true').toLowerCase() !== 'false') {
    registry.register(createTeleAgentAdapter());
  }

  // WorkBuddy: 通过桌面端 WBIPC 命名管道转发对话（见 adapters/workbuddy.js）。
  if (String(process.env.ENABLE_WORKBUDDY || 'true').toLowerCase() !== 'false') {
    registry.register(createWorkBuddyAdapter());
  }

  const pendingProviders = (process.env.PENDING_PROVIDERS || '')
    .split(',')
    .map(s => s.trim().toLowerCase())
    .filter(Boolean);

  const PENDING_LABELS = {
    lingxi: 'WPS 灵犀',
    workbuddy: 'WorkBuddy',
    teleagent: 'TeleAgent',
  };
  const PENDING_REASONS = {
    lingxi: 'credentials are stored encrypted (auth-snapshot.json); adapter not implemented',
    workbuddy: 'no local login data found; sign in to WorkBuddy first',
    teleagent: 'no local login data found; sign in to TeleAgent first',
  };

  for (const id of pendingProviders) {
    if (id === 'trae' || registry.all().some(a => a.id === id)) continue;
    registry.register(
      createPendingAdapter(id, PENDING_LABELS[id] || id, PENDING_REASONS[id] || 'adapter not implemented')
    );
  }

  let BASE_URL = traeAdapter.baseUrl;
  let effectiveEdition = traeAdapter.edition;

  function requireAuth(req, res, next) {
    if (!AUTH_ENABLED) return next();
    const authHeader = req.headers.authorization || '';
    const bearerToken = authHeader.replace(/^Bearer\s+/i, '').trim();
    const xApiKey = req.headers['x-api-key'] || '';
    const token = bearerToken || xApiKey;
    if (token !== API_KEY) {
      return sendAnthropicError(res, 401, 'authentication_error', 'Invalid API key');
    }
    next();
  }

  app.use((req, res, next) => {
    console.log(`[server] ${req.method} ${req.path}`);
    const origin = req.headers.origin || '';
    if (/^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(origin)) {
      res.header('Access-Control-Allow-Origin', origin);
      res.header('Vary', 'Origin');
      res.header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.header('Access-Control-Allow-Headers', '*');
    }
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    next();
  });

  app.get('/v1/status', requireAuth, (req, res) => {
    res.json({
      status: 'ok',
      edition: effectiveEdition,
      base_url: BASE_URL,
      has_token: !!auth.getToken(),
      host: HOST,
      port: PORT,
      adapters: registry.all().map(a => ({
        id: a.id,
        label: a.label,
        ready: (() => { try { return a.ready(); } catch { return false; } })(),
        pending: !!a.pending,
      })),
    });
  });

  app.get('/v1/models', requireAuth, async (req, res) => {
    try {
      const models = await registry.listModels();
      res.json({ object: 'list', data: models });
    } catch (err) {
      return sendAnthropicError(res, 500, 'api_error', err.message);
    }
  });

  app.get('/v1/credits', requireAuth, async (req, res) => {
    try {
      const credits = await registry.listCredits();
      res.json(credits);
    } catch (err) {
      return sendAnthropicError(res, 500, 'api_error', err.message);
    }
  });

  app.post('/v1/chat/completions', requireAuth, async (req, res) => {
    const { messages, model = 'auto', stream = false, tools, max_tokens } = req.body;

    if (!messages || !Array.isArray(messages)) {
      return sendAnthropicError(res, 400, 'invalid_request_error', 'messages is required');
    }

    console.log(`[server] OpenAI request: model=${model}, stream=${stream}, messages=${messages.length}`);

    const converted = convertOpenAIMessages(messages, tools);
    console.log(`[server] Converted: ${messages.length} -> ${converted.length} messages`);

    let route;
    try {
      route = registry.resolve(model);
    } catch (err) {
      return sendAnthropicError(res, err.status || 400, 'invalid_request_error', err.message);
    }
    console.log(`[server] Routed to adapter=${route.adapter.id}, model=${route.model}`);

    try {
      const { response: fetchResp, model: usedModel } = await route.adapter.sendChat(
        converted, route.model, stream,
        { maxTokens: max_tokens, reasoningEffort: extractReasoningEffort(req.body) }
      );

      if (stream) {
        res.setHeader('Content-Type', 'text/event-stream');
        res.setHeader('Cache-Control', 'no-cache');
        res.setHeader('Connection', 'keep-alive');
        const parseToolCalls = Array.isArray(tools) && tools.length > 0;
        const sseStream = await handleOpenAIResponse(fetchResp, usedModel, true, { parseToolCalls });
        for await (const chunk of sseStream) { res.write(chunk); }
        res.end();
      } else {
        const parseToolCalls = Array.isArray(tools) && tools.length > 0;
        const result = await handleOpenAIResponse(fetchResp, usedModel, false, { parseToolCalls });
        res.json(result);
      }
    } catch (err) {
      console.error(`[server] Chat error: ${err.message}`);
      const mapped = mapUpstreamStatus(err.status || 502);
      return sendAnthropicError(res, mapped.status, mapped.type, `${route.adapter.label} error: ${err.message}`);
    }
  });

  app.post('/v1/messages/count_tokens', requireAuth, (req, res) => {
    const { messages, system, tools } = req.body;
    if (!messages || !Array.isArray(messages)) {
      return sendAnthropicError(res, 400, 'invalid_request_error', 'messages is required');
    }
    const inputTokens = estimateInputTokens(system, messages, tools);
    res.json({ input_tokens: inputTokens });
  });

  app.post('/v1/messages', requireAuth, async (req, res) => {
    const { messages, model = 'auto', stream = false, max_tokens = 4096, system, tools } = req.body;

    if (!messages || !Array.isArray(messages)) {
      return sendAnthropicError(res, 400, 'invalid_request_error', 'messages is required');
    }

    const bodySize = JSON.stringify(req.body).length;
    console.log(`[server] Anthropic request: model=${model}, stream=${stream}, msgs=${messages.length}, tools=${tools?.length || 0}, body=${bodySize} bytes`);

    for (let i = 0; i < messages.length; i++) {
      const m = messages[i];
      const types = Array.isArray(m.content) ? m.content.map(b => b.type).join('+') : typeof m.content;
      console.log(`[server]   in[${i}] role=${m.role}, types=${types}`);
    }

    const converted = convertAnthropicMessages(messages, system, tools);

    const totalSize = JSON.stringify(converted).length;
    console.log(`[server] Converted: ${messages.length} -> ${converted.length} messages, ${totalSize} bytes`);
    for (let i = 0; i < converted.length; i++) {
      const m = converted[i];
      const len = typeof m.content === 'string' ? m.content.length : 0;
      const preview = typeof m.content === 'string' ? m.content.substring(0, 80).replace(/\n/g, '\\n') : '';
      console.log(`[server]   out[${i}] role=${m.role}, len=${len}, preview=${preview}`);
    }

    const inputTokens = estimateInputTokens(system, messages, tools);

    let route;
    try {
      route = registry.resolve(model);
    } catch (err) {
      return sendAnthropicError(res, err.status || 400, 'invalid_request_error', err.message);
    }
    console.log(`[server] Routed to adapter=${route.adapter.id}, model=${route.model}`);

    try {
      const { response: fetchResp, model: usedModel } = await route.adapter.sendChat(
        converted, route.model, stream,
        { maxTokens: max_tokens, reasoningEffort: extractReasoningEffort(req.body) }
      );

      if (stream) {
        res.setHeader('Content-Type', 'text/event-stream');
        res.setHeader('Cache-Control', 'no-cache');
        res.setHeader('Connection', 'keep-alive');
        const sseStream = await handleAnthropicResponse(fetchResp, usedModel, true, inputTokens);
        for await (const chunk of sseStream) { res.write(chunk); }
        res.end();
      } else {
        const result = await handleAnthropicResponse(fetchResp, usedModel, false, inputTokens);
        res.json(result);
      }
    } catch (err) {
      console.error(`[server] Anthropic error: ${err.message}`);
      const mapped = mapUpstreamStatus(err.status || 502);
      return sendAnthropicError(res, mapped.status, mapped.type, `${route.adapter.label} error: ${err.message}`);
    }
  });

  app.post('/v1/responses', requireAuth, async (req, res) => {
    const { input, model = 'auto', stream = false, instructions, tools, max_output_tokens } = req.body;

    if (input === undefined || input === null) {
      return res.status(400).json({ error: { message: 'input is required', type: 'invalid_request_error' } });
    }

    console.log(`[server] Responses request: model=${model}, stream=${stream}, input=${typeof input === 'string' ? 'str' : `array(${input.length})`}`);

    const converted = convertResponsesInput(input, instructions);
    const toolPrompt = toolsToSystemPrompt(tools);
    if (toolPrompt) {
      const sysIdx = converted.findIndex(m => m.role === 'system');
      if (sysIdx >= 0) converted[sysIdx].content += '\n\n' + toolPrompt;
      else converted.unshift({ role: 'system', content: toolPrompt });
    }
    console.log(`[server] Converted: -> ${converted.length} messages`);

    let route;
    try {
      route = registry.resolve(model);
    } catch (err) {
      return res.status(err.status || 400).json({ error: { message: err.message, type: 'invalid_request_error' } });
    }
    console.log(`[server] Routed to adapter=${route.adapter.id}, model=${route.model}`);

    try {
      const { response: fetchResp, model: usedModel } = await route.adapter.sendChat(
        converted, route.model, stream,
        { maxTokens: max_output_tokens, reasoningEffort: extractReasoningEffort(req.body) }
      );

      if (stream) {
        res.setHeader('Content-Type', 'text/event-stream');
        res.setHeader('Cache-Control', 'no-cache');
        res.setHeader('Connection', 'keep-alive');
        const chatStream = await handleOpenAIResponse(fetchResp, usedModel, true);
        await writeResponsesStream(chatStream, usedModel, res);
        res.end();
      } else {
        const chatResult = await handleOpenAIResponse(fetchResp, usedModel, false);
        res.json(toResponsesFormat(chatResult, usedModel));
      }
    } catch (err) {
      console.error(`[server] Responses error: ${err.message}`);
      const mapped = mapUpstreamStatus(err.status || 502);
      return res.status(mapped.status).json({ error: { message: `${route.adapter.label} error: ${err.message}`, type: mapped.type } });
    }
  });

  app.use((req, res) => {
    console.log(`[server] Unknown route: ${req.method} ${req.path}`);
    res.status(404).json({ error: { message: `Not found: ${req.method} ${req.path}`, type: 'not_found' } });
  });

  // Initialize adapters (tolerate per-adapter failure — caller decides on exit)
  const authOk = traeAdapter.init();
  effectiveEdition = traeAdapter.edition;
  BASE_URL = traeAdapter.baseUrl;
  if (!authOk) {
    console.error('[server] Trae adapter has no usable credentials');
    console.error('[server] Ensure a Trae IDE is installed and logged in, or run: npm run setup');
  }

  for (const adapter of registry.all()) {
    if (adapter.id === 'trae' || adapter.pending) continue;
    try {
      adapter.init();
    } catch (err) {
      console.warn(`[server] ${adapter.id} adapter init failed: ${err.message}`);
    }
  }

  const server = app.listen(PORT, HOST, () => {
    if (!options.quiet) {
      console.log('');
      console.log(`=== dsh-trae-api gateway v${pkg.version} ===`);
      console.log('');
    }
    console.log(`[server] Running on http://${HOST}:${PORT}`);
    console.log(`[server] Trae edition: ${effectiveEdition.toUpperCase()}`);
    console.log(`[server] Trae upstream: ${BASE_URL}`);
    console.log(`[server] API Key: ${AUTH_ENABLED ? '***' : '(auth disabled)'}`);
    console.log(`[server] Auth: ${authOk ? 'OK' : 'FAILED'}`);
    console.log(`[server] Adapters: ${registry.all().map(a => {
      let r = false;
      try { r = a.ready(); } catch {}
      return `${a.id}${a.pending ? '(pending)' : r ? '' : '(unavailable)'}`;
    }).join(', ')}`);
    if (!options.quiet) {
      console.log('');
      console.log('Endpoints:');
      console.log(`  GET  http://localhost:${PORT}/v1/status`);
      console.log(`  GET  http://localhost:${PORT}/v1/models     (provider/model)`);
      console.log(`  GET  http://localhost:${PORT}/v1/credits`);
      console.log(`  POST http://localhost:${PORT}/v1/chat/completions  (OpenAI)`);
      console.log(`  POST http://localhost:${PORT}/v1/messages          (Anthropic)`);
      console.log('');
    }
  });

  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      console.error(`[server] Port ${PORT} is already in use — stop the other process or set PORT.`);
    } else {
      console.error(`[server] Server error: ${err.message}`);
    }
  });

  return {
    app,
    server,
    port: PORT,
    host: HOST,
    edition: effectiveEdition,
    baseUrl: BASE_URL,
    authOk,
    registry,
  };
}

module.exports = { startServer, DEFAULT_BASE_URLS };