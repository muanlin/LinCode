using System.Reflection;
using System.Text.Json;

namespace LinCode.Desktop;

/// <summary>
/// 桌面端品牌与宿主行为配置（从内嵌资源 brand.json 加载，供 LinCode 及下游产品如 LinEDA 共享同一份宿主源码）。
/// </summary>
internal sealed record DesktopBrandConfig
{
    public string ProductName { get; init; } = "LinCode";
    public string WindowTitle { get; init; } = "LinCode";
    public string LoadingText { get; init; } = "正在启动 LinCode 工作台…";
    public string CliCommand { get; init; } = "lincode";
    public string DataDirName { get; init; } = "LinCode";
    public string HomeDirName { get; init; } = ".lincode";
    public string HomeDirEnvVar { get; init; } = "LINCODE_HOME_DIR";
    public string DataDirEnvVar { get; init; } = "LINCODE_DESKTOP_DATA_DIR";
    public string BackendExeEnvVar { get; init; } = "LINCODE_BACKEND_EXE";
    public string[] BackendExeNames { get; init; } = new[] { "lincode-backend.exe", "lincode.exe" };
    public string DevEntryRelPath { get; init; } = "src/bootstrap.ts";
    public string DevNodeArgs { get; init; } = "";
    public string DefaultLiveConfig { get; init; } = "default-web.yaml";
    public string DefaultMockConfig { get; init; } = "mock-web.yaml";
    public string PickWorkspaceDescription { get; init; } = "选择 LinCode 工作区目录";

    private static readonly Lazy<DesktopBrandConfig> _current = new(Load);
    public static DesktopBrandConfig Current => _current.Value;

    private static DesktopBrandConfig Load()
    {
        try
        {
            var asm = Assembly.GetExecutingAssembly();
            using Stream? stream = asm.GetManifestResourceStream("LinCode.Desktop.brand.json");
            if (stream is not null)
            {
                var parsed = JsonSerializer.Deserialize<DesktopBrandConfig>(
                    stream,
                    new JsonSerializerOptions { PropertyNameCaseInsensitive = true });
                if (parsed is not null)
                {
                    return parsed;
                }
            }
        }
        catch
        {
            // 回退默认 LinCode 品牌配置
        }
        return new DesktopBrandConfig();
    }
}
