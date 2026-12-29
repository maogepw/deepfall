import type { Context } from '@deepseek-ai/cordis'
import { defineDomain } from '@deepseek-ai/dsh-storage-domain'
import * as z from 'zod/mini'
import type { ZodType } from 'zod'
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { homedir } from 'node:os'

// The voice panel's state: whether Deepfall speaks replies and which voice
// speaks them, kept in the profile's storage like the blocklist, plus the
// roster the Qwen3TTS service reads and the clone flow that extends it.

export const TTS_DIR = process.env.DEEPFALL_TTS_DIR?.trim() || join(homedir(), '.deepfall', 'tts-service')
const voicesFile = () => join(TTS_DIR, 'voices.json')
const voicesDir = () => join(TTS_DIR, 'voices')
const stopBat = () => join(TTS_DIR, 'stop-tts.bat')
const startBat = () => join(TTS_DIR, 'start-tts.bat')

export type VoiceState = { on: boolean, voice: string }

function readRoster(): string[] {
  try {
    const keys = Object.keys(JSON.parse(readFileSync(voicesFile(), 'utf8')) as Record<string, unknown>)
    if (keys.length > 0) return keys
  } catch { /* the service may not have written it yet */ }
  return []
}

export function installVoice(ctx: Context, changed: (state: VoiceState) => void) {
  let state: VoiceState = { on: true, voice: '' }
  let domain: { global: { get(): VoiceState, set(v: VoiceState): Promise<void> }, close(): Promise<void> } | undefined
  let queue: Promise<unknown> = Promise.resolve()
  const loaded = (async () => {
    const storage = ctx.get('storageDomain')
    if (!storage) return ctx.logger.warn('Deepfall 语音设置无法持久保存，本次仅在内存中生效。')
    const opened = await storage.open(defineDomain({ name: 'deepfall_voice', version: 1, tables: {}, global: {
      schema: z.object({ on: z.boolean(), voice: z.string() }) as unknown as ZodType<VoiceState>, initial: { on: true, voice: '' } } }))
    domain = opened as unknown as typeof domain
    const saved = domain!.global.get()
    state = { on: saved.on !== false, voice: typeof saved.voice === 'string' ? saved.voice : '' }
    // A saved voice the roster no longer offers falls back to the first one.
    const roster = readRoster()
    if (state.voice && !roster.includes(state.voice)) state.voice = ''
    changed(state)
  })().catch(e => ctx.logger.warn('Deepfall 语音设置读取失败：%s', e))
  ctx.effect(() => () => { void loaded.then(() => domain?.close()) }, 'deepfall: close voice state')

  function save(next: VoiceState) {
    const run = queue.then(async () => {
      await loaded
      state = next
      if (domain) await domain.global.set(next)
      changed(state)
      return state
    })
    queue = run.catch(() => undefined)
    return run
  }

  // Clone: copy the reference wav beside the roster, register it in voices.json,
  // and restart the service so it loads the new voice. The restart runs in the
  // background; the panel hears the result through the roster it gets after.
  async function clone(path: string, name: string): Promise<VoiceState> {
    const clean = name.trim()
    if (!clean) throw Error('给新声音起个名字。')
    if (!existsSync(path)) throw Error('参考音频文件不在了，重新选一次。')
    if (readRoster().includes(clean)) throw Error('「' + clean + '」已经存在，换个名字。')
    mkdirSync(voicesDir(), { recursive: true })
    const target = join(voicesDir(), clean + '.wav')
    copyFileSync(path, target)
    // The roster file may not exist yet (the service never ran): start from empty.
    let roster: Record<string, { ref_audio: string, language?: string, ref_text?: string }> = {}
    try { roster = JSON.parse(readFileSync(voicesFile(), 'utf8')) as typeof roster } catch { /* first clone */ }
    roster[clean] = { ref_audio: target, language: 'Auto', ref_text: '' }
    writeFileSync(voicesFile(), JSON.stringify(roster, null, 2), 'utf8')
    // Restart the service in the background: stop, then start (the start bat
    // waits for the port itself). The panel is told the voice is registered;
    // it becomes speakable once the service is back.
    void execFile('cmd.exe', ['/c', stopBat()], () => {
      void execFile('cmd.exe', ['/c', startBat()], (error: Error | null) => {
        if (error) ctx.logger.warn('Deepfall 语音服务重启失败：%s', error.message)
        else changed(state)
      })
    })
    return save({ on: state.on, voice: clean })
  }

  return {
    ready: loaded,
    state: (): VoiceState => state,
    list: readRoster,
    setOn(on: boolean) { return save({ ...state, on }) },
    setVoice(voice: string) { return save({ ...state, voice }) },
    clone,
  }
}
export type Voice = ReturnType<typeof installVoice>