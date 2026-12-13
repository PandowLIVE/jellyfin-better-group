using System;
using System.Collections.Generic;
using System.Linq;
using System.Text.Json.Nodes;
using System.Threading;
using System.Threading.Tasks;
using Jellyfin.Plugin.BetterGroup.Configuration;
using Jellyfin.Plugin.BetterGroup.Models;
using Jellyfin.Plugin.BetterGroup.Services;
using Microsoft.Extensions.Logging.Abstractions;
using Xunit;

namespace Jellyfin.Plugin.BetterGroup.Tests;

public sealed class RoomManagerTests
{
    private sealed class FakeClock : IClock
    {
        public long UtcNowMs { get; set; } = 1_700_000_000_000;
        public void Advance(long ms) => UtcNowMs += ms;
    }

    private sealed class FakeCatalog : ILibraryCatalog
    {
        public HashSet<(Guid UserId, Guid ItemId)> Denied { get; } = new();
        public Dictionary<Guid, MediaQueueItem> Items { get; } = new();
        public Dictionary<Guid, List<MediaQueueItem>> Upcoming { get; } = new();

        public bool CanUserAccessItem(Guid userId, Guid itemId) =>
            Items.ContainsKey(itemId) && !Denied.Contains((userId, itemId));

        public MediaQueueItem? GetQueueItem(Guid itemId) =>
            Items.TryGetValue(itemId, out var item) ? item : null;

        public IReadOnlyList<MediaQueueItem> GetSubsequentEpisodes(Guid userId, Guid itemId) =>
            Upcoming.TryGetValue(itemId, out var list) ? list : Array.Empty<MediaQueueItem>();
    }

    private sealed class FakeSegments : IMediaSegmentLookup
    {
        public IReadOnlyList<MediaSegmentDto> Segments { get; set; } = new[]
        {
            new MediaSegmentDto("Intro", 10_000, 95_000)
        };

        public Task<IReadOnlyList<MediaSegmentDto>> GetSegmentsAsync(Guid itemId, CancellationToken ct) =>
            Task.FromResult(Segments);
    }

    private sealed class FakeBridge : ISessionBridge
    {
        public IReadOnlyList<BridgedDeviceDto> GetControllableDevices(Guid userId, string? excludeDeviceId) =>
            Array.Empty<BridgedDeviceDto>();

        public Task LaunchOnWebSessionAsync(Guid userId, string deviceId, Guid itemId, double positionMs, CancellationToken ct) =>
            Task.CompletedTask;

        public Task StartPlaybackAsync(string sessionId, Guid itemId, double positionMs, CancellationToken ct) =>
            Task.CompletedTask;

        public Task SyncPlaystateAsync(string sessionId, RoomState state, double targetPosMs, CancellationToken ct) =>
            Task.CompletedTask;
    }

    private sealed class RecordingSubscriber : IRoomSubscriber
    {
        public List<RoomSnapshot> Snapshots { get; } = new();
        public List<string> Kicks { get; } = new();

        public Task SendSnapshotAsync(RoomSnapshot snapshot, CancellationToken ct)
        {
            Snapshots.Add(snapshot);
            return Task.CompletedTask;
        }

        public Task SendKickedAsync(string reason, CancellationToken ct)
        {
            Kicks.Add(reason);
            return Task.CompletedTask;
        }
    }

    private static (RoomManager Manager, FakeClock Clock, FakeCatalog Catalog, PluginConfiguration Config) CreateHarness()
    {
        var clock = new FakeClock();
        var catalog = new FakeCatalog();
        var config = new PluginConfiguration
        {
            MaxBarrierWaitSeconds = 8,
            ViewerStallGraceSeconds = 5,
            ViewerStallCooldownSeconds = 120,
            HostDisconnectGraceSeconds = 90
        };
        var mgr = new RoomManager(
            clock,
            catalog,
            new FakeSegments(),
            new FakeBridge(),
            NullLogger<RoomManager>.Instance,
            () => config);
        return (mgr, clock, catalog, config);
    }

    [Fact]
    public async Task HostOnlyRbac_BlocksViewerPlaybackQueueAndSkipCommands()
    {
        var (mgr, _, catalog, _) = CreateHarness();
        var hostId = Guid.NewGuid();
        var viewerId = Guid.NewGuid();
        var ep1 = Guid.NewGuid();
        var ep2 = Guid.NewGuid();

        catalog.Items[ep1] = new MediaQueueItem(ep1, "Episode 1", "Show", 1, 1, 1_800_000_000, null, null);
        catalog.Items[ep2] = new MediaQueueItem(ep2, "Episode 2", "Show", 1, 2, 1_800_000_000, null, null);
        catalog.Upcoming[ep1] = new List<MediaQueueItem> { catalog.Items[ep2] };

        var room = await mgr.CreateRoomAsync(hostId, "HostUser", ep1, null, true);
        await mgr.JoinRoomAsync(room.JoinCode, "c-host", hostId, "HostUser", "d1");
        await mgr.JoinRoomAsync(room.JoinCode, "c-view", viewerId, "ViewerUser", "d2");

        await Assert.ThrowsAsync<UnauthorizedAccessException>(() => mgr.StartAsync(room.JoinCode, viewerId));
        await Assert.ThrowsAsync<UnauthorizedAccessException>(() => mgr.PlayAsync(room.JoinCode, viewerId));
        await Assert.ThrowsAsync<UnauthorizedAccessException>(() => mgr.PauseAsync(room.JoinCode, viewerId));
        await Assert.ThrowsAsync<UnauthorizedAccessException>(() => mgr.SeekAsync(room.JoinCode, viewerId, 42_000));
        await Assert.ThrowsAsync<UnauthorizedAccessException>(() => mgr.SkipSegmentAsync(room.JoinCode, viewerId, 95_000));
        await Assert.ThrowsAsync<UnauthorizedAccessException>(() => mgr.SkipEpisodeAsync(room.JoinCode, viewerId, +1));
        await Assert.ThrowsAsync<UnauthorizedAccessException>(() => mgr.EnqueueItemAsync(room.JoinCode, viewerId, ep2));

        // Host succeeds
        var started = await mgr.StartAsync(room.JoinCode, hostId, 0);
        Assert.Equal("preparing", started.State);
        Assert.Equal(2, started.Queue.Count);
        Assert.Single(started.Segments);
    }

    [Fact]
    public async Task LibraryPermissions_PreventUnauthorizedUserFromJoiningOrSettingItem()
    {
        var (mgr, _, catalog, _) = CreateHarness();
        var hostId = Guid.NewGuid();
        var restrictedUserId = Guid.NewGuid();
        var movieId = Guid.NewGuid();
        catalog.Items[movieId] = new MediaQueueItem(movieId, "Restricted Movie", null, null, null, 6_000_000_000, null, null);
        catalog.Denied.Add((restrictedUserId, movieId));

        var room = await mgr.CreateRoomAsync(hostId, "Host", movieId, null, true);
        await Assert.ThrowsAsync<UnauthorizedAccessException>(() =>
            mgr.JoinRoomAsync(room.JoinCode, "c-r", restrictedUserId, "Restricted", "d-r"));
    }

    [Fact]
    public async Task PreparingBarrier_WaitsForAllActiveMembersThenUnpausesWithLeadTime()
    {
        var (mgr, clock, catalog, _) = CreateHarness();
        var hostId = Guid.NewGuid();
        var viewerId = Guid.NewGuid();
        var itemId = Guid.NewGuid();
        catalog.Items[itemId] = new MediaQueueItem(itemId, "Film", null, null, null, 5_000_000_000, null, null);

        var room = await mgr.CreateRoomAsync(hostId, "Host", itemId, null, true);
        await mgr.JoinRoomAsync(room.JoinCode, "c-host", hostId, "Host", "d1");
        await mgr.JoinRoomAsync(room.JoinCode, "c-view", viewerId, "Viewer", "d2");

        var prep = await mgr.StartAsync(room.JoinCode, hostId, 12_000);
        Assert.Equal("preparing", prep.State);

        // First member ready -> still preparing
        var afterHost = await mgr.ReportMemberReadyAsync(room.JoinCode, "c-host", prep.Epoch, 12_000);
        Assert.Equal("preparing", afterHost.State);

        // Second member ready -> immediately transitions to playing at ServerNow + 350ms
        var afterViewer = await mgr.ReportMemberReadyAsync(room.JoinCode, "c-view", prep.Epoch, 12_000);
        Assert.Equal("playing", afterViewer.State);
        Assert.Equal(clock.UtcNowMs + 350, afterViewer.AnchorServerTimeMs);
        Assert.Equal(12_000, afterViewer.AnchorPositionMs);
    }

    [Fact]
    public async Task PreparingBarrier_AdvancesOnDeadlineEvenIfOneViewerStalls()
    {
        var (mgr, clock, catalog, _) = CreateHarness();
        var hostId = Guid.NewGuid();
        var viewerId = Guid.NewGuid();
        var itemId = Guid.NewGuid();
        catalog.Items[itemId] = new MediaQueueItem(itemId, "Film", null, null, null, 5_000_000_000, null, null);

        var room = await mgr.CreateRoomAsync(hostId, "Host", itemId, null, true);
        await mgr.JoinRoomAsync(room.JoinCode, "c-host", hostId, "Host", "d1");
        await mgr.JoinRoomAsync(room.JoinCode, "c-view", viewerId, "Viewer", "d2");

        var prep = await mgr.StartAsync(room.JoinCode, hostId, 0);
        await mgr.ReportMemberReadyAsync(room.JoinCode, "c-host", prep.Epoch, 0);

        clock.Advance(8_100);
        await mgr.TickAsync();

        var snap = await mgr.GetSnapshotAsync(room.JoinCode);
        Assert.NotNull(snap);
        Assert.Equal("playing", snap!.State);
    }

    [Fact]
    public async Task ViewerDetachedLocal_DoesNotPauseRoomOrBlockBarriers()
    {
        var (mgr, _, catalog, _) = CreateHarness();
        var hostId = Guid.NewGuid();
        var viewerId = Guid.NewGuid();
        var itemId = Guid.NewGuid();
        catalog.Items[itemId] = new MediaQueueItem(itemId, "Film", null, null, null, 5_000_000_000, null, null);

        var room = await mgr.CreateRoomAsync(hostId, "Host", itemId, null, true);
        await mgr.JoinRoomAsync(room.JoinCode, "c-host", hostId, "Host", "d1");
        await mgr.JoinRoomAsync(room.JoinCode, "c-view", viewerId, "Viewer", "d2");
        var prep = await mgr.StartAsync(room.JoinCode, hostId, 0);
        await mgr.ReportMemberReadyAsync(room.JoinCode, "c-host", prep.Epoch, 0);

        // Viewer pauses locally -> does not block Host from starting!
        var snap = await mgr.SetMemberDetachedAsync(room.JoinCode, "c-view", true);
        Assert.NotNull(snap);
        Assert.Equal("playing", snap!.State);
        Assert.Equal("detachedLocal", snap.Members.Single(m => m.ConnectionId == "c-view").Phase);
    }

    [Fact]
    public async Task ViewerStallGraceAndCooldown_ProtectsGroupFromFlakyPeer()
    {
        var (mgr, clock, catalog, _) = CreateHarness();
        var hostId = Guid.NewGuid();
        var viewerId = Guid.NewGuid();
        var itemId = Guid.NewGuid();
        catalog.Items[itemId] = new MediaQueueItem(itemId, "Film", null, null, null, 5_000_000_000, null, null);

        var room = await mgr.CreateRoomAsync(hostId, "Host", itemId, null, true);
        await mgr.JoinRoomAsync(room.JoinCode, "c-host", hostId, "Host", "d1");
        await mgr.JoinRoomAsync(room.JoinCode, "c-view", viewerId, "Viewer", "d2");
        var prep = await mgr.StartAsync(room.JoinCode, hostId, 0);
        await mgr.ReportMemberReadyAsync(room.JoinCode, "c-host", prep.Epoch, 0);
        await mgr.ReportMemberReadyAsync(room.JoinCode, "c-view", prep.Epoch, 0);
        clock.Advance(1_000);

        // First viewer stall pauses room politely for 5s grace
        var stalled = await mgr.ReportTelemetryAsync(room.JoinCode, "c-view", 500, 100, 40, "Transcode", isBuffering: true);
        Assert.NotNull(stalled);
        Assert.Equal("buffering", stalled!.State);

        // Grace expires -> room resumes automatically
        clock.Advance(5_100);
        await mgr.TickAsync();
        var resumed = await mgr.GetSnapshotAsync(room.JoinCode);
        Assert.Equal("playing", resumed!.State);

        // Viewer recovers then stalls again 10s later -> within 120s cooldown, room stays playing!
        await mgr.ReportTelemetryAsync(room.JoinCode, "c-view", 1000, 0, 40, "Transcode", isBuffering: false);
        clock.Advance(10_000);
        var ignoredStall = await mgr.ReportTelemetryAsync(room.JoinCode, "c-view", 1000, 0, 40, "Transcode", isBuffering: true);
        Assert.Null(ignoredStall);
        Assert.Equal("playing", (await mgr.GetSnapshotAsync(room.JoinCode))!.State);
    }

    [Fact]
    public void TicketStore_IsSingleUseAndExpires()
    {
        var clock = new FakeClock();
        var store = new TicketStore(clock, TimeSpan.FromSeconds(30));
        var userId = Guid.NewGuid();
        var ticket = store.Issue(userId, "Alice", false, "dev1");

        Assert.True(store.TryConsume(ticket, out var entry));
        Assert.NotNull(entry);
        Assert.Equal(userId, entry!.UserId);

        // Second consume fails
        Assert.False(store.TryConsume(ticket, out _));

        // Expired ticket fails
        var expired = store.Issue(userId, "Alice", false, "dev1");
        clock.Advance(31_000);
        Assert.False(store.TryConsume(expired, out _));
    }

    [Fact]
    public void IndexHtmlStartupFilter_ReplacesSyncPlayAndAddsMenuLinkIdempotently()
    {
        const string inputJson = """
        {
          "plugins": [
            "htmlAudioPlayer/plugin",
            "htmlVideoPlayer/plugin",
            "syncPlay/plugin"
          ],
          "menuLinks": []
        }
        """;

        var rewritten = IndexHtmlStartupFilter.RewriteConfigJson(inputJson, replaceSyncPlay: true, addMenuLink: true);
        Assert.NotNull(rewritten);

        var root = JsonNode.Parse(rewritten!)!.AsObject();
        var plugins = root["plugins"]!.AsArray().Select(n => n!.GetValue<string>()).ToList();
        Assert.DoesNotContain("syncPlay/plugin", plugins);
        Assert.Contains("htmlVideoPlayer/plugin", plugins);

        var links = root["menuLinks"]!.AsArray();
        Assert.Single(links);
        Assert.Equal("#/bettergroup", links[0]!["url"]!.GetValue<string>());

        // Running again is a no-op (returns null)
        Assert.Null(IndexHtmlStartupFilter.RewriteConfigJson(rewritten!, replaceSyncPlay: true, addMenuLink: true));

        // With replaceSyncPlay = false, syncPlay/plugin is preserved
        var kept = IndexHtmlStartupFilter.RewriteConfigJson(inputJson, replaceSyncPlay: false, addMenuLink: true);
        Assert.NotNull(kept);
        var keptPlugins = JsonNode.Parse(kept!)!["plugins"]!.AsArray().Select(n => n!.GetValue<string>()).ToList();
        Assert.Contains("syncPlay/plugin", keptPlugins);
    }

    [Fact]
    public async Task SoloHost_StartAndSeekSkipPreparingBarrierImmediately()
    {
        var (mgr, _, catalog, _) = CreateHarness();
        var hostId = Guid.NewGuid();
        var itemId = Guid.NewGuid();
        catalog.Items[itemId] = new MediaQueueItem(itemId, "Solo Film", null, null, null, 5_000_000_000, null, null);

        var room = await mgr.CreateRoomAsync(hostId, "Host", itemId, null, true);
        await mgr.JoinRoomAsync(room.JoinCode, "c-host", hostId, "Host", "d1");

        var started = await mgr.StartAsync(room.JoinCode, hostId, 0);
        Assert.Equal("playing", started.State);

        var sought = await mgr.SeekAsync(room.JoinCode, hostId, 120_000);
        Assert.Equal("playing", sought.State);
        Assert.Equal(120_000, sought.AnchorPositionMs);
    }

    [Fact]
    public async Task HostAnchor_UpdatesLiveTimelineWithoutPreparingAndBlocksViewers()
    {
        var (mgr, clock, catalog, _) = CreateHarness();
        var hostId = Guid.NewGuid();
        var viewerId = Guid.NewGuid();
        var itemId = Guid.NewGuid();
        catalog.Items[itemId] = new MediaQueueItem(itemId, "Film", null, null, null, 5_000_000_000, null, null);

        var room = await mgr.CreateRoomAsync(hostId, "Host", itemId, null, true);
        await mgr.JoinRoomAsync(room.JoinCode, "c-host", hostId, "Host", "d1");
        await mgr.JoinRoomAsync(room.JoinCode, "c-view", viewerId, "Viewer", "d2");
        var prep = await mgr.StartAsync(room.JoinCode, hostId, 0);
        await mgr.ReportMemberReadyAsync(room.JoinCode, "c-host", prep.Epoch, 0);
        await mgr.ReportMemberReadyAsync(room.JoinCode, "c-view", prep.Epoch, 0);

        clock.Advance(10_000);
        await Assert.ThrowsAsync<UnauthorizedAccessException>(() => mgr.SyncHostAnchorAsync(room.JoinCode, viewerId, 8_000));

        var anchored = await mgr.SyncHostAnchorAsync(room.JoinCode, hostId, 8_500);
        Assert.NotNull(anchored);
        Assert.Equal("playing", anchored!.State);
        Assert.Equal(8_500, anchored.AnchorPositionMs);
        Assert.Equal(clock.UtcNowMs, anchored.AnchorServerTimeMs);
    }

    [Fact]
    public async Task UserCanOnlyBeInOneRoom_JoiningOrCreatingLeavesPreviousAndDeletesEmptyRoom()
    {
        var (mgr, _, catalog, _) = CreateHarness();
        var aliceId = Guid.NewGuid();
        var bobId = Guid.NewGuid();
        var itemId = Guid.NewGuid();
        catalog.Items[itemId] = new MediaQueueItem(itemId, "Movie", null, null, null, 5_000_000_000, null, null);

        var aliceSub1 = new RecordingSubscriber();
        mgr.RegisterSubscriber("c-alice-1", aliceSub1);

        // Alice creates & joins Room A alone
        var roomA = await mgr.CreateRoomAsync(aliceId, "Alice", itemId, "Room A", true);
        await mgr.JoinRoomAsync(roomA.JoinCode, "c-alice-1", aliceId, "Alice", "dev-1");
        Assert.Single(mgr.ListRooms(includePrivate: true));

        // Bob creates & joins Room B
        var roomB = await mgr.CreateRoomAsync(bobId, "Bob", itemId, "Room B", true);
        await mgr.JoinRoomAsync(roomB.JoinCode, "c-bob-1", bobId, "Bob", "dev-b");
        Assert.Equal(2, mgr.ListRooms(includePrivate: true).Count);

        // Alice joins Room B from a second tab/connection -> Alice is removed from Room A AND empty Room A is deleted!
        await mgr.JoinRoomAsync(roomB.JoinCode, "c-alice-2", aliceId, "Alice", "dev-2");
        Assert.Null(await mgr.GetSnapshotAsync(roomA.JoinCode));
        Assert.Single(aliceSub1.Kicks);
        Assert.Single(mgr.ListRooms(includePrivate: true));

        // Now Alice creates Room C -> Alice is removed from Room B (Bob stays in Room B), and Room C exists
        var roomC = await mgr.CreateRoomAsync(aliceId, "Alice", itemId, "Room C", true);
        await mgr.JoinRoomAsync(roomC.JoinCode, "c-alice-3", aliceId, "Alice", "dev-3");
        var snapB = await mgr.GetSnapshotAsync(roomB.JoinCode);
        Assert.NotNull(snapB);
        Assert.Single(snapB!.Members);
        Assert.Equal(bobId, snapB.Members[0].UserId);
    }

    [Fact]
    public async Task RoomIsRemovedImmediately_WhenLastMemberLeavesOrDisconnects()
    {
        var (mgr, _, catalog, _) = CreateHarness();
        var hostId = Guid.NewGuid();
        var viewerId = Guid.NewGuid();
        var itemId = Guid.NewGuid();
        catalog.Items[itemId] = new MediaQueueItem(itemId, "Movie", null, null, null, 5_000_000_000, null, null);

        var room = await mgr.CreateRoomAsync(hostId, "Host", itemId, null, true);
        await mgr.JoinRoomAsync(room.JoinCode, "c-host", hostId, "Host", "d1");
        await mgr.JoinRoomAsync(room.JoinCode, "c-view", viewerId, "Viewer", "d2");

        // Host explicitly leaves -> Viewer is promoted to Host, room stays alive
        await mgr.LeaveCurrentRoomAsync("c-host");
        var afterHostLeave = await mgr.GetSnapshotAsync(room.JoinCode);
        Assert.NotNull(afterHostLeave);
        Assert.Equal(viewerId, afterHostLeave!.HostUserId);
        Assert.Single(afterHostLeave.Members);

        // Last remaining member disconnects -> room is removed immediately
        await mgr.UnregisterConnectionAsync("c-view");
        Assert.Null(await mgr.GetSnapshotAsync(room.JoinCode));
        Assert.Empty(mgr.ListRooms(includePrivate: true));
    }

    [Fact]
    public async Task UnjoinedCreatedRoom_ExpiresAfterGraceOrWhenHostCreatesAnother()
    {
        var (mgr, clock, catalog, _) = CreateHarness();
        var hostId = Guid.NewGuid();
        var itemId = Guid.NewGuid();
        catalog.Items[itemId] = new MediaQueueItem(itemId, "Movie", null, null, null, 5_000_000_000, null, null);

        var room1 = await mgr.CreateRoomAsync(hostId, "Host", itemId, "First", true);
        var room2 = await mgr.CreateRoomAsync(hostId, "Host", itemId, "Second", true);

        // Creating room2 immediately cleans up unjoined room1
        Assert.Null(await mgr.GetSnapshotAsync(room1.JoinCode));
        Assert.NotNull(await mgr.GetSnapshotAsync(room2.JoinCode));

        // If nobody ever joins room2, TickAsync removes it after 15s
        clock.Advance(15_100);
        await mgr.TickAsync();
        Assert.Null(await mgr.GetSnapshotAsync(room2.JoinCode));
    }

    [Fact]
    public async Task ValidateLaunchPlayback_BlocksUsersUntilHostStartsAndBlocksViewerWrongItem()
    {
        var (mgr, _, catalog, _) = CreateHarness();
        var hostId = Guid.NewGuid();
        var viewerId = Guid.NewGuid();
        var movie1 = Guid.NewGuid();
        var movie2 = Guid.NewGuid();
        catalog.Items[movie1] = new MediaQueueItem(movie1, "Movie 1", null, null, null, 5_000_000_000, null, null);
        catalog.Items[movie2] = new MediaQueueItem(movie2, "Movie 2", null, null, null, 5_000_000_000, null, null);

        var room = await mgr.CreateRoomAsync(hostId, "Host", movie1, null, true);
        await mgr.JoinRoomAsync(room.JoinCode, "c-host", hostId, "Host", "d1");
        await mgr.JoinRoomAsync(room.JoinCode, "c-view", viewerId, "Viewer", "d2");

        // While in Lobby, neither viewer nor host can launch playback before StartAsync
        var viewerLobby = await mgr.ValidateLaunchPlaybackAsync(viewerId, movie1, room.JoinCode);
        Assert.False(viewerLobby.Allowed);

        var viewerLobbyNoCode = await mgr.ValidateLaunchPlaybackAsync(viewerId, movie1);
        Assert.False(viewerLobbyNoCode.Allowed);

        var hostLobby = await mgr.ValidateLaunchPlaybackAsync(hostId, movie1, room.JoinCode);
        Assert.False(hostLobby.Allowed);

        // Viewer reporting ready or detaching in Lobby cannot transition room out of Lobby
        var afterReady = await mgr.ReportMemberReadyAsync(room.JoinCode, "c-view", room.Epoch, 0);
        Assert.Equal("lobby", afterReady.State);
        var afterDetach = await mgr.SetMemberDetachedAsync(room.JoinCode, "c-view", true);
        Assert.Equal("lobby", afterDetach!.State);

        // Once Host starts playback, launching the room's item is allowed for both Host and Viewer
        await mgr.SetMemberDetachedAsync(room.JoinCode, "c-view", false);
        var started = await mgr.StartAsync(room.JoinCode, hostId, 0);
        Assert.Equal("preparing", started.State);

        var viewerStarted = await mgr.ValidateLaunchPlaybackAsync(viewerId, movie1, room.JoinCode);
        Assert.True(viewerStarted.Allowed);

        var hostStarted = await mgr.ValidateLaunchPlaybackAsync(hostId, movie1, room.JoinCode);
        Assert.True(hostStarted.Allowed);

        // Viewer still cannot launch a different item while in the group
        var viewerWrongItem = await mgr.ValidateLaunchPlaybackAsync(viewerId, movie2, room.JoinCode);
        Assert.False(viewerWrongItem.Allowed);
    }
}
