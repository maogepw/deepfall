import fs from 'node:fs'
// Messages → OpenAI proxy.
//
// DSH's dsh-llm-deepseek adapter speaks the DeepSeek Messages protocol (an
// Anthropic-style /messages endpoint with SSE). Local runtimes such as Ollama
// only speak OpenAI /chat/completions. This tiny dependency-free server sits
// between them: it accepts Messages requests on its own port, converts them to
// OpenAI chat-completions calls against the backend, and converts the OpenAI
// SSE stream back into Anthropic-style SSE events.
//
// Environment:
//   PROXY_PORT            listen port, default 8787
//   OPENAI_BASE_URL       backend root, default http://127.0.0.1:11434/v1
//   OPENAI_API_KEY        backend key, optional (Ollama ignores it)
//   PROXY_MODEL           model id advertised on /models, default qwen3-vl
//   PROXY_CONTEXT_WINDOW  advertised context window, default 32768
//   PROXY_MAX_OUTPUT      advertised max output tokens, default 8192

import { createServer } from 'node:http'

const PORT = Number(process.env.PROXY_PORT ?? 8787)
const BASE = (process.env.OPENAI_BASE_URL ?? 'http://10.123.0.2:8085/v1').replace(/\/+$/, '')
const KEY = process.env.OPENAI_API_KEY ?? 'sk-CHANGE-ME'
const MODEL = process.env.PROXY_MODEL ?? 'qwen4-35b-a3b-unbound'
const CONTEXT_WINDOW = Number(process.env.PROXY_CONTEXT_WINDOW ?? 32768)
const MAX_OUTPUT = Number(process.env.PROXY_MAX_OUTPUT ?? 8192)

const json = (res, status, body) => {
  res.writeHead(status, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify(body))
}

const readBody = async (req) => {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
}

// ---- request conversion: Anthropic Messages body → OpenAI chat body ----

function imageBlockToOpenAI(block) {
  const source = block.source ?? {}
  if (source.type === 'base64') {
    return { type: 'image_url', image_url: { url: `data:${source.media_type ?? 'image/png'};base64,${source.data}` } }
  }
  if (source.type === 'url') return { type: 'image_url', image_url: { url: source.url } }
  throw new Error(`unsupported image source type ${source.type}`)
}

function convertMessages(body) {
  const out = []
  if (typeof body.system === 'string' && body.system) out.push({ role: 'system', content: body.system })
  else if (Array.isArray(body.system)) {
    const text = body.system.map(b => (b.type === 'text' ? b.text : '')).filter(Boolean).join('\n\n')
    if (text) out.push({ role: 'system', content: text })
  }
  for (const message of body.messages ?? []) {
    const role = message.role
    const blocks = Array.isArray(message.content) ? message.content : [{ type: 'text', text: String(message.content ?? '') }]
    if (role === 'user') {
      const content = []
      const toolResults = []
      for (const block of blocks) {
        if (block.type === 'text') { if (block.text) content.push({ type: 'text', text: block.text }) }
        else if (block.type === 'image') content.push(imageBlockToOpenAI(block))
        else if (block.type === 'tool_result') {
          const text = typeof block.content === 'string' ? block.content
            : Array.isArray(block.content) ? block.content.map(b => (b.type === 'text' ? b.text : '')).join('')
            : ''
          const images = Array.isArray(block.content) ? block.content.filter(b => b.type === 'image') : []
          plog(`tool_result id=${block.tool_use_id} image=${images.length} textlen=${text.length}`)
          if (images.length > 0) {
            const parts = []
            if (text) parts.push({ type: 'text', text })
            for (const img of images) parts.push(imageBlockToOpenAI(img))
            toolResults.push({ role: 'tool', tool_call_id: block.tool_use_id, content: parts })
          } else {
            toolResults.push({ role: 'tool', tool_call_id: block.tool_use_id, content: text || '(no output)' })
          }
        }
      }
      if (content.length > 0) out.push({ role: 'user', content })
      out.push(...toolResults)
    } else if (role === 'assistant') {
      const text = blocks.filter(b => b.type === 'text').map(b => b.text).join('')
      plog(`assistant tool_use: ${blocks.filter(b => b.type === 'tool_use').map(b => b.name + '(' + JSON.stringify(b.input ?? {}).slice(0, 80) + ')').join(', ') || '-'}`); const toolCalls = blocks.filter(b => b.type === 'tool_use').map(b => ({
        type: 'function', id: b.id, function: { name: b.name, arguments: JSON.stringify(b.input ?? {}) },
      }))
      const message = { role: 'assistant' }
      if (text) message.content = text
      if (toolCalls.length > 0) { message.content = message.content ?? ''; message.tool_calls = toolCalls }
      out.push(message)
    } else if (role === 'system') {
      const text = blocks.map(b => (b.type === 'text' ? b.text : '')).join('\n\n')
      if (text) out.push({ role: 'system', content: text })
    }
  }
  return out
}

function convertTools(body) {
  if (!Array.isArray(body.tools) || body.tools.length === 0) return undefined
  return body.tools.map(tool => ({
    type: 'function',
    function: { name: tool.name, description: tool.description ?? '', parameters: tool.input_schema ?? { type: 'object', properties: {} } },
  }))
}

function toOpenAI(body) {
  const openai = {
    model: body.model || MODEL,
    messages: convertMessages(body),
    stream: body.stream !== false,
  }
  const tools = convertTools(body)
  if (tools) openai.tools = tools
  if (body.max_tokens) openai.max_tokens = body.max_tokens
  if (body.temperature !== undefined) openai.temperature = body.temperature
  return openai
}

// ---- response conversion: OpenAI SSE → Anthropic Messages SSE ----

const plog = (msg) => { try { fs.appendFileSync(new URL('./proxy.log', import.meta.url), `[${new Date().toISOString()}] ${msg}
`) } catch {} };

const sseEvent = (res, event) => {
  res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
}

function messageId() {
  return 'msg_' + Math.random().toString(36).slice(2, 12)
}

async function streamOpenAIToMessages(upstream, res, model) {
  const id = messageId()
  sseEvent(res, {
    type: 'message_start',
    message: { id, type: 'message', role: 'assistant', content: [], model, stop_reason: null, usage: { input_tokens: 0, output_tokens: 0 } },
  })
  let nextIndex = 0
  const openBlocks = new Map() // tool-call slot index → block index
  let stopReason = 'end_turn'
  let usageOut = 0
  const decoder = new TextDecoder()
  let buffer = ''
  let ended = false

  const closeBlock = async (index) => {
    const open = openBlocks.get(index)
    if (open === undefined) return
    openBlocks.delete(index)
    sseEvent(res, { type: 'content_block_stop', index })
  }

  plog(`stream start model=${model}`);
  for await (const chunk of upstream.body) {
    buffer += decoder.decode(chunk, { stream: true })
    let newline
    while ((newline = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, newline).trim()
      buffer = buffer.slice(newline + 1)
      if (!line.startsWith('data:')) continue
      const data = line.slice(5).trim()
      if (data === '[DONE]') { ended = true; break }
      let parsed
      try { parsed = JSON.parse(data) } catch { continue }
      if (parsed.usage?.completion_tokens) usageOut = parsed.usage.completion_tokens
      const choice = parsed.choices?.[0]
      if (!choice) continue
      const delta = choice.delta ?? {}
      if (delta.content) { plog(`text len=${delta.content.length}`)
        if (!openBlocks.has('text')) {
          const index = nextIndex++
          openBlocks.set('text', index)
          sseEvent(res, { type: 'content_block_start', index, content_block: { type: 'text', text: '' } })
        }
        sseEvent(res, { type: 'content_block_delta', index: openBlocks.get('text'), delta: { type: 'text_delta', text: delta.content } })
      }
      for (const toolCall of delta.tool_calls ?? []) {
        const slot = toolCall.index ?? 0
        if (!openBlocks.has(slot)) {
          const index = nextIndex++
          openBlocks.set(slot, index)
          sseEvent(res, {
            type: 'content_block_start', index,
            content_block: { type: 'tool_use', id: toolCall.id ?? `call_${slot}`, name: toolCall.function?.name ?? '', input: {} },
          })
        }
        const args = toolCall.function?.arguments
        if (args) { sseEvent(res, { type: 'content_block_delta', index: openBlocks.get(slot), delta: { type: 'input_json_delta', partial_json: args } }); plog(`delta slot=${slot} len=${args.length}`) }
      }
      if (choice.finish_reason) stopReason = choice.finish_reason === 'tool_calls' ? 'tool_use' : 'end_turn'
    }
    if (ended) break
  }

  for (const [, index] of openBlocks) await closeBlock(index)
  sseEvent(res, { type: 'message_delta', delta: { stop_reason: stopReason }, usage: { output_tokens: usageOut } })
  sseEvent(res, { type: 'message_stop' })
  plog(`stream end stop=${stopReason}`)
  res.end()
}

async function nonStreamOpenAIToMessages(upstream, res, model) {
  const parsed = await upstream.json()
  const choice = parsed.choices?.[0] ?? {}
  const content = []
  if (choice.message?.content) content.push({ type: 'text', text: choice.message.content })
  for (const toolCall of choice.message?.tool_calls ?? []) {
    let input = {}
    try { input = JSON.parse(toolCall.function.arguments || '{}') } catch { input = {} }
    content.push({ type: 'tool_use', id: toolCall.id, name: toolCall.function.name, input })
  }
  json(res, 200, {
    id: messageId(), type: 'message', role: 'assistant', model, content,
    stop_reason: choice.finish_reason === 'tool_calls' ? 'tool_use' : 'end_turn',
    usage: { input_tokens: parsed.usage?.prompt_tokens ?? 0, output_tokens: parsed.usage?.completion_tokens ?? 0 },
  })
}

// ---- server ----

const server = createServer(async (req, res) => {
  console.log(new Date().toISOString(), req.method, req.url);
  const url = new URL(req.url, `http://localhost:${PORT}`)
  try {
    if (req.method === 'GET' && url.pathname === '/models') {
      return json(res, 200, {
        data: [{
          id: MODEL, name: MODEL,
          input_modalities: ['text', 'image'], output_modalities: ['text'],
          context_window: CONTEXT_WINDOW, max_output_tokens: MAX_OUTPUT,
          api_capabilities: { anthropic_messages: {} },
        }],
      })
    }
    if (req.method === 'POST' && url.pathname === '/messages') {
      const body = await readBody(req)
      const openai = toOpenAI(body)
      const headers = { 'Content-Type': 'application/json' }
      if (KEY) headers.Authorization = `Bearer ${KEY}`
      const upstream = await fetch(`${BASE}/chat/completions`, {
        method: 'POST', headers, body: JSON.stringify(openai), signal: req.signal,
      })
      if (!upstream.ok) {
        const text = await upstream.text()
        return json(res, upstream.status, { type: 'error', error: { type: 'api_error', message: `backend ${upstream.status}: ${text.slice(0, 300)}` } })
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
      if (openai.stream) await streamOpenAIToMessages(upstream, res, openai.model)
      else await nonStreamOpenAIToMessages(upstream, res, openai.model)
      return
    }
    json(res, 404, { type: 'error', error: { type: 'not_found', message: `no route ${url.pathname}` } })
  } catch (error) {
    if (!res.headersSent) json(res, 500, { type: 'error', error: { type: 'api_error', message: String(error?.message ?? error) } })
    else res.end()
  }
})

server.listen(PORT, '127.0.0.1', () => {
  console.log(`[messages-proxy] http://127.0.0.1:${PORT} → ${BASE} (model ${MODEL})`)
})