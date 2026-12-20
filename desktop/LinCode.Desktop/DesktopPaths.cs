namespace LinCode.Desktop;

/// <summary>
/// 桌面端数据与配置目录解析器：优先将配置、会话、WebView2 与临时文件放在项目目录（如 .lincode / .lineda）
/// 或程序旁便携目录，避免触发 Windows 保护驱动（如 ahflt / 受控文件夹访问）对用户主目录的写入拦截；
/// 当程序安装在只读目录（如 Program Files）时，自动安全回退到 %LOCALAPPDATA% / %USERPROFILE%。
/// </summary>
internal static class DesktopPaths
{
    private static readonly string[] SeedConfigFiles =
    [
        "credentials.json",
        "models.json",
        "model-preference.json",
        "eda-cli.json"
    ];

    public static string ResolveWritableSubDir(string subDirName)
    {
        foreach (string baseDir in GetCandidateBaseDirs())
        {
            string candidate = string.IsNullOrEmpty(subDirName)
                ? baseDir
                : Path.Combine(baseDir, subDirName);
            if (TryEnsureWritableDirectory(candidate))
            {
                return candidate;
            }
        }

        DesktopBrandConfig brand = DesktopBrandConfig.Current;
        throw new UnauthorizedAccessException(
            $"无法在任何候选位置创建可写数据目录（{subDirName}）。请检查目录权限或设置环境变量 {brand.DataDirEnvVar}。");
    }

    /// <summary>
    /// 解析用户配置与会话主目录（传给后端的 LINCODE_HOME_DIR）：
    /// 1. 显式环境变量；
    /// 2. 项目根目录下的状态目录（如 &lt;repo&gt;\.lincode 或 &lt;repo&gt;\.lineda）；
    /// 3. 程序目录旁便携目录（.&lt;cli&gt;-desktop-data\UserHome）；
    /// 4. 安全回退：用户主目录（%USERPROFILE%\.&lt;home&gt;），适用于只读安装目录（如 Program Files）。
    /// </summary>
    public static string ResolveHomeDir()
    {
        DesktopBrandConfig brand = DesktopBrandConfig.Current;
        string? explicitEnv = Environment.GetEnvironmentVariable(brand.HomeDirEnvVar)
            ?? Environment.GetEnvironmentVariable("LINCODE_HOME_DIR");
        if (!string.IsNullOrWhiteSpace(explicitEnv))
        {
            string full = Path.GetFullPath(explicitEnv);
            if (TryEnsureWritableDirectory(full))
            {
                return full;
            }
        }

        string? projectRoot = TryFindProjectRoot();
        if (!string.IsNullOrWhiteSpace(projectRoot))
        {
            string projectHome = Path.Combine(projectRoot, brand.HomeDirName);
            if (TryEnsureWritableDirectory(projectHome))
            {
                TrySeedInitialConfigsFromUserHome(projectHome, brand.HomeDirName);
                return projectHome;
            }
        }

        string portableHome = Path.Combine(AppContext.BaseDirectory, $".{brand.CliCommand}-desktop-data", "UserHome");
        if (TryEnsureWritableDirectory(portableHome))
        {
            TrySeedInitialConfigsFromUserHome(portableHome, brand.HomeDirName);
            return portableHome;
        }

        string userProfile = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
        if (!string.IsNullOrWhiteSpace(userProfile))
        {
            string fallbackHome = Path.Combine(userProfile, brand.HomeDirName);
            if (TryEnsureWritableDirectory(fallbackHome))
            {
                return fallbackHome;
            }
        }

        return ResolveWritableSubDir("UserHome");
    }

    internal static string? TryFindProjectRoot()
    {
        DesktopBrandConfig brand = DesktopBrandConfig.Current;
        string relEntry = brand.DevEntryRelPath.Replace('/', Path.DirectorySeparatorChar);
        var current = new DirectoryInfo(AppContext.BaseDirectory);
        for (int i = 0; i < 6 && current is not null; i++)
        {
            if (File.Exists(Path.Combine(current.FullName, "package.json"))
                && File.Exists(Path.Combine(current.FullName, relEntry)))
            {
                return current.FullName;
            }
            current = current.Parent;
        }
        return null;
    }

    private static IEnumerable<string> GetCandidateBaseDirs()
    {
        DesktopBrandConfig brand = DesktopBrandConfig.Current;
        string? envDir = Environment.GetEnvironmentVariable(brand.DataDirEnvVar);
        if (!string.IsNullOrWhiteSpace(envDir))
        {
            yield return Path.GetFullPath(envDir);
        }

        // 优先使用项目目录下的状态目录，避免在未签名开发构建中触发系统目录保护驱动拦截
        string? projectRoot = TryFindProjectRoot();
        if (!string.IsNullOrWhiteSpace(projectRoot))
        {
            yield return Path.Combine(projectRoot, brand.HomeDirName, "desktop");
        }

        // 次选程序旁便携数据目录（绿色版 / 解压即用）
        yield return Path.Combine(AppContext.BaseDirectory, $".{brand.CliCommand}-desktop-data");

        // 安全回退：只读安装目录（如 C:\Program Files\）回退到 %LOCALAPPDATA% 与 %USERPROFILE%
        string localAppData = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        if (!string.IsNullOrWhiteSpace(localAppData))
        {
            yield return Path.Combine(localAppData, brand.DataDirName);
        }

        string userProfile = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
        if (!string.IsNullOrWhiteSpace(userProfile))
        {
            yield return Path.Combine(userProfile, brand.HomeDirName, "desktop");
        }
    }

    /// <summary>
    /// 首次切入项目本地配置目录时，只读迁移旧用户目录中已存在的凭据/模型/CLI 配置文件（不覆盖已有文件，失败静默忽略）。
    /// </summary>
    private static void TrySeedInitialConfigsFromUserHome(string targetHomeDir, string homeDirName)
    {
        try
        {
            string userProfile = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
            if (string.IsNullOrWhiteSpace(userProfile))
            {
                return;
            }
            string legacyHome = Path.Combine(userProfile, homeDirName);
            if (string.Equals(Path.GetFullPath(legacyHome), Path.GetFullPath(targetHomeDir), StringComparison.OrdinalIgnoreCase)
                || !Directory.Exists(legacyHome))
            {
                return;
            }
            foreach (string fileName in SeedConfigFiles)
            {
                string src = Path.Combine(legacyHome, fileName);
                string dst = Path.Combine(targetHomeDir, fileName);
                if (File.Exists(src) && !File.Exists(dst))
                {
                    File.Copy(src, dst, overwrite: false);
                }
            }
        }
        catch
        {
            // 只读迁移为尽力而为，绝不阻塞启动
        }
    }

    internal static bool TryEnsureWritableDirectory(string path)
    {
        try
        {
            Directory.CreateDirectory(path);
            string probeFile = Path.Combine(path, $".write-probe-{Environment.ProcessId}.tmp");
            File.WriteAllText(probeFile, "ok");
            File.Delete(probeFile);
            return true;
        }
        catch
        {
            return false;
        }
    }
}
