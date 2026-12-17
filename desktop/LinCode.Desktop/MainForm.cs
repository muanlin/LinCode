using System.Diagnostics;
using System.Drawing;
using System.Runtime.InteropServices;
using System.Text.Json;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace LinCode.Desktop;

/// <summary>
/// LinCode Windows 桌面主窗口（WebView2 宿主原型）。
/// 职责：窗口承载、深色标题栏、WebView2 运行时检测、严格同源导航守卫、受控令牌投递与退出保护。
/// </summary>
internal sealed class MainForm : Form
{
    private const string WebView2DownloadUrl = "https://developer.microsoft.com/en-us/microsoft-edge/webview2/";
    private readonly DesktopLaunchOptions _options;
    private readonly WebView2 _webView;
    private readonly Label _loadingLabel;

    private BackendManager? _backend;
    private Uri? _allowedOrigin;
    private bool _isAgentRunning;
    private bool _shutdownConfirmed;
    private bool _closingInProgress;

    public MainForm(DesktopLaunchOptions options)
    {
        DesktopBrandConfig brand = DesktopBrandConfig.Current;
        _options = options;
        Text = brand.WindowTitle;
        BackColor = Color.FromArgb(0x18, 0x18, 0x1B);
        ForeColor = Color.FromArgb(0xEC, 0xEC, 0xF0);
        try
        {
            string? exePath = Environment.ProcessPath;
            if (!string.IsNullOrEmpty(exePath) && File.Exists(exePath))
            {
                Icon = Icon.ExtractAssociatedIcon(exePath);
            }
        }
        catch
        {
            // ignore
        }

        WindowStateStore.ApplySavedOrDefaultBounds(this);

        _loadingLabel = new Label
        {
            Text = brand.LoadingText,
            Dock = DockStyle.Fill,
            TextAlign = ContentAlignment.MiddleCenter,
            Font = new Font("Microsoft YaHei UI", 11F, FontStyle.Regular),
            ForeColor = Color.FromArgb(0xA1, 0xA1, 0xAA),
            BackColor = Color.FromArgb(0x18, 0x18, 0x1B)
        };

        _webView = new WebView2
        {
            Dock = DockStyle.Fill,
            DefaultBackgroundColor = Color.FromArgb(0x18, 0x18, 0x1B),
            Visible = false
        };

        Controls.Add(_webView);
        Controls.Add(_loadingLabel);

        HandleCreated += (_, _) => TryEnableDarkTitleBar();
        Shown += async (_, _) => await InitializeDesktopAsync();
        FormClosing += OnFormClosing;
    }

    private async Task InitializeDesktopAsync()
    {
        // 1. 优先检查 WebView2 Evergreen 运行时可用性
        if (_options.SimulateMissingWebView2 || !TryGetWebView2Version(out _))
        {
            ShowMissingWebView2Guidance();
            _shutdownConfirmed = true;
            Close();
            return;
        }

        try
        {
            // 2. 启动受管本地后端（动态回环端口 + 环境变量令牌 + JobObject）
            _backend = new BackendManager(_options);
            _backend.UnexpectedExit += OnBackendUnexpectedExit;

            BackendReadyInfo ready = await _backend.StartAsync();
            _allowedOrigin = new Uri(ready.Url);

            // 3. 初始化隔离的 WebView2 环境（自动探测可写目录，避免受控文件夹/ACL 导致 Access Denied）
            string userDataFolder = DesktopPaths.ResolveWritableSubDir("WebView2Data");

            CoreWebView2Environment env = await CoreWebView2Environment.CreateAsync(
                browserExecutableFolder: null,
                userDataFolder: userDataFolder);

            await _webView.EnsureCoreWebView2Async(env);
            ConfigureWebViewSecurity(_webView.CoreWebView2);

            _loadingLabel.Visible = false;
            _webView.Visible = true;
            _webView.CoreWebView2.Navigate(ready.Url);
        }
        catch (Exception ex)
        {
            DesktopBrandConfig brand = DesktopBrandConfig.Current;
            _loadingLabel.Text = $"启动失败：{ex.Message}";
            MessageBox.Show(
                this,
                $"{brand.ProductName} 桌面端启动失败：\n\n{ex.Message}\n\n您仍可使用终端命令 `{brand.CliCommand}` 或 `{brand.CliCommand} --web` 访问。",
                $"{brand.ProductName} 启动失败",
                MessageBoxButtons.OK,
                MessageBoxIcon.Error);
        }
    }

    private void ConfigureWebViewSecurity(CoreWebView2 core)
    {
        core.Settings.IsStatusBarEnabled = false;
        core.Settings.AreDevToolsEnabled = true;
        core.Settings.AreDefaultContextMenusEnabled = true;
        core.Settings.IsWebMessageEnabled = true;

        // 限制主文档导航仅允许本实例回环来源，外链交系统浏览器打开
        core.NavigationStarting += (_, args) =>
        {
            if (IsAllowedNavigationUri(args.Uri))
            {
                return;
            }
            args.Cancel = true;
            TryOpenExternalUrl(args.Uri);
        };

        // 拦截新窗口请求，外链交系统浏览器
        core.NewWindowRequested += (_, args) =>
        {
            args.Handled = true;
            TryOpenExternalUrl(args.Uri);
        };

        // 受控消息通道：仅接受来自精确后端来源的消息，向前端投递令牌（不经过 URL / 日志）
        core.WebMessageReceived += (_, args) =>
        {
            if (!IsFromAllowedOrigin(args.Source))
            {
                return;
            }
            try
            {
                using JsonDocument doc = JsonDocument.Parse(args.WebMessageAsJson);
                if (!doc.RootElement.TryGetProperty("type", out JsonElement typeEl))
                {
                    return;
                }
                string? msgType = typeEl.GetString();
                if (msgType == "lincode:desktop-ready" && _backend is not null)
                {
                    string payload = JsonSerializer.Serialize(new
                    {
                        type = "lincode:desktop-auth",
                        token = _backend.AuthToken
                    });
                    core.PostWebMessageAsJson(payload);
                }
                else if (msgType == "lincode:desktop-state" &&
                         doc.RootElement.TryGetProperty("isRunning", out JsonElement runningEl) &&
                         (runningEl.ValueKind == JsonValueKind.True || runningEl.ValueKind == JsonValueKind.False))
                {
                    _isAgentRunning = runningEl.GetBoolean();
                }
                else if (msgType == "lincode:desktop-theme" &&
                         doc.RootElement.TryGetProperty("theme", out JsonElement themeEl))
                {
                    bool isDark = !string.Equals(themeEl.GetString(), "light", StringComparison.OrdinalIgnoreCase);
                    ApplyWindowTheme(isDark);
                }
                else if (msgType == "lincode:desktop-open-config")
                {
                    string? requested = doc.RootElement.TryGetProperty("path", out JsonElement pathEl)
                        ? pathEl.GetString()
                        : null;
                    TryOpenLinCodeConfigFile(requested);
                }
                else if (msgType == "lincode:desktop-pick-workspace")
                {
                    BeginInvoke(() => _ = PickAndSwitchWorkspaceAsync());
                }
                else if (msgType == "lincode:desktop-switch-workspace" &&
                         doc.RootElement.TryGetProperty("path", out JsonElement wsPathEl))
                {
                    string? targetDir = wsPathEl.GetString();
                    if (!string.IsNullOrWhiteSpace(targetDir) && Directory.Exists(targetDir))
                    {
                        BeginInvoke(() => _ = SwitchWorkspaceAsync(targetDir));
                    }
                }
            }
            catch
            {
                // 忽略格式不合法的前端消息
            }
        };
    }

    private bool IsAllowedNavigationUri(string rawUri)
    {
        if (string.Equals(rawUri, "about:blank", StringComparison.OrdinalIgnoreCase) ||
            rawUri.StartsWith("data:text/html", StringComparison.OrdinalIgnoreCase))
        {
            return true;
        }
        return IsFromAllowedOrigin(rawUri);
    }

    private bool IsFromAllowedOrigin(string rawUri)
    {
        if (_allowedOrigin is null || !Uri.TryCreate(rawUri, UriKind.Absolute, out Uri? uri))
        {
            return false;
        }
        return string.Equals(uri.Scheme, _allowedOrigin.Scheme, StringComparison.OrdinalIgnoreCase) &&
               string.Equals(uri.Host, _allowedOrigin.Host, StringComparison.OrdinalIgnoreCase) &&
               uri.Port == _allowedOrigin.Port;
    }

    private async Task PickAndSwitchWorkspaceAsync()
    {
        using var dialog = new FolderBrowserDialog
        {
            Description = DesktopBrandConfig.Current.PickWorkspaceDescription,
            UseDescriptionForTitle = true,
            ShowNewFolderButton = true
        };
        if (dialog.ShowDialog(this) != DialogResult.OK || string.IsNullOrWhiteSpace(dialog.SelectedPath))
        {
            return;
        }
        await SwitchWorkspaceAsync(dialog.SelectedPath);
    }

    private async Task SwitchWorkspaceAsync(string newWorkingDir)
    {
        try
        {
            _loadingLabel.Text = $"正在切换工作区：{Path.GetFileName(newWorkingDir)}…";
            _loadingLabel.Visible = true;
            _webView.Visible = false;

            if (_backend is not null)
            {
                _backend.UnexpectedExit -= OnBackendUnexpectedExit;
                await _backend.StopAsync();
                _backend.Dispose();
                _backend = null;
            }

            _isAgentRunning = false;
            DesktopLaunchOptions nextOptions = _options with { WorkingDirectory = Path.GetFullPath(newWorkingDir) };
            _backend = new BackendManager(nextOptions);
            _backend.UnexpectedExit += OnBackendUnexpectedExit;

            BackendReadyInfo ready = await _backend.StartAsync();
            _allowedOrigin = new Uri(ready.Url);

            _loadingLabel.Visible = false;
            _webView.Visible = true;
            _webView.CoreWebView2?.Navigate(ready.Url);
        }
        catch (Exception ex)
        {
            _loadingLabel.Text = $"切换工作区失败：{ex.Message}";
            MessageBox.Show(this, $"切换工作区失败：\n\n{ex.Message}", DesktopBrandConfig.Current.ProductName, MessageBoxButtons.OK, MessageBoxIcon.Error);
        }
    }

    private static void TryOpenLinCodeConfigFile(string? requestedPath)
    {
        try
        {
            DesktopBrandConfig brand = DesktopBrandConfig.Current;
            string? envHome = Environment.GetEnvironmentVariable(brand.HomeDirEnvVar);
            string homeDir = !string.IsNullOrWhiteSpace(envHome)
                ? Path.GetFullPath(envHome)
                : Path.GetFullPath(Path.Combine(
                    Environment.GetFolderPath(Environment.SpecialFolder.UserProfile),
                    brand.HomeDirName));
            string fallbackHome = Path.GetFullPath(DesktopPaths.ResolveWritableSubDir("UserHome"));
            string defaultModelsPath = Path.Combine(
                DesktopPaths.TryEnsureWritableDirectory(homeDir) ? homeDir : fallbackHome,
                "models.json");
            string target = string.IsNullOrWhiteSpace(requestedPath)
                ? defaultModelsPath
                : Path.GetFullPath(requestedPath);

            // 严格安全边界：仅允许打开用户配置目录下的 models.json / credentials.json
            string fileName = Path.GetFileName(target);
            bool inAllowedDir =
                target.StartsWith(homeDir + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase) ||
                target.StartsWith(fallbackHome + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase);
            bool allowedFile = string.Equals(fileName, "models.json", StringComparison.OrdinalIgnoreCase) ||
                               string.Equals(fileName, "credentials.json", StringComparison.OrdinalIgnoreCase);
            if (!inAllowedDir || !allowedFile)
            {
                return;
            }

            Directory.CreateDirectory(Path.GetDirectoryName(target)!);
            if (!File.Exists(target) && string.Equals(fileName, "models.json", StringComparison.OrdinalIgnoreCase))
            {
                File.WriteAllText(target, "{\n  \"version\": 1,\n  \"providers\": {}\n}\n");
            }
            if (File.Exists(target))
            {
                Process.Start(new ProcessStartInfo(target) { UseShellExecute = true });
            }
        }
        catch
        {
            // ignore
        }
    }

    private static void TryOpenExternalUrl(string rawUri)
    {
        if (!Uri.TryCreate(rawUri, UriKind.Absolute, out Uri? uri))
        {
            return;
        }
        if (uri.Scheme != Uri.UriSchemeHttp && uri.Scheme != Uri.UriSchemeHttps)
        {
            return;
        }
        try
        {
            Process.Start(new ProcessStartInfo(uri.AbsoluteUri) { UseShellExecute = true });
        }
        catch
        {
            // ignore
        }
    }

    private void OnBackendUnexpectedExit(int exitCode, string logs)
    {
        if (IsDisposed)
        {
            return;
        }
        BeginInvoke(() =>
        {
            if (_closingInProgress || IsDisposed)
            {
                return;
            }
            _isAgentRunning = false;
            DesktopBrandConfig brand = DesktopBrandConfig.Current;
            string escapedLogs = System.Net.WebUtility.HtmlEncode(string.IsNullOrWhiteSpace(logs) ? "(无输出)" : logs);
            string html = $$"""
                <!doctype html>
                <html lang="zh-CN">
                <head><meta charset="utf-8"><style>
                  body{margin:0;padding:48px;background:#18181B;color:#ECECF0;font-family:"Microsoft YaHei UI",sans-serif;}
                  .card{max-width:680px;margin:40px auto;padding:24px;background:#232327;border:1px solid #303036;border-radius:12px;}
                  h2{margin:0 0 12px;font-size:18px;color:#F87171;}
                  p{margin:0 0 12px;color:#A1A1AA;font-size:14px;line-height:1.6;}
                  pre{background:#131316;padding:12px;border-radius:8px;overflow:auto;max-height:260px;font-size:12px;color:#D4D4D8;}
                </style></head>
                <body><div class="card">
                  <h2>{{brand.ProductName}} 本地服务意外退出（退出码 {{exitCode}}）</h2>
                  <p>当前窗口的后端进程已终止。请关闭并重新打开 {{brand.ProductName}} 桌面端，或在终端运行 <code>{{brand.CliCommand}} --doctor</code> 排查环境。</p>
                  <pre>{{escapedLogs}}</pre>
                </div></body></html>
                """;
            if (_webView.CoreWebView2 is not null)
            {
                _webView.CoreWebView2.NavigateToString(html);
            }
        });
    }

    private async void OnFormClosing(object? sender, FormClosingEventArgs e)
    {
        if (_shutdownConfirmed)
        {
            WindowStateStore.Save(this);
            return;
        }

        if (_isAgentRunning)
        {
            DesktopBrandConfig brand = DesktopBrandConfig.Current;
            DialogResult result = MessageBox.Show(
                this,
                $"当前仍有任务正在执行，确定要停止任务并退出 {brand.ProductName} 吗？",
                $"确认退出 {brand.ProductName}",
                MessageBoxButtons.YesNo,
                MessageBoxIcon.Warning,
                MessageBoxDefaultButton.Button2);

            if (result != DialogResult.Yes)
            {
                e.Cancel = true;
                return;
            }
        }

        if (_closingInProgress)
        {
            e.Cancel = true;
            return;
        }

        _closingInProgress = true;
        e.Cancel = true;
        WindowStateStore.Save(this);

        try
        {
            if (_backend is not null)
            {
                await _backend.StopAsync();
                _backend.Dispose();
                _backend = null;
            }
        }
        finally
        {
            _shutdownConfirmed = true;
            Close();
        }
    }

    internal static bool TryGetWebView2Version(out string? version)
    {
        try
        {
            version = CoreWebView2Environment.GetAvailableBrowserVersionString();
            return !string.IsNullOrWhiteSpace(version);
        }
        catch
        {
            version = null;
            return false;
        }
    }

    private void ShowMissingWebView2Guidance()
    {
        DesktopBrandConfig brand = DesktopBrandConfig.Current;
        DialogResult res = MessageBox.Show(
            this,
            $"未检测到 Microsoft Edge WebView2 运行时，无法启动 {brand.ProductName} 桌面窗口。\n\n" +
            "请选择：\n" +
            "• 点击「是」打开微软官方页面下载安装 WebView2 Evergreen 运行时；\n" +
            $"• 点击「否」关闭窗口（您仍可继续在终端使用 `{brand.CliCommand}` 或 `{brand.CliCommand} --web`）。",
            "缺少 WebView2 运行时",
            MessageBoxButtons.YesNo,
            MessageBoxIcon.Information);

        if (res == DialogResult.Yes)
        {
            TryOpenExternalUrl(WebView2DownloadUrl);
        }
    }

    private void TryEnableDarkTitleBar()
    {
        ApplyWindowTheme(true);
    }

    private void ApplyWindowTheme(bool isDark)
    {
        try
        {
            BackColor = isDark ? Color.FromArgb(0x18, 0x18, 0x1B) : Color.White;
            ForeColor = isDark ? Color.FromArgb(0xEC, 0xEC, 0xF0) : Color.FromArgb(0x20, 0x20, 0x24);
            _webView.DefaultBackgroundColor = BackColor;
            int useImmersiveDarkMode = isDark ? 1 : 0;
            // DWMWA_USE_IMMERSIVE_DARK_MODE = 20 (Windows 10 2004+ / Windows 11)
            DwmSetWindowAttribute(Handle, 20, ref useImmersiveDarkMode, sizeof(int));
        }
        catch
        {
            // 低版本 Windows 自动回退默认标题栏
        }
    }

    [DllImport("dwmapi.dll")]
    private static extern int DwmSetWindowAttribute(
        IntPtr hwnd,
        int dwAttribute,
        ref int pvAttribute,
        int cbAttribute);
}
