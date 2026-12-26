/**
 * 多供應商統一 LLM 串流與 Tool-Calling 客戶端
 * 支援三種原生協議：
 *   1. 'openai'    — OpenAI 官方、OpenRouter、DeepSeek、OneAPI/NewAPI、Ollama 等所有相容 /chat/completions 端點
 *   2. 'anthropic' — Anthropic Claude 原生 /v1/messages 端點（含相容代理）
 *   3. 'gemini'    — Google Gemini 原生 /v1beta/models/{model}:streamGenerateContent 端點
 */
import { streamCliTurn, testCliConnection } from './cli-bridge.js';
import { msgImages, applyImageBudget } from './msg-images.js';

/**
 * 智慧解析實際請求 URL（自動處理使用者是否填寫 /v1 或完整路徑）
 */
export function resolveApiEndpointUrl(protocol, rawBaseUrl, model = '', stream = true) {
  const base = (rawBaseUrl || '').trim().replace(/\/+$/, '');
  if (!base) return '';

  if (protocol === 'anthropic') {
    if (/\/messages$/i.test(base)) return base;
    if (/\/v\d+$/i.test(base)) return `${base}/messages`;
    return `${base}/v1/messages`;
  }

  if (protocol === 'gemini') {
    const action = stream ? 'streamGenerateContent?alt=sse' : 'generateContent';
    const cleanModel = (model || 'gemini-4-carbon').replace(/^models\//, '');
    if (/\/models\/[^/]+:(streamGenerateContent|generateContent)/i.test(base)) return base;
    if (/\/v1(beta)?$/i.test(base)) return `${base}/models/${encodeURIComponent(cleanModel)}:${action}`;
    return `${base}/v1beta/models/${encodeURIComponent(cleanModel)}:${action}`;
  }

  // 預設 'openai' 相容格式
  if (/\/chat\/completions$/i.test(base)) return base;
  // 已結尾於 /v1, /v1beta/openai, /api/v3 (火山方舟), /compatible-mode/v1 (通義千問), /v4 (智譜)
  if (/\/(v\d+[a-z0-9]*|openai)$/i.test(base)) return `${base}/chat/completions`;
  return `${base}/v1/chat/completions`;
}

/**
 * 解析標準 SSE 串流 (Server-Sent Events)
 */
async function* parseSseStream(readableStream, signal) {
  const reader = readableStream.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let eventName = '';
  let dataLines = [];

  try {
    while (true) {
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      const { done, value } = await reader.read();
      buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
      if (done && buffer && !buffer.endsWith('\n')) buffer += '\n';

      let nlIdx;
      while ((nlIdx = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, nlIdx).replace(/\r$/, '');
        buffer = buffer.slice(nlIdx + 1);

        if (line === '') {
          if (dataLines.length > 0) {
            yield { event: eventName, data: dataLines.join('\n') };
            dataLines = [];
          }
          eventName = '';
        } else if (line.startsWith('event:')) {
          eventName = line.slice(6).trim();
        } else if (line.startsWith('data:')) {
          dataLines.push(line.slice(5).replace(/^ /, ''));
        }
      }

      if (done) {
        if (dataLines.length > 0) {
          yield { event: eventName, data: dataLines.join('\n') };
        }
        return;
      }
    }
  } finally {
    try { await reader.cancel(); } catch (_) {}
    try { reader.releaseLock(); } catch (_) {}
  }
}

function parseDataUrl(dataUrl) {
  const m = /^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/s.exec(dataUrl || '');
  if (!m) return null;
  return { mediaType: m[1], base64: m[2] };
}

function safeJsonParse(str, fallback = {}) {
  if (!str || typeof str !== 'string') return fallback;
  try {
    return JSON.parse(str);
  } catch (_) {
    return fallback;
  }
}

/**
 * 去掉 OpenRouter 等聚合服務的 "provider/" 前綴，回傳純模型名稱
 */
function bareModelName(model) {
  return String(model || '').replace(/^.*\//, '');
}

/**
 * Claude Opus 4.7 以後（含 4.8、5.x、Sonnet/Haiku 5.x、Fable）不接受 temperature 等取樣參數，
 * 送出會回 400。這些模型一律不帶 temperature。
 */
function isClaudeNoSamplingModel(model) {
  return /claude-(opus|sonnet|haiku|fable|mythos)-(4[-.][7-9]|[5-9])/i.test(bareModelName(model));
}

/** 新一代 Claude 代理請求的 max_tokens 下限（思考 + 工具呼叫 + 文字共用；已啟用串流，不會觸發 HTTP 逾時） */
const CLAUDE_AGENT_MIN_MAX_TOKENS = 32000;
/** 思考強度 xhigh / max 時的輸出額度下限（思考量大，額度太小會在思考中途被截斷） */
const DEEP_EFFORT_MIN_MAX_TOKENS = 64000;

// ── 模型強度（思考深度）：使用者在設定頁選 low / medium / high / xhigh / max，預設 high ──
const EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'];

function normalizeEffortLevel(level) {
  return EFFORT_LEVELS.includes(level) ? level : 'high';
}

/** 把強度夾到該模型支援的等級內（取不超過所選等級的最高支援值） */
function clampEffort(level, allowed) {
  const want = EFFORT_LEVELS.indexOf(normalizeEffortLevel(level));
  let best = allowed[0];
  for (const a of allowed) {
    if (EFFORT_LEVELS.indexOf(a) <= want) best = a;
  }
  return best;
}

function isDeepEffort(level) {
  return level === 'xhigh' || level === 'max';
}

/** 依強度與是否送出思考參數，算出建議的輸出額度（連線測試等 < 1024 的小請求維持原值） */
function effortMaxTokens(maxTokens, level) {
  if (!(maxTokens >= 1024)) return maxTokens;
  return Math.max(maxTokens, isDeepEffort(level) ? DEEP_EFFORT_MIN_MAX_TOKENS : CLAUDE_AGENT_MIN_MAX_TOKENS);
}

/**
 * OpenAI 相容協定（OpenAI / OpenRouter / DeepSeek）的思考強度欄位。
 * 回傳 { fields, level }；不支援思考強度的模型回傳 fields = null（不送任何欄位，避免 400）。
 */
function openAiReasoningFields(endpoint, url) {
  const level = normalizeEffortLevel(endpoint.reasoningEffort);
  const bare = bareModelName(endpoint.model).toLowerCase();
  const isOpenAiReasoning = /^(o\d|gpt-([5-9]|\d{2,}))/.test(bare);
  const isGeminiThinking = /^gemini-(([4-9]|\d{2,})|3\.[5-9])/.test(bare);
  const isDeepSeekThinking = /^deepseek-(v4|reasoner)/.test(bare);

  if (/openrouter\.ai/i.test(url)) {
    // OpenRouter 統一用 reasoning.effort，模型不支援的等級會自動對應到最接近的等級
    if (isClaudeNoSamplingModel(bare) || isOpenAiReasoning || isGeminiThinking || isDeepSeekThinking) {
      return { fields: { reasoning: { effort: level } }, level };
    }
    return { fields: null, level };
  }
  if (isDeepSeekThinking || /deepseek\.com/i.test(url)) {
    if (!isDeepSeekThinking) return { fields: null, level };
    // DeepSeek 只有 low / high / max
    const ds = level === 'low' ? 'low' : level === 'max' ? 'max' : 'high';
    return { fields: { reasoning_effort: ds }, level: ds };
  }
  if (/^gpt-([6-9]|\d{2,})/.test(bare)) {
    return { fields: { reasoning_effort: level }, level };
  }
  if (isOpenAiReasoning) {
    // gpt-5 / o 系列只確定支援 low / medium / high
    const v = clampEffort(level, ['low', 'medium', 'high']);
    return { fields: { reasoning_effort: v }, level: v };
  }
  return { fields: null, level };
}

/** Gemini 原生協定的 thinkingLevel（Gemini 3.5 以後；舊版用 thinkingBudget，不送） */
function geminiThinkingLevel(endpoint) {
  const bare = bareModelName(endpoint.model).replace(/^models\//, '').toLowerCase();
  if (!/^gemini-(([4-9]|\d{2,})|3\.[5-9])/.test(bare)) return null;
  const allowed = /^gemini-4-(neon|hydrogen)/.test(bare)
    ? ['low', 'medium', 'high', 'xhigh']
    : ['low', 'medium', 'high'];
  return clampEffort(endpoint.reasoningEffort, allowed);
}

/** 回覆因 max_tokens 被截斷且含有未完成的工具呼叫時，拋出明確錯誤，避免以空參數執行工具 */
function assertAnthropicNotTruncated(stopReason, hasToolUse, maxTokens) {
  if (stopReason === 'max_tokens' && hasToolUse) {
    throw new Error(
      `Claude 回覆超過 max_tokens（${maxTokens}）上限，工具呼叫參數被截斷，已停止執行。請縮小單次要求的範圍（例如分批繪製）後再試。`
    );
  }
}

/**
 * 清理 JSON Schema 以相容 Google Gemini functionDeclarations
 */
function sanitizeGeminiSchema(schema) {
  if (!schema || typeof schema !== 'object') return schema;
  if (Array.isArray(schema)) return schema.map(sanitizeGeminiSchema);

  const out = {};
  for (const [k, v] of Object.entries(schema)) {
    if (k === 'additionalProperties' || k === '$schema' || k === 'default') continue;
    if (k === 'properties' && v && typeof v === 'object') {
      const props = {};
      for (const [pk, pv] of Object.entries(v)) {
        props[pk] = sanitizeGeminiSchema(pv);
      }
      out.properties = props;
    } else if (k === 'items') {
      out.items = sanitizeGeminiSchema(v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

/**
 * 將內部中性對話格式轉為 OpenAI messages 格式
 * 內部格式：
 *  - { role: 'user', text: string, images?: string[] }（舊版單張 image 由 msgImages 相容讀取）
 * 每個請求最多 20 張圖：由新到舊計算，超出者在該訊息文字後改為 [image]（見 applyImageBudget）
 *  - { role: 'assistant', text: string, toolCalls?: [{ id, name, args }] }
 *  - { role: 'tool_results', results: [{ id, name, result }] }
 */
export function toOpenAiMessages(systemPrompt, history) {
  history = applyImageBudget(history);
  const out = [];
  if (systemPrompt) {
    out.push({ role: 'system', content: systemPrompt });
  }

  for (const msg of history) {
    if (msg.role === 'user') {
      const imgs = msgImages(msg);
      if (imgs.length > 0) {
        out.push({
          role: 'user',
          content: [
            { type: 'text', text: msg.text || (imgs.length > 1 ? '請分析這些圖表' : '請分析這張圖表') },
            ...imgs.map((url) => ({ type: 'image_url', image_url: { url, detail: 'high' } })),
          ],
        });
      } else {
        out.push({ role: 'user', content: msg.text || '' });
      }
    } else if (msg.role === 'assistant') {
      const item = { role: 'assistant', content: msg.text || '' };
      if (Array.isArray(msg.toolCalls) && msg.toolCalls.length > 0) {
        item.tool_calls = msg.toolCalls.map((tc) => ({
          id: tc.id,
          type: 'function',
          function: {
            name: tc.name,
            arguments: JSON.stringify(tc.args ?? {}),
          },
        }));
      }
      out.push(item);
    } else if (msg.role === 'tool_results') {
      for (const tr of msg.results || []) {
        out.push({
          role: 'tool',
          tool_call_id: tr.id,
          content: typeof tr.result === 'string' ? tr.result : JSON.stringify(tr.result ?? {}),
        });
      }
    }
  }
  return out;
}

/**
 * 將內部中性對話格式轉為 Anthropic Messages API 格式
 */
export function toAnthropicMessages(history) {
  history = applyImageBudget(history);
  const out = [];
  for (const msg of history) {
    if (msg.role === 'user') {
      const blocks = [];
      for (const url of msgImages(msg)) {
        const parsed = parseDataUrl(url);
        if (parsed) {
          blocks.push({
            type: 'image',
            source: {
              type: 'base64',
              media_type: parsed.mediaType,
              data: parsed.base64,
            },
          });
        }
      }
      blocks.push({ type: 'text', text: msg.text || '請分析' });
      // 緊接在 tool_result 之後的使用者訊息（執行中插入的指令、上限總結指示）併入同一個 user 回合，
      // 維持 user / assistant 交錯；tool_result 區塊仍在最前面。
      const prev = out[out.length - 1];
      if (prev?.role === 'user' && Array.isArray(prev.content) && prev.content.some((b) => b.type === 'tool_result')) {
        prev.content.push(...blocks);
      } else {
        out.push({ role: 'user', content: blocks });
      }
    } else if (msg.role === 'assistant') {
      const blocks = [];
      if (msg.text) {
        blocks.push({ type: 'text', text: msg.text });
      }
      if (Array.isArray(msg.toolCalls)) {
        for (const tc of msg.toolCalls) {
          blocks.push({
            type: 'tool_use',
            id: tc.id,
            name: tc.name,
            input: tc.args ?? {},
          });
        }
      }
      if (blocks.length > 0) {
        out.push({ role: 'assistant', content: blocks });
      }
    } else if (msg.role === 'tool_results') {
      const blocks = (msg.results || []).map((tr) => ({
        type: 'tool_result',
        tool_use_id: tr.id,
        content: typeof tr.result === 'string' ? tr.result : JSON.stringify(tr.result ?? {}),
      }));
      if (blocks.length > 0) {
        out.push({ role: 'user', content: blocks });
      }
    }
  }
  return out;
}

/**
 * 將內部中性對話格式轉為 Google Gemini contents 格式
 */
export function toGeminiContents(history) {
  history = applyImageBudget(history);
  const contents = [];
  for (const msg of history) {
    if (msg.role === 'user') {
      const parts = [];
      for (const url of msgImages(msg)) {
        const parsed = parseDataUrl(url);
        if (parsed) {
          parts.push({
            inlineData: {
              mimeType: parsed.mediaType,
              data: parsed.base64,
            },
          });
        }
      }
      parts.push({ text: msg.text || '請分析' });
      // 緊接在 functionResponse 之後的使用者訊息併入同一個 user 內容（functionResponse 在前）
      const prev = contents[contents.length - 1];
      if (prev?.role === 'user' && Array.isArray(prev.parts) && prev.parts.some((p) => p.functionResponse)) {
        prev.parts.push(...parts);
      } else {
        contents.push({ role: 'user', parts });
      }
    } else if (msg.role === 'assistant') {
      const parts = [];
      if (msg.text) parts.push({ text: msg.text });
      if (Array.isArray(msg.toolCalls)) {
        for (const tc of msg.toolCalls) {
          const fcPart = {
            functionCall: {
              name: tc.name,
              args: tc.args ?? {},
            },
          };
          if (tc.thoughtSignature) {
            fcPart.thoughtSignature = tc.thoughtSignature;
          }
          parts.push(fcPart);
        }
      }
      if (parts.length > 0) contents.push({ role: 'model', parts });
    } else if (msg.role === 'tool_results') {
      const parts = (msg.results || []).map((tr) => ({
        functionResponse: {
          name: tr.name,
          response: {
            result: tr.result ?? {},
          },
        },
      }));
      if (parts.length > 0) contents.push({ role: 'user', parts });
    }
  }
  return contents;
}

async function extractHttpError(res) {
  let detail = '';
  try {
    const text = await res.text();
    try {
      const json = JSON.parse(text);
      detail =
        json?.error?.message ||
        json?.error ||
        json?.message ||
        text.slice(0, 260);
      if (typeof detail === 'object') detail = JSON.stringify(detail);
    } catch (_) {
      detail = text.slice(0, 260);
    }
  } catch (_) {}
  return `API 請求失敗 (HTTP ${res.status})${detail ? `：${detail}` : ''}`;
}

/**
 * 執行單輪串流對話（支援 OpenAI / Anthropic / Gemini 統一回呼）
 * @returns {Promise<{ text: string, thinking: string, toolCalls: Array<{id:string, name:string, args:object, thoughtSignature?:string}> }>}
 */
export async function streamChatTurn({
  endpoint,
  systemPrompt,
  history,
  tools = [],
  signal,
  maxTokens = 8192,
  onTextDelta,
  onThinkingDelta,
}) {
  if (endpoint?.protocol === 'cli') return streamCliTurn({ endpoint, systemPrompt, history, signal, onTextDelta, onThinkingDelta });
  const protocol = endpoint.protocol || 'openai';
  if (protocol === 'anthropic') {
    return streamAnthropicTurn({
      endpoint,
      systemPrompt,
      history,
      tools,
      signal,
      maxTokens,
      onTextDelta,
      onThinkingDelta,
    });
  }
  if (protocol === 'gemini') {
    return streamGeminiTurn({
      endpoint,
      systemPrompt,
      history,
      tools,
      signal,
      maxTokens,
      onTextDelta,
      onThinkingDelta,
    });
  }
  return streamOpenAiTurn({
    endpoint,
    systemPrompt,
    history,
    tools,
    signal,
    maxTokens,
    onTextDelta,
    onThinkingDelta,
  });
}

async function streamOpenAiTurn({
  endpoint,
  systemPrompt,
  history,
  tools,
  signal,
  maxTokens,
  onTextDelta,
  onThinkingDelta,
}) {
  const url = resolveApiEndpointUrl('openai', endpoint.baseUrl, endpoint.model, true);
  const headers = {
    'Content-Type': 'application/json',
  };
  if (endpoint.apiKey) {
    headers.Authorization = `Bearer ${endpoint.apiKey}`;
  }
  if (/openrouter\.ai/i.test(url)) {
    headers['HTTP-Referer'] = 'https://www.tradingview.com';
    headers['X-Title'] = 'ChartPilot AI';
  }

  const body = {
    model: endpoint.model,
    messages: toOpenAiMessages(systemPrompt, history),
    stream: true,
    temperature: endpoint.temperature ?? 0.2,
  };
  // o 系列 / gpt-5 以後的推理模型不接受 temperature，需改用 max_completion_tokens
  // （以去掉 "openai/" 等前綴後的名稱判斷，OpenRouter 也適用）
  const bareModel = bareModelName(endpoint.model);
  if (/^(o\d|gpt-([5-9]|\d{2,}))/i.test(bareModel)) {
    delete body.temperature;
    body.max_completion_tokens = maxTokens;
  } else {
    body.max_tokens = maxTokens;
    // 經相容閘道呼叫新一代 Claude 時同樣不能帶 temperature
    if (isClaudeNoSamplingModel(bareModel)) {
      delete body.temperature;
    }
  }
  // 模型強度：只對支援的推理模型送出；同時放寬輸出額度，避免思考吃光額度導致工具呼叫被截斷
  const reasoning = openAiReasoningFields(endpoint, url);
  // 連線測試等極小額度請求（< 1024）不送強度，避免額度不足被拒
  if (reasoning.fields && maxTokens >= 1024) {
    Object.assign(body, reasoning.fields);
    const isDeepSeek = 'reasoning_effort' in reasoning.fields && /^deepseek/i.test(bareModel);
    if (!isDeepSeek) {
      if ('max_completion_tokens' in body) {
        body.max_completion_tokens = effortMaxTokens(body.max_completion_tokens, reasoning.level);
      } else {
        body.max_tokens = effortMaxTokens(body.max_tokens, reasoning.level);
      }
    }
  }

  if (Array.isArray(tools) && tools.length > 0) {
    body.tools = tools.map((t) => ({
      type: 'function',
      function: {
        name: t.name,
        description: t.description,
        parameters: t.parameters,
      },
    }));
    body.tool_choice = 'auto';
  }

  const res = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal,
  });

  if (!res.ok) {
    throw new Error(await extractHttpError(res));
  }

  const contentType = (res.headers.get('content-type') || '').toLowerCase();
  let fullText = '';
  let fullThinking = '';
  const toolCallMap = new Map();

  const validToolNames = new Set((tools || []).map((t) => t.name));
  const normalizeToolName = (rawName) => {
    const trimmed = String(rawName || '').trim();
    if (!trimmed || validToolNames.has(trimmed)) return trimmed;
    // 防護部分相容代理在每個 chunk 重複傳送相同函式名稱造成的字串疊加
    for (const valid of validToolNames) {
      if (trimmed === valid + valid || (trimmed.startsWith(valid) && trimmed.replaceAll(valid, '') === '')) {
        return valid;
      }
    }
    return trimmed;
  };

  // 相容部分不回傳 text/event-stream 而直接回傳 JSON 的自建代理端點
  if (contentType.includes('application/json') || !res.body) {
    const data = await res.json();
    const choice = data?.choices?.[0]?.message;
    if (choice?.reasoning_content) {
      fullThinking = String(choice.reasoning_content);
      onThinkingDelta?.(fullThinking);
    }
    if (choice?.content) {
      fullText = String(choice.content);
      onTextDelta?.(fullText);
    }
    const rawCalls = choice?.tool_calls || [];
    const toolCalls = rawCalls
      .map((tc, i) => ({
        id: tc.id || `call_${Date.now()}_${i}`,
        name: normalizeToolName(tc.function?.name || ''),
        args:
          tc.function?.arguments && typeof tc.function.arguments === 'object'
            ? tc.function.arguments
            : safeJsonParse(tc.function?.arguments, {}),
      }))
      .filter((tc) => tc.name);
    return {
      text: fullText,
      thinking: fullThinking,
      toolCalls,
      stopReason: data?.choices?.[0]?.finish_reason || null,
      maxTokens: body.max_tokens ?? body.max_completion_tokens,
    };
  }

  let activeFallbackKey = 'idx_0';
  let openAiFinishReason = null;

  for await (const evt of parseSseStream(res.body, signal)) {
    const raw = evt.data.trim();
    if (!raw || raw === '[DONE]') continue;
    let chunk;
    try {
      chunk = JSON.parse(raw);
    } catch (_) {
      continue;
    }
    if (chunk?.error) {
      throw new Error(chunk.error.message || JSON.stringify(chunk.error));
    }

    const finish = chunk?.choices?.[0]?.finish_reason;
    if (finish) openAiFinishReason = finish;
    const delta = chunk?.choices?.[0]?.delta;
    if (!delta) continue;

    if (delta.reasoning_content) {
      fullThinking += delta.reasoning_content;
      onThinkingDelta?.(delta.reasoning_content);
    }
    if (delta.content) {
      fullText += delta.content;
      onTextDelta?.(delta.content);
    }
    if (Array.isArray(delta.tool_calls)) {
      for (const tc of delta.tool_calls) {
        let mapKey;
        if (typeof tc.index === 'number') {
          mapKey = `idx_${tc.index}`;
          activeFallbackKey = mapKey;
        } else if (tc.id) {
          mapKey = `id_${tc.id}`;
          activeFallbackKey = mapKey;
        } else {
          mapKey = activeFallbackKey;
        }

        if (!toolCallMap.has(mapKey)) {
          toolCallMap.set(mapKey, {
            id: tc.id || `call_${Date.now()}_${toolCallMap.size}`,
            name: '',
            argText: '',
            argObj: null,
          });
        }

        const entry = toolCallMap.get(mapKey);
        if (tc.id) entry.id = tc.id;

        const fnName = tc.function?.name;
        if (fnName) {
          if (!entry.name) {
            entry.name = fnName;
          } else if (fnName !== entry.name && !validToolNames.has(entry.name)) {
            entry.name += fnName;
          }
        }

        const fnArgs = tc.function?.arguments;
        if (fnArgs && typeof fnArgs === 'object') {
          entry.argObj = fnArgs;
        } else if (typeof fnArgs === 'string' && fnArgs.length > 0) {
          entry.argText += fnArgs;
        }
      }
    }
  }

  const toolCalls = Array.from(toolCallMap.values())
    .map((tc) => ({
      id: tc.id,
      name: normalizeToolName(tc.name),
      args: tc.argObj ?? safeJsonParse(tc.argText, {}),
    }))
    .filter((tc) => tc.name);

  return {
    text: fullText,
    thinking: fullThinking,
    toolCalls,
    stopReason: openAiFinishReason,
    maxTokens: body.max_tokens ?? body.max_completion_tokens,
  };
}

async function streamAnthropicTurn({
  endpoint,
  systemPrompt,
  history,
  tools,
  signal,
  maxTokens,
  onTextDelta,
  onThinkingDelta,
}) {
  const url = resolveApiEndpointUrl('anthropic', endpoint.baseUrl, endpoint.model, true);
  const headers = {
    'Content-Type': 'application/json',
    'anthropic-version': '2023-06-01',
    'anthropic-dangerous-direct-browser-access': 'true',
  };
  if (endpoint.apiKey) {
    headers['x-api-key'] = endpoint.apiKey;
  }

  const body = {
    model: endpoint.model,
    max_tokens: maxTokens,
    temperature: endpoint.temperature ?? 0.2,
    messages: toAnthropicMessages(history),
    stream: true,
  };
  if (isClaudeNoSamplingModel(endpoint.model)) {
    delete body.temperature;
    // 新一代 Claude（Opus 4.7+ / 5.x 等）思考與輸出共用 max_tokens，8192 容易在工具呼叫 JSON 寫到一半時被截斷。
    // 連線測試等極小額度請求（< 1024）維持原值。
    if (maxTokens >= 1024) {
      body.max_tokens = Math.max(maxTokens, CLAUDE_AGENT_MIN_MAX_TOKENS);
    }
    // 這些模型預設 display 為 "omitted"，思考期間不會串流任何內容，畫面看起來像卡住；改為回傳思考摘要。
    body.thinking = { type: 'adaptive', display: 'summarized' };
    // 模型強度（Opus 5.5 / Haiku 5.5 預設只有 medium）；xhigh / max 需要至少 64000 的輸出額度
    const effort = normalizeEffortLevel(endpoint.reasoningEffort);
    if (maxTokens >= 1024) body.output_config = { effort };
    if (maxTokens >= 1024 && isDeepEffort(effort)) {
      body.max_tokens = Math.max(body.max_tokens, DEEP_EFFORT_MIN_MAX_TOKENS);
    }
  }
  if (systemPrompt) {
    body.system = systemPrompt;
  }
  if (Array.isArray(tools) && tools.length > 0) {
    body.tools = tools.map((t) => ({
      name: t.name,
      description: t.description,
      input_schema: t.parameters || { type: 'object', properties: {} },
    }));
  }

  const res = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal,
  });

  if (!res.ok) {
    throw new Error(await extractHttpError(res));
  }

  const contentType = (res.headers.get('content-type') || '').toLowerCase();
  let fullText = '';
  let fullThinking = '';
  const blocks = new Map();

  if (contentType.includes('application/json') || !res.body) {
    const data = await res.json();
    const toolCalls = [];
    for (const blk of data?.content || []) {
      if (blk.type === 'thinking' && blk.thinking) {
        fullThinking += blk.thinking;
        onThinkingDelta?.(blk.thinking);
      } else if (blk.type === 'text' && blk.text) {
        fullText += blk.text;
        onTextDelta?.(blk.text);
      } else if (blk.type === 'tool_use') {
        toolCalls.push({
          id: blk.id || `toolu_${Date.now()}`,
          name: blk.name,
          args: blk.input ?? {},
        });
      }
    }
    assertAnthropicNotTruncated(data?.stop_reason, toolCalls.length > 0, body.max_tokens);
    return { text: fullText, thinking: fullThinking, toolCalls, stopReason: data?.stop_reason || null, maxTokens: body.max_tokens };
  }

  let stopReason = null;

  for await (const evt of parseSseStream(res.body, signal)) {
    const raw = evt.data.trim();
    if (!raw) continue;
    let payload;
    try {
      payload = JSON.parse(raw);
    } catch (_) {
      continue;
    }

    if (payload.type === 'error') {
      throw new Error(payload.error?.message || 'Anthropic 串流發生錯誤');
    }

    if (payload.type === 'content_block_start') {
      const idx = payload.index ?? 0;
      const cb = payload.content_block || {};
      if (cb.type === 'tool_use') {
        blocks.set(idx, {
          type: 'tool_use',
          id: cb.id || `toolu_${Date.now()}_${idx}`,
          name: cb.name || '',
          jsonText: '',
          initialInput: cb.input,
        });
      } else {
        blocks.set(idx, { type: cb.type });
      }
    } else if (payload.type === 'content_block_delta') {
      const idx = payload.index ?? 0;
      const d = payload.delta || {};
      if (d.type === 'text_delta' && d.text) {
        fullText += d.text;
        onTextDelta?.(d.text);
      } else if (d.type === 'thinking_delta' && d.thinking) {
        fullThinking += d.thinking;
        onThinkingDelta?.(d.thinking);
      } else if (d.type === 'input_json_delta' && d.partial_json) {
        const blk = blocks.get(idx);
        if (blk && blk.type === 'tool_use') {
          blk.jsonText += d.partial_json;
        }
      }
    } else if (payload.type === 'message_delta') {
      if (payload.delta?.stop_reason) stopReason = payload.delta.stop_reason;
    }
  }

  assertAnthropicNotTruncated(
    stopReason,
    [...blocks.values()].some((b) => b.type === 'tool_use'),
    body.max_tokens
  );

  const toolCalls = [];
  for (const blk of blocks.values()) {
    if (blk.type === 'tool_use' && blk.name) {
      const args = blk.jsonText
        ? safeJsonParse(blk.jsonText, {})
        : (blk.initialInput && Object.keys(blk.initialInput).length ? blk.initialInput : {});
      toolCalls.push({
        id: blk.id,
        name: blk.name,
        args,
      });
    }
  }

  return { text: fullText, thinking: fullThinking, toolCalls, stopReason, maxTokens: body.max_tokens };
}

async function streamGeminiTurn({
  endpoint,
  systemPrompt,
  history,
  tools,
  signal,
  maxTokens,
  onTextDelta,
  onThinkingDelta,
}) {
  const url = resolveApiEndpointUrl('gemini', endpoint.baseUrl, endpoint.model, true);
  const headers = {
    'Content-Type': 'application/json',
  };
  if (endpoint.apiKey) {
    headers['x-goog-api-key'] = endpoint.apiKey;
  }

  const body = {
    contents: toGeminiContents(history),
    generationConfig: {
      temperature: endpoint.temperature ?? 0.2,
      maxOutputTokens: maxTokens,
    },
  };
  // Gemini 4 系列忽略 temperature，超出範圍會回 400，直接不送
  if (/^gemini-([4-9]|\d{2,})/i.test(bareModelName(endpoint.model).replace(/^models\//, ''))) {
    delete body.generationConfig.temperature;
  }
  // 模型強度：Gemini 用 thinkingLevel（思考與輸出共用 maxOutputTokens，一併放寬）
  const thinkingLevel = geminiThinkingLevel(endpoint);
  if (thinkingLevel && maxTokens >= 1024) {
    body.generationConfig.thinkingConfig = { thinkingLevel: thinkingLevel.toUpperCase() };
    body.generationConfig.maxOutputTokens = effortMaxTokens(maxTokens, thinkingLevel);
  }
  if (systemPrompt) {
    body.systemInstruction = {
      parts: [{ text: systemPrompt }],
    };
  }
  if (Array.isArray(tools) && tools.length > 0) {
    body.tools = [
      {
        functionDeclarations: tools.map((t) => ({
          name: t.name,
          description: t.description,
          parameters: sanitizeGeminiSchema(t.parameters || { type: 'object', properties: {} }),
        })),
      },
    ];
  }

  const res = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal,
  });

  if (!res.ok) {
    throw new Error(await extractHttpError(res));
  }

  let fullText = '';
  let fullThinking = '';
  const toolCalls = [];
  const contentType = (res.headers.get('content-type') || '').toLowerCase();

  const handleCandidateParts = (parts) => {
    if (!Array.isArray(parts)) return;
    for (const part of parts) {
      if (part.thought && typeof part.text === 'string') {
        fullThinking += part.text;
        onThinkingDelta?.(part.text);
      } else if (typeof part.text === 'string') {
        fullText += part.text;
        onTextDelta?.(part.text);
      } else if (part.functionCall) {
        toolCalls.push({
          id: `gem_call_${Date.now()}_${toolCalls.length}`,
          name: part.functionCall.name,
          args: part.functionCall.args ?? {},
          thoughtSignature: part.thoughtSignature,
        });
      }
    }
  };

  if (contentType.includes('application/json') || !res.body) {
    const data = await res.json();
    const list = Array.isArray(data) ? data : [data];
    for (const item of list) {
      handleCandidateParts(item?.candidates?.[0]?.content?.parts);
    }
    return { text: fullText, thinking: fullThinking, toolCalls };
  }

  for await (const evt of parseSseStream(res.body, signal)) {
    const raw = evt.data.trim();
    if (!raw || raw === '[DONE]') continue;
    let payload;
    try {
      payload = JSON.parse(raw);
    } catch (_) {
      continue;
    }
    if (payload?.error) {
      throw new Error(payload.error.message || 'Gemini 串流發生錯誤');
    }
    handleCandidateParts(payload?.candidates?.[0]?.content?.parts);
  }

  return { text: fullText, thinking: fullThinking, toolCalls };
}

/**
 * 測試 API 端點連線是否正常
 */
export async function testEndpointConnection(endpoint) {
  if (endpoint?.protocol === 'cli') return testCliConnection(endpoint);
  const startedAt = Date.now();
  const resolvedUrl = resolveApiEndpointUrl(endpoint.protocol, endpoint.baseUrl, endpoint.model, true);
  try {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 20000);
    try {
      const res = await streamChatTurn({
        endpoint,
        systemPrompt: 'You are a connectivity check helper. Reply with "OK" only.',
        history: [{ role: 'user', text: 'Ping. Reply with OK.' }],
        tools: [],
        maxTokens: 32,
        signal: ctl.signal,
      });
      return {
        ok: true,
        latencyMs: Date.now() - startedAt,
        reply: (res.text || 'OK').trim().slice(0, 60),
        resolvedUrl,
      };
    } finally {
      clearTimeout(timer);
    }
  } catch (err) {
    return {
      ok: false,
      latencyMs: Date.now() - startedAt,
      error: err?.name === 'AbortError' ? '連線逾時（超過 20 秒無回應）' : (err?.message || String(err)),
      resolvedUrl,
    };
  }
}
