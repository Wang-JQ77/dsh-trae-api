/**
 * openai-format.js - Convert Trae SSE events to OpenAI-compatible format
 */

const { v4: uuidv4 } = require('uuid');

async function handleOpenAIResponse(fetchResponse, model, stream, options = {}) {
  if (!stream) {
    return await collectNonStreaming(fetchResponse, model, options);
  }
  return streamGenerator(fetchResponse, model, options);
}

async function collectNonStreaming(fetchResponse, model, options = {}) {
  const text = await fetchResponse.text();
  const events = parseSSE(text);

  let fullContent = '';
  let finishReason = 'stop';
  let reasoningContent = '';
  let sawDone = false;
  let usage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };

  for (const { event, data } of events) {
    // Surface upstream failures instead of returning an empty completion.
    if (event === 'error') {
      const parsed = safeJSON(data);
      const msg = upstreamErrorText(parsed, data);
      const err = new Error(`upstream error: ${msg}`);
      err.status = 502;
      throw err;
    }
    if (event === 'token_usage') {
      const parsed = safeJSON(data);
      if (parsed) {
        usage = {
          prompt_tokens: parsed.prompt_tokens || 0,
          completion_tokens: parsed.completion_tokens || 0,
          total_tokens: parsed.total_tokens || 0,
        };
      }
      continue;
    }
    if (event === 'output') {
      const parsed = safeJSON(data);
      if (parsed) {
        if (parsed.reasoning_content) {
          reasoningContent += parsed.reasoning_content;
        }
        if (parsed.response) {
          fullContent += parsed.response;
        }
        if (parsed.finish_reason) {
          finishReason = parsed.finish_reason;
        }
      }
    } else if (event === 'done') {
      sawDone = true;
      const parsed = safeJSON(data);
      if (parsed && parsed.finish_reason) {
        finishReason = parsed.finish_reason;
      }
    }
  }

  if (!fullContent && !reasoningContent && !sawDone) {
    const err = new Error('upstream returned no content');
    err.status = 502;
    throw err;
  }

  // 模型以 <tool_call> 文本形式发起工具调用：转成 OpenAI tool_calls。
  let answerText = fullContent;
  let toolCalls = [];
  if (options.parseToolCalls) {
    const state = { buf: '', calls: [] };
    answerText = feedToolBuffer(state, fullContent, true);
    toolCalls = state.calls;
    if (toolCalls.length) finishReason = 'tool_calls';
  }

  let content = '';
  if (reasoningContent) {
    content += `<think>\n${reasoningContent}\n</think>\n\n`;
  }
  content += answerText;

  const message = { role: 'assistant', content: content || (toolCalls.length ? null : '') };
  if (toolCalls.length) {
    message.tool_calls = toolCalls.map(call => ({
      id: call.id,
      type: 'function',
      function: { name: call.name, arguments: call.arguments },
    }));
  }

  return {
    id: `chatcmpl-${uuidv4()}`,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model: model,
    choices: [{
      index: 0,
      message,
      finish_reason: finishReason,
    }],
    usage,
  };
}

async function* streamGenerator(fetchResponse, model, options = {}) {
  if (options.parseToolCalls) {
    yield* streamGeneratorWithTools(fetchResponse, model);
    return;
  }

  const reader = fetchResponse.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: false, ignoreBOM: true });
  let buffer = '';
  let thinkStarted = false;
  let thinkEnded = false;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;

    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop() || '';

    let currentEvent = null;

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;

      if (trimmed.startsWith('event:')) {
        currentEvent = trimmed.substring(6).trim();
        continue;
      }

      if (trimmed.startsWith('data:') && currentEvent) {
        const data = trimmed.substring(5).trim();

        // Surface upstream failures mid-stream rather than ending silently.
        if (currentEvent === 'error') {
          const parsed = safeJSON(data);
          const msg = upstreamErrorText(parsed, data);
          yield `data: ${JSON.stringify({ error: { message: `upstream error: ${msg}`, type: 'api_error' } })}\n\n`;
          yield 'data: [DONE]\n\n';
          return;
        }

        const chunks = processSSEEvent(currentEvent, data, model, {
          thinkStarted, thinkEnded,
        });

        for (const chunk of chunks) {
          if (chunk._thinkState) {
            thinkStarted = chunk._thinkState.started;
            thinkEnded = chunk._thinkState.ended;
            delete chunk._thinkState;
          }
          yield `data: ${JSON.stringify(chunk)}\n\n`;
        }

        if (currentEvent === 'done') {
          yield 'data: [DONE]\n\n';
          return;
        }

        currentEvent = null;
      }
    }
  }

  yield 'data: [DONE]\n\n';
}

const TOOL_OPEN = '<tool_call>';
const TOOL_CLOSE = '</tool_call>';

function partialTagPrefixLength(buf, tag) {
  const max = Math.min(buf.length, tag.length - 1);
  for (let n = max; n > 0; n--) {
    if (buf.endsWith(tag.slice(0, n))) return n;
  }
  return 0;
}

function makeToolCall(name, args) {
  if (typeof args !== 'string') {
    try { args = JSON.stringify(args); } catch { args = '{}'; }
  }
  return {
    id: `call_${uuidv4().replace(/-/g, '').slice(0, 24)}`,
    name: String(name),
    arguments: args,
  };
}

function parseToolCallJson(jsonText) {
  let parsed;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    // 兼容 `read_file {"path": "..."}` 这类“工具名 + JSON”的写法。
    const m = jsonText.match(/^([A-Za-z0-9_.-]+)\s+([\s\S]+)$/);
    if (!m) return null;
    let obj;
    try { obj = JSON.parse(m[2]); } catch { return null; }
    const args = obj.arguments ?? obj.parameters ?? obj.args ?? obj;
    return makeToolCall(m[1], args);
  }

  const name = parsed.name || parsed.tool || (parsed.function && parsed.function.name);
  if (!name) return null;
  const args = parsed.arguments ?? parsed.parameters ?? parsed.args
    ?? (parsed.function && parsed.function.arguments) ?? {};
  return makeToolCall(name, args);
}

/**
 * 把正文中的 <tool_call>{...}</tool_call> 块剥离出来。
 * 返回可继续下发的文本；完整调用放入 state.calls。
 * flush=false 时会保留可能是标签前缀的尾部，避免把半个标签当正文发出。
 */
function feedToolBuffer(state, text, flush) {
  state.buf += text;
  let out = '';
  while (true) {
    const open = state.buf.indexOf(TOOL_OPEN);
    if (open < 0) {
      const keep = flush ? 0 : partialTagPrefixLength(state.buf, TOOL_OPEN);
      out += state.buf.slice(0, state.buf.length - keep);
      state.buf = state.buf.slice(state.buf.length - keep);
      break;
    }
    out += state.buf.slice(0, open);
    const close = state.buf.indexOf(TOOL_CLOSE, open + TOOL_OPEN.length);
    if (close < 0) {
      if (flush) {
        out += state.buf.slice(open);
        state.buf = '';
      } else {
        state.buf = state.buf.slice(open);
      }
      break;
    }
    const jsonText = state.buf.slice(open + TOOL_OPEN.length, close).trim();
    const call = parseToolCallJson(jsonText);
    if (call) state.calls.push(call);
    else out += TOOL_OPEN + jsonText + TOOL_CLOSE;
    state.buf = state.buf.slice(close + TOOL_CLOSE.length);
  }
  return out;
}

function makeContentChunk(model, text) {
  return {
    id: `chatcmpl-${uuidv4()}`,
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, delta: { content: text }, finish_reason: null }],
  };
}

function makeToolCallChunk(model, call, index) {
  return {
    id: `chatcmpl-${uuidv4()}`,
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{
      index: 0,
      delta: {
        tool_calls: [{
          index,
          id: call.id,
          type: 'function',
          function: { name: call.name, arguments: call.arguments },
        }],
      },
      finish_reason: null,
    }],
  };
}

function makeFinishChunk(model, reason) {
  return {
    id: `chatcmpl-${uuidv4()}`,
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, delta: {}, finish_reason: reason }],
  };
}

/**
 * 带工具解析的流式输出：正文正常增量下发，工具调用在流结束时
 * 以 OpenAI tool_calls chunk 下发，并把 finish_reason 设为 tool_calls。
 */
async function* streamGeneratorWithTools(fetchResponse, model) {
  const reader = fetchResponse.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: false, ignoreBOM: true });
  let buffer = '';
  let thinkStarted = false;
  let thinkEnded = false;
  const toolState = { buf: '', calls: [] };
  let pendingFinish = null;

  outer:
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;

    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop() || '';

    let currentEvent = null;

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;

      if (trimmed.startsWith('event:')) {
        currentEvent = trimmed.substring(6).trim();
        continue;
      }

      if (!trimmed.startsWith('data:') || !currentEvent) continue;
      const data = trimmed.substring(5).trim();

      if (currentEvent === 'error') {
        const parsed = safeJSON(data);
        const msg = upstreamErrorText(parsed, data);
        yield `data: ${JSON.stringify({ error: { message: `upstream error: ${msg}`, type: 'api_error' } })}\n\n`;
        yield 'data: [DONE]\n\n';
        return;
      }

      const chunks = processSSEEvent(currentEvent, data, model, { thinkStarted, thinkEnded });

      for (const chunk of chunks) {
        if (chunk._thinkState) {
          thinkStarted = chunk._thinkState.started;
          thinkEnded = chunk._thinkState.ended;
          delete chunk._thinkState;
        }
        const choice = chunk.choices && chunk.choices[0];
        if (choice && choice.finish_reason) {
          pendingFinish = choice.finish_reason;
          continue;
        }
        const delta = choice && choice.delta;
        if (delta && typeof delta.content === 'string' && delta.content) {
          const text = feedToolBuffer(toolState, delta.content, false);
          if (text) yield `data: ${JSON.stringify(makeContentChunk(model, text))}\n\n`;
          continue;
        }
        yield `data: ${JSON.stringify(chunk)}\n\n`;
      }

      if (currentEvent === 'done') break outer;
      currentEvent = null;
    }
  }

  const tail = feedToolBuffer(toolState, '', true);
  if (tail) yield `data: ${JSON.stringify(makeContentChunk(model, tail))}\n\n`;

  if (toolState.calls.length > 0) {
    for (let i = 0; i < toolState.calls.length; i++) {
      yield `data: ${JSON.stringify(makeToolCallChunk(model, toolState.calls[i], i))}\n\n`;
    }
    yield `data: ${JSON.stringify(makeFinishChunk(model, 'tool_calls'))}\n\n`;
  } else {
    yield `data: ${JSON.stringify(makeFinishChunk(model, pendingFinish || 'stop'))}\n\n`;
  }

  yield 'data: [DONE]\n\n';
}

function processSSEEvent(event, data, model, state) {
  const chunks = [];
  const parsed = safeJSON(data);

  if (event === 'request_wait_in_queue') {
    if (parsed) {
      const pos = parsed.position || 0;
      chunks.push({
        id: `chatcmpl-${uuidv4()}`,
        object: 'chat.completion.chunk',
        created: Math.floor(Date.now() / 1000),
        model,
        choices: [{
          index: 0,
          delta: { content: `[Queued: position ${pos}]\n` },
          finish_reason: null,
        }],
      });
    }
  } else if (event === 'output' && parsed) {
    const response = parsed.response || '';
    const reasoning = parsed.reasoning_content || '';

    if (!response && !reasoning) return chunks;

    let deltaContent = '';

    if (reasoning) {
      if (!state.thinkStarted) {
        deltaContent = '<think>\n' + reasoning;
        state.thinkStarted = true;
        state.thinkEnded = false;
      } else {
        deltaContent = reasoning;
      }
    }

    if (response) {
      if (state.thinkStarted && !state.thinkEnded) {
        deltaContent = '</think>\n\n' + response;
        state.thinkStarted = false;
        state.thinkEnded = true;
      } else {
        deltaContent = response;
      }
    }

    chunks.push({
      id: `chatcmpl-${uuidv4()}`,
      object: 'chat.completion.chunk',
      created: Math.floor(Date.now() / 1000),
      model,
      choices: [{
        index: 0,
        delta: { content: deltaContent },
        finish_reason: null,
      }],
      _thinkState: { started: state.thinkStarted, ended: state.thinkEnded },
    });
  } else if (event === 'done' && parsed) {
    chunks.push({
      id: `chatcmpl-${uuidv4()}`,
      object: 'chat.completion.chunk',
      created: Math.floor(Date.now() / 1000),
      model,
      choices: [{
        index: 0,
        delta: {},
        finish_reason: parsed.finish_reason || 'stop',
      }],
    });
  }

  return chunks;
}

function parseSSE(text) {
  const events = [];
  const lines = text.split('\n');
  let currentEvent = null;

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith('event:')) {
      currentEvent = trimmed.substring(6).trim();
    } else if (trimmed.startsWith('data:') && currentEvent) {
      events.push({
        event: currentEvent,
        data: trimmed.substring(5).trim(),
      });
      currentEvent = null;
    }
  }

  return events;
}

function safeJSON(str) {
  try { return JSON.parse(str); } catch { return null; }
}

/** Trae 的错误事件常用空 message + extra 说明原因（如 {"plan":5}），这里给出可读文本。 */
function upstreamErrorText(parsed, data) {
  if (!parsed) return data;
  const msg = parsed.message || parsed.error || parsed.msg;
  if (msg && String(msg).trim()) return typeof msg === 'string' ? msg : JSON.stringify(msg);
  if (parsed.extra) {
    const extra = typeof parsed.extra === 'string' ? parsed.extra : JSON.stringify(parsed.extra);
    return `${parsed.code ? `code ${parsed.code}: ` : ''}${extra}`;
  }
  return data;
}

module.exports = { handleOpenAIResponse };