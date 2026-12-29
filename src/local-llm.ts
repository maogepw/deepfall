import { LlmAdapter, type GenerateOptions, type LlmModelInfo, type LlmResolvedModelInfo, type StreamChunk, type TokenUsage } from '@deepseek-ai/dsh-llm'
import type { Context } from '@deepseek-ai/cordis'
import { readFileSync } from 'node:fs'

// A self-contained LLM adapter that speaks the OpenAI chat/completions protocol
// directly against the user-configured endpoint (settings: 模型来源 → 自定义).
// Registered as provider route "deepfall-local" so custom mode never depends on
// the official adapter's baseURL config or on environment variables reaching the
// host. Image bytes come from the attachment store's host path; when unavailable
// the image is sent as placeholder text.

export const LOCAL_PROVIDER = 'deepfall-local'

export interface CustomEndpoint { baseUrl: string, apiKey: string }

interface WireMessage { role: string, content?: unknown, tool_calls?: unknown[], tool_call_id?: string }

function wireMessages(ctx: Context, options: GenerateOptions): WireMessage[] {
  const out: WireMessage[] = []
  const attachments = ctx.get('attachments') as { imageHostPath?(ref: unknown): string | undefined } | undefined
  for (const message of options.messages) {
    if (message.role === 'system') { out.push({ role: 'system', content: message.content }); continue }
    if (message.role === 'tool') {
      const text = message.content.filter(b => b.type === 'text').map(b => (b as { text: string }).text).join('')
      out.push({ role: 'tool', tool_call_id: message.toolCallId, content: text })
      continue
    }
    const content: unknown[] = []
    const toolCalls: Array<Record<string, unknown>> = []
    for (const block of message.content) {
      if (block.type === 'text') content.push({ type: 'text', text: block.text })
      else if (block.type === 'image') {
        const ref = (block as { attachment: { attachmentId: string } }).attachment
        const hostPath = attachments?.imageHostPath?.(ref)
        let sent = false
        if (hostPath) {
          try {
            const bytes = readFileSync(hostPath)
            content.push({ type: 'image_url', image_url: { url: `data:image/png;base64,${bytes.toString('base64')}` } })
            sent = true
          } catch { /* fall through to placeholder */ }
        }
        if (!sent) content.push({ type: 'text', text: `[image ${ref.attachmentId}]` })
      } else if (block.type === 'tool-call') toolCalls.push({ id: block.id, type: 'function', function: { name: block.name, arguments: block.arguments || '{}' } })
      else if (block.type === 'reasoning') { /* OpenAI endpoints ignore thinking blocks on the wire */ }
    }
    if (message.role === 'assistant' && toolCalls.length > 0) {
      out.push({ role: 'assistant', content: content.length > 0 ? content : null, tool_calls: toolCalls })
      continue
    }
    if (content.length > 0) out.push({ role: message.role, content })
  }
  return out
}

interface SseChunk {
  choices?: Array<{ delta?: { content?: string | null, tool_calls?: Array<{ index?: number, id?: string, function?: { name?: string, arguments?: string } }> }, finish_reason?: string | null }>
  usage?: { prompt_tokens?: number, completion_tokens?: number } | null
}

async function* streamMessages(endpoint: () => CustomEndpoint, ctx: Context, options: GenerateOptions): AsyncGenerator<StreamChunk> {
  const body: Record<string, unknown> = {
    model: options.model,
    stream: true,
    stream_options: { include_usage: true },
    messages: wireMessages(ctx, options),
  }
  if (options.tools?.length) body.tools = options.tools.map(t => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters ?? { type: 'object', properties: {} } } }))
  if (options.maxTokens) body.max_tokens = options.maxTokens
  console.error(`[deepfall-local] stream req tools=${options.tools?.length ?? 0} msgs=${Array.isArray(options.messages) ? options.messages.length : '?'}`)
  const url = `${endpoint().baseUrl.replace(/\/+$/, '')}/chat/completions`
  const headers: Record<string, string> = { 'Content-Type': 'application/json', accept: 'text/event-stream' }
  if (endpoint().apiKey) headers.Authorization = `Bearer ${endpoint().apiKey}`
  const res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body), signal: options.signal })
  if (!res.ok || res.body === null) throw new Error(`自定义模型服务返回 ${res.status}`)
  const usage: TokenUsage = { inputTokens: 0, outputTokens: 0 }
  const decoder = new TextDecoder()
  const tools = new Map<number, { id: string, name: string, args: string }>()
  let textOpen = false
  let buffer = ''
  let stop: Extract<StreamChunk, { type: 'finish' }>['reason'] | undefined
  for await (const chunk of res.body) {
    buffer += decoder.decode(chunk, { stream: true })
    let nl
    while ((nl = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, nl).trim()
      buffer = buffer.slice(nl + 1)
      if (!line.startsWith('data:')) continue
      const payload = line.slice(5).trim()
      if (payload === '[DONE]') continue
      let event: SseChunk
      try { event = JSON.parse(payload) as SseChunk } catch { continue }
      if (event.usage) {
        if (event.usage.prompt_tokens) usage.inputTokens = event.usage.prompt_tokens
        if (event.usage.completion_tokens) usage.outputTokens = event.usage.completion_tokens
      }
      const choice = event.choices?.[0]
      if (!choice) continue
      const delta = choice.delta
      if (delta?.content) {
        if (!textOpen) { textOpen = true; yield { type: 'block-start', index: 0, blockType: 'text' } }
        yield { type: 'text-delta', index: 0, text: delta.content }
      }
      for (const tc of delta?.tool_calls ?? []) {
        const idx = tc.index ?? 0
        const existing = tools.get(idx)
        if (tc.id) {
          if (existing) yield { type: 'block-end', index: idx, block: { type: 'tool-call', id: existing.id as never, name: existing.name, arguments: existing.args } }
          tools.set(idx, { id: tc.id, name: tc.function?.name ?? '', args: tc.function?.arguments ?? '' })
          yield { type: 'block-start', index: idx, blockType: 'tool-call' }
        } else {
          const b = tools.get(idx)
          if (b) {
            if (tc.function?.name) b.name += tc.function.name
            if (tc.function?.arguments) { b.args += tc.function.arguments; yield { type: 'tool-call-delta', index: idx, id: b.id as never, name: b.name, argumentsDelta: tc.function.arguments } }
          }
        }
      }
      if (choice.finish_reason) {
        stop = choice.finish_reason === 'tool_calls' ? { kind: 'tool-calls' } : choice.finish_reason === 'length' ? { kind: 'max-tokens' } : { kind: 'stop' }
      }
    }
  }
  if (textOpen) yield { type: 'block-end', index: 0, block: { type: 'text', text: '' } }
  for (const [idx, b] of tools) yield { type: 'block-end', index: idx, block: { type: 'tool-call', id: b.id as never, name: b.name, arguments: b.args } }
  yield ({ type: 'usage', usage })
  console.error(`[deepfall-local] stream end stop=${JSON.stringify(stop ?? null)}`)
  if (stop) yield ({ type: 'finish', reason: stop })
}

export async function probeModels(endpoint: CustomEndpoint): Promise<string[]> {
  const headers: Record<string, string> = { accept: 'application/json' }
  if (endpoint.apiKey) headers.Authorization = `Bearer ${endpoint.apiKey}`
  const res = await fetch(`${endpoint.baseUrl.replace(/\/+$/, '')}/models`, { headers, signal: AbortSignal.timeout(4000) })
  if (!res.ok) throw new Error(`模型列表返回 ${res.status}`)
  const body = await res.json() as { data?: Array<{ id?: string }> }
  return (body.data ?? []).map(m => m.id).filter((id): id is string => !!id)
}

class LocalLlmAdapter extends LlmAdapter {
  constructor(private readonly ctx: Context, private readonly endpoint: () => CustomEndpoint) { super() }
  override providerInfo(provider: string) {
    return { id: provider, name: '自定义模型' }
  }
  override async listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    try {
      return (await probeModels(this.endpoint())).map(id => ({ provider, id, name: id, inputModalities: ['text', 'image'] as const }))
    } catch { return [] }
  }
  override async resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return { provider, id: model, name: model, inputModalities: ['text', 'image'] }
  }
  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    yield* streamMessages(this.endpoint, this.ctx, options)
  }
}

export function installLocalLlm(ctx: Context, endpoint: () => CustomEndpoint) {
  ctx.llm.registerAdapter([LOCAL_PROVIDER], new LocalLlmAdapter(ctx, endpoint))
}
