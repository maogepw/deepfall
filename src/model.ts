import type { Context } from '@deepseek-ai/cordis'
import type { Agent, ModelSelection } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/cordis-plugin-loader'
import type {} from '@deepseek-ai/dsh-launch-environment'
import type {} from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-deepseek-account'
import type { CredentialRef } from '@deepseek-ai/dsh-credentials'
import { brandString } from '@deepseek-ai/dsh-brand'
import { defineDomain } from '@deepseek-ai/dsh-storage-domain'
import * as z from 'zod/mini'
import type { ZodType } from 'zod'
import { win } from './win.ts'
import { LOCAL_PROVIDER } from './local-llm.ts'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const model = 'deepseek-flash'
const native = new Map([
  ['deepseek-official', '@deepseek-ai/dsh-llm-deepseek-api-key'],
  ['deepseek-account', '@deepseek-ai/dsh-llm-deepseek-account'],
])

// Model source, chosen in the panel's settings (模型来源): the official DeepSeek
// route, or a user-configured OpenAI-compatible endpoint (address + API key +
// model picked from a probe of its /models). Custom mode routes through this
// plugin's own adapter (local-llm.ts), which speaks chat/completions directly;
// the official origin check and the Flash lock are lifted there.
export type ModelSource = 'official' | 'custom'
export interface ModelConfig { source: ModelSource, baseUrl: string, apiKey: string, model: string, models: string[] }
const defaultConfig: ModelConfig = { source: 'official', baseUrl: '', apiKey: '', model: '', models: [] }
let config: ModelConfig = defaultConfig
let domain: { global: { get(): ModelConfig, set(v: ModelConfig): Promise<void> }, close(): Promise<void> } | undefined

// Seed the config straight from the storage file so the panel is pre-filled even
// if the storage domain open is slow or hangs; the domain open then refines it.
function seedConfig() {
  try {
    const roots = [process.env.DEEPFALL_HOME, join(process.env.LOCALAPPDATA || '', 'Deepfall', 'Data', 'home')].filter(Boolean) as string[]
    for (const root of roots) {
      const file = join(root, 'storages', 'deepfall_model.json')
      let raw: string
      try { raw = readFileSync(file, 'utf8') } catch { continue }
      const parsed = JSON.parse(raw) as { global?: Partial<ModelConfig> }
      if (parsed.global) config = { ...config, ...parsed.global }
      return
    }
  } catch { /* seed is best-effort */ }
}

// host.log 里只留来源/地址/模型和 Key 有无，不落明文 Key。
const dumpConfig = (c: ModelConfig) =>
  `source=${c.source} baseUrl=${c.baseUrl} model=${c.model} models=${c.models.length} key=${c.apiKey ? 'yes' : 'no'}`
export function installModelSource(ctx: Context, onLoaded?: () => void) {
  seedConfig()
  const loaded = (async () => {
    const storage = ctx.get('storageDomain')
    if (!storage) { console.error('[deepfall-local] model storageDomain missing'); return }
    // version stays 1: models is optional on the schema and the read below fills the
    // default, so old stored rows parse without a migration (a version bump would reset
    // the whole config).
    console.error('[deepfall-local] model domain opening')
    const opened = await storage.open(defineDomain({ name: 'deepfall_model', version: 1, tables: {}, global: {
      // zod/mini has no .default(); optional keeps pre-models rows parsing.
      schema: z.object({ source: z.enum(['official', 'custom']), baseUrl: z.string(), apiKey: z.string(), model: z.string(), models: z.optional(z.array(z.string())) }) as unknown as ZodType<ModelConfig>, initial: defaultConfig } }))
    domain = opened as unknown as typeof domain
    const storedConfig = domain!.global.get()
    config = { ...storedConfig, models: storedConfig.models ?? defaultConfig.models }
    console.error('[deepfall-local] model domain opened, global=' + dumpConfig(config))
    onLoaded?.()
  })().catch(e => { console.error('[deepfall-local] model domain open failed: ' + (e instanceof Error ? e.stack || e.message : String(e))); ctx.logger.warn('Deepfall 模型来源读取失败：%s', e) })
  ctx.effect(() => () => { void loaded.then(() => domain?.close()) }, 'deepfall: close model source')
  return {
    get: async () => { await loaded; return config },
    set: async (patch: Partial<ModelConfig>) => {
      console.error('[deepfall-local] model set begin, domain=' + (domain ? 'yes' : 'no'))
      await loaded
      config = { ...config, ...patch }
      console.error('[deepfall-local] model set writing ' + dumpConfig(config))
      await domain?.global.set(config)
      console.error('[deepfall-local] model set done')
    },
  }
}

export const isLocal = () => config.source === 'custom' && !!config.baseUrl
export const localBaseUrl = () => config.baseUrl || undefined
export const localModel = () => config.model || undefined
export const customEndpoint = () => ({ baseUrl: config.baseUrl, apiKey: config.apiKey })


// Only inspect routing fields. DSH owns credentials and makes all model calls.
function field(config: unknown, name: string) {
  if (!config || typeof config !== 'object') return undefined
  const value = Reflect.get(config, name)
  return typeof value?.get === 'function' ? value.get() : value
}

export function checkRoutes(ctx: Context, selection: Readonly<ModelSelection>) {
  const { provider } = selection
  const local = isLocal()
  const expected = local ? localModel() : model
  if ((!native.has(provider) && provider !== LOCAL_PROVIDER) || selection.model !== expected) {
    throw Error(local ? `本地模式下模型须为 ${expected}。` : '本次任务仅支持官方 DeepSeek Flash。')
  }
  const entries = ctx.get('loader')?.entries()
  if (!entries) throw Error('无法核实 DSH 模型配置。')
  let found = false
  for (const row of entries) {
    if (row.disabled) continue
    const name = row.options.name
    const config = row.fiber?.effectiveConfig ?? row.options.config
    if (name === native.get(provider)) {
      let url = field(config, 'baseURL') || ctx.get('launchEnvironment')?.get('DEEPSEEK_BASE_URL')?.value ||
        process.env.DEEPSEEK_BASE_URL || 'https://api.deepseek.com/anthropic'
      // Local mode routes through the Messages proxy; any origin is fine there.
      // DEEPFALL_PROXY_URL only means "point the adapter at the local proxy" in
      // custom mode; a stale copy of it in the environment must not drag the
      // official route off its origin, so fall back to the official default.
      const offOrigin = !local && new URL(url).origin !== 'https://api.deepseek.com' && !!process.env.DEEPFALL_PROXY_URL
      if (offOrigin) url = 'https://api.deepseek.com/anthropic'
      if (!local && new URL(url).origin !== 'https://api.deepseek.com') throw Error('请选择 DeepSeek 官方服务地址。')
      found = true
    } else if (local && provider === LOCAL_PROVIDER) {
      // The local adapter is registered by this plugin, not by a loader row.
      found = true
    }
    // The panel mounts its own summarizer, which follows the session's model.
    if (!/^@deepseek-ai\/dsh-session-title-.*-llm$/.test(name)) continue
    const target = field(config, 'model'), source = field(config, 'provider')
    if ((target || source) && (target !== expected || source !== provider)) {
      throw Error('标题或摘要另设了其他模型，请改为跟随当前会话。')
    }
  }
  if (!found) throw Error(local ? '当前环境没有启用本地模型服务。' : '当前环境没有启用官方 Flash 模型服务。')
}

// The isolated profile defaults to the API route even for account-only users.
// Check presence through DSH, never read a token or switch on a request error.
export async function flashProvider(ctx: Context) {
  // Local mode needs no credential: the proxy authenticates to the backend.
  if (isLocal()) return LOCAL_PROVIDER
  const key = brandString<CredentialRef>('DEEPSEEK_API_KEY')
  if ((await ctx.get('credentials')?.describe(key))?.configured) return 'deepseek-official'
  if ((await ctx.get('deepseekAccount')?.getState())?.status === 'credential-stored') return 'deepseek-account'
  return undefined
}

export const thinkingLevels = ['off', 'low', 'medium', 'high'] as const
export type Thinking = typeof thinkingLevels[number]
export const isThinking = (v: unknown): v is Thinking => thinkingLevels.includes(v as Thinking)

// The settings' thinking level, kept like the block list in one DSH storage
// domain of this profile. Low by default on the Mac: in the 0.22.0 retest the
// hard tasks passed 24 of 24 runs, against 12 of 24 with off, and short everyday
// ones took about as long. Windows has no such setting and stays off. DSH writes
// the file only once a level is picked, so whoever never picked one follows this
// default.
const standard: Thinking = win ? 'off' : 'low'
export function installThinking(ctx: Context) {
  let value = standard
  let domain: { global: { get(): { thinking: Thinking }, set(v: { thinking: Thinking }): Promise<void> }, close(): Promise<void> } | undefined
  const loaded = (async () => {
    const storage = ctx.get('storageDomain')
    if (!storage) return
    const opened = await storage.open(defineDomain({ name: 'deepfall_settings', version: 1, tables: {}, global: {
      schema: z.object({ thinking: z.enum(thinkingLevels) }) as unknown as ZodType<{ thinking: Thinking }>, initial: { thinking: standard } } }))
    domain = opened as unknown as typeof domain
    value = domain!.global.get().thinking
  })().catch(e => ctx.logger.warn('Deepfall 思考等级读取失败：%s', e))
  ctx.effect(() => () => { void loaded.then(() => domain?.close()) }, 'deepfall: close settings')
  return {
    get: async () => { await loaded; return value },
    set: async (next: Thinking) => { await loaded; value = next; await domain?.global.set({ thinking: next }) },
  }
}

export async function prepareFlash(ctx: Context, agent: Agent, signal: AbortSignal, thinking: Thinking = 'off') {
  const current = agent.model.current()?.provider
  const provider = !current || current === 'deepseek-official' ? await flashProvider(ctx) : current
  if (!provider) throw Error(isLocal() ? '自定义接口未就绪：在设置里填地址、Key 并选定模型。' : '还没连上 DeepSeek：在 Deepfall 设置里填好 API Key，或先登录 DeepSeek 官方账号。')
  const picked = isLocal() ? localModel() : model
  if (isLocal() && !picked) throw Error('自定义接口未选定模型：在设置里探测并选一个。')
  const target: ModelSelection = { provider, model: picked ?? model }
  checkRoutes(ctx, target)
  const listed = await ctx.llm.listModels(provider)
  console.error('[deepfall-local] listModels=' + listed.map(x => x.id).join(','))
  if (!listed.some(m => m.id === target.model)) throw Error(isLocal() ? `自定义服务未列出模型 ${target.model}，请在设置里重新探测。` : '未找到 Flash，请检查 DeepSeek 账号、API Key 和网络。')
  const info = await ctx.llm.resolveModelInfo(provider, target.model, signal)
  if (!info.inputModalities?.includes('image')) throw Error(isLocal() ? '自定义模型未提供图像输入，请换带视觉的模型。' : '当前 Flash 配置未提供图像输入。')
  // DSH lists the model's own efforts from least to most (DeepSeek: off, low,
  // high, max); the four levels take them in order, the highest when fewer.
  const efforts = info.reasoning?.efforts ?? []
  const effort = efforts[Math.min(thinkingLevels.indexOf(thinking), efforts.length - 1)]
  if (effort) target.reasoningEffort = effort.id
  await ctx.llm.resolveCallConfig(target, signal)
  signal.throwIfAborted()
  return target
}
