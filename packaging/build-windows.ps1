# Builds the Windows download on a Windows machine with Node, the .NET 10 SDK and Visual Studio's C++ tools (GitHub's
# windows-latest): the plugin package (the Mac's esbuild bundle, without the Mac panel or the skins), the WPF panel with
# 蓝铃's WebP and Google's libwebp to read them, the lockfile of the DSH host and DSH's own Windows border animator, and
# one Velopack per-user installer. Node and the DSH host are not in it: the panel fetches them on first start
# (Runtime.cs). The optional office engine (about 74 MB) is left out of the host's lockfile.
#   pwsh packaging/build-windows.ps1 [-Out dist/windows] [-FeedUrl https://<update folder>]
# -FeedUrl is built into the panel for Velopack's update check; the source names no feed.
# packaging/runtime/package-lock.json comes from `npm install --package-lock-only --ignore-scripts` on npmmirror (a
# version there is on the official registry too, not always the other way), each entry's sha512 then checked against
# the official registry; package-lock.win32.json is the same less the six office engine packages and their references.
param([string]$Out = 'dist/windows', [string]$FeedUrl = '')
# npm/dotnet/vpk 往 stderr 打进度，EAP=Stop 会把正常构建判成终止错误；失败靠显式 $LASTEXITCODE 检查兜底。
$ErrorActionPreference = 'Continue'
# npm/dotnet 往 stderr 打进度会让 $true 把正常构建判成终止错误；关键失败另有显式 throw 兜底。
$PSNativeCommandUseErrorActionPreference = $false
$Root = if ($PSScriptRoot) { Split-Path $PSScriptRoot } else { (Get-Location).Path }
Set-Location $Root
if ($FeedUrl -and $FeedUrl -notmatch '^https://') { throw '-FeedUrl 必须是 https 地址。' }
$package = Get-Content package.json -Raw | ConvertFrom-Json
$version = $package.version
$stage = Join-Path $Out 'stage'
$tar = "$env:SystemRoot\System32\tar.exe"
if (Test-Path $Out) { Remove-Item -Recurse -Force $Out }
New-Item -ItemType Directory -Force (Join-Path $stage 'plugin'), (Join-Path $stage 'runtime') | Out-Null
$stage = (Resolve-Path $stage).Path

Write-Host '0. 语音小件进插件包：推理代码、personas、voices、VC 运行库、模型清单（大模型别台机器首启下载）'
$vs = Join-Path $Root 'voice-service'
function Copy-Voice($from, $to) {
  New-Item -ItemType Directory -Force $to | Out-Null
  & robocopy $from $to /E /NFL /NDL /NJH /NJS /XD __pycache__ | Out-Null
  if ($LASTEXITCODE -ge 8) { throw "语音件拷贝失败：$from" }
}
# 仓库 voice-service 已自带推理代码/personas/VC 运行库/voices；开发机另有 local-voice 源时以它为准覆盖。
foreach ($lv in @($env:DEEPFALL_LOCAL_VOICE, (Join-Path $Root 'local-voice')) | Where-Object { $_ }) {
  if (Test-Path "$lv\Qwen3TTS_Pro\faster-qwen3-tts-main") {
    Copy-Voice "$lv\Qwen3TTS_Pro\faster-qwen3-tts-main" "$vs\faster-qwen3-tts-main"
    Copy-Voice "$lv\Qwen3TTS_Pro\personas" "$vs\personas"
    Copy-Voice "$lv\Qwen3TTS_Pro\VC运行库" "$vs\VC运行库"
    break
  }
}
$voicesSrc = @($env:DEEPFALL_TTS_VOICES_SRC, (Join-Path $Root 'voice-service\voices.json')) | Where-Object { $_ -and (Test-Path $_) } | Select-Object -First 1
$voices = Get-Content $voicesSrc -Raw -Encoding UTF8 | ConvertFrom-Json
foreach ($voice in $voices.PSObject.Properties) { $voice.Value.ref_audio = 'personas\\' + (Split-Path $voice.Value.ref_audio -Leaf) }
[IO.File]::WriteAllText((Join-Path $vs 'voices.json'), ($voices | ConvertTo-Json -Depth 5), (New-Object Text.UTF8Encoding $false))
$modelDirs = @(
  @{ src = "$lv\Qwen3TTS_Pro\models\Qwen3-TTS-12Hz-1.7B-Base"; leaf = 'Qwen3-TTS-12Hz-1.7B-Base'; repo = 'Qwen/Qwen3-TTS-12Hz-1.7B-Base' },
  @{ src = "$lv\Qwen3ASR\models\Qwen\Qwen3-ASR-0.6B";          leaf = 'Qwen3-ASR-0.6B';          repo = 'Qwen/Qwen3-ASR-0.6B' },
  @{ src = "$lv\Qwen3ASR\models\Qwen\Qwen3-ForcedAligner-0.6B"; leaf = 'Qwen3-ForcedAligner-0.6B'; repo = 'Qwen/Qwen3-ForcedAligner-0.6B' }
)
$manifest = @()
foreach ($md in $modelDirs) {
  $base = (Resolve-Path $md.src).Path
  Get-ChildItem $base -Recurse -File | ForEach-Object {
    $rel = 'models/' + $md.leaf + '/' + $_.FullName.Substring($base.Length + 1).Replace('\', '/')
    $manifest += [ordered]@{ repo = $md.repo; rel = $rel; sha256 = (Get-FileHash $_.FullName -Algorithm SHA256).Hash.ToLower(); size = $_.Length }
  }
}
[IO.File]::WriteAllText((Join-Path $vs 'voice-manifest.json'), ($manifest | ConvertTo-Json -Depth 5), (New-Object Text.UTF8Encoding $false))
'模型清单 {0} 个文件，{1:N1} GB' -f $manifest.Count, (($manifest | ForEach-Object { $_.size } | Measure-Object -Sum).Sum / 1GB)

Write-Host '1. 插件包（Windows 不读包里的皮肤和 Mac 的锁文件，重新打包时拿掉）'
npm run build:win
if ($LASTEXITCODE -ne 0) { throw "esbuild 失败 rc=$LASTEXITCODE" }
npm pack --pack-destination (Join-Path $stage 'plugin')
if ($LASTEXITCODE -ne 0) { throw "npm pack 失败 rc=$LASTEXITCODE" }
$tgz = Join-Path $stage "plugin/dsh-flash-control-$version.tgz"
$unpacked = Join-Path $Out 'plugin'
New-Item -ItemType Directory -Force $unpacked | Out-Null
& $tar -xzf $tgz -C $unpacked
Remove-Item -Recurse -Force (Join-Path $unpacked 'package/skins'), (Join-Path $unpacked 'package/packaging')
& $tar -czf $tgz -C $unpacked package

Write-Host '2. 悬浮窗与 DSH 宿主的 Windows 锁文件'
dotnet publish native/windows/Deepfall.Windows.csproj -c Release -o $stage "-p:DeepfallFeed=$FeedUrl" "-p:Version=$version"
if ($LASTEXITCODE -ne 0) { throw "dotnet publish 失败 rc=$LASTEXITCODE" }
Copy-Item packaging/runtime/package.json (Join-Path $stage 'runtime')
Copy-Item packaging/runtime/package-lock.win32.json (Join-Path $stage 'runtime/package-lock.json')

Write-Host '3. 构建机自己的运行环境：系统 Node + 锁文件 npm ci 装 DSH 宿主（编动画、跑升级检查用，不进包）'
# 旧路是嵌套 powershell 跑 [Deepfall.Runtime]::Ensure：火绒对 powershell 拉 powershell 弹「执行可疑脚本」，
# 且 LoadFrom 在沙箱里本就不稳。直接走 npm ci，少一层进程少一次弹窗。
$runtime = Join-Path (Resolve-Path $Out).Path 'runtime'
$clock = [Diagnostics.Stopwatch]::StartNew()
New-Item -ItemType Directory -Force $runtime | Out-Null
Copy-Item packaging/runtime/package.json, packaging/runtime/package-lock.win32.json $runtime -Force
Rename-Item (Join-Path $runtime 'package-lock.win32.json') 'package-lock.json' -Force
Push-Location $runtime; npm ci --no-audit --no-fund; Pop-Location
if ($LASTEXITCODE -ne 0) { throw "npm ci 失败 rc=$LASTEXITCODE" }
$node = (Get-Command node).Source
$dsh = $runtime
if (-not (Test-Path $node) -or -not (Test-Path $dsh)) { throw "运行环境没装好：$node、$dsh" }
'运行环境就绪，用时 {0:N0} 秒，{1:N0} 字节：{2}、{3}' -f $clock.Elapsed.TotalSeconds, (Get-ChildItem $runtime -Recurse -File | Measure-Object Length -Sum).Sum, $node, $dsh

Write-Host '4. 窗口边框与光标动画（DSH 自带脚本，产到包里，首次启动时放进宿主）'
& $node (Join-Path $dsh 'node_modules/@deepseek-ai/dsh-cua-animations/native/build.mjs') --arch x64 --output-directory (Join-Path (Resolve-Path $stage).Path 'runtime/animator')
if ($LASTEXITCODE -ne 0) { throw "动画构建失败 rc=$LASTEXITCODE" }

Write-Host '5. 桌宠蓝铃：仓库里的 21 个 WebP 原样，加每帧毫秒与画布尺寸（读自 ANMF、VP8X 块；ImageMagick 报的单位随版本变）'
$skin = Join-Path $stage 'skins/bluebell'
New-Item -ItemType Directory -Force $skin | Out-Null
$source = Get-Content skins/bluebell/skin.json -Raw -Encoding UTF8 | ConvertFrom-Json
$states = [ordered]@{}
foreach ($state in $source.states.PSObject.Properties) {
  $webp = Join-Path skins/bluebell $state.Value.file
  # Frame times: 24 bits at offset 12 of each ANMF chunk's data. The canvas: 24 bits each, less one, at 4 and 7 of VP8X's.
  $bytes = [IO.File]::ReadAllBytes((Resolve-Path $webp)); $ms = @(); $at = 12; $w = 0; $h = 0
  while ($at + 8 -le $bytes.Length) {
    $size = [BitConverter]::ToInt32($bytes, $at + 4)
    $chunk = [Text.Encoding]::ASCII.GetString($bytes, $at, 4)
    if ($chunk -eq 'ANMF') { $ms += $bytes[$at + 20] + 256 * $bytes[$at + 21] + 65536 * $bytes[$at + 22] }
    if ($chunk -eq 'VP8X') { $w = 1 + $bytes[$at + 12] + 256 * $bytes[$at + 13] + 65536 * $bytes[$at + 14]; $h = 1 + $bytes[$at + 15] + 256 * $bytes[$at + 16] + 65536 * $bytes[$at + 17] }
    $at += 8 + $size + $size % 2
  }
  if ($ms.Count -lt 1 -or $ms.Count -gt 240 -or ($ms | Where-Object { $_ -lt 20 }) -or $w -lt 1 -or $w -gt 512 -or $h -lt 1 -or $h -gt 512) { throw "$($state.Name)：帧时长或画布读不对" }
  Copy-Item $webp $skin
  $states[$state.Name] = [ordered]@{ file = $state.Value.file; count = $ms.Count; ms = $ms; width = $w; height = $h }
}
$skinJson = [ordered]@{ format = $source.format; name = $source.name; author = $source.author; license = $source.license; scale = $source.scale; states = $states } | ConvertTo-Json -Depth 5
[IO.File]::WriteAllText((Join-Path $skin 'skin.json'), $skinJson, (New-Object Text.UTF8Encoding $false))
Copy-Item skins/bluebell/LICENSE-ARTWORK $skin
Write-Host '6. WebP 解码库：Google 官方 libwebp 1.6.0 的静态库（静态 C 运行库）链成单个 DLL，只依赖 KERNEL32'
$zip = Join-Path $Out 'libwebp.zip'
$cache = Join-Path $env:TEMP 'libwebp-1.6.0-windows-x64.cache.zip'
if (Test-Path $cache) { if ((Get-FileHash $cache -Algorithm SHA256).Hash -eq '48886F506B21F62E4661F0F4CBFCA19800897C385128E8902542D29A950C93F1') { Copy-Item $cache $zip } }
if (-not (Test-Path $zip)) { Invoke-WebRequest https://storage.googleapis.com/downloads.webmproject.org/releases/webp/libwebp-1.6.0-windows-x64.zip -OutFile $zip; Copy-Item $zip $cache -Force }
if ((Get-FileHash $zip -Algorithm SHA256).Hash -ne '48886F506B21F62E4661F0F4CBFCA19800897C385128E8902542D29A950C93F1') { throw 'libwebp 校验失败。' }
Expand-Archive $zip $Out
$lib = Join-Path $Out 'libwebp-1.6.0-windows-x64/lib'
$dll = Join-Path $Out 'webp/deepfall_webp.dll'
New-Item -ItemType Directory -Force (Split-Path $dll) | Out-Null
$vs = & "${env:ProgramFiles(x86)}\Microsoft Visual Studio\Installer\vswhere.exe" -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
Import-Module (Join-Path $vs 'Common7/Tools/Microsoft.VisualStudio.DevShell.dll')
Enter-VsDevShell -VsInstallPath $vs -SkipAutomaticLocation -DevCmdArguments '-arch=x64 -host_arch=x64' | Out-Null
$exports = 'WebPAnimDecoderOptionsInitInternal', 'WebPAnimDecoderNewInternal', 'WebPAnimDecoderGetInfo', 'WebPAnimDecoderGetNext', 'WebPAnimDecoderDelete'
link /DLL /NOLOGO /MACHINE:X64 /OPT:REF /OPT:ICF "/OUT:$dll" (Join-Path $lib 'libwebpdemux.lib') (Join-Path $lib 'libwebp.lib') ($exports | ForEach-Object { "/EXPORT:$_" })
$exported = @(dumpbin /NOLOGO /EXPORTS $dll | Select-String '\s(WebP\w+)$' | ForEach-Object { $_.Matches[0].Groups[1].Value })
$imports = @(dumpbin /NOLOGO /DEPENDENTS $dll | Select-String '^\s+(\S+\.dll)$' | ForEach-Object { $_.Matches[0].Groups[1].Value })
"导出表：$($exported -join '、')"
"导入表：$($imports -join '、')"
if (Compare-Object ($exported | Sort-Object) ($exports | Sort-Object)) { throw '导出不是这 5 个函数。' }
if ($imports.Count -ne 1 -or $imports[0] -ne 'KERNEL32.dll') { throw '除 KERNEL32 外还依赖了别的 DLL。' }
Copy-Item $dll $stage
Copy-Item third-party/LICENSE.libwebp (Join-Path $stage 'LICENSE.libwebp.txt')

Write-Host '7. 安装包：只有 Inno 向导版一个 Setup（欢迎/选目录/进度条/完成页），nupkg 与 RELEASES 留给更新通道'
dotnet tool update --global vpk --version 1.2.161
vpk pack --packId DeepfallApp --packVersion $version --packDir $stage --mainExe Deepfall.exe --packTitle Deepfall `
  --packAuthors 'Deepfall contributors' --icon native/windows/Deepfall.ico --outputDir (Join-Path $Out 'release')
if ($LASTEXITCODE -ne 0) { throw "vpk pack 失败 rc=$LASTEXITCODE" }
$iscc = @("$env:LOCALAPPDATA\Programs\Inno Setup 6\ISCC.exe", "${env:ProgramFiles(x86)}\Inno Setup 6\ISCC.exe", "$env:ProgramFiles\Inno Setup 6\ISCC.exe") | Where-Object { Test-Path $_ } | Select-Object -First 1
if (-not $iscc) { throw '没装 Inno Setup 6，编不出向导安装包。' }
& $iscc "/DMyAppVersion=$version" (Join-Path $Root 'packaging/deepfall.iss')
if ($LASTEXITCODE -ne 0) { throw "ISCC 失败 rc=$LASTEXITCODE" }
$setup = Join-Path $Out 'release/DeepfallApp-win-Setup.exe'
if (-not (Test-Path $setup)) { throw 'Inno 安装包没出来。' }
# 构建机产物不留 zone 标记：拷去别处或经下载链落地时 MOTW 会弹安全警告卡启动。
Get-ChildItem (Join-Path $Out 'release') -Filter '*.exe' | ForEach-Object { Unblock-File $_.FullName -ErrorAction SilentlyContinue }

Write-Host '8. 产物核对'
$need = 'Deepfall.exe', 'deepfall_webp.dll', 'LICENSE.libwebp.txt', 'runtime/package.json', 'runtime/package-lock.json', 'runtime/animator/dsh-cua-animator.exe',
  'runtime/animator/dsh-cua-animator.json', "plugin/dsh-flash-control-$version.tgz", 'skins/bluebell/skin.json', 'skins/bluebell/LICENSE-ARTWORK'
$need += @($states.Values | ForEach-Object { "skins/bluebell/$($_.file)" })
$missing = $need | Where-Object { -not (Test-Path (Join-Path $stage $_)) }
if ($missing) { throw "缺少：$($missing -join '、')" }
foreach ($gone in 'node', 'host') { if (Test-Path (Join-Path $stage $gone)) { throw "$gone 不该进包。" } }
if (Select-String (Join-Path $stage 'runtime/package-lock.json') -Pattern 'libreoffice-kit-[a-z]') { throw '办公引擎不该进锁文件。' }
if (& $tar -tzf $tgz | Select-String '^package/(skins|packaging)/') { throw '插件包里不该有皮肤或锁文件。' }
foreach ($voiceNeed in 'package/voice-service/server.py', 'package/voice-service/voice-manifest.json', 'package/voice-service/voices.json', 'package/voice-service/personas', 'package/voice-service/faster-qwen3-tts-main') {
  if (-not (& $tar -tzf $tgz | Select-String ([regex]::Escape($voiceNeed)))) { throw "插件包缺：$voiceNeed" }
}
'蓝铃 WebP {0} 个，{1} 帧' -f $states.Count, ($states.Values | ForEach-Object { $_.count } | Measure-Object -Sum).Sum
'{0,12:N0}  deepfall_webp.dll' -f (Get-Item $dll).Length
Get-ChildItem (Join-Path $Out 'release') | ForEach-Object { '{0,12:N0}  {1}  {2}' -f $_.Length, (Get-FileHash $_.FullName).Hash.Substring(0, 16), $_.Name }
