// Self-test for proxy/messages-proxy.mjs: a mock OpenAI backend, then a
// Messages request through the proxy, checked against Anthropic SSE events.
// Run: node tests/proxy-test.mjs

import { createServer } from 'node:http'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const proxyPath = join(here, '..', 'proxy', 'messages-proxy.mjs')
const BACKEND_PORT = 18999
const PROXY_PORT = 18998

let failures = 0
const check = (name, ok, detail) => {
  if (ok) console.log(`  ok  ${name}`)
  else { failures++; console.log(`FAIL  ${name}${detail ? ` — ${detail}` : ''}`) }
}

// Mock OpenAI backend: streams a text chunk then a tool call.
const backend = createServer((req, res) => {
  let body = ''
  req.on('data', c => { body += c })
  req.on('end', () => {
    const parsed = JSON.parse(body || '{}')
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    const send = obj => res.write(`data: ${JSON.stringify(obj)}\n\n`)
    send({ choices: [{ delta: { content: '你好' }, index: 0 }] })
    send({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'dfClick', arguments: '{"x":' } }] }, index: 0 }] })
    send({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '1}' } }] }, index: 0 }] })
    send({ choices: [{ delta: {}, finish_reason: 'tool_calls', index: 0 }], usage: { prompt_tokens: 12, completion_tokens: 7 } })
    send('[DONE]')
    res.end()
    // Echo what the proxy sent so the test can verify conversion.
    backend.lastRequest = parsed
  })
})
await new Promise(r => backend.listen(BACKEND_PORT, '127.0.0.1', r))

const proxy = spawn(process.execPath, [proxyPath], {
  env: { ...process.env, PROXY_PORT: String(PROXY_PORT), OPENAI_BASE_URL: `http://127.0.0.1:${BACKEND_PORT}/v1`, PROXY_MODEL: 'qwen3-vl-test' },
  stdio: 'ignore',
})
await new Promise(r => setTimeout(r, 500))

try {
  // 1. /models advertises the configured model with image input.
  const models = await (await fetch(`http://127.0.0.1:${PROXY_PORT}/models`)).json()
  check('/models lists the model', models.data?.[0]?.id === 'qwen3-vl-test')
  check('/models declares image input', models.data?.[0]?.input_modalities?.includes('image'))

  // 2. Streaming Messages request with text, image and a tool definition.
  const res = await fetch(`http://127.0.0.1:${PROXY_PORT}/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: 'qwen3-vl-test',
      stream: true,
      system: '你是桌面助手',
      messages: [
        { role: 'user', content: [
          { type: 'text', text: '看这张图' },
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'abc123' } },
        ] },
        { role: 'assistant', content: [
          { type: 'text', text: '好的' },
          { type: 'tool_use', id: 'call_0', name: 'dfClick', input: { x: 1 } },
        ] },
        { role: 'user', content: [ { type: 'tool_result', tool_use_id: 'call_0', content: '点好了' } ] },
        { role: 'user', content: '继续' },
      ],
      tools: [ { name: 'dfClick', description: '点击', input_schema: { type: 'object', properties: { x: { type: 'number' } } } } ],
    }),
  })
  check('proxy answers 200', res.status === 200, `status ${res.status}`)

  const text = await res.text()
  const events = text.split('\n\n').filter(Boolean).map(frame => {
    const dataLine = frame.split('\n').find(l => l.startsWith('data: '))
    return dataLine ? JSON.parse(dataLine.slice(6)) : null
  }).filter(Boolean)

  check('message_start first', events[0]?.type === 'message_start')
  check('text block opened', events.some(e => e.type === 'content_block_start' && e.content_block?.type === 'text'))
  check('text delta streamed', events.some(e => e.type === 'content_block_delta' && e.delta?.type === 'text_delta' && e.delta.text === '你好'))
  check('tool_use block opened', events.some(e => e.type === 'content_block_start' && e.content_block?.type === 'tool_use' && e.content_block.name === 'dfClick'))
  check('tool args streamed as partial_json', events.some(e => e.type === 'content_block_delta' && e.delta?.type === 'input_json_delta' && e.delta.partial_json === '{"x":'))
  check('stop reason tool_use', events.some(e => e.type === 'message_delta' && e.delta?.stop_reason === 'tool_use'))
  check('message_stop last', events.at(-1)?.type === 'message_stop')
  check('usage reported', events.some(e => e.type === 'message_delta' && e.usage?.output_tokens === 7))

  // 3. Request conversion reached the backend correctly.
  const sent = backend.lastRequest
  check('system message converted', sent.messages?.[0]?.role === 'system' && sent.messages[0].content === '你是桌面助手')
  const userMsg = sent.messages?.find(m => m.role === 'user' && Array.isArray(m.content))
  check('image converted to image_url', userMsg?.content?.some(c => c.type === 'image_url' && c.image_url.url.startsWith('data:image/png;base64,abc123')))
  check('tool_result converted to tool role', sent.messages?.some(m => m.role === 'tool' && m.tool_call_id === 'call_0' && m.content === '点好了'))
  const assistantMsg = sent.messages?.find(m => m.role === 'assistant' && m.tool_calls)
  check('assistant tool_use converted to tool_calls', assistantMsg?.tool_calls?.[0]?.function?.name === 'dfClick')
  check('tools converted to function schema', sent.tools?.[0]?.function?.name === 'dfClick' && sent.tools[0].function.parameters?.type === 'object')
  check('stream flag passed', sent.stream === true)
} finally {
  proxy.kill()
  backend.close()
}

console.log(failures === 0 ? '\nAll proxy tests passed.' : `\n${failures} test(s) failed.`)
process.exit(failures === 0 ? 0 : 1)