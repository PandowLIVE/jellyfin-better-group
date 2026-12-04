using MediaBrowser.Model.Plugins;

namespace Jellyfin.Plugin.BetterGroup.Configuration;

/// <summary>
/// Plugin settings, edited from Dashboard -> Plugins -> Better Group.
/// </summary>
public class PluginConfiguration : BasePluginConfiguration
{
    /// <summary>Gets or sets whether Better Group injects its script into jellyfin-web automatically.</summary>
    public bool InjectClientScript { get; set; } = true;

    /// <summary>Gets or sets whether a Watch Party navigation link is added to menuLinks and the header.</summary>
    public bool EnableNavigationEntry { get; set; } = true;

    /// <summary>
    /// Gets or sets whether Jellyfin's built-in SyncPlay is replaced by Better Group
    /// (removes "syncPlay/plugin" from /web/config.json in memory and takes over header/OSD buttons).
    /// </summary>
    public bool ReplaceDefaultSyncPlay { get; set; } = true;

    /// <summary>Gets or sets an optional public base URL used when building shareable invite links.</summary>
    public string PublicBaseUrl { get; set; } = string.Empty;

    /// <summary>Gets or sets the maximum time (seconds) a Preparing barrier waits for peers before starting playback.</summary>
    public int MaxBarrierWaitSeconds { get; set; } = 8;

    /// <summary>Gets or sets the maximum time (seconds) the room pauses when a viewer buffers mid-stream.</summary>
    public int ViewerStallGraceSeconds { get; set; } = 5;

    /// <summary>Gets or sets the cooldown (seconds) before the same viewer can trigger another group stall pause.</summary>
    public int ViewerStallCooldownSeconds { get; set; } = 120;

    /// <summary>Gets or sets the grace window (seconds) before a disconnected host loses host authority.</summary>
    public int HostDisconnectGraceSeconds { get; set; } = 90;

    /// <summary>Gets or sets whether host authority is automatically transferred if the host remains disconnected past grace.</summary>
    public bool AutoPromoteHostOnTimeout { get; set; } = true;

    /// <summary>Gets or sets whether members may bridge an active TV or native Jellyfin client via ISessionManager.</summary>
    public bool EnableNativeSessionBridge { get; set; } = true;

    /// <summary>Gets or sets the maximum drift (ms) corrected by playbackRate slewing on Direct Play streams.</summary>
    public int MaxDriftDirectPlayMs { get; set; } = 3500;

    /// <summary>Gets or sets the maximum drift (ms) corrected by playbackRate slewing on transcoded streams.</summary>
    public int MaxDriftTranscodeMs { get; set; } = 5000;

    /// <summary>Gets or sets the settle delay (ms) after play/resume/seek before sync adjustments begin.</summary>
    public int SyncSettleDelayMs { get; set; } = 4000;

    /// <summary>Gets or sets the maximum drift (ms) corrected smoothly via gentle playbackRate slewing before seeking.</summary>
    public int SoftSyncCeilingMs { get; set; } = 15000;
}
