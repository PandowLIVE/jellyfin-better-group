using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Linq;
using System.Reflection;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using Jellyfin.Data.Enums;
using Jellyfin.Plugin.BetterGroup.Models;
using MediaBrowser.Controller.Entities;
using MediaBrowser.Controller.Entities.TV;
using MediaBrowser.Controller.Library;
using MediaBrowser.Controller.Persistence;
using MediaBrowser.Controller.Session;
using MediaBrowser.Model.Entities;
using MediaBrowser.Model.Session;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.BetterGroup.Services;

public interface IClock
{
    long UtcNowMs { get; }
}

/// <summary>
/// Monotonic high-resolution clock anchored to Unix epoch milliseconds at startup.
/// Prevents wall-clock NTP jumps from distorting room timelines.
/// </summary>
public sealed class SystemClock : IClock
{
    private static readonly long AnchorUnixMs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
    private static readonly long AnchorTicks = Stopwatch.GetTimestamp();

    public long UtcNowMs
    {
        get
        {
            var elapsed = Stopwatch.GetElapsedTime(AnchorTicks);
            return AnchorUnixMs + (long)elapsed.TotalMilliseconds;
        }
    }
}

public interface ILibraryCatalog
{
    bool CanUserAccessItem(Guid userId, Guid itemId);
    MediaQueueItem? GetQueueItem(Guid itemId);
    IReadOnlyList<MediaQueueItem> GetSubsequentEpisodes(Guid userId, Guid itemId);
}

public sealed class JellyfinLibraryCatalog : ILibraryCatalog
{
    private readonly ILibraryManager _libraryManager;
    private readonly IUserManager _userManager;

    public JellyfinLibraryCatalog(ILibraryManager libraryManager, IUserManager userManager)
    {
        _libraryManager = libraryManager;
        _userManager = userManager;
    }

    public bool CanUserAccessItem(Guid userId, Guid itemId)
    {
        var user = _userManager.GetUserById(userId);
        var item = _libraryManager.GetItemById(itemId);
        return user is not null && item is not null && item.IsVisible(user);
    }

    public MediaQueueItem? GetQueueItem(Guid itemId)
    {
        var item = _libraryManager.GetItemById(itemId);
        return item is null ? null : MapItem(item);
    }

    public IReadOnlyList<MediaQueueItem> GetSubsequentEpisodes(Guid userId, Guid itemId)
    {
        var user = _userManager.GetUserById(userId);
        if (user is null)
        {
            return Array.Empty<MediaQueueItem>();
        }

        var item = _libraryManager.GetItemById(itemId);
        if (item is not Episode ep || ep.SeriesId == Guid.Empty)
        {
            return Array.Empty<MediaQueueItem>();
        }

        var seriesEpisodes = _libraryManager.GetItemList(new InternalItemsQuery(user)
        {
            AncestorIds = new[] { ep.SeriesId },
            IncludeItemTypes = new[] { BaseItemKind.Episode },
            IsVirtualItem = false,
            Recursive = true
        })
        .OfType<Episode>()
        .OrderBy(e => e.ParentIndexNumber ?? int.MaxValue)
        .ThenBy(e => e.IndexNumber ?? int.MaxValue)
        .ToList();

        var idx = seriesEpisodes.FindIndex(e => e.Id == ep.Id);
        if (idx < 0 || idx + 1 >= seriesEpisodes.Count)
        {
            return Array.Empty<MediaQueueItem>();
        }

        return seriesEpisodes
            .Skip(idx + 1)
            .Take(50)
            .Select(MapItem)
            .ToList();
    }

    private static MediaQueueItem MapItem(BaseItem item)
    {
        var ep = item as Episode;
        string? primaryTag = null;
        string? backdropTag = null;
        item.ImageInfos?.ToList().ForEach(img =>
        {
            if (img.Type == ImageType.Primary && primaryTag is null)
            {
                primaryTag = img.DateModified.Ticks.ToString();
            }
            else if (img.Type == ImageType.Backdrop && backdropTag is null)
            {
                backdropTag = img.DateModified.Ticks.ToString();
            }
        });

        return new MediaQueueItem(
            item.Id,
            item.Name ?? "Untitled",
            ep?.SeriesName,
            ep?.ParentIndexNumber,
            ep?.IndexNumber,
            item.RunTimeTicks ?? 0,
            backdropTag,
            primaryTag);
    }
}

public interface IMediaSegmentLookup
{
    Task<IReadOnlyList<MediaSegmentDto>> GetSegmentsAsync(Guid itemId, CancellationToken ct);
}

/// <summary>
/// Resolves Intro, Recap, and Outro segments using Jellyfin 10.11's MediaSegmentManager
/// (resolved dynamically so minor ABI shifts never break loading), falling back to chapter markers.
/// </summary>
public sealed class MediaSegmentHelper : IMediaSegmentLookup
{
    private static readonly Regex ChapterSegmentRegex = new(
        @"^(intro|opening|op\b|recap|previously|credits|ending|ed\b|outro)",
        RegexOptions.Compiled | RegexOptions.IgnoreCase);

    private readonly IServiceProvider _services;
    private readonly ILibraryManager _libraryManager;
    private readonly IChapterRepository _chapterRepository;
    private readonly ILogger<MediaSegmentHelper> _logger;

    public MediaSegmentHelper(
        IServiceProvider services,
        ILibraryManager libraryManager,
        IChapterRepository chapterRepository,
        ILogger<MediaSegmentHelper> logger)
    {
        _services = services;
        _libraryManager = libraryManager;
        _chapterRepository = chapterRepository;
        _logger = logger;
    }

    public async Task<IReadOnlyList<MediaSegmentDto>> GetSegmentsAsync(Guid itemId, CancellationToken ct)
    {
        var list = new List<MediaSegmentDto>();

        try
        {
            var mgrType = typeof(ILibraryManager).Assembly.GetType("MediaBrowser.Controller.MediaSegments.IMediaSegmentManager");
            var mgr = mgrType is not null ? _services.GetService(mgrType) : null;
            if (mgr is not null && mgrType is not null)
            {
                var method = mgrType.GetMethods().FirstOrDefault(m => m.Name == "GetSegmentsAsync");
                if (method is not null)
                {
                    var parameters = method.GetParameters();
                    var args = new object?[parameters.Length];
                    args[0] = itemId;
                    for (var i = 1; i < parameters.Length; i++)
                    {
                        args[i] = parameters[i].HasDefaultValue ? parameters[i].DefaultValue : null;
                    }

                    if (method.Invoke(mgr, args) is Task task)
                    {
                        await task.ConfigureAwait(false);
                        var resultProp = task.GetType().GetProperty("Result");
                        if (resultProp?.GetValue(task) is System.Collections.IEnumerable segments)
                        {
                            foreach (var seg in segments)
                            {
                                var st = seg.GetType();
                                var typeVal = st.GetProperty("Type")?.GetValue(seg)?.ToString();
                                var startTicks = Convert.ToDouble(st.GetProperty("StartTicks")?.GetValue(seg) ?? 0L);
                                var endTicks = Convert.ToDouble(st.GetProperty("EndTicks")?.GetValue(seg) ?? 0L);
                                if (!string.IsNullOrEmpty(typeVal) && endTicks > startTicks)
                                {
                                    list.Add(new MediaSegmentDto(typeVal, startTicks / 10_000.0, endTicks / 10_000.0));
                                }
                            }
                        }
                    }
                }
            }
        }
        catch (Exception ex)
        {
            _logger.LogDebug(ex, "Better Group: IMediaSegmentManager lookup fell back to chapters for {ItemId}", itemId);
        }

        if (list.Count > 0)
        {
            return list;
        }

        // Chapter fallback
        try
        {
            var item = _libraryManager.GetItemById(itemId);
            var chapters = _chapterRepository.GetChapters(itemId);
            if (chapters is not null && chapters.Count > 0)
            {
                var itemEndMs = (item?.RunTimeTicks ?? 0) / 10_000.0;
                for (var i = 0; i < chapters.Count; i++)
                {
                    var name = chapters[i].Name ?? string.Empty;
                    var m = ChapterSegmentRegex.Match(name.Trim());
                    if (!m.Success)
                    {
                        continue;
                    }

                    var startMs = chapters[i].StartPositionTicks / 10_000.0;
                    var endMs = i + 1 < chapters.Count
                        ? chapters[i + 1].StartPositionTicks / 10_000.0
                        : itemEndMs;
                    if (endMs <= startMs)
                    {
                        continue;
                    }

                    var token = m.Groups[1].Value.ToLowerInvariant();
                    var kind = token switch
                    {
                        "recap" or "previously" => "Recap",
                        "credits" or "ending" or "ed" or "outro" => "Outro",
                        _ => "Intro"
                    };

                    list.Add(new MediaSegmentDto(kind, startMs, endMs));
                }
            }
        }
        catch (Exception ex)
        {
            _logger.LogDebug(ex, "Better Group: chapter segment fallback failed for {ItemId}", itemId);
        }

        return list;
    }
}

public interface ISessionBridge
{
    IReadOnlyList<BridgedDeviceDto> GetControllableDevices(Guid userId, string? excludeDeviceId);
    Task LaunchOnWebSessionAsync(Guid userId, string deviceId, Guid itemId, double positionMs, CancellationToken ct);
    Task StartPlaybackAsync(string sessionId, Guid itemId, double positionMs, CancellationToken ct);
    Task SyncPlaystateAsync(string sessionId, RoomState state, double targetPosMs, CancellationToken ct);
}

/// <summary>
/// Optional ISessionManager bridge for TV / native Jellyfin clients and server-assisted local stream launch.
/// Uses wide tolerances (6,000 ms drift / 8,000 ms cooldown) so native transcodes never thrash.
/// </summary>
public sealed class SessionBridgeService : ISessionBridge
{
    private const double NativeDriftThresholdMs = 6000.0;
    private const long NativeSeekCooldownMs = 8000;

    private readonly ISessionManager _sessionManager;
    private readonly IClock _clock;
    private readonly ILogger<SessionBridgeService> _logger;
    private readonly Dictionary<string, long> _lastSeekBySession = new(StringComparer.Ordinal);
    private readonly object _gate = new();

    public SessionBridgeService(ISessionManager sessionManager, IClock clock, ILogger<SessionBridgeService> logger)
    {
        _sessionManager = sessionManager;
        _clock = clock;
        _logger = logger;
    }

    public IReadOnlyList<BridgedDeviceDto> GetControllableDevices(Guid userId, string? excludeDeviceId)
    {
        return _sessionManager.Sessions
            .Where(s => s.UserId == userId
                        && s.Capabilities is { SupportsMediaControl: true }
                        && !string.Equals(s.DeviceId, excludeDeviceId, StringComparison.Ordinal))
            .Select(s => new BridgedDeviceDto(
                s.Id,
                s.DeviceName ?? s.Client ?? "Jellyfin Device",
                s.Client ?? "Jellyfin",
                s.NowPlayingItem?.Name))
            .ToList();
    }

    public async Task LaunchOnWebSessionAsync(Guid userId, string deviceId, Guid itemId, double positionMs, CancellationToken ct)
    {
        var session = _sessionManager.Sessions.FirstOrDefault(s =>
            s.UserId == userId && string.Equals(s.DeviceId, deviceId, StringComparison.Ordinal));
        if (session is null)
        {
            return;
        }

        await StartPlaybackAsync(session.Id, itemId, positionMs, ct).ConfigureAwait(false);
    }

    public async Task StartPlaybackAsync(string sessionId, Guid itemId, double positionMs, CancellationToken ct)
    {
        try
        {
            var ticks = Math.Max(0L, (long)(positionMs * 10_000.0));
            await _sessionManager.SendPlayCommand(
                string.Empty,
                sessionId,
                new PlayRequest
                {
                    ItemIds = new[] { itemId },
                    PlayCommand = PlayCommand.PlayNow,
                    StartPositionTicks = ticks
                },
                ct).ConfigureAwait(false);
        }
        catch (Exception ex)
        {
            _logger.LogDebug(ex, "Better Group: failed to send PlayNow to session {SessionId}", sessionId);
        }
    }

    public async Task SyncPlaystateAsync(string sessionId, RoomState state, double targetPosMs, CancellationToken ct)
    {
        var session = _sessionManager.Sessions.FirstOrDefault(s => string.Equals(s.Id, sessionId, StringComparison.Ordinal));
        if (session is null)
        {
            return;
        }

        try
        {
            var isPaused = session.PlayState?.IsPaused ?? false;
            if (state is RoomState.Paused or RoomState.Buffering or RoomState.Preparing && !isPaused)
            {
                await _sessionManager.SendPlaystateCommand(
                    string.Empty,
                    sessionId,
                    new PlaystateRequest { Command = PlaystateCommand.Pause },
                    ct).ConfigureAwait(false);
            }
            else if (state == RoomState.Playing && isPaused)
            {
                await _sessionManager.SendPlaystateCommand(
                    string.Empty,
                    sessionId,
                    new PlaystateRequest { Command = PlaystateCommand.Unpause },
                    ct).ConfigureAwait(false);
            }

            var actualMs = (session.PlayState?.PositionTicks ?? 0L) / 10_000.0;
            if (Math.Abs(actualMs - targetPosMs) > NativeDriftThresholdMs)
            {
                var now = _clock.UtcNowMs;
                var canSeek = false;
                lock (_gate)
                {
                    if (!_lastSeekBySession.TryGetValue(sessionId, out var last) || now - last >= NativeSeekCooldownMs)
                    {
                        _lastSeekBySession[sessionId] = now;
                        canSeek = true;
                    }
                }

                if (canSeek)
                {
                    await _sessionManager.SendPlaystateCommand(
                        string.Empty,
                        sessionId,
                        new PlaystateRequest
                        {
                            Command = PlaystateCommand.Seek,
                            SeekPositionTicks = Math.Max(0L, (long)(targetPosMs * 10_000.0))
                        },
                        ct).ConfigureAwait(false);
                }
            }
        }
        catch (Exception ex)
        {
            _logger.LogDebug(ex, "Better Group: failed to sync playstate to session {SessionId}", sessionId);
        }
    }
}
