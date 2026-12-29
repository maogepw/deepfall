import type { Context } from '@deepseek-ai/cordis'
import type { SynthesisAvailability, SynthesisAvailabilitySource, SynthesisInput, SynthesisProvider, SynthesisProviderInfo } from '@deepseek-ai/dsh-text-to-speech'
import type { VoiceState } from './voices.ts'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { TTS_DIR } from './voices.ts'

// Local speech synthesis provider: talks to the Qwen3TTS OpenAI-compatible
// service (tts-service on 127.0.0.1:7871, response_format=pcm → headerless
// s16le mono 24 kHz). Voices come from the service's voices.json so the panel
// and the provider always agree on the roster.

export const TTS_PROVIDER = 'deepfall-local-tts'
export const TTS_PROVIDER_NAME = '本地语音（Qwen3TTS）'

const ttsUrl = () => process.env.DEEPFALL_TTS_BASE_URL?.trim() || 'http://127.0.0.1:7871'
const voicesFile = () => process.env.DEEPFALL_TTS_VOICES?.trim() || join(TTS_DIR, 'voices.json')

function loadVoices(): string[] {
  try {
    const raw = readFileSync(voicesFile(), 'utf8')
    const keys = Object.keys(JSON.parse(raw) as Record<string, unknown>)
    if (keys.length > 0) return keys
  } catch { /* fall through to default */ }
  return ['御姐']
}

class LocalTtsProvider implements SynthesisProvider {
  // The roster is read live so a clone shows up without a restart; the voice
  // switch owns availability: off means the provider speaks nothing.
  private readonly listeners = new Set<() => void>()
  constructor(private readonly voice: () => VoiceState) {}

  get info(): SynthesisProviderInfo {
    return {
      id: TTS_PROVIDER as SynthesisProviderInfo['id'],
      name: TTS_PROVIDER_NAME,
      location: 'host-local',
      audio: { encoding: 'pcm-s16le', sampleRate: 24000 },
      maxCharacters: 2000,
      voices: loadVoices(),
    }
  }

  readonly availability: SynthesisAvailabilitySource = {
    snapshot: (): SynthesisAvailability => this.voice().on ? { phase: 'ready' } : { phase: 'unavailable', reason: 'sign-in-required' },
    subscribe: (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener) } },
  }

  notify() { for (const listener of this.listeners) listener() }

  async *synthesize(input: SynthesisInput, signal: AbortSignal): AsyncIterable<Uint8Array> {
    const url = `${ttsUrl().replace(/\/+$/, '')}/v1/audio/speech`
    const body = JSON.stringify({ model: 'tts-1', input: input.text, voice: input.voice, response_format: 'pcm' })
    // One timeout retry: a hung service must not silence the reply forever.
    let lastError: unknown
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const ctl = new AbortController()
        // Idle timeout, not total: a long reply legitimately synthesizes for
        // minutes; only silence for 30 s means the service hung.
        let timer: ReturnType<typeof setTimeout> | undefined
        const arm = () => { clearTimeout(timer); timer = setTimeout(() => ctl.abort(), 30_000) }
        arm()
        const onAbort = () => ctl.abort()
        signal.addEventListener('abort', onAbort, { once: true })
        try {
          const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body, signal: ctl.signal })
          if (!res.ok) throw new Error(`本地语音服务返回 ${res.status}`)
          if (res.body === null) throw new Error('本地语音服务没有返回音频')
          for await (const chunk of res.body) { arm(); if (signal.aborted) return; yield new Uint8Array(chunk) }
          return
        } finally { clearTimeout(timer); signal.removeEventListener('abort', onAbort) }
      } catch (e) {
        if (signal.aborted) return
        lastError = e
        if (attempt === 0) await new Promise(r => setTimeout(r, 500))
      }
    }
    throw lastError instanceof Error ? lastError : new Error('本地语音服务没有响应')
  }
}

// Returns a notify hook: call it after every voice-state change so the
// registry re-reads availability and the roster.
export function installTts(ctx: Context, voice: () => VoiceState): { notify(): void } {
  const registry = ctx.get('textToSpeech')
  if (!registry) return { notify: () => undefined }
  const provider = new LocalTtsProvider(voice)
  const dispose = registry.register(provider)
  ctx.effect(() => () => { void dispose() }, 'deepfall: tts provider')
  return { notify: () => provider.notify() }
}
