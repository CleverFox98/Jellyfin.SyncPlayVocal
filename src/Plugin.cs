using System;
using System.Threading;
using MediaBrowser.Common.Configuration;
using MediaBrowser.Common.Plugins;
using MediaBrowser.Model.Serialization;
using Microsoft.Extensions.Logging;

namespace Jellyfin.SyncPlayVocal;

public class Plugin : BasePlugin<PluginConfiguration>
{
    public static Plugin? Instance { get; private set; }

    private readonly ILogger<Plugin> _logger;

    // Empêche un double-start si Jellyfin recharge/instancie plusieurs fois
    private static int _started;

    public Plugin(IApplicationPaths applicationPaths, IXmlSerializer xmlSerializer, ILogger<Plugin> logger)
        : base(applicationPaths, xmlSerializer)
    {
        _logger = logger;
        Instance = this;

        _logger.LogInformation("SyncPlay Vocal plugin loaded (version {Version})", GetType().Assembly.GetName().Version);

        // Start 1 seule fois (safe)
        if (Interlocked.Exchange(ref _started, 1) == 1)
        {
            _logger.LogWarning("SyncPlay Vocal already started once; skipping duplicate start.");
            return;
        }

        try
        {
            VocalHost.Start(_logger);
            _logger.LogInformation("SyncPlay Vocal SignalR host started on http://localhost:8097/syncplayvocalhub");
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "SyncPlay Vocal failed to start SignalR host");
        }
    }

    public override string Name => "SyncPlay Vocal";
    public override string Description => "Vocal SyncPlay (signalisation) - plugin minimal.";

    public override Guid Id => new("f1a8d53a-1db9-4a47-9f8f-7d2e9db2c6f1");

    // Log helper for Hub (same sink as plugin logs)
    public void LogInfo(string message, params object?[] args)
        => _logger.LogInformation(message, args);

    // --- LiveKit settings (secure): read from environment variables first, fallback to config ---
    private static string GetEnvOrConfig(string envName, string? configValue)
    {
        var v =
            Environment.GetEnvironmentVariable(envName, EnvironmentVariableTarget.Machine) ??
            Environment.GetEnvironmentVariable(envName, EnvironmentVariableTarget.Process) ??
            Environment.GetEnvironmentVariable(envName, EnvironmentVariableTarget.User);

        return string.IsNullOrWhiteSpace(v) ? (configValue ?? "") : v.Trim();
    }

    public (string Url, string ApiKey, string ApiSecret) GetLiveKitSettings()
    {
        var cfg = Configuration;

        var url = GetEnvOrConfig("SPV_LIVEKIT_URL", cfg.LiveKitUrl);
        var key = GetEnvOrConfig("SPV_LIVEKIT_API_KEY", cfg.LiveKitApiKey);
        var secret = GetEnvOrConfig("SPV_LIVEKIT_API_SECRET", cfg.LiveKitApiSecret);

        return (url, key, secret);
    }
}