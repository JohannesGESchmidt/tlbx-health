using System.Diagnostics;
using System.Net;
using System.Net.Http;
using System.Net.NetworkInformation;
using System.Net.Sockets;
using System.Reflection;
using System.Text.Json;
using Microsoft.Win32;

namespace TlbxHealthTray;

internal static class Program
{
    private const string MutexName = "Local\\TlbxHealthDashboardTray";
    private const string RunKeyPath = @"Software\Microsoft\Windows\CurrentVersion\Run";
    private const string RunValueName = "TlbxHealthDashboard";

    [STAThread]
    private static void Main(string[] args)
    {
        ApplicationConfiguration.Initialize();

        var port = ResolvePort(args);
        using var mutex = new Mutex(true, MutexName, out var createdNew);
        if (!createdNew)
        {
            OpenUrl($"http://localhost:{port}");
            return;
        }

        Application.Run(new TrayAppContext(port));
    }

    private static int ResolvePort(string[] args)
    {
        for (var i = 0; i < args.Length - 1; i++)
        {
            if (args[i] == "--port" && int.TryParse(args[i + 1], out var p) && p > 0)
                return p;
        }
        var env = Environment.GetEnvironmentVariable("PORT");
        return int.TryParse(env, out var ep) && ep > 0 ? ep : 8765;
    }

    internal static void OpenUrl(string url)
    {
        try
        {
            Process.Start(new ProcessStartInfo(url) { UseShellExecute = true });
        }
        catch
        {
            // Ignore shell open failure
        }
    }

    internal static bool IsAutostartEnabled()
    {
        using var key = Registry.CurrentUser.OpenSubKey(RunKeyPath, false);
        return key?.GetValue(RunValueName) is string v && !string.IsNullOrWhiteSpace(v);
    }

    internal static void SetAutostart(bool enable)
    {
        using var key = Registry.CurrentUser.OpenSubKey(RunKeyPath, true)
            ?? Registry.CurrentUser.CreateSubKey(RunKeyPath);
        if (enable)
        {
            var exe = Environment.ProcessPath;
            if (!string.IsNullOrWhiteSpace(exe))
            {
                key.SetValue(RunValueName, $"\"{exe}\"");
            }
        }
        else
        {
            key.DeleteValue(RunValueName, false);
        }
    }
}

internal sealed class TrayAppContext : ApplicationContext
{
    private readonly int _port;
    private readonly string _localUrl;
    private readonly string _serverDir;
    private readonly string _dbPath;
    private readonly NotifyIcon _trayIcon;
    private readonly ToolStripMenuItem _statusItem;
    private readonly ToolStripMenuItem _appUrlItem;
    private readonly ToolStripMenuItem _autostartItem;
    private readonly HttpClient _http = new() { Timeout = TimeSpan.FromSeconds(2) };
    private readonly System.Windows.Forms.Timer _pollTimer;

    private Process? _serverProcess;
    private string _currentLanUrl;
    private bool _exiting;

    public TrayAppContext(int port)
    {
        _port = port;
        _localUrl = $"http://localhost:{port}";
        _serverDir = ResolveServerDirectory();
        _dbPath = ResolveDbPath(_serverDir);
        _currentLanUrl = DetectPrimaryLanUrl(port);

        var menu = new ContextMenuStrip();

        var titleItem = new ToolStripMenuItem("tlbx Health Dashboard")
        {
            Enabled = false,
            Font = new Font(SystemFonts.MenuFont ?? SystemFonts.DefaultFont, FontStyle.Bold)
        };
        menu.Items.Add(titleItem);

        _statusItem = new ToolStripMenuItem("◌ Server startet…") { Enabled = false };
        menu.Items.Add(_statusItem);

        _appUrlItem = new ToolStripMenuItem($"App-URL: {_currentLanUrl}  (Klick = Kopieren)");
        _appUrlItem.Click += (_, _) => CopyLanUrl();
        menu.Items.Add(_appUrlItem);

        menu.Items.Add(new ToolStripSeparator());

        var openItem = new ToolStripMenuItem("Dashboard im Browser öffnen")
        {
            Font = new Font(SystemFonts.MenuFont ?? SystemFonts.DefaultFont, FontStyle.Bold)
        };
        openItem.Click += (_, _) => Program.OpenUrl(_localUrl);
        menu.Items.Add(openItem);

        var copyItem = new ToolStripMenuItem("App-URL in Zwischenablage kopieren");
        copyItem.Click += (_, _) => CopyLanUrl();
        menu.Items.Add(copyItem);

        menu.Items.Add(new ToolStripSeparator());

        _autostartItem = new ToolStripMenuItem("Mit Windows starten")
        {
            CheckOnClick = true,
            Checked = Program.IsAutostartEnabled()
        };
        _autostartItem.Click += (_, _) => Program.SetAutostart(_autostartItem.Checked);
        menu.Items.Add(_autostartItem);

        var restartItem = new ToolStripMenuItem("Server neu starten");
        restartItem.Click += (_, _) => RestartServer();
        menu.Items.Add(restartItem);

        var exitItem = new ToolStripMenuItem("Beenden");
        exitItem.Click += (_, _) => ExitApplication();
        menu.Items.Add(exitItem);

        _trayIcon = new NotifyIcon
        {
            Icon = LoadEmbeddedIcon(),
            Visible = true,
            ContextMenuStrip = menu
        };
        _trayIcon.DoubleClick += (_, _) => Program.OpenUrl(_localUrl);
        _trayIcon.MouseUp += (_, e) =>
        {
            if (e.Button == MouseButtons.Left)
            {
                // Show context menu on single left click too so URL is immediately visible
                var mi = typeof(NotifyIcon).GetMethod("ShowContextMenu", BindingFlags.Instance | BindingFlags.NonPublic);
                mi?.Invoke(_trayIcon, null);
            }
        };
        UpdateTooltip("Startet…");

        StartServer();

        _pollTimer = new System.Windows.Forms.Timer { Interval = 4000 };
        _pollTimer.Tick += async (_, _) => await PollStatusAsync();
        _pollTimer.Start();

        _ = PollStatusAsync();
    }

    private static Icon LoadEmbeddedIcon()
    {
        var asm = Assembly.GetExecutingAssembly();
        using var stream = asm.GetManifestResourceStream("TlbxHealthTray.tlbx.ico");
        if (stream != null)
        {
            return new Icon(stream);
        }
        return SystemIcons.Application;
    }

    private static string ResolveServerDirectory()
    {
        var exeDir = AppContext.BaseDirectory;
        var candidates = new[]
        {
            Path.Combine(exeDir, "server"),
            Path.GetFullPath(Path.Combine(exeDir, "..", "server")),
            Path.GetFullPath(Path.Combine(exeDir, "..", "..", "..", "..", "server"))
        };
        foreach (var c in candidates)
        {
            if (File.Exists(Path.Combine(c, "server.mjs")))
                return c;
        }
        return Path.Combine(exeDir, "server");
    }

    private static string ResolveDbPath(string serverDir)
    {
        var envDb = Environment.GetEnvironmentVariable("DB_PATH");
        if (!string.IsNullOrWhiteSpace(envDb))
            return envDb;
        var dataDir = Path.Combine(serverDir, "data");
        Directory.CreateDirectory(dataDir);
        return Path.Combine(dataDir, "tlbx-health.db");
    }

    private static string DetectPrimaryLanUrl(int port)
    {
        var ips = new List<string>();
        foreach (var ni in NetworkInterface.GetAllNetworkInterfaces())
        {
            if (ni.OperationalStatus != OperationalStatus.Up) continue;
            if (ni.NetworkInterfaceType == NetworkInterfaceType.Loopback) continue;
            foreach (var ua in ni.GetIPProperties().UnicastAddresses)
            {
                if (ua.Address.AddressFamily != AddressFamily.InterNetwork) continue;
                var ip = ua.Address.ToString();
                if (IPAddress.IsLoopback(ua.Address) || ip.StartsWith("169.254.")) continue;
                ips.Add(ip);
            }
        }
        ips.Sort((a, b) =>
        {
            int Score(string x) => x.StartsWith("192.168.") ? 0 : x.StartsWith("10.") ? 1 : 2;
            return Score(a).CompareTo(Score(b));
        });
        return ips.Count > 0 ? $"http://{ips[0]}:{port}" : $"http://localhost:{port}";
    }

    private void StartServer()
    {
        StopServer();
        var serverScript = Path.Combine(_serverDir, "server.mjs");
        if (!File.Exists(serverScript))
        {
            _statusItem.Text = "✗ server.mjs nicht gefunden";
            UpdateTooltip("Fehler: server.mjs fehlt");
            return;
        }

        var psi = new ProcessStartInfo
        {
            FileName = "node",
            Arguments = $"\"{serverScript}\"",
            WorkingDirectory = _serverDir,
            UseShellExecute = false,
            CreateNoWindow = true,
            WindowStyle = ProcessWindowStyle.Hidden
        };
        psi.Environment["PORT"] = _port.ToString();
        psi.Environment["DB_PATH"] = _dbPath;

        try
        {
            _serverProcess = Process.Start(psi);
        }
        catch (Exception ex)
        {
            _statusItem.Text = $"✗ Node-Startfehler: {ex.Message}";
            UpdateTooltip("Node.js Startfehler");
        }
    }

    private void StopServer()
    {
        var proc = _serverProcess;
        _serverProcess = null;
        if (proc == null) return;
        try
        {
            if (!proc.HasExited)
            {
                proc.Kill(entireProcessTree: true);
                proc.WaitForExit(2000);
            }
        }
        catch
        {
            // Ignore shutdown errors
        }
        finally
        {
            proc.Dispose();
        }
    }

    private void RestartServer()
    {
        _statusItem.Text = "↻ Server startet neu…";
        StartServer();
        _trayIcon.ShowBalloonTip(2000, "tlbx Health Dashboard", $"Server neu gestartet.\nApp-URL: {_currentLanUrl}", ToolTipIcon.Info);
    }

    private void CopyLanUrl()
    {
        try
        {
            Clipboard.SetText(_currentLanUrl);
            _trayIcon.ShowBalloonTip(2500, "App-URL kopiert", $"{_currentLanUrl}\nIn tlbx Health Connector auf dem Smartphone einfügen.", ToolTipIcon.Info);
        }
        catch
        {
            // Ignore clipboard errors
        }
    }

    private async Task PollStatusAsync()
    {
        if (_exiting) return;
        try
        {
            var json = await _http.GetStringAsync($"{_localUrl}/api/status");
            using var doc = JsonDocument.Parse(json);
            var root = doc.RootElement;

            if (root.TryGetProperty("lanUrls", out var lanUrls) && lanUrls.ValueKind == JsonValueKind.Array && lanUrls.GetArrayLength() > 0)
            {
                var firstUrl = lanUrls[0].GetProperty("url").GetString();
                if (!string.IsNullOrWhiteSpace(firstUrl))
                {
                    _currentLanUrl = firstUrl;
                }
            }

            var connected = root.TryGetProperty("connected", out var c) && c.GetBoolean();
            var deviceName = "Android";
            if (root.TryGetProperty("device", out var dev) && dev.ValueKind == JsonValueKind.Object
                && dev.TryGetProperty("deviceName", out var dn) && dn.ValueKind == JsonValueKind.String)
            {
                deviceName = dn.GetString() ?? "Android";
            }

            var records = 0;
            if (root.TryGetProperty("stats", out var stats) && stats.TryGetProperty("totalRecords", out var tr))
            {
                records = tr.GetInt32();
            }

            _appUrlItem.Text = $"App-URL: {_currentLanUrl}  (Klick = Kopieren)";
            _statusItem.Text = connected
                ? $"● Verbunden: {deviceName} ({records:N0} Werte)"
                : $"○ Warte auf Connector ({records:N0} gecacht)";

            UpdateTooltip(connected ? $"Verbunden: {deviceName}" : "Bereit (Offline-Cache)");
        }
        catch
        {
            _statusItem.Text = "◌ Server wird gestartet…";
            UpdateTooltip("Server startet…");
            if (_serverProcess == null || _serverProcess.HasExited)
            {
                StartServer();
            }
        }
    }

    private void UpdateTooltip(string state)
    {
        // Windows NotifyIcon tooltip max length is 63 chars
        var text = $"tlbx Health\n{_currentLanUrl}\n{state}";
        if (text.Length > 63)
        {
            text = $"tlbx Health\n{_currentLanUrl}";
        }
        if (text.Length > 63)
        {
            text = text[..63];
        }
        _trayIcon.Text = text;
    }

    private void ExitApplication()
    {
        _exiting = true;
        _pollTimer.Stop();
        _trayIcon.Visible = false;
        _trayIcon.Dispose();
        StopServer();
        _http.Dispose();
        ExitThread();
    }
}
