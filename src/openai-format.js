/**
 * openai-format.js - Convert Trae SSE events to OpenAI-compatible format
 */

const { v4: uuidv4 } = require('uuid');

async function handleOpenAIResponse(fetchResponse, model, stream) {
  if (!stream) {
    return await collectNonStreaming(fetchResponse, model);
  }
  return streamGenerator(fetchResponse, model);
}

async function collectNonStreaming(fetchResponse, model) {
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

  let content = '';
  if (reasoningContent) {
    content += `<think>\n${reasoningContent}\n</think>\n\n`;
  }
  content += fullContent;

  return {
    id: `chatcmpl-${uuidv4()}`,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model: model,
    choices: [{
      index: 0,
      message: { role: 'assistant', content },
      finish_reason: finishReason,
    }],
    usage,
  };
}

async function* streamGenerator(fetchResponse, model) {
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