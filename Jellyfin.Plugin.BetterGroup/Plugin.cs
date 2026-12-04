using System;
using System.Collections.Generic;
using Jellyfin.Plugin.BetterGroup.Configuration;
using Jellyfin.Plugin.BetterGroup.Services;
using MediaBrowser.Common.Configuration;
using MediaBrowser.Common.Plugins;
using MediaBrowser.Model.Plugins;
using MediaBrowser.Model.Serialization;

namespace Jellyfin.Plugin.BetterGroup;

/// <summary>
/// Better Group: flawless synchronized Watch Party &amp; Group Player for Jellyfin 10.11+.
/// </summary>
public class Plugin : BasePlugin<PluginConfiguration>, IHasWebPages
{
    private readonly IApplicationPaths _paths;

    public Plugin(IApplicationPaths applicationPaths, IXmlSerializer xmlSerializer)
        : base(applicationPaths, xmlSerializer)
    {
        _paths = applicationPaths;
        Instance = this;
    }

    public static Plugin? Instance { get; private set; }

    public override string Name => "Better Group";

    public override Guid Id => Guid.Parse("b84e7c31-92a4-4f6b-8d19-5c3e90a14f72");

    public override string Description =>
        "Replaces Jellyfin SyncPlay with a zero-thrash 3-tier elastic group playback engine, shareable lobbies, and strict host-only controls.";

    public IEnumerable<PluginPageInfo> GetPages()
    {
        return new[]
        {
            new PluginPageInfo
            {
                Name = "BetterGroup",
                EmbeddedResourcePath = GetType().Namespace + ".Configuration.configPage.html"
            }
        };
    }

    public override void OnUninstalling()
    {
        ScriptInjector.RemoveFromIndexHtml(_paths.WebPath, null);
        base.OnUninstalling();
    }
}
