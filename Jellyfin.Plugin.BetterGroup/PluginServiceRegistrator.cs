using Jellyfin.Plugin.BetterGroup.Services;
using MediaBrowser.Controller;
using MediaBrowser.Controller.Plugins;
using Microsoft.AspNetCore.Hosting;
using Microsoft.Extensions.DependencyInjection;

namespace Jellyfin.Plugin.BetterGroup;

/// <summary>
/// Registers Better Group's services with Jellyfin's DI container.
/// </summary>
public class PluginServiceRegistrator : IPluginServiceRegistrator
{
    public void RegisterServices(IServiceCollection serviceCollection, IServerApplicationHost applicationHost)
    {
        serviceCollection.AddSingleton<IClock, SystemClock>();
        serviceCollection.AddSingleton<TicketStore>();
        serviceCollection.AddSingleton<ILibraryCatalog, JellyfinLibraryCatalog>();
        serviceCollection.AddSingleton<IMediaSegmentLookup, MediaSegmentHelper>();
        serviceCollection.AddSingleton<ISessionBridge, SessionBridgeService>();
        serviceCollection.AddSingleton<RoomManager>();
        serviceCollection.AddHostedService<RoomCleanupService>();
        serviceCollection.AddHostedService<ScriptInjector>();
        serviceCollection.AddTransient<IStartupFilter, IndexHtmlStartupFilter>();
    }
}
