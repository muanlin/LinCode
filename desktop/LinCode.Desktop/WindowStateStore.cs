using System.Drawing;
using System.Text.Json;

namespace LinCode.Desktop;

internal sealed record SavedWindowState(int X, int Y, int Width, int Height, bool Maximized);

/// <summary>
/// 窗口位置与尺寸持久化：恢复时保证窗口至少有可见区域位于当前显示器工作区内，防止屏幕外不可见。
/// </summary>
internal static class WindowStateStore
{
    private const int DefaultWidth = 1440;
    private const int DefaultHeight = 900;
    private const int MinWidth = 760;
    private const int MinHeight = 560;

    private static string GetStateFilePath()
    {
        string dir = DesktopPaths.ResolveWritableSubDir("");
        return Path.Combine(dir, "desktop-window-state.json");
    }

    public static void ApplySavedOrDefaultBounds(Form form)
    {
        form.MinimumSize = new Size(MinWidth, MinHeight);
        Rectangle primaryArea = Screen.PrimaryScreen?.WorkingArea ?? new Rectangle(0, 0, 1440, 900);

        SavedWindowState? saved = Load();
        if (saved is not null &&
            saved.Width >= MinWidth &&
            saved.Height >= MinHeight)
        {
            var rect = new Rectangle(saved.X, saved.Y, saved.Width, saved.Height);
            if (IsRectSufficientlyVisible(rect))
            {
                form.StartPosition = FormStartPosition.Manual;
                form.Bounds = rect;
                if (saved.Maximized)
                {
                    form.WindowState = FormWindowState.Maximized;
                }
                return;
            }
        }

        int width = Math.Min(DefaultWidth, Math.Max(MinWidth, primaryArea.Width - 48));
        int height = Math.Min(DefaultHeight, Math.Max(MinHeight, primaryArea.Height - 48));
        form.StartPosition = FormStartPosition.CenterScreen;
        form.Size = new Size(width, height);
    }

    public static void Save(Form form)
    {
        try
        {
            Rectangle bounds = form.WindowState == FormWindowState.Normal
                ? form.Bounds
                : form.RestoreBounds;

            var state = new SavedWindowState(
                bounds.X,
                bounds.Y,
                Math.Max(MinWidth, bounds.Width),
                Math.Max(MinHeight, bounds.Height),
                form.WindowState == FormWindowState.Maximized);

            string path = GetStateFilePath();
            Directory.CreateDirectory(Path.GetDirectoryName(path)!);
            File.WriteAllText(path, JsonSerializer.Serialize(state));
        }
        catch
        {
            // 忽略状态写入异常，不阻塞窗口退出
        }
    }

    private static SavedWindowState? Load()
    {
        try
        {
            string path = GetStateFilePath();
            if (!File.Exists(path))
            {
                return null;
            }
            string json = File.ReadAllText(path);
            return JsonSerializer.Deserialize<SavedWindowState>(json);
        }
        catch
        {
            return null;
        }
    }

    private static bool IsRectSufficientlyVisible(Rectangle rect)
    {
        foreach (Screen screen in Screen.AllScreens)
        {
            Rectangle intersect = Rectangle.Intersect(screen.WorkingArea, rect);
            if (intersect.Width >= 120 && intersect.Height >= 80)
            {
                return true;
            }
        }
        return false;
    }
}
