using System;
using System.Threading;
using System.Threading.Tasks;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.BetterGroup.Services;

/// <summary>
/// Runs a 250ms loop ticking RoomManager for barrier timeouts, viewer stall grace deadlines,
/// host disconnect grace promotion, and stale room cleanup.
/// </summary>
public sealed class RoomCleanupService : BackgroundService
{
    private readonly RoomManager _rooms;
    private readonly ILogger<RoomCleanupService> _logger;

    public RoomCleanupService(RoomManager rooms, ILogger<RoomCleanupService> logger)
    {
        _rooms = rooms;
        _logger = logger;
    }

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        using var timer = new PeriodicTimer(TimeSpan.FromMilliseconds(250));
        while (await timer.WaitForNextTickAsync(stoppingToken).ConfigureAwait(false))
        {
            try
            {
                await _rooms.TickAsync(stoppingToken).ConfigureAwait(false);
            }
            catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested)
            {
                break;
            }
            catch (Exception ex)
            {
                _logger.LogDebug(ex, "Better Group: RoomCleanupService tick error");
            }
        }
    }
}
