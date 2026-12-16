namespace LinCode.Desktop;

/// <summary>
/// 桌面端数据目录解析器：按优先级探测可写目录，在 %LOCALAPPDATA% 受权限或安全策略限制时
/// 自动回退到 ~/.lincode/desktop 或程序目录旁的便携数据目录，避免启动期 Access Denied 崩溃。
/// </summary>
internal static class DesktopPaths
{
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

        throw new UnauthorizedAccessException(
            $"无法在任何候选位置创建可写数据目录（{subDirName}）。请检查目录权限或设置环境变量 LINCODE_DESKTOP_DATA_DIR。");
    }

    private static IEnumerable<string> GetCandidateBaseDirs()
    {
        string? envDir = Environment.GetEnvironmentVariable("LINCODE_DESKTOP_DATA_DIR");
        if (!string.IsNullOrWhiteSpace(envDir))
        {
            yield return Path.GetFullPath(envDir);
        }

        string localAppData = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        if (!string.IsNullOrWhiteSpace(localAppData))
        {
            yield return Path.Combine(localAppData, "LinCode");
        }

        string userProfile = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
        if (!string.IsNullOrWhiteSpace(userProfile))
        {
            yield return Path.Combine(userProfile, ".lincode", "desktop");
        }

        yield return Path.Combine(AppContext.BaseDirectory, ".lincode-desktop-data");
    }

    private static bool TryEnsureWritableDirectory(string path)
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
