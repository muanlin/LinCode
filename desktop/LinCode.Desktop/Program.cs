using System.Text.Json;

namespace LinCode.Desktop;

internal static class Program
{
    [STAThread]
    private static int Main(string[] args)
    {
        DesktopLaunchOptions options;
        try
        {
            options = ParseArgs(args);
        }
        catch (Exception ex)
        {
            MessageBox.Show(ex.Message, "LinCode Desktop 参数错误", MessageBoxButtons.OK, MessageBoxIcon.Error);
            return 1;
        }

        if (options.SmokeTest)
        {
            return RunSmokeTest(options).GetAwaiter().GetResult();
        }

        ApplicationConfiguration.Initialize();
        Application.Run(new MainForm(options));
        return 0;
    }

    private static DesktopLaunchOptions ParseArgs(string[] args)
    {
        bool useLive = true;
        string? configPath = null;
        string? backendExe = null;
        string? cwd = null;
        bool simulateMissingWv2 = false;
        bool smokeTest = false;

        for (int i = 0; i < args.Length; i++)
        {
            string arg = args[i];
            switch (arg)
            {
                case "--live":
                    useLive = true;
                    break;
                case "--mock":
                    useLive = false;
                    break;
                case "--simulate-missing-webview2":
                    simulateMissingWv2 = true;
                    break;
                case "--smoke-test":
                    smokeTest = true;
                    break;
                case "--config":
                    configPath = RequireNext(args, ref i, "--config");
                    break;
                case "--backend-exe":
                    backendExe = RequireNext(args, ref i, "--backend-exe");
                    break;
                case "--cwd":
                    cwd = RequireNext(args, ref i, "--cwd");
                    break;
                default:
                    throw new ArgumentException($"未知参数: {arg}");
            }
        }

        return new DesktopLaunchOptions
        {
            UseLiveConfig = useLive,
            ConfigPath = configPath,
            BackendExePath = backendExe,
            WorkingDirectory = cwd,
            SimulateMissingWebView2 = simulateMissingWv2,
            SmokeTest = smokeTest
        };
    }

    private static string RequireNext(string[] args, ref int index, string flag)
    {
        if (index + 1 >= args.Length || string.IsNullOrWhiteSpace(args[index + 1]))
        {
            throw new ArgumentException($"参数 {flag} 缺少值");
        }
        index++;
        return args[index];
    }

    /// <summary>
    /// 自动化原型闭环验证：检查 WebView2 运行时、启动受管后端、验证动态端口与 Bearer 鉴权、
    /// 确认日志无令牌泄露，并验证优雅停机与进程回收。
    /// </summary>
    private static async Task<int> RunSmokeTest(DesktopLaunchOptions options)
    {
        string? wv2Ver = null;
        bool hasWebView2 = !options.SimulateMissingWebView2 && MainForm.TryGetWebView2Version(out wv2Ver);
        string? webView2Version = hasWebView2 ? wv2Ver : null;

        if (!hasWebView2)
        {
            Console.WriteLine(JsonSerializer.Serialize(new
            {
                ok = false,
                reason = "missing-webview2",
                webView2Installed = false
            }));
            return 2;
        }

        using var backend = new BackendManager(options);
        try
        {
            string resolvedDataDir = DesktopPaths.ResolveWritableSubDir("WebView2Data");
            BackendReadyInfo ready = await backend.StartAsync();
            bool authOk = await backend.VerifyAuthenticatedStateAsync();
            string logs = backend.GetSanitizedLogs();
            bool tokenLeakedInLogs = logs.Contains(backend.AuthToken, StringComparison.Ordinal);

            await backend.StopAsync();

            Console.WriteLine(JsonSerializer.Serialize(new
            {
                ok = authOk && !tokenLeakedInLogs,
                webView2Installed = true,
                webView2Version,
                resolvedDataDir,
                backendKind = ready.BackendKind,
                host = ready.Host,
                port = ready.Port,
                pid = ready.Pid,
                startupElapsedMs = ready.StartupElapsedMs,
                authenticatedStateOk = authOk,
                tokenLeakedInLogs
            }));
            return authOk && !tokenLeakedInLogs ? 0 : 1;
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine($"[smoke-test] 失败: {ex.Message}");
            return 1;
        }
    }
}
