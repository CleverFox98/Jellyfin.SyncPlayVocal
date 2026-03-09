using MediaBrowser.Model.Plugins;

namespace Jellyfin.SyncPlayVocal;

public class PluginConfiguration : BasePluginConfiguration
{
    public string LiveKitUrl { get; set; } = "PLACEYOUR_LIVEKIT_URL_HERE";
    public string LiveKitApiKey { get; set; } = "PLACEYOUR_API_KEY_HERE";

    public string LiveKitApiSecret { get; set; } = "PLACEYOUR_API_SECRET_HERE";
}