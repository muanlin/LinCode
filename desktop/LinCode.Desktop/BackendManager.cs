using System.Collections.Concurrent;
using System.Diagnostics;
using System.Net.Http.Headers;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

namespace LinCode.Desktop;

internal sealed record DesktopLaunchOptions
{
    public bool UseLiveConfig { get; init; }
    public string? ConfigPath { get; init; }
    public string? BackendExePath { get; init; }
    public string? WorkingDirectory { get; init; }
    public bool SimulateMissingWebView2 { get; init; }
    public bool SmokeTest { get; init; }
}

internal sealed record BackendReadyInfo(
    string Host,
    int Port,
    string Url,
    int Pid,
    string BackendKind,
    long StartupElapsedMs);

/// <summary>
/// 管理 LinCode 后端子进程的启动、回环端口握手、健康探活与优雅退出。
/// 令牌仅在宿主内存生成并通过子进程环境变量 LINCODE_WEB_TOKEN 传入，绝不进入命令行、URL 或日志。
/// </summary>
internal sealed class BackendManager : IDisposable
{
    private const string ReadyPrefix = "LINCODE_DESKTOP_READY ";
    private readonly DesktopLaunchOptions _options;
    private readonly ChildProcessJobObject _jobObject;
    private readonly ConcurrentQueue<string> _recentLogs = new();
    private readonly object _sync = new();

    private Process? _process;
    private bool _stopping;
    private bool _disposed;

    public string AuthToken { get; }
    public BackendReadyInfo? ReadyInfo { get; private set; }
    public event Action<int, string>? UnexpectedExit;

    public BackendManager(DesktopLaunchOptions options)
    {
        _options = options;
        _jobObject = new ChildProcessJobObject();
        AuthToken = Convert.ToHexString(RandomNumberGenerator.GetBytes(32)).ToLowerInvariant();
    }

    public string GetSanitizedLogs()
    {
        return string.Join(Environment.NewLine, _recentLogs.ToArray());
    }

    public async Task<BackendReadyInfo> StartAsync(CancellationToken cancellationToken = default)
    {
        var stopwatch = Stopwatch.StartNew();
        (string fileName, string arguments, string workingDir, string backendKind) = ResolveBackendCommand();

        var psi = new ProcessStartInfo
        {
            FileName = fileName,
            Arguments = arguments,
            WorkingDirectory = workingDir,
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardInput = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            StandardOutputEncoding = Encoding.UTF8,
            StandardErrorEncoding = Encoding.UTF8
        };

        // 桌面宿主模式：令牌走子进程环境，不经由命令行/URL/日志；并确保用户数据目录可写（受控文件夹拦截时自动回退）
        DesktopBrandConfig brand = DesktopBrandConfig.Current;
        string? homeDir = Environment.GetEnvironmentVariable(brand.HomeDirEnvVar);
        if (string.IsNullOrWhiteSpace(homeDir))
        {
            string preferredHome = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.UserProfile),
                brand.HomeDirName);
            homeDir = DesktopPaths.TryEnsureWritableDirectory(preferredHome)
                ? preferredHome
                : DesktopPaths.ResolveWritableSubDir("UserHome");
        }
        psi.Environment["LINCODE_HOME_DIR"] = homeDir;
        psi.Environment["LINCODE_WEB_TOKEN"] = AuthToken;
        psi.Environment["LINCODE_DESKTOP_HOST"] = "1";
        psi.Environment["LINCODE_CLIENT_SCOPE"] = "desktop";

        var proc = new Process
        {
            StartInfo = psi,
            EnableRaisingEvents = true
        };

        var readyTcs = new TaskCompletionSource<BackendReadyInfo>(TaskCreationOptions.RunContinuationsAsynchronously);

        proc.OutputDataReceived += (_, e) =>
        {
            if (e.Data is null)
            {
                return;
            }
            string line = e.Data;
            if (line.StartsWith(ReadyPrefix, StringComparison.Ordinal))
            {
                TryParseReadyLine(line.Substring(ReadyPrefix.Length), proc.Id, backendKind, stopwatch, readyTcs);
            }
            else
            {
                AppendSanitizedLog(line);
            }
        };

        proc.ErrorDataReceived += (_, e) =>
        {
            if (e.Data is not null)
            {
                AppendSanitizedLog($"[stderr] {e.Data}");
            }
        };

        proc.Exited += (_, _) =>
        {
            int code = -1;
            try
            {
                code = proc.ExitCode;
            }
            catch
            {
                // ignore
            }
            if (!readyTcs.Task.IsCompleted)
            {
                readyTcs.TrySetException(new InvalidOperationException(
                    $"{DesktopBrandConfig.Current.ProductName} 后端进程提前退出（退出码 {code}）。\n{GetSanitizedLogs()}"));
            }
            else if (!_stopping)
            {
                UnexpectedExit?.Invoke(code, GetSanitizedLogs());
            }
        };

        if (!proc.Start())
        {
            throw new InvalidOperationException($"无法启动后端进程: {fileName}");
        }

        lock (_sync)
        {
            _process = proc;
        }

        _jobObject.TryAssignProcess(proc);
        proc.BeginOutputReadLine();
        proc.BeginErrorReadLine();

        using var timeoutCts = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        timeoutCts.CancelAfter(TimeSpan.FromSeconds(20));
        using var reg = timeoutCts.Token.Register(() =>
            readyTcs.TrySetException(new TimeoutException(
                $"等待 {DesktopBrandConfig.Current.ProductName} 后端就绪超时（20 秒）。\n{GetSanitizedLogs()}")));

        BackendReadyInfo ready = await readyTcs.Task.ConfigureAwait(false);
        await VerifyHealthAsync(ready.Url, timeoutCts.Token).ConfigureAwait(false);
        ReadyInfo = ready with { StartupElapsedMs = stopwatch.ElapsedMilliseconds };
        return ReadyInfo;
    }

    public async Task<bool> VerifyAuthenticatedStateAsync(CancellationToken cancellationToken = default)
    {
        if (ReadyInfo is null)
        {
            return false;
        }
        using var client = new HttpClient { Timeout = TimeSpan.FromSeconds(5) };
        using var req = new HttpRequestMessage(HttpMethod.Get, new Uri(new Uri(ReadyInfo.Url), "/api/state"));
        req.Headers.Authorization = new AuthenticationHeaderValue("Bearer", AuthToken);
        using HttpResponseMessage res = await client.SendAsync(req, cancellationToken).ConfigureAwait(false);
        return res.IsSuccessStatusCode;
    }

    public async Task StopAsync()
    {
        Process? proc;
        lock (_sync)
        {
            _stopping = true;
            proc = _process;
        }
        if (proc is null)
        {
            return;
        }

        try
        {
            if (!proc.HasExited)
            {
                // 关闭 stdin 管道通知 Node 后端执行 runtime.shutdown()
                try
                {
                    proc.StandardInput.Close();
                }
                catch
                {
                    // ignore
                }

                using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(3));
                try
                {
                    await proc.WaitForExitAsync(cts.Token).ConfigureAwait(false);
                }
                catch (OperationCanceledException)
                {
                    if (!proc.HasExited)
                    {
                        proc.Kill(entireProcessTree: true);
                    }
                }
            }
        }
        catch
        {
            // 忽略退出竞态异常
        }
    }

    public void Dispose()
    {
        if (_disposed)
        {
            return;
        }
        _disposed = true;
        _stopping = true;
        try
        {
            if (_process is { HasExited: false })
            {
                try { _process.StandardInput.Close(); } catch { }
                if (!_process.WaitForExit(1500))
                {
                    _process.Kill(entireProcessTree: true);
                }
            }
            _process?.Dispose();
        }
        catch
        {
            // ignore
        }
        _jobObject.Dispose();
    }

    private void TryParseReadyLine(
        string json,
        int expectedPid,
        string backendKind,
        Stopwatch stopwatch,
        TaskCompletionSource<BackendReadyInfo> tcs)
    {
        try
        {
            using JsonDocument doc = JsonDocument.Parse(json);
            JsonElement root = doc.RootElement;
            string host = root.GetProperty("host").GetString() ?? "";
            int port = root.GetProperty("port").GetInt32();
            string url = root.GetProperty("url").GetString() ?? "";
            int pid = root.GetProperty("pid").GetInt32();

            bool isLoopback = host is "127.0.0.1" or "::1" or "localhost";
            if (!isLoopback || port < 1 || port > 65535 || pid != expectedPid || string.IsNullOrWhiteSpace(url))
            {
                tcs.TrySetException(new InvalidOperationException(
                    $"后端就绪载荷校验失败（host={host}, port={port}, pid={pid}, expectedPid={expectedPid}）"));
                return;
            }

            tcs.TrySetResult(new BackendReadyInfo(host, port, url, pid, backendKind, stopwatch.ElapsedMilliseconds));
        }
        catch (Exception ex)
        {
            tcs.TrySetException(new InvalidOperationException($"解析后端就绪消息失败: {ex.Message}"));
        }
    }

    private static async Task VerifyHealthAsync(string baseUrl, CancellationToken cancellationToken)
    {
        using var client = new HttpClient { Timeout = TimeSpan.FromSeconds(5) };
        Uri healthUri = new(new Uri(baseUrl), "/api/health");
        using HttpResponseMessage res = await client.GetAsync(healthUri, cancellationToken).ConfigureAwait(false);
        res.EnsureSuccessStatusCode();
    }

    private void AppendSanitizedLog(string line)
    {
        // 防御性脱敏：绝不在缓冲日志中保留令牌
        string safe = string.IsNullOrEmpty(AuthToken)
            ? line
            : line.Replace(AuthToken, "[REDACTED]", StringComparison.Ordinal);
        _recentLogs.Enqueue(safe);
        while (_recentLogs.Count > 40)
        {
            _recentLogs.TryDequeue(out _);
        }
    }

    private (string FileName, string Arguments, string WorkingDir, string BackendKind) ResolveBackendCommand()
    {
        DesktopBrandConfig brand = DesktopBrandConfig.Current;
        string exeDir = AppContext.BaseDirectory;
        string? explicitExe = _options.BackendExePath ?? Environment.GetEnvironmentVariable(brand.BackendExeEnvVar);
        string defaultConfigName = _options.UseLiveConfig ? brand.DefaultLiveConfig : brand.DefaultMockConfig;

        // 1. 显式指定的 SEA 可执行文件
        if (!string.IsNullOrWhiteSpace(explicitExe))
        {
            string resolvedExe = Path.GetFullPath(explicitExe);
            if (!File.Exists(resolvedExe))
            {
                throw new FileNotFoundException($"指定的后端可执行文件不存在: {resolvedExe}");
            }
            string configArg = !string.IsNullOrWhiteSpace(_options.ConfigPath)
                ? _options.ConfigPath!
                : $"sea:configs/{defaultConfigName}";
            string workDir = ResolveSafeWorkingDirectory(exeDir);
            return (resolvedExe, $"--config \"{configArg}\" --web --port 0 --no-update-check", workDir, "sea-exe");
        }

        // 2. 同目录伴随 SEA 后端
        foreach (string candidateName in brand.BackendExeNames)
        {
            string adjacent = Path.Combine(exeDir, candidateName);
            if (File.Exists(adjacent))
            {
                string configArg = !string.IsNullOrWhiteSpace(_options.ConfigPath)
                    ? _options.ConfigPath!
                    : $"sea:configs/{defaultConfigName}";
                string workDir = ResolveSafeWorkingDirectory(exeDir);
                return (adjacent, $"--config \"{configArg}\" --web --port 0 --no-update-check", workDir, "sea-adjacent");
            }
        }

        // 3. 开发仓库回退：向上查找开发入口文件，使用 node 启动
        string? repoRoot = FindRepoRoot(exeDir, brand.DevEntryRelPath) ?? FindRepoRoot(Environment.CurrentDirectory, brand.DevEntryRelPath);
        if (repoRoot is not null)
        {
            string entryFile = Path.Combine(repoRoot, brand.DevEntryRelPath.Replace('/', Path.DirectorySeparatorChar));
            string configPath = !string.IsNullOrWhiteSpace(_options.ConfigPath)
                ? Path.GetFullPath(_options.ConfigPath!)
                : Path.Combine(repoRoot, "configs", defaultConfigName);
            string workDir = !string.IsNullOrWhiteSpace(_options.WorkingDirectory)
                ? Path.GetFullPath(_options.WorkingDirectory!)
                : repoRoot;
            string nodePrefix = string.IsNullOrWhiteSpace(brand.DevNodeArgs) ? "" : $"{brand.DevNodeArgs} ";
            return ("node", $"{nodePrefix}\"{entryFile}\" --config \"{configPath}\" --web --port 0 --no-update-check", workDir, "node-dev");
        }

        throw new FileNotFoundException(
            $"未找到 {brand.ProductName} 后端程序（同目录缺少 {string.Join(" / ", brand.BackendExeNames)}，且当前不在 {brand.ProductName} 源码仓库中）。");
    }

    private string ResolveSafeWorkingDirectory(string exeDir)
    {
        if (!string.IsNullOrWhiteSpace(_options.WorkingDirectory) && Directory.Exists(_options.WorkingDirectory))
        {
            return Path.GetFullPath(_options.WorkingDirectory);
        }
        // 禁止默认把 EXE 安装目录当作用户授权工作区：优先使用当前目录（若不同于安装目录），否则用户主目录
        string currentDir = Environment.CurrentDirectory;
        if (!string.Equals(
                Path.GetFullPath(currentDir).TrimEnd('\\'),
                Path.GetFullPath(exeDir).TrimEnd('\\'),
                StringComparison.OrdinalIgnoreCase))
        {
            return currentDir;
        }
        return Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
    }

    private static string? FindRepoRoot(string startDir, string devEntryRelPath)
    {
        string normalizedEntry = devEntryRelPath.Replace('/', Path.DirectorySeparatorChar);
        DirectoryInfo? dir = new(startDir);
        for (int i = 0; i < 8 && dir is not null; i++)
        {
            if (File.Exists(Path.Combine(dir.FullName, normalizedEntry)) &&
                File.Exists(Path.Combine(dir.FullName, "package.json")))
            {
                return dir.FullName;
            }
            dir = dir.Parent;
        }
        return null;
    }
}
