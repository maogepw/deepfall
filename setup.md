# Deepfall Local 部署说明

把 Deepfall 从"只认 DeepSeek Flash"改造成"本地模型 + 本地语音"。
源码基于 deepfall 0.22.0，改动点见文末。

## 组件

| 组件 | 位置 | 端口 |
| --- | --- | --- |
| 协议代理（Messages → OpenAI） | `proxy/messages-proxy.mjs` | 8787 |
| 本地语音服务（识别+合成） | `voice-service/server.py`（一个隐藏 python 进程同时挂 Qwen3ASR 与 Qwen3TTS） | 7871 |

模型后端：远端 `http://10.123.0.2:8085/v1`，模型 `qwen4-35b-a3b-unbound`
（支持文本+图像+视频输入）。本地 seppia 副本已移除；旧 seppia 目录保留。

## 一次性准备

只需装依赖：
```
cd deepfall-local
npm install
```
（Qwen3ASR 是绿色版，模型权重留在 D 盘原处，不搬动。）

## 启动

语音服务由插件自己管：应用启动时 `src/services.ts` 先探 7871 的 /health，
探到就接管现成实例，探不到就隐藏窗口拉起 `voice-service/server.py`，
崩溃自动重启（最多 3 次），应用退出时一起停。不需要任何 bat。

双击 `start-all.bat` 只起协议代理（127.0.0.1:8787 → 远端模型 10.123.0.2:8085）
并注入环境变量（DEEPFALL_LOCAL_BASE_URL / DEEPFALL_PROXY_URL / DEEPFALL_LOCAL_MODEL /
DEEPFALL_ASR_URL / DEEPFALL_TTS_BASE_URL，以及占位的 DEEPSEEK_API_KEY）。

也可用 `启动.bat` 菜单：1 全开（语音+代理）、2 只起代理、3 全停、0 退出。
语音服务没有单独脚本：起停归插件管（设置页可重启），手动停就结束那个隐藏 python 进程。

然后在该环境里启动 DSH 宿主加载本插件：

```
node node_modules\@deepseek-ai\dsh\lib\bin.js --profile deepfall
```

（profile 目录里需有加载 dsh-flash-control 的 cordis 配置；用 Deepfall 应用启动时，
只要应用进程带上 bat 里那组环境变量即可，锁会自动放开。）

## 环境变量

| 变量 | 默认 | 作用 |
| --- | --- | --- |
| DEEPFALL_LOCAL_BASE_URL | 无（不设=官方模式） | 设了即进入本地模式 |
| DEEPFALL_PROXY_URL | 无 | llm-deepseek 适配器的 baseURL，指向代理 |
| DEEPFALL_LOCAL_MODEL | qwen4-35b-a3b-unbound | 模型名 |
| DEEPFALL_ASR_URL | http://127.0.0.1:7871 | 语音服务地址（识别走它的 /v1/audio/transcriptions） |
| DEEPFALL_TTS_BASE_URL | http://127.0.0.1:7871 | Qwen3TTS 服务地址 |
| DEEPFALL_TTS_VOICES | 插件目录 voice-service\voices.json | 声音表（克隆的声音写在这里） |
| PROXY_PORT / OPENAI_BASE_URL / OPENAI_API_KEY / PROXY_MODEL | 8787 / http://10.123.0.2:8085/v1 / sk-CHANGE-ME / qwen4-35b-a3b-unbound | 代理自身配置 |

## 自测

```
node tests/proxy-test.mjs
```

17 项断言覆盖：/models 能力声明、流式 SSE 转换（文本块、工具调用块、stop_reason、usage）、
请求转换（system、图像 base64→image_url、tool_result→tool 角色、tool_use→tool_calls、tools schema）。

## 已验证（2026-12-25）

- 代理自测 17/17 通过。
- 构建通过（lib/index.js，esbuild）。
- 本地 ASR 实测：合并语音服务起在 7871 后，喂入系统 TTS 生成的"今天天气不错"语音，
  转写结果一字不差。识别走服务自带的 /v1/audio/transcriptions（multipart file+language），
  不再依赖 Gradio 接口。src/local-asr.ts 已按此实现。
- 本地模型实测（seppia 时期）：经代理发一张写有 "HELLO 123" 的图片问"图里写了什么"，
  模型答 "HELLO 123"，流式事件完整（message_start → text 块 → message_stop）。
  视觉 + 文本链路全通。现模型后端已切远端 10.123.0.2:8085。
- 本地 TTS 实测（2026-12-25）：7871 服务起后 `/v1/audio/speech`（response_format=pcm）
  出纯 PCM（s16le 单声道 24kHz），御姐声音 4.64s 语音 222720 字节，转 wav 可试听
  （`..\voice-deepfall\tts-service\test-pcm.wav`）。启动.bat 选项 1 全开三服务、选项 4 全停实测通过。
- 合并语音服务实测（2026-12-26）：单进程同时挂识别与合成，/health 返回
  {"status":"ok","tts":true,"asr":true}；设置页状态行显示"语音服务运行中（合成+识别）"。

## 相对原版的改动

- `src/model.ts`：DEEPFALL_LOCAL_BASE_URL 设了就走本地路径——模型名任意（DEEPFALL_LOCAL_MODEL）、
  跳过官方 origin 校验、免 API Key；没设时官方行为一字不变。
- `src/local-asr.ts`（新增）：向 DSH speechToText 注册表注册 qwen3-local provider，
  调 Qwen3ASR 的 Gradio API 转写。
- `src/index.ts`：挂载 local-asr。
- `cordis.patch.yml`：云端 ASR 行禁用，autoOrder 改为 qwen3-local；llm-deepseek 行
  baseURL 读 DEEPFALL_PROXY_URL。
- `proxy/messages-proxy.mjs`（新增）：协议代理。
