// src/local-llm.ts
import { LlmAdapter } from "@deepseek-ai/dsh-llm";
import { readFileSync } from "node:fs";
var LOCAL_PROVIDER = "deepfall-local";
var proxyUrl = () => process.env.DEEPFALL_LOCAL_BASE_URL?.trim() || "http://127.0.0.1:8787";
function wireMessages(ctx, options) {
  const out = [];
  const attachments = ctx.get("attachments");
  for (const message of options.messages) {
    if (message.role === "tool") {
      const text = message.content.filter((b) => b.type === "text").map((b) => b.text).join("");
      out.push({ role: "user", content: [{ type: "tool_result", tool_use_id: message.toolCallId, content: text }] });
      continue;
    }
    const content = [];
    for (const block of message.content) {
      if (block.type === "text") content.push({ type: "text", text: block.text });
      else if (block.type === "image") {
        const ref = block.attachment;
        const hostPath = attachments?.imageHostPath?.(ref);
        let sent = false;
        if (hostPath) {
          try {
            const bytes = readFileSync(hostPath);
            content.push({ type: "image", source: { type: "base64", media_type: "image/png", data: bytes.toString("base64") } });
            sent = true;
          } catch {
          }
        }
        if (!sent) content.push({ type: "text", text: `[image ${ref.attachmentId}]` });
      } else if (block.type === "tool-call") content.push({ type: "tool_use", id: block.id, name: block.name, input: JSON.parse(block.arguments || "{}") });
      else if (block.type === "reasoning") content.push({ type: "thinking", thinking: block.text });
    }
    if (content.length > 0) out.push({ role: message.role, content });
  }
  return out;
}
async function* streamMessages(ctx, options) {
  const body = {
    model: options.model,
    stream: true,
    messages: wireMessages(ctx, options)
  };
  if (options.system) body.system = options.system;
  if (options.tools?.length) body.tools = options.tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.parameters ?? { type: "object", properties: {} } }));
  if (options.maxTokens) body.max_tokens = options.maxTokens;
  const res = await fetch(`${proxyUrl().replace(/\/+$/, "")}/messages`, {
    method: "POST",
    headers: { "Content-Type": "application/json", accept: "text/event-stream" },
    body: JSON.stringify(body),
    signal: options.signal
  });
  if (!res.ok || res.body === null) throw new Error(`\u672C\u5730\u6A21\u578B\u670D\u52A1\u8FD4\u56DE ${res.status}`);
  const usage = { inputTokens: 0, outputTokens: 0 };
  const decoder = new TextDecoder();
  let buffer = "";
  let stop;
  let closed = false;
  for await (const chunk of res.body) {
    buffer += decoder.decode(chunk, { stream: true });
    let nl;
    while ((nl = buffer.indexOf("\n\n")) !== -1) {
      const frame = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 2);
      const line = frame.split("\n").find((l) => l.startsWith("data: "));
      if (!line) continue;
      const event = JSON.parse(line.slice(6));
      if (event.type === "message_start") {
        const u = event.message?.usage;
        if (u?.input_tokens) usage.inputTokens = u.input_tokens;
      } else if (event.type === "content_block_start" && event.content_block) {
        yield { type: "block-start", index: event.index ?? 0, blockType: event.content_block.type === "tool_use" ? "tool-call" : "text" };
      } else if (event.type === "content_block_delta" && event.delta) {
        if (event.delta.type === "text_delta" && event.delta.text) yield { type: "text-delta", index: event.index ?? 0, text: event.delta.text };
        else if (event.delta.type === "input_json_delta" && event.delta.partial_json) yield { type: "tool-call-delta", index: event.index ?? 0, id: "", argumentsDelta: event.delta.partial_json };
      } else if (event.type === "content_block_stop") {
        yield { type: "block-end", index: event.index ?? 0, block: { type: "text", text: "" } };
      } else if (event.type === "message_delta") {
        if (event.usage?.output_tokens) usage.outputTokens = event.usage.output_tokens;
        if (event.delta?.stop_reason) {
          const reason = event.delta.stop_reason;
          stop = reason === "tool_use" ? { kind: "tool-calls" } : reason === "max_tokens" ? { kind: "max-tokens" } : { kind: "stop" };
        }
      } else if (event.type === "message_stop") {
        closed = true;
      }
    }
    if (closed) break;
  }
  yield { type: "usage", usage };
  if (stop) yield { type: "finish", reason: stop };
}
var LocalLlmAdapter = class extends LlmAdapter {
  constructor(ctx) {
    super();
    this.ctx = ctx;
  }
  ctx;
  providerInfo(provider) {
    return { id: provider, name: "\u672C\u5730\u6A21\u578B" };
  }
  async listModels(provider) {
    try {
      const res = await fetch(`${proxyUrl().replace(/\/+$/, "")}/models`, { signal: AbortSignal.timeout(2e3) });
      if (!res.ok) return [];
      const body = await res.json();
      return (body.data ?? []).filter((m) => m.id).map((m) => ({ provider, id: m.id, name: m.id, inputModalities: ["text", "image"] }));
    } catch {
      return [];
    }
  }
  async resolveModel(provider, model) {
    return { provider, id: model, name: model, inputModalities: ["text", "image"] };
  }
  async *stream(options) {
    yield* streamMessages(this.ctx, options);
  }
};
function installLocalLlm(ctx) {
  ctx.llm.registerAdapter([LOCAL_PROVIDER], new LocalLlmAdapter(ctx));
}
export {
  LOCAL_PROVIDER,
  installLocalLlm
};
