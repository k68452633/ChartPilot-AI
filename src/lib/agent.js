/**
 * 本地多輪 AI Agent 執行引擎 ＋ Pine Script v6 自動編譯驗證閉環
 */

import { streamChatTurn } from './llm.js';
import { runCliToolLoop } from './cli-bridge.js';
import { buildCopilotSystemPrompt, buildPineSystemPrompt, buildErrorFixPrompt } from './prompts.js';
import { COPILOT_TOOLS, PINE_TOOLS, createTurnToolExecutor, getToolLabel } from './tools.js';
import { beginLearningTurn } from './learning.js';
import { frameInjected } from './inject-queue.js';

const MAX_AGENT_ROUNDS = 8;
// 圖表截圖工具：影像以 user 訊息的 images 送給模型（不放進工具結果文字），每回合限次
const SCREENSHOT_TOOL = 'get_chart_screenshot';
const MAX_SCREENSHOTS_PER_TURN = 2;

/**
 * 模型某一輪沒有文字也沒有工具呼叫就結束時，依 stop reason 給使用者看得懂的說明，
 * 避免畫面停在「執行細節」底下沒有任何回應。
 */
function describeEmptyTurn(turn) {
  const reason = turn?.stopReason || '';
  if (reason === 'max_tokens' || reason === 'length') {
    return `（模型這一輪的思考用完了輸出上限 ${turn?.maxTokens ?? ''} tokens，還沒寫出回覆就被截斷。請把要求拆小一點，例如一次只分析一到兩個週期。）`;
  }
  if (reason === 'refusal' || reason === 'content_filter') {
    return '（模型拒絕回應這一輪的內容。）';
  }
  return `（模型這一輪沒有回傳任何文字或工具呼叫${reason ? `，stop reason：${reason}` : ''}。可以輸入「繼續」讓它接著做。）`;
}

/**
 * 擷取回覆文字中的第一個 Pine Script 程式碼區塊
 */
export function extractPineBlock(markdownText) {
  if (!markdownText) return null;
  const re = /```(?:pine(?:-verified)?|pinescript)\s*\n([\s\S]*?)```/i;
  const m = re.exec(markdownText);
  if (m && m[1].includes('//@version')) {
    return {
      fullMatch: m[0],
      code: m[1].trim(),
    };
  }
  return null;
}

/**
 * 靜態快速檢查括號對稱與標頭完整度
 */
export function staticPineSanityCheck(code) {
  const trimmed = (code || '').trim();
  const errors = [];
  if (!/^\/\/@version=\d+/m.test(trimmed)) {
    errors.push({ line: 1, message: '缺少 //@version=6 版本宣告標頭' });
  }
  const countChar = (re) => (trimmed.match(re) || []).length;
  if (countChar(/\(/g) !== countChar(/\)/g)) {
    errors.push({ line: 0, message: '小括號 () 數量不對稱，程式碼可能被截斷或語法缺漏' });
  }
  if (countChar(/\[/g) !== countChar(/\]/g)) {
    errors.push({ line: 0, message: '中括號 [] 數量不對稱' });
  }
  return errors;
}

/**
 * 解析 TradingView pine-facade/translate_light 回傳的錯誤清單
 */
function parseFacadeErrors(checkRes) {
  if (!checkRes || checkRes.status === 'error') return null;
  const data = checkRes.result;
  if (!data || typeof data !== 'object') return null;
  if (data.success === true) return [];
  const rawErrs = data.result?.errors || data.errors || [];
  if (Array.isArray(rawErrs) && rawErrs.length > 0) {
    return rawErrs.map((e) => ({
      line: e.start?.line || e.line || 0,
      message: e.message || String(e),
    }));
  }
  return null;
}

/**
 * 執行完整的多輪 AI 對話與工具呼叫迴圈
 */
export async function runAgentTurn({
  endpoint,
  mode = 'copilot',
  chartContext = {},
  conversationHistory = [],
  confirmDestructive = true,
  autoVerifyPine = true,
  signal,
  execOnChart,
  onPhase,
  onThinkingDelta,
  onTextDelta,
  onReplaceText,
  onToolStart,
  onToolEnd,
  onRequestConfirm,
  takeInjected,
  liveInject,
  paper, // 模擬交易回合情境 {tools, exec}（paper/tools.js 的 turnContext）；只有監控回合傳入
}) {
  // 自我學習（僅 Copilot 模式；關閉或任何失敗時 learn 為 null，提示與工具清單與原本完全相同）
  let learn = null;
  if (mode !== 'pine') {
    try {
      learn = await beginLearningTurn({ endpoint, chartContext, history: conversationHistory, execOnChart, streamFn: streamChatTurn });
    } catch (_) {
      learn = null;
    }
  }

  const systemPrompt =
    mode === 'pine'
      ? buildPineSystemPrompt(chartContext)
      : buildCopilotSystemPrompt(learn ? { ...chartContext, lessonsBlock: learn.lessonsBlock } : chartContext);

  const baseTools = mode === 'pine' ? PINE_TOOLS : learn ? [...COPILOT_TOOLS, ...learn.tools] : COPILOT_TOOLS;
  const paperTurn = mode !== 'pine' && paper ? paper : null;
  const tools = paperTurn ? [...baseTools, ...paperTurn.tools] : baseTools;
  // 另一個模式才有的工具：模型自己叫出名稱也不執行（例如圖表模式改指標參數）
  const offered = new Set(tools.map((t) => t.name));
  const notOffered = new Set([...COPILOT_TOOLS, ...PINE_TOOLS].map((t) => t.name).filter((n) => !offered.has(n)));
  const runTool = createTurnToolExecutor({
    execOnChart,
    confirmDestructive,
    onRequestConfirm,
    learning: learn,
    paper: paperTurn,
    signal,
  });

  const executeTool = async (name, args) =>
    notOffered.has(name)
      ? { status: 'error', result: { error: `目前模式沒有提供 ${name}。` } }
      : runTool(name, args);

  // 複製工作對話歷史，保留最近 24 輪避免超出視窗
  const workingHistory = [...conversationHistory.slice(-24)];
  let accumulatedText = '';
  let accumulatedThinking = '';

  onPhase?.('思考規劃中');

  let finishedWithText = false;

  // 訂閱制（本機 CLI）：整個工具迴圈由 CLI 自己跑，工具呼叫經 helper 回到這裡執行。
  const isCli = endpoint.protocol === 'cli';
  if (isCli) {
    const r = await runCliToolLoop({
      endpoint,
      systemPrompt,
      history: workingHistory,
      // CLI 的工具結果只能回傳文字，模型看不到影像，所以不提供截圖工具
      tools: tools.filter((t) => t.name !== SCREENSHOT_TOOL),
      signal,
      executeTool,
      getLabel: getToolLabel,
      onPhase,
      onThinkingDelta,
      onTextDelta,
      onToolStart,
      onToolEnd,
      // 不把補充指令夾在工具回傳裡（Claude 會當成提示注入而忽略）：
      // 由 liveInject 當成使用者訊息寫進 CLI 的 stdin；不支援時留到本輪結束由側邊欄送出。
      takeInjected: undefined,
      liveInject,
    });
    accumulatedText = r.text || '';
    accumulatedThinking = r.thinking || '';
    if (!accumulatedText.trim()) {
      const notice = describeEmptyTurn(r);
      accumulatedText += notice;
      onTextDelta?.(notice);
    }
    finishedWithText = true;
  }

  // 多週期分析（每個週期：切換 + 讀 K 線 + 支撐壓力 + SMC + 繪圖）很容易超過 10 輪，
  // 上限太低會在真正繪圖前就被截斷，因此放寬到 30 輪。
  const MAX_TOOL_ROUNDS = 60;
  // 以下為原本的 API 金鑰供應商迴圈（內容未改動、為保持 diff 最小而不重新縮排）。
  if (!isCli) {
  let screenshotCalls = 0;
  for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    const roundTag = `（第 ${round + 1}/${MAX_TOOL_ROUNDS} 輪）`;

    // 工具邊界：使用者在執行中補充的文字，接在上一輪 tool_results 之後送給模型
    if (round > 0 && typeof takeInjected === 'function') {
      let injected = '';
      try {
        injected = String(takeInjected() ?? '').trim();
      } catch (_) {
        injected = '';
      }
      if (injected) {
        workingHistory.push({ role: 'user', text: frameInjected(injected), injected: true });
      }
    }

    // 若上一輪既有文字又有工具呼叫，在新一輪文字開始前補上換行分隔
    let addedRoundSeparator = false;
    const prevLen = accumulatedText.length;

    const turnResult = await streamChatTurn({
      endpoint,
      systemPrompt,
      history: workingHistory,
      tools,
      signal,
      onThinkingDelta: (delta) => {
        accumulatedThinking += delta;
        onThinkingDelta?.(delta);
      },
      onTextDelta: (delta) => {
        if (prevLen > 0 && !addedRoundSeparator && !accumulatedText.endsWith('\n\n')) {
          const sep = accumulatedText.endsWith('\n') ? '\n' : '\n\n';
          accumulatedText += sep;
          onTextDelta?.(sep);
          addedRoundSeparator = true;
        }
        accumulatedText += delta;
        onTextDelta?.(delta);
      },
    });

    const { text, toolCalls } = turnResult;

    // 若沒有任何工具呼叫，代表模型已完成回覆
    if (!Array.isArray(toolCalls) || toolCalls.length === 0) {
      if (!String(text || '').trim()) {
        // 模型這一輪什麼都沒說就結束（例如思考用光 max_tokens），不要默默停住
        const notice = describeEmptyTurn(turnResult);
        const sep = prevLen > 0 ? '\n\n' : '';
        accumulatedText += sep + notice;
        onTextDelta?.(sep + notice);
      }
      workingHistory.push({ role: 'assistant', text });
      finishedWithText = true;
      break;
    }

    // 將模型的工具呼叫紀錄推進歷史
    workingHistory.push({
      role: 'assistant',
      text,
      toolCalls,
    });

    onPhase?.(`操作圖表與讀取數據${roundTag}`);
    const toolResults = [];
    const images = [];

    for (const tc of toolCalls) {
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      const label = getToolLabel(tc.name);
      onToolStart?.({ id: tc.id, name: tc.name, label, args: tc.args });

      const overLimit = tc.name === SCREENSHOT_TOOL && ++screenshotCalls > MAX_SCREENSHOTS_PER_TURN;
      const execOut = overLimit
        ? { status: 'error', result: { error: `本回合截圖已達 ${MAX_SCREENSHOTS_PER_TURN} 次上限，請依現有的截圖與數據作答。` } }
        : await executeTool(tc.name, tc.args || {});
      const status = execOut?.status === 'error' ? 'error' : 'ok';

      onToolEnd?.({
        id: tc.id,
        name: tc.name,
        label,
        status,
        result: execOut?.result,
      });

      toolResults.push({
        id: tc.id,
        name: tc.name,
        result: execOut?.result ?? { ok: status === 'ok' },
      });
      if (execOut?.image) images.push(execOut.image);
    }

    workingHistory.push({
      role: 'tool_results',
      results: toolResults,
    });
    // 放在整批 tool_results 之後，避免插在同一輪的工具回覆中間
    if (images.length > 0) {
      workingHistory.push({ role: 'user', text: '[圖表截圖]', images });
    }

    onPhase?.(`AI 根據工具結果思考下一步${roundTag}`);
  }
  } // end if (!isCli)

  // 若達到最大工具輪數上限仍尚未產生文字結論，強制執行最後一輪純文字總結
  if (!finishedWithText && !signal?.aborted) {
    onPhase?.('彙整最終分析報告');
    workingHistory.push({
      role: 'user',
      text: `已達單次最多 ${MAX_TOOL_ROUNDS} 輪工具呼叫上限，請不要再呼叫任何工具。請根據以上已執行的工具結果與圖表狀態，直接用繁體中文給出完整清楚的分析說明，並明確列出尚未完成的步驟（例如還沒繪製的週期），方便使用者接著下指令（若部分工具執行失敗，請誠實說明原因）。`,
    });
    const prevLen = accumulatedText.length;
    let addedSep = false;
    // 注意：歷史裡已有 tool_use / tool_result，Claude 等 API 要求請求中仍要帶 tools 定義，
    // 所以這裡沿用原本的 tools，只用文字指示模型不要再呼叫；若仍回傳工具呼叫則忽略。
    const summaryResult = await streamChatTurn({
      endpoint,
      systemPrompt,
      history: workingHistory,
      tools,
      signal,
      onThinkingDelta: (d) => {
        accumulatedThinking += d;
        onThinkingDelta?.(d);
      },
      onTextDelta: (d) => {
        if (prevLen > 0 && !addedSep && !accumulatedText.endsWith('\n\n')) {
          const sep = accumulatedText.endsWith('\n') ? '\n' : '\n\n';
          accumulatedText += sep;
          onTextDelta?.(sep);
          addedSep = true;
        }
        accumulatedText += d;
        onTextDelta?.(d);
      },
    });
    if (!String(summaryResult?.text || '').trim()) {
      const detail = describeEmptyTurn(summaryResult);
      const notice =
        `已達單次最多 ${MAX_TOOL_ROUNDS} 輪工具呼叫上限，模型沒有產生總結。` +
        detail +
        (detail.includes('繼續') ? '' : ' 可以輸入「繼續」讓 AI 接著完成剩下的步驟。');
      const sep = prevLen > 0 ? '\n\n' : '';
      accumulatedText += sep + notice;
      onTextDelta?.(sep + notice);
    }
  }

  // Pine Studio 自動編譯驗證與自我修復閉環
  if (mode === 'pine' && autoVerifyPine && !signal?.aborted) {
    const extracted = extractPineBlock(accumulatedText);
    if (extracted) {
      onPhase?.('驗證 Pine Script v6 編譯語法');
      let currentCode = extracted.code;
      let verified = false;

      for (let attempt = 0; attempt < 2; attempt++) {
        if (signal?.aborted) break;
        const staticErrs = staticPineSanityCheck(currentCode);
        let compileErrors = staticErrs;

        if (compileErrors.length === 0) {
          const checkId = `verify_${Date.now()}_${attempt}`;
          onToolStart?.({
            id: checkId,
            name: 'pine_check',
            label: attempt === 0 ? '自動檢查 Pine 編譯語法' : '重新驗證修復後腳本',
          });
          const checkRes = await execOnChart('pine_check', { source: currentCode });
          const facadeErrs = parseFacadeErrors(checkRes);

          if (facadeErrs === null) {
            // 若使用者未登入 TradingView 或端點暫時無法連線，退回靜態檢查通過
            onToolEnd?.({ id: checkId, name: 'pine_check', status: 'ok' });
            break;
          }
          if (facadeErrs.length === 0) {
            onToolEnd?.({ id: checkId, name: 'pine_check', status: 'ok' });
            verified = true;
            break;
          }
          compileErrors = facadeErrs;
          onToolEnd?.({ id: checkId, name: 'pine_check', status: 'error' });
        }

        // 若有編譯錯誤且尚有重試次數，自動請同一個 API 模型修復錯誤
        onPhase?.(`偵測到 ${compileErrors.length} 個編譯錯誤，AI 自動修復中`);
        const fixPrompt = buildErrorFixPrompt(currentCode, compileErrors, 'all');
        const fixTurn = await streamChatTurn({
          endpoint,
          systemPrompt: '你是 Pine Script v6 編譯錯誤修復專家。請只輸出完整可編譯的 Pine Script 程式碼。',
          history: [{ role: 'user', text: fixPrompt }],
          tools: [],
          signal,
        });

        const fixedBlock = extractPineBlock(fixTurn.text);
        const candidate = fixedBlock
          ? fixedBlock.code
          : (fixTurn.text || '').trim().replace(/^```[\w-]*\n?/, '').replace(/\n?```$/, '').trim();

        if (candidate && candidate.includes('//@version')) {
          currentCode = candidate;
          // 再跑一次最終驗證確認
          if (attempt === 1) {
            const finalCheck = await execOnChart('pine_check', { source: currentCode });
            const finalErrs = parseFacadeErrors(finalCheck);
            if (finalErrs && finalErrs.length === 0) verified = true;
          }
        } else {
          break;
        }
      }

      const fenceTag = verified ? '```pine-verified' : '```pine';
      const newBlock = `${fenceTag}\n${currentCode}\n\`\`\``;
      if (newBlock !== extracted.fullMatch) {
        accumulatedText = accumulatedText.replace(extracted.fullMatch, newBlock);
        onReplaceText?.(accumulatedText);
      }
    }
  }

  // 自我學習收尾：補記未呼叫 record_forecast 的倉位框、排程鏡像（失敗不影響本輪結果）
  if (learn) {
    try {
      await learn.finish();
    } catch (_) {
      /* ignore */
    }
  }

  onPhase?.('完成');
  return {
    text: accumulatedText,
    thinking: accumulatedThinking,
  };
}
