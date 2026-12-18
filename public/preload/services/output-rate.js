// 网关实时输出速率：流式协议通常只在最后返回 output_tokens，无法直接据此展示实时 TPS。
// 这里按流中的文本 / 推理 / 工具参数增量估算 token，并用短滑动窗口汇总所有并发流；
// 最终 usage 统计仍使用上游返回的精确值。
// 估算只用于 UI，不能写回 usage 统计，否则会和上游精确值重复计数。

const RATE_WINDOW_MS = 1000;
const MIN_RATE_SPAN_MS = 200;
// 单条请求平均输出速率用：相邻 Token 增量间隔超过该值视为等待（工具执行 / 网络停顿等），
// 整段不计入「纯 Token 输出耗时」；正常流式分片间隔远小于此值。
const OUTPUT_IDLE_GAP_MS = 1000;

// Anthropic 服务端工具（web_search / web_fetch / mcp 等）：客户端工具 `tool_use` 的参数本身也是
// 模型输出的 Token，不计等待；服务端工具块结束到结果 / 下一段输出之间才是工具执行时间。
const isServerToolUseBlock = (type) =>
  typeof type === "string" && type !== "tool_use" && type.endsWith("_tool_use");
const isServerToolResultBlock = (type) =>
  typeof type === "string" && type.endsWith("_tool_result");

// ASCII 按约 4 字符 / token，CJK 与其它非 ASCII 字符按 1 token 估算。
const estimateTokenCount = (value) => {
  if (typeof value !== "string" || !value) return 0;
  let ascii = 0;
  let wide = 0;
  for (const char of value) {
    if (char.codePointAt(0) <= 0x7f) ascii += 1;
    else wide += 1;
  }
  return wide + ascii / 4;
};

const contentTokenCount = (value) => {
  if (typeof value === "string") return estimateTokenCount(value);
  if (!Array.isArray(value)) return 0;
  return value.reduce((sum, item) => {
    if (typeof item === "string") return sum + estimateTokenCount(item);
    if (!item || typeof item !== "object") return sum;
    if (typeof item.text === "string") return sum + estimateTokenCount(item.text);
    if (typeof item.content === "string") return sum + estimateTokenCount(item.content);
    return sum;
  }, 0);
};

// 跨协议转换路径产出 canonical 事件。
const outputTokenDeltaFromCanonical = (event) => {
  if (!event) return 0;
  if (event.type === "text_delta" || event.type === "reasoning_delta" || event.type === "tool_delta") {
    return estimateTokenCount(event.delta);
  }
  return 0;
};

const chatDeltaTokens = (delta) => {
  if (!delta || typeof delta !== "object") return 0;
  let tokens = contentTokenCount(delta.content) +
    contentTokenCount(delta.reasoning_content) +
    contentTokenCount(delta.reasoning);
  if (delta.function_call && typeof delta.function_call.arguments === "string") {
    tokens += estimateTokenCount(delta.function_call.arguments);
  }
  for (const call of Array.isArray(delta.tool_calls) ? delta.tool_calls : []) {
    if (call && call.function && typeof call.function.arguments === "string") {
      tokens += estimateTokenCount(call.function.arguments);
    }
  }
  return tokens;
};

// SSE data JSON → 本次事件新增输出 token。兼容三种出站协议，只读取增量字段。
const outputTokenDeltaFromSseData = (payload) => {
  if (!payload || typeof payload !== "object") return 0;
  const type = payload.type || "";
  if (type === "content_block_delta") {
    const delta = payload.delta || {};
    if (delta.type === "text_delta") return estimateTokenCount(delta.text);
    if (delta.type === "thinking_delta") return estimateTokenCount(delta.thinking);
    if (delta.type === "input_json_delta") return estimateTokenCount(delta.partial_json);
    return 0;
  }
  if (type === "response.output_text.delta") return estimateTokenCount(payload.delta);
  if (type === "response.reasoning_summary_text.delta" || type === "response.reasoning_text.delta") {
    return estimateTokenCount(payload.delta);
  }
  if (type === "response.function_call_arguments.delta") return estimateTokenCount(payload.delta);

  let tokens = 0;
  for (const choice of Array.isArray(payload.choices) ? payload.choices : []) {
    tokens += chatDeltaTokens(choice && choice.delta);
  }
  return tokens;
};

// 服务端工具执行状态（SSE 原始事件）。返回 true/false 表示进入 / 离开工具执行等待，
// null 表示该事件不改变状态。客户端工具调用不在此列。
const RESPONSES_SERVER_TOOL_ITEMS = new Set([
  "web_search_call", "file_search_call", "code_interpreter_call", "computer_call",
  "image_generation_call", "mcp_call",
]);
const RESPONSES_TOOL_RUNNING_RE = /^response\.(?:web_search_call|file_search_call|code_interpreter_call|computer_call|image_generation_call|mcp_call)\.(?:in_progress|searching|interpreting|generating)$/;
const RESPONSES_TOOL_DONE_RE = /^response\.(?:web_search_call|file_search_call|code_interpreter_call|computer_call|image_generation_call|mcp_call)\.(?:completed|failed)$/;

const sseToolWaitState = (payload, blockTypes) => {
  if (!payload || typeof payload !== "object") return null;
  const type = payload.type || "";
  if (type === "content_block_start") {
    const block = payload.content_block || {};
    if (block.type) blockTypes.set(payload.index, block.type);
    if (isServerToolResultBlock(block.type)) return false;
  } else if (type === "content_block_stop") {
    const blockType = blockTypes.get(payload.index);
    blockTypes.delete(payload.index);
    if (isServerToolUseBlock(blockType)) return true;
  } else if (type === "message_delta" || type === "message_stop" || type === "error") {
    return false;
  } else if (typeof type === "string" && type.startsWith("response.")) {
    if (RESPONSES_TOOL_RUNNING_RE.test(type)) return true;
    if (RESPONSES_TOOL_DONE_RE.test(type)) return false;
    if (type === "response.output_item.added") {
      const item = payload.item || {};
      if (RESPONSES_SERVER_TOOL_ITEMS.has(item.type)) return true;
    } else if (type === "response.output_item.done") {
      const item = payload.item || {};
      if (RESPONSES_SERVER_TOOL_ITEMS.has(item.type)) return false;
    }
  }
  return null;
};

// 原样透传流没有 canonical 事件，按完整 SSE 帧旁路解析 data JSON。
// onToolWait(active) 可选：通知进入 / 离开服务端工具执行等待（仅供单请求平均速率扣除工具耗时）。
const createSseOutputTokenProbe = (onTokens, onToolWait) => {
  let buffer = "";
  let dataLines = [];
  let flushed = false;
  let toolWaiting = false;
  const blockTypes = new Map();
  const notifyToolWait = (next) => {
    if (toolWaiting === next) return;
    toolWaiting = next;
    if (typeof onToolWait === "function") onToolWait(next);
  };
  const emit = () => {
    if (!dataLines.length) return;
    const data = dataLines.join("\n");
    dataLines = [];
    if (!data || data === "[DONE]") return;
    try {
      const payload = JSON.parse(data);
      const waitState = sseToolWaitState(payload, blockTypes);
      if (waitState !== null) notifyToolWait(waitState);
      const tokens = outputTokenDeltaFromSseData(payload);
      if (tokens > 0) {
        notifyToolWait(false);
        if (typeof onTokens === "function") onTokens(tokens);
      }
    } catch (e) {
      /* 非 JSON / 异常帧不参与实时估算，转发与 usage 统计不受影响 */
    }
  };
  const consumeLine = (line) => {
    const text = line.endsWith("\r") ? line.slice(0, -1) : line;
    if (!text) {
      emit();
      return;
    }
    if (text.startsWith(":")) return;
    if (text.startsWith("data:")) dataLines.push(text.slice(5).replace(/^ /, ""));
  };
  return {
    push(text) {
      if (!text || flushed) return;
      buffer += text;
      let at;
      while ((at = buffer.indexOf("\n")) >= 0) {
        consumeLine(buffer.slice(0, at));
        buffer = buffer.slice(at + 1);
      }
    },
    flush() {
      if (flushed) return;
      flushed = true;
      if (buffer) consumeLine(buffer);
      buffer = "";
      emit();
    },
  };
};

// 所有并发流共享采样表。按最近一秒内收到的输出量计算 TPS；
// 首个样本滑出后只保留它作下一次分片的时间基准。
const createOutputRateMeter = () => {
  const samples = [];
  let total = 0;
  let lastRate = 0;
  const prune = (now) => {
    const cutoff = now - RATE_WINDOW_MS;
    // 保留一个已滑出窗口的样本作为下一次恢复输出的时间基准。
    while (samples.length > 1 && samples[0].time < cutoff) total -= samples.shift().tokens;
  };
  return {
    record(tokens, now = Date.now()) {
      const value = Number(tokens);
      if (!(value > 0)) return;
      prune(now);
      samples.push({ time: now, tokens: value });
      total += value;
    },
    rate(now = Date.now()) {
      prune(now);
      if (!samples.length) return lastRate;
      const latest = samples[samples.length - 1].time;
      const expired = samples.length > 1 && samples[0].time < now - RATE_WINDOW_MS;
      const oldest = expired ? samples[1] : samples[0];
      if (now - latest >= RATE_WINDOW_MS) return lastRate;
      if (latest - oldest.time > RATE_WINDOW_MS) return total - (expired ? samples[0].tokens : 0);
      const windowTokens = total - (expired ? samples[0].tokens : 0);
      const span = latest - oldest.time;
      lastRate = span < MIN_RATE_SPAN_MS ? (windowTokens * 1000) / MIN_RATE_SPAN_MS : (windowTokens * 1000) / span;
      return lastRate;
    },
    reset() {
      samples.length = 0;
      total = 0;
      lastRate = 0;
    },
  };
};

// 单条请求的「纯 Token 输出耗时」：只累计相邻 Token 增量之间的短间隔，
// 去掉首 Token 之前等待、超过 OUTPUT_IDLE_GAP_MS 的停顿，以及服务端工具执行等待。
// 返回 durationMs(fallbackMs)：没有可用的流式耗时（非流式 / 只有单块 / 全部被判定为等待）时，
// 非流式等无停顿场景退回总耗时，其余返回 null 让调用方不展示速率。
const createOutputTiming = () => {
  let firstAt = 0;
  let lastAt = 0;
  let activeMs = 0;
  let events = 0;
  let toolWaiting = false;
  let pausedAt = 0;
  let excludedGap = false;
  return {
    record(now = Date.now()) {
      events += 1;
      if (toolWaiting) {
        toolWaiting = false;
        if (pausedAt && now > pausedAt) excludedGap = true;
        pausedAt = 0;
        if (!firstAt) firstAt = now;
        lastAt = now;
        return;
      }
      if (!firstAt) {
        firstAt = now;
        lastAt = now;
        return;
      }
      const gap = now - lastAt;
      if (gap > 0) {
        if (gap <= OUTPUT_IDLE_GAP_MS) activeMs += gap;
        else excludedGap = true;
      }
      lastAt = now;
    },
    setToolWait(active, now = Date.now()) {
      if (active) {
        if (!toolWaiting) {
          toolWaiting = true;
          pausedAt = now;
        }
        return;
      }
      if (!toolWaiting) return;
      toolWaiting = false;
      if (pausedAt && now > pausedAt) {
        excludedGap = true;
        if (firstAt) lastAt = now;
      }
      pausedAt = 0;
    },
    firstTokenAt() {
      return firstAt;
    },
    durationMs(fallbackMs) {
      if (events === 0) {
        const fallback = Number(fallbackMs);
        return fallback > 0 ? fallback : null;
      }
      if (activeMs > 0) return activeMs;
      if (excludedGap) return null;
      const fallback = Number(fallbackMs);
      return fallback > 0 ? fallback : null;
    },
  };
};

module.exports = {
  estimateTokenCount,
  outputTokenDeltaFromCanonical,
  outputTokenDeltaFromSseData,
  createSseOutputTokenProbe,
  createOutputRateMeter,
  createOutputTiming,
  isServerToolUseBlock,
  isServerToolResultBlock,
};
