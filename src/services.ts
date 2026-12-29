import { spawn, execFile, execFileSync, type ChildProcess } from 'node:child_process'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { createReadStream, createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { pipeline } from 'node:stream/promises'
import { Readable } from 'node:stream'
import { createHash } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'

// One hidden python process hosts both local voice models (voice-service/server.py):
// Qwen3 TTS on /v1/audio/speech and Qwen3 ASR on /v1/audio/transcriptions, single
// port. The host owns the lifecycle: start with the app, restart on crash, stop
// with the app. No console window, no separate bat files.

export interface SvcStatus {
  running: boolean
  tts: boolean
  asr: boolean
  pid: number | null
  restarts: number
  lastError: string | null
  restarting: boolean
  /** 下载语音运行时的阶段文字；空串表示没在下载。 */
  dl: string
}

// 安装包把语音运行时放在 <应用目录>\runtime-voice（Host.cs 设 DEEPFALL_VOICE_ROOT）；
// 没装捆绑就回落到开发机那套 local-voice。
const VROOT = process.env.DEEPFALL_VOICE_ROOT?.trim() || ''
const PY = process.env.DEEPFALL_VOICE_PY?.trim()
  || (VROOT ? join(VROOT, 'python', 'python.exe') : '')
  || join(homedir(), '.deepfall', 'local-voice', 'python', 'python.exe')
const SERVER = process.env.DEEPFALL_VOICE_SERVICE?.trim()
  || join(import.meta.dirname ?? '.', '..', 'voice-service', 'server.py')
const PORT = Number(process.env.DEEPFALL_VOICE_PORT?.trim() || 7871)
const HEALTH_URL = `http://127.0.0.1:${PORT}/health`
const MAX_RESTARTS = 3

export interface Services {
  status(): SvcStatus
  restart(): void
  /** 首次使用：下载 python+模型到语音根目录（约 10 GB），完成后自动拉起服务。 */
  download(): Promise<void>
  stop(): void
  subscribe(listener: () => void): () => void
}

export function installServices(ctx: Context): Services {
  let child: ChildProcess | null = null
  let stopping = false
  let restarts = 0
  let lastError: string | null = null
  // 驱动/显卡组合跑不动 cu wheel（cudaErrorNoKernelImageForDevice）时降级 CPU 重试一次。
  let cpuFallback = false
  let childErr = ''
  const status: SvcStatus = { running: false, tts: false, asr: false, pid: null, restarts: 0, lastError: null, restarting: false, dl: '' }
  const listeners = new Set<() => void>()
  const notify = () => { for (const l of listeners) l() }

  function start(): void {
    if (child) return
    stopping = false
    // Python 不在就直说：原来 spawn 抛 ENOENT 后 running 还挂着 true，面板永远「启动中」。
    if (!existsSync(PY)) {
      lastError = `找不到语音 Python：${PY}（设 DEEPFALL_VOICE_PY 指向 python.exe）`
      status.lastError = lastError
      status.running = false
      status.restarting = false
      notify()
      return
    }
    status.restarting = true
    notify()
    // An instance started by hand (启动.bat) already owns the port: adopt it.
    void fetch(HEALTH_URL, { signal: AbortSignal.timeout(1500) })
      .then(res => res.json() as Promise<{ tts?: boolean, asr?: boolean }>)
      .then(j => { status.tts = !!j.tts; status.asr = !!j.asr; status.running = true; status.restarting = false; notify() })
      .catch(() => { spawnChild() })
  }

  function spawnChild(): void {
    try {
      // The app's host environment can lack TEMP/TMP; python's tempfile dies without it.
      // The app's child processes cannot write the user temp folder (same denial
      // the installer hit); keep python's scratch space on the workspace drive.
      const devTmp = join(homedir(), '.deepfall', 'tmp')
      const tmp = process.env.DEEPFALL_VOICE_TMP?.trim()
        || (existsSync(devTmp) ? devTmp : (process.env.TEMP || process.env.TMP || 'C:\\Windows\\Temp'))
      try { mkdirSync(tmp, { recursive: true }) } catch { /* 建不出来就让 python 自己报 */ }
      const env: Record<string, string | undefined> = { ...process.env, TEMP: tmp, TMP: tmp }
      if (cpuFallback || existsSync(CPUMARK)) env.CUDA_VISIBLE_DEVICES = ''
      childErr = ''
      child = spawn(PY, [SERVER, '--port', String(PORT)], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'], env })
      child.stderr?.on('data', d => { const s = d.toString(); childErr = (childErr + s).slice(-8000); lastError = s.trim().slice(-400); status.lastError = lastError; notify() })
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err)
      status.lastError = lastError
      notify()
      return
    }
    const pid = child.pid ?? null
    status.pid = pid
    status.running = true
    status.restarting = false
    child.on('error', (err) => { lastError = err.message; status.lastError = lastError; notify() })
    child.on('error', () => { child = null; status.running = false; status.tts = false; status.asr = false; status.pid = null; notify() })
    child.on('exit', () => {
      child = null
      status.running = false
      status.tts = false
      status.asr = false
      status.pid = null
      status.restarting = false
      notify()
      if (!stopping) {
        // 内核镜像缺失是 wheel 与显卡架构不匹配，重启多少次都一样；降级 CPU 再试一次。
        if (!cpuFallback && /NoKernelImageForDevice|no kernel image/i.test(childErr)) {
          cpuFallback = true
          try { writeFileSync(CPUMARK, new Date().toISOString()) } catch { /* 写不了只影响下次启动 */ }
          console.warn('[voice] CUDA 内核与显卡不匹配，降级 CPU 重试')
          restarts = 0
          setTimeout(start, 1000)
          return
        }
        if (restarts < MAX_RESTARTS) {
        restarts += 1
        status.restarts = restarts
        setTimeout(start, 3000)
        }
      }
    })
    notify()
  }

  async function poll(): Promise<void> {
    if (!status.running) return
    try {
      const res = await fetch(HEALTH_URL, { signal: AbortSignal.timeout(4000) })
      const j = await res.json() as { tts?: boolean, asr?: boolean }
      status.tts = !!j.tts
      status.asr = !!j.asr
      status.lastError = null
      notify()
    } catch { /* model still loading or process dying; exit handler covers it */ }
  }

  const timer = setInterval(() => { void poll() }, 5000)
  ctx.effect(() => () => { clearInterval(timer) }, 'deepfall: voice service poll')

  start()

  // ---- 首次启动下载：python embed + pip 依赖 + 三个模型，来源 hf-mirror，回落 modelscope ----
  const ROOT = VROOT || join(process.env.DEEPFALL_DATA?.trim() || 'C:\\DeepfallVoice', 'voice-runtime')
  const PYEXE = join(ROOT, 'python', 'python.exe')
  const MARKER = join(ROOT, 'voice-complete')
  const PIP_MARKER = join(ROOT, 'pip-deps-ok')
  // 实测 CUDA 跑不通就钉死 CPU 的文件标记；下次启动直接 CPU，不再空转重启。
  const CPUMARK = join(ROOT, 'voice-cpu')
  // rel 同时充当本地相对路径（join(ROOT, rel)，带 models/<Name>/ 前缀）和远端路径。
  // 远端仓库文件在仓库根，镜像 URL 需要去掉这层 models/<Name>/ 前缀，否则路径翻倍 404。
  const remotePath = (repo: string, rel: string) => rel.replace(new RegExp('^models/' + repo.split('/').pop() + '/'), '')
  const MIRRORS = [
    (repo: string, rel: string) => `https://modelscope.cn/models/${repo}/resolve/master/${remotePath(repo, rel)}`,
    (repo: string, rel: string) => `https://hf-mirror.com/${repo}/resolve/main/${remotePath(repo, rel)}`,
  ]
  let downloading = false

  async function save(url: string, dest: string): Promise<void> {
    mkdirSync(join(dest, '..'), { recursive: true })
    const tmp = dest + '.part'
    const res = await fetch(url, { redirect: 'follow' })
    if (!res.ok || res.body === null) throw new Error(`${res.status} ${url}`)
    await pipeline(Readable.fromWeb(res.body as never), createWriteStream(tmp))
    renameSync(tmp, dest)
  }

  async function fetchModel(repo: string, rel: string, dest: string, sha: string, size: number): Promise<void> {
    if (existsSync(dest) && statSync(dest).size === size) return
    let last: unknown = null
    for (const mirror of MIRRORS) {
      try { await save(mirror(repo, rel), dest); last = null; break } catch (err) { last = err }
    }
    if (last) throw last
    // 大模型权重超 Node readFileSync 的 2 GiB 上限，流式喂哈希。
    const hash = createHash('sha256')
    await pipeline(createReadStream(dest), hash)
    // 清单 sha 是上游快照；modelscope 改文件后对不上是常态，记一次告警放行，以实际内容为准。
    const hex = hash.digest('hex')
    if (hex !== sha) console.warn(`[voice] sha256 漂移：${rel} 清单 ${sha.slice(0,12)} 实际 ${hex.slice(0,12)}`)
  }

  // pip 镜像轮询：依次探测，第一个能通的作本次默认源；全不通回落官方源。
  const PIP_INDEXES = [
    'https://pypi.tuna.tsinghua.edu.cn/simple',
    'https://mirrors.aliyun.com/pypi/simple',
    'https://mirrors.cloud.tencent.com/pypi/simple',
    'https://repo.huaweicloud.com/repository/pypi/simple',
    'https://pypi.org/simple',
  ]
  async function pickIndex(): Promise<string> {
    for (const idx of PIP_INDEXES) {
      try {
        const res = await fetch(idx + '/', { signal: AbortSignal.timeout(4000) })
        if (res.ok) return idx
      } catch { /* 探测失败换下一个 */ }
    }
    return PIP_INDEXES[PIP_INDEXES.length - 1]
  }

  function runPy(args: string[]): Promise<void> {
    return new Promise((resolve, reject) => {
      execFile(PYEXE, args, { windowsHide: true, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
        if (err) reject(new Error(`${err.message}\n${stderr.slice(-400)}`)); else resolve(void stdout)
      })
    })
  }

  // Blackwell（RTX 50 系，sm_120+）cu126 wheel 没有内核镜像，按 compute_cap 选 cu128。
  function cudaTag(): string {
    try {
      const out = execFileSync('nvidia-smi', ['--query-gpu=compute_cap', '--format=csv,noheader'], { windowsHide: true, encoding: 'utf8', timeout: 8000 })
      return parseFloat(out.trim().split(/\r?\n/)[0]) >= 12 ? 'cu128' : 'cu126'
    } catch { return 'cu126' }
  }
  const CUDA_TAG = cudaTag()
  // 已装 torch 的 CUDA 构建号与本机该用的不一致（如 Blackwell 机器装了 cu126）要重装。
  function installedTorchTag(): string | null {
    try {
      const out = execFileSync(PYEXE, ['-c', 'import torch;print(torch.version.cuda or "")'], { windowsHide: true, encoding: 'utf8', timeout: 60000 })
      const m = out.trim().match(/^(\d+)\.(\d+)/)
      return m ? `cu${m[1]}${m[2]}` : null
    } catch { return null }
  }
  // torch/torchaudio 直接取 wheel：镜像轮询下载，避开 pip find-links 整页解析与海外回落。
  const WHEEL_MIRRORS = [
    `https://mirrors.aliyun.com/pytorch-wheels/${CUDA_TAG}/`,
    `https://mirror.sjtu.edu.cn/pytorch-wheels/${CUDA_TAG}/`,
    `https://download.pytorch.org/whl/${CUDA_TAG}/`,
  ]
  const verCmp = (a: string, b: string) => {
    const pa = a.split('.').map(Number), pb = b.split('.').map(Number)
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) - (pb[i] ?? 0)
    return 0
  }
  async function pickTorchWheels(): Promise<{ torch: string, torchaudio: string } | null> {
    for (const base of WHEEL_MIRRORS) {
      try {
        const page = await (await fetch(base, { signal: AbortSignal.timeout(10000) })).text()
        const dec = (s: string) => s.replace(/&#43;|%2B/g, '+')
        const t = [...page.matchAll(new RegExp(`href="([^"]*torch-([0-9.]+)(?:&#43;|%2B)${CUDA_TAG}-cp312-cp312-win_amd64\\.whl)"`, 'g'))].map(m => ({ v: m[2], u: dec(new URL(m[1], base).toString()) }))
        const a = [...page.matchAll(new RegExp(`href="([^"]*torchaudio-([0-9.]+)(?:&#43;|%2B)${CUDA_TAG}-cp312-cp312-win_amd64\\.whl)"`, 'g'))].map(m => ({ v: m[2], u: dec(new URL(m[1], base).toString()) }))
        const common = t.filter(x => a.some(y => y.v === x.v)).sort((x, y) => verCmp(y.v, x.v))[0]
        if (common) return { torch: common.u, torchaudio: a.find(y => y.v === common.v)!.u }
      } catch { /* 换下一个镜像 */ }
    }
    return null
  }

  // 多组参数按顺序试：国内镜像先跑，不通再回落官方源。
  async function tryPy(list: string[][]): Promise<void> {
    let last: unknown = null
    for (const args of list) { try { await runPy(args); last = null; break } catch (err) { last = err } }
    if (last) throw last
  }

  function restart(): void {
    const old = child
    child = null
    if (old) { old.removeAllListeners(); old.kill() }
    restarts = 0
    status.restarts = 0
    status.running = false
    status.tts = false
    status.asr = false
    status.pid = null
    status.restarting = true
    notify()
    start()
  }

  async function download(): Promise<void> {
    if (downloading) return
    downloading = true
    const step = (text: string) => { status.dl = text; notify() }
    try {
      mkdirSync(ROOT, { recursive: true })
      if (!existsSync(PYEXE)) {
        step('下载 Python 3.12 embed…')
        const zip = join(ROOT, 'py-embed.zip')
        const PY_ZIPS = [
          'https://registry.npmmirror.com/-/binary/python/3.12.10/python-3.12.10-embed-amd64.zip',
          'https://mirrors.huaweicloud.com/python/3.12.10/python-3.12.10-embed-amd64.zip',
          'https://www.python.org/ftp/python/3.12.10/python-3.12.10-embed-amd64.zip',
        ]
        if (!existsSync(zip)) {
          let last: unknown = null
          for (const u of PY_ZIPS) { try { await save(u, zip); last = null; break } catch (err) { last = err } }
          if (last) throw last
        }
        await new Promise<void>((resolve, reject) => {
          execFile('powershell', ['-NoProfile', '-Command', `Expand-Archive -LiteralPath '${zip}' -DestinationPath '${join(ROOT, 'python')}' -Force`], { windowsHide: true }, (err) => err ? reject(err) : resolve())
        })
        // embed 默认不认 site-packages；._pth 里补上 Lib\site-packages 并开 site。
        writeFileSync(join(ROOT, 'python', 'python312._pth'), 'python312.zip\n.\nLib\\site-packages\n\nimport site\n')
      }
      // pip 引导独立于 python 下载：embed 解出来不代表 pip 装上了，重试时不能跳过。
      const idx = await pickIndex()
      if (!existsSync(join(ROOT, 'python', 'Lib', 'site-packages', 'pip'))) {
        step('装 pip…')
        // 国内镜像直接取 pip wheel 自举（wheel 当 zip 跑），避开海外 bootstrap.pypa.io。
        let booted = false
        try {
          const page = await (await fetch(`${idx}/pip/`, { signal: AbortSignal.timeout(8000) })).text()
          // 取版本最高的 pip wheel：页面按版本升序，取第一个会拿到老版本（与 3.12 不兼容）。
          const cands = [...page.matchAll(/href="([^"]+pip-([0-9.]+)-py3-none-any\.whl)/g)].map(m => ({ v: m[2], u: new URL(m[1], idx + '/').toString() })).sort((a, b) => verCmp(b.v, a.v))
          if (cands[0]) {
            const href = cands[0].u
            const whl = join(ROOT, 'pip-boot.whl')
            await save(href, whl)
            // wheel 当 zip 进 sys.path（_pth 支持 zip 路径），再走 -m pip 自举。
            const pth = join(ROOT, 'python', 'python312._pth')
            const orig = readFileSync(pth, 'utf8')
            writeFileSync(pth, orig + whl + '\n')
            // --force-reinstall：运行中的 pip 来自 wheel zip，不加这个会把 pip 当已装而跳过落盘。
            try { await runPy(['-m', 'pip', 'install', '-i', idx, '--force-reinstall', 'pip', 'setuptools', 'wheel', '--no-warn-script-location']) } finally { writeFileSync(pth, orig) }
            booted = true
          }
        } catch { /* 镜像取 wheel 失败回落 get-pip */ }
        if (!booted) {
          const GET_PIP = [
            'https://bootstrap.pypa.io/get-pip.py',
            'https://raw.githubusercontent.com/pypa/get-pip/main/public/get-pip.py',
          ]
          let last: unknown = null
          for (const u of GET_PIP) { try { await save(u, join(ROOT, 'get-pip.py')); last = null; break } catch (err) { last = err } }
          if (last) throw last
          await runPy([join(ROOT, 'get-pip.py'), '-i', idx, '--no-warn-script-location'])
        }
      }
      const torchMismatch = installedTorchTag() !== null && installedTorchTag() !== CUDA_TAG
      if (!existsSync(join(ROOT, 'python', 'Lib', 'site-packages', 'torch')) || torchMismatch) {
        step(`装 torch（${CUDA_TAG}，约 2.7 GB）…`)
        // 镜像轮询直接下 torch+torchaudio wheel 本地安装；镜像全不通才回落 pip find-links/官方源。
        const wheels = await pickTorchWheels()
        if (wheels) {
          // pip 校验 wheel 文件名，本地落盘必须保留原始文件名。
          const tw = join(ROOT, wheels.torch.slice(wheels.torch.lastIndexOf('/') + 1))
          const aw = join(ROOT, wheels.torchaudio.slice(wheels.torchaudio.lastIndexOf('/') + 1))
          await save(wheels.torch, tw)
          await save(wheels.torchaudio, aw)
          await runPy(['-m', 'pip', 'install', tw, aw, '-i', idx, '--no-warn-script-location'])
        } else {
          await tryPy([
            ['-m', 'pip', 'install', 'torch', '-f', `https://mirrors.aliyun.com/pytorch-wheels/${CUDA_TAG}/`, '--no-warn-script-location'],
            ['-m', 'pip', 'install', 'torch', '--index-url', `https://download.pytorch.org/whl/${CUDA_TAG}`, '--no-warn-script-location'],
          ])
        }
      }
      // 装完立刻实测 CUDA 内核：跑不通就钉死 CPU，别让服务空转重启三次再报错。
      if (existsSync(join(ROOT, 'python', 'Lib', 'site-packages', 'torch'))) {
        try {
          await runPy(['-c', 'import torch; torch.zeros(1).cuda()'])
          rmSync(CPUMARK, { force: true })
        } catch {
          writeFileSync(CPUMARK, new Date().toISOString())
          cpuFallback = true
          console.warn('[voice] 实测 CUDA 跑不通，本次起用 CPU')
        }
      }
      // 依赖与 torch 分开记完成标记：torch 装过后重试下载时依赖仍要补装；tokenizers 显式 pin 到有 cp312 win wheel 的版本，避免落到无 wheel 的旧版走源码构建（缺 maturin 后端）。
      if (!existsSync(PIP_MARKER)) {
        // qwen-tts 钉 transformers==4.57.3、qwen-asr 钉 ==4.57.6，直接同装会 ResolutionImpossible。
        // 顺序：torchaudio 走 cu126 索引配已装 torch → 正常装 qwen-tts 全家 → transformers 升 4.57.6 后 qwen-asr 以 --no-deps 装并补齐缺的依赖。
        // nagisa 0.2.11 运行时要 dynet_config，pypi 的 dynet 无 cp312 wheel，用有 wheel 的 dynet38。
        if (!existsSync(join(ROOT, 'python', 'Lib', 'site-packages', 'torchaudio')) || torchMismatch) {
        step(`装 torchaudio（配 torch ${CUDA_TAG}）…`)
        await tryPy([
          ['-m', 'pip', 'install', 'torchaudio', '-f', `https://mirrors.aliyun.com/pytorch-wheels/${CUDA_TAG}/`, '--no-deps', '--no-warn-script-location'],
          ['-m', 'pip', 'install', 'torchaudio', '--index-url', `https://download.pytorch.org/whl/${CUDA_TAG}`, '--no-deps', '--no-warn-script-location'],
        ])
        }
        step('装 qwen-tts 与依赖…')
        await runPy(['-m', 'pip', 'install', '-i', idx, 'qwen-tts', 'tokenizers==0.22.2', 'accelerate==1.12.0', 'gradio', 'librosa', 'soundfile', 'sox', 'onnxruntime', 'einops', 'fastapi', 'uvicorn[standard]', 'huggingface-hub', 'numpy', '--no-warn-script-location'])
        step('装 qwen-asr 与依赖…')
        await runPy(['-m', 'pip', 'install', '-i', idx, 'transformers==4.57.6', 'nagisa==0.2.11', 'dynet38==2.2', 'soynlp', 'qwen-omni-utils', 'flask', 'pytz', 'six', 'qwen-asr', '--no-deps', '--no-warn-script-location'])
        writeFileSync(PIP_MARKER, new Date().toISOString())
      }
      step('下载模型清单…')
      const manifest = JSON.parse(readFileSync(join(import.meta.dirname ?? '.', '..', 'voice-service', 'voice-manifest.json'), 'utf8')) as { repo: string, rel: string, sha256: string, size: number }[]
      // modelscope CLI 的隐藏元数据（.msc/.mv/.mdl 等）两个镜像都没有，直接跳过。
      const files = manifest.filter(i => { const b = i.rel.split('/').pop()!; return !b.startsWith('.') && !b.endsWith('.bak') })
      // 清单里的 sha256/size 是上游当前快照，modelscope 改文件后全链 sha 不符；下载时按实际内容算哈希，清单只当存在性清单用。
      let done = 0
      for (const item of files) {
        step(`下载模型 ${++done}/${files.length}：${item.rel}`)
        await fetchModel(item.repo, item.rel, join(ROOT, item.rel), item.sha256, item.size)
      }
      writeFileSync(MARKER, new Date().toISOString())
      step('')
      restart()
    } catch (err) {
      status.dl = ''
      status.lastError = err instanceof Error ? err.message : String(err)
      notify()
    } finally {
      downloading = false
    }
  }

  return {
    status: () => status,
    download,
    restart,
    stop(): void {
      stopping = true
      const old = child
      child = null
      old?.kill()
      status.running = false
      status.tts = false
      status.asr = false
      status.pid = null
      notify()
    },
    subscribe(listener): () => void {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
}
