; LinCode Desktop + CLI Windows 一键安装脚本 (Inno Setup 6)
; 特点：
; - 用户态免管理员安装，同时允许用户自由选择任意盘符/目录（DisableDirPage=no）
; - 内含自包含 .NET 8 桌面端宿主 + WebView2Loader + lincode.exe (CLI/后端合一) + lin.cmd 别名
; - 可选自动将 CLI 注册到当前用户 PATH
; - 卸载与重装默认保留 %USERPROFILE%\.lincode\ 下的全部会话、模型配置与凭证数据

#ifndef AppVersion
  #define AppVersion "1.6.5"
#endif

#define AppName "LinCode"
#define AppPublisher "muanlin"
#define AppURL "https://github.com/muanlin/LinCode"
#define AppExeName "LinCodeDesktop.exe"

[Setup]
AppId={{9B7D4E5E-4F2C-4E1C-9B2A-7C8F1A2D6E01}
AppName={#AppName}
AppVersion={#AppVersion}
AppVerName={#AppName} {#AppVersion}
AppPublisher={#AppPublisher}
AppPublisherURL={#AppURL}
AppSupportURL={#AppURL}/issues
AppUpdatesURL={#AppURL}/releases
DefaultDirName={localappdata}\Programs\LinCode
DefaultGroupName={#AppName}
DisableDirPage=no
DisableProgramGroupPage=yes
AllowNoIcons=yes
PrivilegesRequired=lowest
PrivilegesRequiredOverridesAllowed=dialog
OutputDir=..\dist-installer
OutputBaseFilename=LinCode-Setup-{#AppVersion}-x64
SetupIconFile=..\assets\icons\lincode.ico
UninstallDisplayIcon={app}\{#AppExeName}
UninstallDisplayName={#AppName}
Compression=lzma2/max
SolidCompression=yes
WizardStyle=modern
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
ChangesEnvironment=yes

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"

[Tasks]
Name: "desktopicon"; Description: "Create a desktop shortcut for LinCode"; GroupDescription: "Additional options:"
Name: "addtopath"; Description: "Add 'lincode' and 'lin' CLI commands to user PATH"; GroupDescription: "Additional options:"

[Files]
; 桌面端自包含宿主（含 LinCodeDesktop.exe、WebView2Loader.dll 与 .NET 8 运行库）
Source: "..\dist-desktop\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs
; 同目录后端 + CLI 二进制与别名垫片（零重复体积）
Source: "..\dist\lincode.exe"; DestDir: "{app}"; Flags: ignoreversion
Source: "lin.cmd"; DestDir: "{app}"; Flags: ignoreversion

[Icons]
Name: "{autoprograms}\{#AppName}"; Filename: "{app}\{#AppExeName}"
Name: "{autodesktop}\{#AppName}"; Filename: "{app}\{#AppExeName}"; Tasks: desktopicon

[Run]
Filename: "{app}\{#AppExeName}"; Description: "Launch {#AppName}"; Flags: nowait postinstall skipifsilent

[Code]
const
  EnvRegKey = 'Environment';

procedure AddToUserPath(Dir: string);
var
  Paths: string;
begin
  if not RegQueryStringValue(HKEY_CURRENT_USER, EnvRegKey, 'Path', Paths) then
    Paths := '';
  if Pos(';' + Uppercase(Dir) + ';', ';' + Uppercase(Paths) + ';') > 0 then
    Exit;
  if (Paths <> '') and (Paths[Length(Paths)] <> ';') then
    Paths := Paths + ';';
  Paths := Paths + Dir;
  RegWriteExpandStringValue(HKEY_CURRENT_USER, EnvRegKey, 'Path', Paths);
end;

procedure RemoveFromUserPath(Dir: string);
var
  Paths, UpperDir, Entry, ResultPaths: string;
  P: Integer;
begin
  if not RegQueryStringValue(HKEY_CURRENT_USER, EnvRegKey, 'Path', Paths) then
    Exit;
  UpperDir := Uppercase(Dir);
  ResultPaths := '';
  while Paths <> '' do
  begin
    P := Pos(';', Paths);
    if P > 0 then
    begin
      Entry := Copy(Paths, 1, P - 1);
      Delete(Paths, 1, P);
    end
    else
    begin
      Entry := Paths;
      Paths := '';
    end;
    if (Entry <> '') and (Uppercase(Entry) <> UpperDir) then
    begin
      if ResultPaths <> '' then
        ResultPaths := ResultPaths + ';';
      ResultPaths := ResultPaths + Entry;
    end;
  end;
  RegWriteExpandStringValue(HKEY_CURRENT_USER, EnvRegKey, 'Path', ResultPaths);
end;

procedure CurStepChanged(CurStep: TSetupStep);
begin
  if (CurStep = ssPostInstall) and WizardIsTaskSelected('addtopath') then
    AddToUserPath(ExpandConstant('{app}'));
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
begin
  if CurUninstallStep = usPostUninstall then
    RemoveFromUserPath(ExpandConstant('{app}'));
end;
