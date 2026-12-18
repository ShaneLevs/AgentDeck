// 自动网关 · Responses 入站/出站 custom tool 兼容（仅用于需要降级的 openai-responses 上游）
// Codex 会按模型目录里的 apply_patch_tool_type: freeform 发送 type: "custom" 的自由格式工具，
// 但部分 Responses 中转（CommandCode / wylon 等）只接受 type: "function"，直接透传会被 400 拒绝。
// 这里在网关出站方向做双向翻译：
//   请求 tools: custom → function（单个 input 字符串字段承载原自由文本）
//   请求 input: custom_tool_call / custom_tool_call_output → function_call / function_call_output
//   响应：function_call / arguments JSON → custom_tool_call / input 自由文本（非流式与 SSE 同一套规则）
// 只对「请求里确实含 custom tool」且上游需要降级的请求启用；支持原生 custom tool 的供应商
// （如 DeepSeek 官方）继续原样直通，不丢 grammar 约束。

const { rewriteModelInObject } = require("./model-alias");

const CUSTOM_INPUT_FIELD = "input";

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

const listInputItems = (input) => {
  if (Array.isArray(input)) return input;
  if (isObject(input)) return [input];
  return [];
};

// 请求里哪些工具名是 custom 工具；历史里的 custom_tool_call 也要计入，
// 这样只带历史、没有重新声明 tools 的请求同样能识别出需要转换。
const analyzeCustomTools = (body) => {
  const names = new Set();
  let hasCustomTools = false;
  let hasExtraTools = false;
  if (Array.isArray(body && body.tools)) {
    for (const tool of body.tools) {
      if (!isObject(tool) || typeof tool.type !== "string") continue;
      if (tool.type !== "function" && tool.type !== "custom") hasExtraTools = true;
      if (tool.type !== "custom") continue;
      hasCustomTools = true;
      if (typeof tool.name === "string" && tool.name) names.add(tool.name);
    }
  }
  let hasCustomHistory = false;
  for (const item of listInputItems(body && body.input)) {
    if (!isObject(item)) continue;
    if (item.type === "custom_tool_call" || item.type === "custom_tool_call_output") {
      hasCustomHistory = true;
      if (item.type === "custom_tool_call" && typeof item.name === "string" && item.name) names.add(item.name);
    }
  }
  return { names, hasCustomTools, hasCustomHistory, hasExtraTools };
};

const needsCustomToolAdaptation = (body) => {
  const info = analyzeCustomTools(body);
  return info.hasCustomTools || info.hasCustomHistory;
};

const hasExtraResponsesTools = (body) => analyzeCustomTools(body).hasExtraTools;

// 上游 function_call.arguments（JSON 字符串）→ 原 freeform 文本。
// 兼容模型没按 schema 包装的情况：解析失败或找不到字符串字段时把原参数文本当 freeform 输入，
// 让 apply_patch 自己报错给模型重试，而不是在网关这里静默吞掉内容。
const extractTextFromObject = (obj) => {
  if (!isObject(obj)) return "";
  for (const key of [CUSTOM_INPUT_FIELD, "patch", "content", "text", "value"]) {
    if (typeof obj[key] === "string") return obj[key];
  }
  const stringValues = Object.values(obj).filter((v) => typeof v === "string");
  if (stringValues.length === 1) return stringValues[0];
  return null;
};

const extractCustomToolInput = (rawArguments) => {
  if (typeof rawArguments !== "string") {
    if (isObject(rawArguments)) {
      const picked = extractTextFromObject(rawArguments);
      if (typeof picked === "string") return picked;
      return JSON.stringify(rawArguments);
    }
    return rawArguments == null ? "" : String(rawArguments);
  }
  const text = rawArguments;
  if (!text.trim()) return "";
  try {
    const parsed = JSON.parse(text);
    if (typeof parsed === "string") return parsed;
    if (isObject(parsed)) {
      const picked = extractTextFromObject(parsed);
      if (typeof picked === "string") return picked;
    }
  } catch (e) {
    /* 裸 freeform 文本（模型未按 JSON 包装） */
  }
  return text;
};

const customToolToFunction = (tool) => {
  const { format: _format, ...rest } = tool;
  const hint =
    "Compatibility note: this function represents a freeform tool. " +
    "Put the complete raw freeform input text (for apply_patch, the full patch starting with *** Begin Patch) " +
    "in the `input` string field, not as raw arguments.";
  const description = typeof tool.description === "string" && tool.description
    ? `${tool.description}\n\n${hint}`
    : hint;
  return {
    ...rest,
    type: "function",
    name: tool.name,
    description,
    strict: false,
    parameters: {
      type: "object",
      properties: {
        [CUSTOM_INPUT_FIELD]: {
          type: "string",
          description: "The complete raw freeform input text.",
        },
      },
      required: [CUSTOM_INPUT_FIELD],
      additionalProperties: false,
    },
  };
};

const adaptInputItem = (item) => {
  if (!isObject(item)) return { item, changed: false };
  if (item.type === "custom_tool_call" && typeof item.name === "string" && item.name) {
    const { input, ...rest } = item;
    return {
      item: {
        ...rest,
        type: "function_call",
        arguments: JSON.stringify({ [CUSTOM_INPUT_FIELD]: typeof input === "string" ? input : input == null ? "" : String(input) }),
      },
      changed: true,
    };
  }
  if (item.type === "custom_tool_call_output") {
    return { item: { ...item, type: "function_call_output" }, changed: true };
  }
  return { item, changed: false };
};

// 请求体降级：custom tools → function tools；历史 custom_tool_call(_output) → function_call(_output)。
// 没有 custom 工具 / 历史时返回 null（调用方继续原样直通）。
// 返回 names 用原 custom 工具名集合；响应方向据此判断哪些 function_call 需要翻译回 custom_tool_call。
const downgradeCustomToolsRequest = (body) => {
  if (!isObject(body)) return null;
  const info = analyzeCustomTools(body);
  if (!info.hasCustomTools && !info.hasCustomHistory) return null;
  let changed = false;
  const next = { ...body };

  if (Array.isArray(body.tools)) {
    const tools = body.tools.map((tool) => {
      if (isObject(tool) && tool.type === "custom" && typeof tool.name === "string" && tool.name) {
        changed = true;
        return customToolToFunction(tool);
      }
      return tool;
    });
    next.tools = tools;
  }

  if (Array.isArray(body.input) || isObject(body.input)) {
    if (Array.isArray(body.input)) {
      next.input = body.input.map((item) => {
        const res = adaptInputItem(item);
        if (res.changed) changed = true;
        return res.item;
      });
    } else {
      const res = adaptInputItem(body.input);
      if (res.changed) {
        next.input = res.item;
        changed = true;
      }
    }
  }

  if (isObject(body.tool_choice) && body.tool_choice.type === "custom") {
    next.tool_choice = { ...body.tool_choice, type: "function" };
    changed = true;
  }

  if (!changed) return null;
  return { body: next, names: [...info.names] };
};

// Responses 里的非 function/custom 工具（Codex 的 tool_search / web_search 等内建工具）：
// 部分中转只收 function 工具（CommandCode 等），遇到 400 时整项去掉再重试。
const stripUnsupportedToolsRequest = (body) => {
  if (!isObject(body) || !Array.isArray(body.tools)) return null;
  let changed = false;
  const tools = body.tools.filter((tool) => {
    if (!isObject(tool) || typeof tool.type !== "string") return true;
    if (tool.type === "function" || tool.type === "custom") return true;
    changed = true;
    return false;
  });
  if (!changed) return null;
  const next = { ...body, tools };
  if (isObject(body.tool_choice) && typeof body.tool_choice.type === "string" && body.tool_choice.type !== "function" && body.tool_choice.type !== "custom") {
    next.tool_choice = "auto";
  }
  return { body: next };
};

// 单个 Responses output item：function_call（名字在 names 内）→ custom_tool_call
const adaptOutputItem = (item, names) => {
  if (!isObject(item)) return { item, changed: false };
  if (item.type !== "function_call" || !names.has(item.name)) return { item, changed: false };
  const { arguments: rawArguments, input: _input, ...rest } = item;
  return {
    item: {
      ...rest,
      type: "custom_tool_call",
      input: extractCustomToolInput(rawArguments),
    },
    changed: true,
  };
};

const adaptResponseOutputArray = (holder, names) => {
  if (!isObject(holder) || !Array.isArray(holder.output)) return false;
  let changed = false;
  holder.output = holder.output.map((item) => {
    const res = adaptOutputItem(item, names);
    if (res.changed) changed = true;
    return res.item;
  });
  return changed;
};

const adaptResponseEventPayload = (payload, names) => {
  let changed = false;
  if (isObject(payload.response)) {
    if (adaptResponseOutputArray(payload.response, names)) changed = true;
  }
  if (Array.isArray(payload.output)) {
    if (adaptResponseOutputArray(payload, names)) changed = true;
  }
  return changed;
};

const toNameSet = (names) => (names instanceof Set ? names : new Set(Array.isArray(names) ? names : []));

// 非流式响应体改写：先做 custom tool 翻译，再按需改写响应 model（映射模式）。
// 解析失败 / 非 JSON / 没有变化时返回原文，调用方不用再判断错误体。
const rewriteResponsesJson = (text, names, displayModel) => {
  if (typeof text !== "string" || !text) return text;
  const head = text.trimStart()[0];
  if (head !== "{") return text;
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    return text;
  }
  const nameSet = toNameSet(names);
  let changed = adaptResponseEventPayload(parsed, nameSet);
  if (displayModel && rewriteModelInObject(parsed, displayModel)) changed = true;
  return changed ? JSON.stringify(parsed) : text;
};

// SSE 流式改写器：按行缓冲，只重建需要改写的 SSE 帧；其他帧尽量原样透传。
// 上游 function_call 参数是 JSON 分片，第一版先缓存完整 arguments，等 done / output_item.done 时
// 再一次性解析成 freeform input，发出 custom_tool_call_input.delta + .done，避免增量解 JSON 的边界问题。
const createResponsesToolSseRewriter = ({ customToolNames, displayModel }) => {
  const names = toNameSet(customToolNames);
  const customItemIds = new Set(); // output_item.added 已确认属于 custom 工具的上游 item id
  const rawArgsByItemId = new Map();
  const inputDoneIds = new Set();
  let pending = "";
  let frameLines = [];
  let frameEvent = "";
  let frameData = [];
  let seqEnabled = false;
  let nextSeq = 0;

  const finishFrame = (frames) => {
    if (!frameLines.length) {
      frameEvent = "";
      frameData = [];
      return;
    }
    const rawFrame = frameLines.join("\n") + "\n\n";
    const lines = frameLines;
    const eventName = frameEvent;
    const dataText = frameData.join("\n");
    frameLines = [];
    frameEvent = "";
    frameData = [];
    if (!dataText || dataText.trim()[0] !== "{") {
      frames.push(rawFrame);
      return;
    }
    let payload;
    try {
      payload = JSON.parse(dataText);
    } catch (e) {
      frames.push(rawFrame);
      return;
    }
    if (!isObject(payload)) {
      frames.push(rawFrame);
      return;
    }
    try {
      if (Object.prototype.hasOwnProperty.call(payload, "sequence_number")) seqEnabled = true;
      const type = typeof payload.type === "string" && payload.type ? payload.type : eventName;
      const emit = (name, data) => {
        // 删掉了参数分片并插入了 custom_input 事件：按出站顺序重排 sequence_number，
        // 保证 inserted 事件编号和后续事件连续不冲突（上游没带该字段时保持原样不加）。
        if (seqEnabled) data.sequence_number = nextSeq++;
        if (displayModel) rewriteModelInObject(data, displayModel);
        const evName = name || data.type || eventName;
        frames.push(`event: ${evName}\ndata: ${JSON.stringify(data)}\n\n`);
      };
      const emitCustomInputDone = (itemId, outputIndex, input) => {
        if (!inputDoneIds.has(itemId)) {
          inputDoneIds.add(itemId);
          if (input) {
            emit("response.custom_tool_call_input.delta", {
              type: "response.custom_tool_call_input.delta",
              item_id: itemId,
              output_index: outputIndex,
              delta: input,
            });
          }
          emit("response.custom_tool_call_input.done", {
            type: "response.custom_tool_call_input.done",
            item_id: itemId,
            output_index: outputIndex,
            input,
          });
        }
      };

      if (type === "response.output_item.added" && isObject(payload.item)) {
        const item = payload.item;
        if (item.type === "function_call" && names.has(item.name)) {
          if (item.id) customItemIds.add(item.id);
          if (item.id) rawArgsByItemId.set(item.id, typeof item.arguments === "string" ? item.arguments : "");
          const { arguments: rawArgs, input: _input, ...rest } = item;
          payload.item = {
            ...rest,
            type: "custom_tool_call",
            input: typeof rawArgs === "string" && rawArgs.trim() ? extractCustomToolInput(rawArgs) : "",
          };
        }
        emit(eventName || type, payload);
        return;
      }

      if (type === "response.function_call_arguments.delta") {
        if (payload.item_id && customItemIds.has(payload.item_id)) {
          rawArgsByItemId.set(payload.item_id, (rawArgsByItemId.get(payload.item_id) || "") + (typeof payload.delta === "string" ? payload.delta : ""));
          return; // 参数分片先缓存，不发给客户端
        }
        emit(eventName || type, payload);
        return;
      }

      if (type === "response.function_call_arguments.done") {
        if (payload.item_id && customItemIds.has(payload.item_id)) {
          const raw = typeof payload.arguments === "string" && payload.arguments ? payload.arguments : rawArgsByItemId.get(payload.item_id) || "";
          emitCustomInputDone(payload.item_id, payload.output_index || 0, extractCustomToolInput(raw));
          return;
        }
        emit(eventName || type, payload);
        return;
      }

      if (type === "response.output_item.done" && isObject(payload.item)) {
        const item = payload.item;
        const isCustom = item.type === "function_call" && names.has(item.name);
        if (isCustom) {
          const raw = typeof item.arguments === "string" && item.arguments ? item.arguments : rawArgsByItemId.get(item.id) || "";
          const input = extractCustomToolInput(raw);
          if (item.id) emitCustomInputDone(item.id, payload.output_index || 0, input);
          const { arguments: _rawArgs, input: _input, ...rest } = item;
          payload.item = {
            ...rest,
            type: "custom_tool_call",
            input,
          };
        }
        emit(eventName || type, payload);
        return;
      }

      // response.created / completed / incomplete / failed：response.output 数组里的 function_call 同步翻译
      if (adaptResponseEventPayload(payload, names)) {
        emit(eventName || type, payload);
        return;
      }

      emit(eventName || type, payload);
    } catch (e) {
      frames.push(rawFrame);
    }
  };

  const feedLine = (line, frames) => {
    const clean = line.endsWith("\r") ? line.slice(0, -1) : line;
    if (clean === "") {
      finishFrame(frames);
      return;
    }
    frameLines.push(clean);
    if (clean.startsWith("event:")) frameEvent = clean.slice(6).trim();
    else if (clean.startsWith("data:")) frameData.push(clean.slice(5).replace(/^ /, ""));
  };

  return {
    push(chunk) {
      if (typeof chunk !== "string" || !chunk) return "";
      pending += chunk;
      const frames = [];
      let idx;
      while ((idx = pending.indexOf("\n")) !== -1) {
        const line = pending.slice(0, idx);
        pending = pending.slice(idx + 1);
        feedLine(line, frames);
      }
      return frames.join("");
    },
    flush() {
      const frames = [];
      if (pending) {
        const rest = pending;
        pending = "";
        feedLine(rest, frames);
      }
      // 尾部帧可能没有空行收尾：强制收尾
      if (frameLines.length) finishFrame(frames);
      return frames.join("");
    },
  };
};

module.exports = {
  CUSTOM_INPUT_FIELD,
  analyzeCustomTools,
  needsCustomToolAdaptation,
  hasExtraResponsesTools,
  extractCustomToolInput,
  downgradeCustomToolsRequest,
  stripUnsupportedToolsRequest,
  adaptOutputItem,
  rewriteResponsesJson,
  createResponsesToolSseRewriter,
};
