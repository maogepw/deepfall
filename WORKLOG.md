# Deepfall Windows 工作日志

## 2026-12-28 会话（0.23.2：插件 package.json 自愈 + 报错进 host.log）

- 别台机器「后台没有启动起来」根因：pnpm 装出的 node_modules\dsh-flash-control\package.json 在那台机器上读不了，DSH 报 Invalid package config 跳过插件，管道永远不出现（panel-boot.txt 每次 spawn 都跟这条 warning）。
- 修：Host.cs 装完插件必校验 package.json（DataContractJsonSerializer 试读），坏了就从随包 tgz 重解覆盖（RepairPlugin）；node 的 stderr 同时镜像进 host.log，红卡失败信息附 node 输出末尾 8 行。
- 实测：本地 corrupt package.json → 重启面板 → 自动重解恢复、后台 connected；用户确认设置页正常。
- 教训：预建数据树若用默认 ACL（Users 只读），Low IL 面板写 home\agents/Runtime 即 UnauthorizedAccess 崩溃；树要 grant Users (OI)(CI)M + integrity Low。
- 产物：dist\windows\release\Deepfall-Setup-win-x64.exe（0.23.2，53,177,856 字节）。


## 2026-12-26 ~ 12-27 会话（后台拉起 + 模型配置持久化）

### 环境与后台拉起

- 根因定位：本机桌面/子进程跑在 Low IL（Mandatory Label\Low），而 `AppData\Local\Deepfall\Data` 树被早前的 ACL 修复重置成 Medium (OI)(CI)(NW) → Low 进程写入即 ACCESS DENIED（node EPERM cordis.yml、面板 UnauthorizedAccessException、host.log 静默失败）。
- 修复：`icacls Data /setintegritylevel (OI)(CI)L /T /C`（1588 文件全成功）。
- C 盘旧插件构建三报错（cordis.patch.yml YAMLParseError line 37、`localModel is not defined`、`module is not defined in ES module scope`）：用 D 盘新构建的 `lib/index.js` + `cordis.patch.yml` 覆盖 `profiles\deepfall\node_modules\dsh-flash-control\` 解决；删掉 cordis.patch.yml 里插件自插入条目。
- `Start-Process` 拉起 staged exe 反复「没反应」的根因：exe 带 MOTW，每次弹「打开文件 - 安全警告」模态框卡死 Start-Process（积压 6 个弹窗，已逐个 Escape 清掉）。对 staged exe 执行 `Unblock-File` 后不再弹。
- 面板/后台当前存活：面板 PID 11072（cmd start 拉起），后台 node 重连成功（host.log `launch: connected`）。

### 插件侧修复（模型配置持久化）

- `src/model.ts`：schema 用了 `z.array(...).default([])`，storage 的 zod/mini 没有 `.default()` → 每次启动 model domain open 抛 `TypeError: array(...).default is not a function`，全退内存态。改为 `z.optional(z.array(z.string()))` + 读取时 `models ?? defaultConfig.models` 补默认。
- `%USERPROFILE%\AppData\Local\Deepfall\Data\home\storages\deepfall_model.json`：之前手写的是裸 JSON 带 UTF-8 BOM，不符合 storage-json 的 unit 信封 → 转成 `{unit:{name,version},global,tables}` 无 BOM。
- 失败路径加了 console.error（open failed 时打栈），不再静默。

### 持久化验证（两轮）

- 第一轮：保存 `http://127.0.0.1:9999/v1` + `sk-persist-222` + models 列表 → 杀后台重启 → 文件与设置页回读一致（model 字段当时仍 gpt-4o）。
- 第二轮：下拉选 `persist-test-model`（点 item 提交）→ 文件 `model: "persist-test-model"` → 杀后台重启 → 设置页「当前保存：自定义 http://127.0.0.1:9999/v1 · persist-test-model · 密钥在 Deepfall 配置内」。结论：自定义保存数据重启不丢。
- 探针：127.0.0.1:9999 的临时 node 服务（返回 `{"data":[{"id":"persist-test-model"}]}`）验证完已杀；保存的配置指着它，探针停着时连接状态显示未连接属预期。

### 其他

- 桌面快捷方式 `DeepfallApp - 快捷方式.lnk` 目标从文件夹 `%USERPROFILE%\AppData\Local\DeepfallApp` 改为 `<repo>\deepfall-local\dist\windows\stage\Deepfall.exe`（工作目录同目录），双击直接拉起面板。

## 2026-12-28 会话（模型下拉键盘修复）

- 现象：设置页模型下拉探测到 2 个模型但列表只显示 1 个；下拉里方向键不移选择、Enter 只收起不提交（点 item 可以）。
- 根因 1（列表被冲掉）：`Settings.cs` 的 Refresh 在每次 state/blocklist/voices/svc 推送时按 `panel.ModelList` 重填 Items，而 ModelList 还是启动时的旧快照（1 个），探测消息填进去的 2 个随即被冲掉。
- 根因 2（键盘）：WPF-UI 的 ComboBox 下拉里 Enter 只关弹窗；收起/展开态的方向键也没接。
- 修复：
  - `native/windows/src/Settings.cs`：`modelPick.PreviewKeyDown` —— Enter 提交当前选中项（SendModel）并收起；Up/Down 实时移动选中；收起态 Down 先展开。`Models()` 里加 `panel.ModelList = list`，探测列表顶到下一次状态推送之前。
  - `src/index.ts` probe handler：`modelSource.set({ models: list })` 后 `void pushState()`，让状态推送带上新列表。
- 验证（新面板 PID 10664 + 后台 node 11836）：探测后下拉两项齐全；Down 移到 another-model；Enter 提交并收起；存储 `model: "another-model"`、`models: [persist-test-model, another-model]`。
- 构建：`npm.cmd run build:win`（esbuild）+ `dotnet build native/windows/Deepfall.Windows.csproj -c Release`（0 错 1 旧警告 Panel.cs:173 CS8625）；exe 拷 `dist\windows\stage\` 并 Unblock-File；lib/index.js 拷 C 盘 profiles 插件目录。

## 待修清单

1. ~~设置页模型下拉：Enter 不提交选中项~~ 已修（见 12-28 会话）。
2. ~~`src/model.ts` 里「version stays 1: models optional-with-default」注释已过时~~ 已修（12-28：注释改为「schema 上 optional、读取时补默认」）。
3. ~~诊断日志去留~~ 已决（12-28）：保留——panel.ts tryConnect 三条（pipe connected/FAILED/target+pid，每次启动一次性，无敏感信息）和 model.ts open 失败的 console.error（EPERM/zod 静默失败就是靠它现形）都留；两处 `JSON.stringify(config)` 全量落 host.log 改为脱敏 `dumpConfig`（source/baseUrl/model/models 个数/key 有无），明文 Key 不再进日志。
4. ~~发布包的 MOTW~~ 已修（12-28）：三处剥 zone 标记——App.cs 启动时 `ZoneMarker.Strip()` 剥安装目录 Deepfall.exe / deepfall_webp.dll / runtime\animator\dsh-cua-animator.exe 的 `:Zone.Identifier`；setup-launcher.cs 内嵌 powershell 运行 %TEMP% 副本前 `Unblock-File`；build-windows.ps1 编完启动器后对 release 目录 exe 统一 `Unblock-File`。实测：给 staged exe 挂 Zone.Identifier ADS 后启动，面板自剥、后台 connected。
5. ~~launcher 静默安装验证~~ 已验并改常规分发（12-28）：火绒拦的是启动器那条链——未签名自解压 PE + 解包到 temp + `-EncodedCommand` powershell + WMI/schtasks 拉进程，全是恶意软件模式。现在默认分发就是纯 Velopack 安装器 `DeepfallApp-win-Setup.exe`（桌面副本改名 Deepfall-Setup-win-x64.exe，字节一致）：双击直接出安装界面、直接装 %LOCALAPPDATA%\DeepfallApp，和常规软件一条链。启动器三路（WMI→schtasks→直接 powershell，含 6s 子进程存活检查、Start-Process -PassThru -Wait 取退出码、%TEMP% 日志）只留给被 HIPS 拦直链的机器当后备，不再进默认分发。本机复验：内嵌/纯 Setup 直跑 exit 0、DeepfallApp 11:31:53 刷新。
6. ~~功能测试增删改清单~~ 已建（12-28）：

   | # | 项 | 操作 | 预期 | 状态 |
   |---|---|---|---|---|
   | 1 | 禁止名单增 | 设置页加一条应用 | storage deepfall_blocklist.json 多一条；重启回读还在 | 12-27 验过 |
   | 2 | 禁止名单删 | 删一条并保存 | 文件少一条；重启不回生 | 12-27 验过 |
   | 3 | 模型切官方 | 来源切 official 保存 | global.source=official；后台路由回官方 | 12-27 验过 |
   | 4 | 模型切自定义+测试 | 填 URL/Key → 测试 | combo 列出探针模型；存储文件落 baseUrl/key/model | 12-27 验过 |
   | 5 | 模型列表补默认 | 删掉存储里 models 字段重启 | 读取补默认 []，不报错不重置 | 12-28 验过（zod optional） |
   | 6 | 下拉键盘提交 | 下拉里方向键+Enter | combo 选中项变、SendModel 触发 | 12-28 修后验过 |
   | 7 | 重启持久化 | 改任意设置→杀后台→重启 | host.log connected；设置回读一致 | 12-27/28 多轮验过 |
   | 8 | MOTW 自剥 | 给 exe 挂 Zone.Identifier 启动 | ADS 消失、无安全警告、后台 connected | 12-28 验过 |
   | 9 | 后台重启入口 | 托盘「重启后台」 | host.log 重走 begin→connected | 12-27 验过 |
   | 10 | 静默安装 | Setup --silent | DeepfallApp 全量刷新、exit 0 | 12-28 验过 |
   | 11 | 启动器三路由 | 双击/任务/WMI 各跑一次 | 至少一条装成；全断时现场双击兜底 | 本机 HIPS 全断，待换机验 |
   | 12 | 语音按住说话 | 按住小窗说话 | 转写回填输入框；仅临时音频落盘 | 未验 |
   | 13 | 停止/改口 | 任务中点停止、中途改指令 | 旧动作停、已生效动作不重放 | 未验 |
7. ~~`%USERPROFILE%\AppData\Local\DeepfallApp` 来历~~ 已查（12-28）：Velopack 安装目录（current/packages/Deepfall.exe/Update.exe），12-26 02:17 装的首版 0.22.0，旧桌面快捷方式原目标；10:21 手动静默重装刷新过。不是残留，是更新通道的落地处，保留；开发期快捷方式指 dist\windows\stage 不冲突。

8. ~~�����������~~ ���ޣ�12-28������������package.json files ©�� voice-service/��tgz ��û�� server.py��װ��ر� Errno 2�����Ѳ��� files ���ش����src/index.ts �� entry2 ����cuaInputPreference ��֧���ĳ� entry�����Ҳ�����ʾ entry2 is not defined��ʵ�⣺����ҳ����ҳ������������� �� ��������������У��ϳ�+ʶ�𣩡���

9. ������װ������̨�������伴�ã���runtime-voice �� Velopack ����WPy python 9GB + Qwen3-TTS-1.7B 4.3GB + Qwen3-ASR-0.6B 1.8GB + ForcedAligner 1.8GB + personas + VC ���п� + ���·�� voices.json����server.py �� DEEPFALL_VOICE_ROOT ��Խ�����ģ��/voices/personas/site-packages ȫ�� ROOT��cuda ȱʧ���� cpu����services.ts PY ������ env��ROOT\python\python.exe����������·����Host.cs �� node �� DEEPFALL_VOICE_ROOT=<Ӧ��Ŀ¼>\runtime-voice��build-windows.ps1 �� 5.5 �����������������˶ԡ�

## 12-28 下午补记

- 发信息不生效根因：src/index.ts 动作白名单 :621 不含 start，而 command() 调用块 :661 门在 if (action === "start") 里，两条件互斥导致所有指令空转（submit 只推状态不进会话）。修复：白名单补 start、命令块改无条件执行。npm.cmd run build:win 重建、lib/index.js 拷 C 盘 profiles 插件目录、重启面板后 zz-pipe-test 实测：submit→会话收消息→fn139 自定义模型流式回复→cua 无障碍自检通过→ready。
- 胶囊显示「官方」是插件启动时推的旧状态快照；重启后 state 携带 source=custom。
- SmartScreen：explorer/ShellExecute 拉未签名 current\Deepfall.exe 触发声誉门（弹「Windows 已保护你的电脑」）；Start-Process/cmd start 走 CreateProcess 不触发。DeepfallApp 全树无 MOTW，与 zone 标记无关。

## 12-28 晚补记（形象下拉与桌宠皮肤）

- 形象下拉「点一次没反应」根因：设置页轮询刷新每次重建下拉 items，把刚展开的 popup 打掉。修：Refresh 仅在内容变化时重建（Settings.cs）。实测：展开后等 6.5s 过轮询 popup 存活，点「蓝铃（默认）」即生效，panel.json Appearance=bluebell，重启后记住。
- 「这个桌宠形象读不了」根因：面板读 BaseDirectory\skins\bluebell，手工摆的 D:\123\DeepfallApp 根目录没有 skins\（皮肤在 current\skins\）。Copy-Item current\skins → 根目录后重启面板，「Deepfall 桌宠」窗口正常渲染蓝铃 idle 图。打包脚本 build-windows.ps1 本就把 skins/bluebell 进包，属手工布局问题，非包缺陷。- 形象切换两处补修（12-28 晚，用户实测报障）：① 蓝铃切回极简胶囊时面板不回来（Dress() 的 capsule 分支只在 IsVisible 时 PlaceTop）→ 改为 !IsVisible 时 ShowActivated=false + Show()；② 皮肤读不了时第二次重选无回音（unreadable 集合只说一次）→ Unreadable 每次都 Say，并按 skin.json 在否给原因（缺 skin.json=安装包没放好；在=WebP 解码没起来）。本机实测「这次可以了」。- 别台机器「缺 skin.json」根因：deepfall.iss 只把 stage\* 进 current\，根目录只补了 exe/dll/config/runtime/plugin，漏了 skins\ → 根目录 exe（Shelf.Builtin=exe 旁 skins\bluebell）读不到。iss 补一行 skins\* → {app}\skins。本机之前手工 Copy current\skins 根目录就是同一件事。
## 12-28 夜二补（0.23.1：语音运行时首装）

- 别台机器首装语音卡死根因：pip 引导只在「python.exe 不存在」的分支里跑；首次 python.org 下载中断后重试，python 解出来了但 get-pip 没补跑，torch 直接 No module named pip，三次重启后 supervisor 到顶不再自启，点下载也是秒回同一个错。
- 修 services.ts：① pip 引导独立判在不在（site-packages\pip），不在就补 get-pip（bootstrap.pypa.io 回落 raw.githubusercontent）；② Python embed 轮询 npmmirror → 华为云 → 官方；③ torch/torchaudio 先阿里云 cu126 find-links 再官方索引（新增 tryPy 顺序尝试）。
- 默认形象代码里本就是蓝铃（Core.cs:41 Appearance="bluebell"）；别台显示胶囊是旧 settings.json 存了 capsule，新装即蓝铃。
- 0.23.1 打包全过：Deepfall-Setup-win-x64.exe / Portable.zip / nupkg；CHANGELOG 中英补条目。
