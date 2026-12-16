; LinCode CLI Windows 一键安装脚本 (Inno Setup 6)
; 特点：
; - 独立 CLI 安装包（仅包含 lincode.exe + lin.cmd，适合终端/自动化用户）
; - 允许用户自由选择安装目录，自动注册用户 PATH
; - 卸载重装保留 %USERPROFILE%\.lincode\ 下的模型配置与 CLI 偏好

#ifndef AppVersion
  #define AppVersion "1.6.0"
#endif

#define AppName "LinCode CLI"
#define AppPublisher "muanlin"
#define AppURL "https://github.com/muanlin/LinCode"

[Setup]
AppId={{7A1B3C4D-8E9F-4A2B-B5C6-1D2E3F4A5B02}
AppName={#AppName}
AppVersion={#AppVersion}
AppVerName={#AppName} {#AppVersion}
AppPublisher={#AppPublisher}
AppPublisherURL={#AppURL}
AppSupportURL={#AppURL}/issues
AppUpdatesURL={#AppURL}/releases
DefaultDirName={localappdata}\Programs\LinCode-CLI
DefaultGroupName={#AppName}
DisableDirPage=no
DisableProgramGroupPage=yes
AllowNoIcons=yes
PrivilegesRequired=lowest
PrivilegesRequiredOverridesAllowed=dialog
OutputDir=..\dist-installer
OutputBaseFilename=LinCode-CLI-Setup-{#AppVersion}-x64
SetupIconFile=..\assets\icons\lincode.ico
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
Name: "addtopath"; Description: "Add 'lincode' and 'lin' commands to user PATH"; GroupDescription: "Additional options:"

[Files]
Source: "..\dist\lincode.exe"; DestDir: "{app}"; Flags: ignoreversion
Source: "lin.cmd"; DestDir: "{app}"; Flags: ignoreversion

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
