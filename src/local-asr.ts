import type { Context } from '@deepseek-ai/cordis'
import type { SpeechProvider, Transcript } from '@deepseek-ai/dsh-experimental-speech-to-text'
import type { Services } from './services.ts'

// Local recognizer registered with DSH's speech-to-text registry: posts the
// recording to the embedded voice service (/v1/audio/transcriptions) instead of
// the cloud or the bundle's sensevoice worker.

export const ASR_PROVIDER = 'qwen3-local'

// The merged voice service owns one port; DEEPFALL_VOICE_PORT is what services.ts
// spawns it with. The old DEEPFALL_ASR_URL (separate 7867 service) is gone.
const asrUrl = () => `http://127.0.0.1:${process.env.DEEPFALL_VOICE_PORT?.trim() || 7871}`

class LocalAsrProvider implements SpeechProvider {
  readonly info = {
    id: ASR_PROVIDER as SpeechProvider['info']['id'],
    name: '本地语音识别（Qwen3-ASR）',
    location: 'host-local' as const,
    languages: ['auto', 'zh', 'en'],
  }
  constructor(private readonly services: Services) {}
  async transcribe(input: { audio: Uint8Array, language: string }, signal: AbortSignal): Promise<Transcript> {
    const url = `${asrUrl().replace(/\/+$/, '')}/v1/audio/transcriptions`
    const form = new FormData()
    form.append('file', new Blob([input.audio.buffer.slice(input.audio.byteOffset, input.audio.byteOffset + input.audio.byteLength) as ArrayBuffer], { type: 'audio/wav' }), 'recording.wav')
    form.append('language', input.language)
    const res = await fetch(url, { method: 'POST', body: form, signal })
    if (!res.ok) {
      const body = await res.text().catch(() => '')
      console.log('[deepfall-local] asr http', res.status, body.slice(0, 200))
      throw new Error(`本地语音服务返回 ${res.status}`)
    }
    const j = await res.json() as { text?: string, audio_seconds?: number, inference_seconds?: number }
    return { text: j.text ?? '', audioSeconds: j.audio_seconds ?? 0, inferenceSeconds: j.inference_seconds ?? 0 }
  }
}

export function installLocalAsr(ctx: Context, services: Services): void {
  const registry = ctx.get('speechToText')
  if (!registry) return
  const provider = new LocalAsrProvider(services)
  const dispose = registry.register(provider)
  ctx.effect(() => () => { void dispose() }, 'deepfall: asr provider')
  // Pin the selection so automatic routing prefers the embedded service.
  void registry.configure({ providerId: provider.info.id }).catch(() => { /* registry not ready yet */ })
}
