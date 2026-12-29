; Deepfall Windows 向导安装包（Inno Setup 6）。
; 常规体验：欢迎页 → 选目录（默认 %LOCALAPPDATA%\DeepfallApp）→ 进度条 → 完成页，装完可勾选启动。
; 目录布局与 Velopack 更新通道一致：current\ 放应用，根放 Deepfall.exe / Update.exe，packages\ 留给更新。
; 版本号由构建脚本 /DMyAppVersion= 传入。

[Setup]
AppName=Deepfall
AppVersion={#MyAppVersion}
AppId=DeepfallApp
DefaultDirName={userappdata}\DeepfallApp
DefaultGroupName=Deepfall
PrivilegesRequired=lowest
DisableProgramGroupPage=yes
WizardStyle=modern
ShowLanguageDialog=no
OutputDir=..\dist\windows\release
OutputBaseFilename=DeepfallApp-win-Setup
SetupIconFile=..\native\windows\Deepfall.ico
UninstallDisplayName=Deepfall
UninstallDisplayIcon={app}\Deepfall.exe
Compression=lzma2/max
SolidCompression=yes
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible

[Files]
; 应用本体进 current\（Velopack 更新通道读这里）
Source: "..\dist\windows\stage\*"; DestDir: "{app}\current"; Flags: recursesubdirs createallsubdirs ignoreversion
; 根目录 stub 与更新器
Source: "..\dist\windows\stage\Deepfall.exe"; DestDir: "{app}"; Flags: ignoreversion
; 根目录 exe 是完整应用副本，启动时要加载同目录的依赖 DLL（Velopack/Newtonsoft/Wpf.Ui 等），
; current\ 里那份它够不着，必须整套跟 stub 同目录。
Source: "..\dist\windows\stage\*.dll"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\dist\windows\stage\Deepfall.exe.config"; DestDir: "{app}"; Flags: ignoreversion
; 根目录 exe 的 Runtime.Ensure 要在自己旁边找 runtime\（node/dsh），current\ 里那份够不着。
Source: "..\dist\windows\stage\runtime\*"; DestDir: "{app}\runtime"; Flags: recursesubdirs createallsubdirs ignoreversion
; 根目录 exe 的 Host.InstallPlugin 要在自己旁边找 plugin\（插件 tgz 解包源）。
Source: "..\dist\windows\stage\plugin\*"; DestDir: "{app}\plugin"; Flags: recursesubdirs createallsubdirs ignoreversion
; 根目录 exe 的桌宠读自己旁边的 skins\bluebell（Skin.cs Shelf.Builtin），current\ 里那份够不着。
Source: "..\dist\windows\stage\skins\*"; DestDir: "{app}\skins"; Flags: recursesubdirs createallsubdirs ignoreversion
Source: "runtime\Update.exe"; DestDir: "{app}"; Flags: ignoreversion

[Dirs]
Name: "{app}\packages"

; Velopack 更新通道读这个键认安装目录；Inno 自己的卸载键是 DeepfallApp_is1，两者并存。
[Registry]
Root: HKCU; Subkey: "Software\Microsoft\Windows\CurrentVersion\Uninstall\DeepfallApp"; ValueType: string; ValueName: "InstallLocation"; ValueData: "{app}"; Flags: uninsdeletekey

[Icons]
Name: "{autodesktop}\Deepfall"; Filename: "{app}\Deepfall.exe"; IconFilename: "{app}\Deepfall.exe"
Name: "{autoprograms}\Deepfall"; Filename: "{app}\Deepfall.exe"; IconFilename: "{app}\Deepfall.exe"

[Run]
Filename: "{app}\Deepfall.exe"; Description: "启动 Deepfall"; Flags: nowait postinstall skipifsilent

[Code]
// 后台可能正占着 current\Deepfall.exe：装前先停掉它，[Run] 装完再拉起来。
function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  ResultCode: Integer;
begin
  Result := '';
  Exec(ExpandConstant('{cmd}'), '/C taskkill /F /IM Deepfall.exe >nul 2>&1', '', SW_HIDE, ewWaitUntilTerminated, ResultCode);
end;

// 已有安装记录（Velopack 或上一次 Inno 装的位置）时，选目录页默认指向它，避免装出第二棵树。
procedure InitializeWizard;
var
  s: string;
begin
  if RegQueryStringValue(HKCU, 'Software\Microsoft\Windows\CurrentVersion\Uninstall\DeepfallApp', 'InstallLocation', s) and DirExists(s) then
    WizardForm.DirEdit.Text := s
  else if RegQueryStringValue(HKCU, 'Software\Microsoft\Windows\CurrentVersion\Uninstall\DeepfallApp_is1', 'InstallLocation', s) and DirExists(s) then
    WizardForm.DirEdit.Text := s;
end;

[UninstallDelete]
Type: filesandordirs; Name: "{app}\current"
Type: filesandordirs; Name: "{app}\packages"
