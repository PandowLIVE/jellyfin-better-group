using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Linq;
using System.Security.Cryptography;
using System.Threading;
using System.Threading.Tasks;
using Jellyfin.Plugin.BetterGroup.Configuration;
using Jellyfin.Plugin.BetterGroup.Models;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.BetterGroup.Services;

public interface IRoomSubscriber
{
    Task SendSnapshotAsync(RoomSnapshot snapshot, CancellationToken ct);
    Task SendKickedAsync(string reason, CancellationToken ct);
}

/// <summary>
/// Thread-safe authoritative room state coordinator with monotonic epochs,
/// strict host-only playback/queue/skip-intro RBAC, coordinated Preparing barriers,
/// and smart per-viewer buffering cooldowns.
/// </summary>
public sealed class RoomManager
{
    private const string JoinAlphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    private const int CoordinatedStartLeadMs = 350;
    private const int StallResumeLeadMs = 250;
    private const long UnjoinedRoomExpiryMs = 15 * 1000;

    private readonly ConcurrentDictionary<string, GroupRoom> _roomsByCode = new(StringComparer.OrdinalIgnoreCase);
    private readonly ConcurrentDictionary<string, IRoomSubscriber> _subscribers = new(StringComparer.Ordinal);
    private readonly ConcurrentDictionary<string, string> _roomByConnection = new(StringComparer.Ordinal);

    private readonly IClock _clock;
    private readonly ILibraryCatalog _catalog;
    private readonly IMediaSegmentLookup _segments;
    private readonly ISessionBridge _sessionBridge;
    private readonly Func<PluginConfiguration> _configProvider;
    private readonly ILogger<RoomManager> _logger;

    public RoomManager(
        IClock clock,
        ILibraryCatalog catalog,
        IMediaSegmentLookup segments,
        ISessionBridge sessionBridge,
        ILogger<RoomManager> logger,
        Func<PluginConfiguration>? configProvider = null)
    {
        _clock = clock;
        _catalog = catalog;
        _segments = segments;
        _sessionBridge = sessionBridge;
        _logger = logger;
        _configProvider = configProvider ?? (() => Plugin.Instance?.Configuration ?? new PluginConfiguration());
    }

    private PluginConfiguration Config => _configProvider();

    public void RegisterSubscriber(string connectionId, IRoomSubscriber subscriber)
    {
        _subscribers[connectionId] = subscriber;
    }

    public async Task LeaveCurrentRoomAsync(string connectionId)
    {
        if (_roomByConnection.TryRemove(connectionId, out var code) && _roomsByCode.TryGetValue(code, out var room))
        {
            await LeaveRoomInternalAsync(room, connectionId, explicitLeave: true).ConfigureAwait(false);
        }
    }

    public async Task UnregisterConnectionAsync(string connectionId)
    {
        _subscribers.TryRemove(connectionId, out _);
        if (_roomByConnection.TryRemove(connectionId, out var code) && _roomsByCode.TryGetValue(code, out var room))
        {
            await LeaveRoomInternalAsync(room, connectionId, explicitLeave: false).ConfigureAwait(false);
        }
    }

    public IReadOnlyList<RoomSummarySnapshot> ListRooms(bool includePrivate)
    {
        var list = new List<RoomSummarySnapshot>();
        foreach (var room in _roomsByCode.Values)
        {
            if (!includePrivate && !room.IsPublic)
            {
                continue;
            }

            list.Add(new RoomSummarySnapshot(
                room.RoomId,
                room.JoinCode,
                room.Name,
                room.HostUserId,
                room.HostUsername,
                room.IsPublic,
                StateString(room.State),
                room.CurrentItem,
                room.Members.Count));
        }

        return list.OrderBy(r => r.JoinCode, StringComparer.Ordinal).ToList();
    }

    public async Task<RoomSnapshot?> GetSnapshotAsync(string joinCode)
    {
        if (!_roomsByCode.TryGetValue(NormalizeCode(joinCode), out var room))
        {
            return null;
        }

        await room.Gate.WaitAsync().ConfigureAwait(false);
        try
        {
            return ToSnapshot(room);
        }
        finally
        {
            room.Gate.Release();
        }
    }

    public async Task<RoomSnapshot> CreateRoomAsync(
        Guid hostUserId,
        string hostUsername,
        Guid? initialItemId,
        string? name,
        bool isPublic,
        CancellationToken ct = default)
    {
        MediaQueueItem? item = null;
        IReadOnlyList<MediaQueueItem> upcoming = Array.Empty<MediaQueueItem>();
        IReadOnlyList<MediaSegmentDto> segs = Array.Empty<MediaSegmentDto>();

        if (initialItemId.HasValue && initialItemId.Value != Guid.Empty)
        {
            if (!_catalog.CanUserAccessItem(hostUserId, initialItemId.Value))
            {
                throw new UnauthorizedAccessException("You do not have access to this media item.");
            }

            item = _catalog.GetQueueItem(initialItemId.Value)
                ?? throw new KeyNotFoundException("Media item not found.");
            upcoming = _catalog.GetSubsequentEpisodes(hostUserId, initialItemId.Value);
            segs = await _segments.GetSegmentsAsync(initialItemId.Value, ct).ConfigureAwait(false);
        }

        // A user can only belong to one group at a time: remove from any previous room first.
        await RemoveUserFromAllOtherRoomsAsync(hostUserId, excludeCode: null, keepConnectionId: null, ct).ConfigureAwait(false);

        var now = _clock.UtcNowMs;
        var code = GenerateUniqueCode();
        var room = new GroupRoom
        {
            RoomId = Guid.NewGuid().ToString("N"),
            JoinCode = code,
            Name = string.IsNullOrWhiteSpace(name) ? $"{hostUsername}'s Watch Party" : name.Trim(),
            HostUserId = hostUserId,
            HostUsername = hostUsername,
            HostDisconnectedAtMs = now,
            IsPublic = isPublic,
            CreatedAtMs = now,
            LastActivityAtMs = now,
            State = RoomState.Lobby
        };

        if (item is not null)
        {
            room.Queue.Add(item);
            room.Queue.AddRange(upcoming);
            room.QueueIndex = 0;
            room.CurrentItem = item;
            room.Segments = segs.ToList();
        }

        _roomsByCode[code] = room;
        _logger.LogInformation("Better Group: {User} created room {Code} (item={Item})", hostUsername, code, item?.Title ?? "none");
        return ToSnapshot(room);
    }

    public async Task<RoomSnapshot> JoinRoomAsync(
        string joinCode,
        string connectionId,
        Guid userId,
        string username,
        string deviceId,
        CancellationToken ct = default)
    {
        var code = NormalizeCode(joinCode);
        if (!_roomsByCode.TryGetValue(code, out var room))
        {
            throw new KeyNotFoundException("Watch party room not found.");
        }

        // Validate access before removing the user from any existing room.
        if (room.CurrentItem is not null && !_catalog.CanUserAccessItem(userId, room.CurrentItem.ItemId))
        {
            throw new UnauthorizedAccessException("You do not have permission to view this library item.");
        }

        // A user can only be in one group at a time across all connections/devices.
        await RemoveUserFromAllOtherRoomsAsync(userId, excludeCode: code, keepConnectionId: connectionId, ct).ConfigureAwait(false);

        RoomSnapshot snap;
        await room.Gate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            // Guard against room removal while waiting for the lock.
            if (!_roomsByCode.ContainsKey(code))
            {
                throw new KeyNotFoundException("Watch party room not found.");
            }

            if (room.CurrentItem is not null && !_catalog.CanUserAccessItem(userId, room.CurrentItem.ItemId))
            {
                throw new UnauthorizedAccessException("You do not have permission to view this library item.");
            }

            var isHost = room.HostUserId == userId;
            if (isHost)
            {
                room.HostDisconnectedAtMs = null;
            }

            // Reconnecting user with same UserId+DeviceId replaces stale connection slot cleanly.
            var staleKeys = room.Members.Values
                .Where(m => m.UserId == userId && string.Equals(m.DeviceId, deviceId, StringComparison.Ordinal) && m.ConnectionId != connectionId)
                .Select(m => m.ConnectionId)
                .ToList();
            foreach (var stale in staleKeys)
            {
                room.Members.Remove(stale);
                _roomByConnection.TryRemove(stale, out _);
            }

            var phase = room.State switch
            {
                RoomState.Lobby => MemberPhase.InLobby,
                RoomState.Preparing => MemberPhase.Loading,
                _ => MemberPhase.Loading
            };

            room.HasHadMembers = true;
            room.Members[connectionId] = new RoomMember
            {
                ConnectionId = connectionId,
                UserId = userId,
                Username = username,
                DeviceId = deviceId,
                IsHost = isHost,
                Phase = phase,
                LastSeenAtMs = _clock.UtcNowMs
            };

            room.LastActivityAtMs = _clock.UtcNowMs;
            _roomByConnection[connectionId] = room.JoinCode;
            snap = ToSnapshot(room);
        }
        finally
        {
            room.Gate.Release();
        }

        await BroadcastSnapshotAsync(room, snap, ct).ConfigureAwait(false);
        return snap;
    }

    public async Task<RoomSnapshot> SetItemAsync(string joinCode, Guid callerUserId, Guid itemId, double startPositionMs = 0, CancellationToken ct = default)
    {
        var room = RequireRoom(joinCode);
        if (!_catalog.CanUserAccessItem(callerUserId, itemId))
        {
            throw new UnauthorizedAccessException("You do not have access to this media item.");
        }

        var item = _catalog.GetQueueItem(itemId) ?? throw new KeyNotFoundException("Media item not found.");
        var upcoming = _catalog.GetSubsequentEpisodes(callerUserId, itemId);
        var segs = await _segments.GetSegmentsAsync(itemId, ct).ConfigureAwait(false);

        RoomSnapshot snap;
        await room.Gate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            EnsureHost(room, callerUserId);
            room.Queue.Clear();
            room.Queue.Add(item);
            room.Queue.AddRange(upcoming);
            room.QueueIndex = 0;
            EnterPreparingLocked(room, item, segs, Math.Max(0, startPositionMs));
            snap = ToSnapshot(room);
        }
        finally
        {
            room.Gate.Release();
        }

        await BroadcastAndBridgeAsync(room, snap, startItem: true, ct).ConfigureAwait(false);
        return snap;
    }

    public async Task<RoomSnapshot> StartAsync(string joinCode, Guid callerUserId, double startPositionMs = 0, CancellationToken ct = default)
    {
        var room = RequireRoom(joinCode);
        RoomSnapshot snap;
        await room.Gate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            EnsureHost(room, callerUserId);
            if (room.CurrentItem is null)
            {
                throw new InvalidOperationException("Select a movie or episode before starting playback.");
            }

            EnterPreparingLocked(room, room.CurrentItem, room.Segments, Math.Max(0, startPositionMs));
            snap = ToSnapshot(room);
        }
        finally
        {
            room.Gate.Release();
        }

        await BroadcastAndBridgeAsync(room, snap, startItem: true, ct).ConfigureAwait(false);
        return snap;
    }

    public async Task<RoomSnapshot> PlayAsync(string joinCode, Guid callerUserId, double? positionMs = null, CancellationToken ct = default)
    {
        var room = RequireRoom(joinCode);
        RoomSnapshot snap;
        await room.Gate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            EnsureHost(room, callerUserId);
            if (room.CurrentItem is null)
            {
                throw new InvalidOperationException("Select a movie or episode before starting playback.");
            }

            var now = _clock.UtcNowMs;
            var pos = positionMs ?? CurrentTargetPositionLocked(room, now);
            room.Epoch++;
            room.State = RoomState.Playing;
            room.AnchorPositionMs = Math.Max(0, pos);
            room.AnchorServerTimeMs = now + 200;
            room.BarrierDeadlineMs = null;
            room.PauseReason = null;
            room.LastActivityAtMs = now;
            foreach (var m in room.Members.Values.Where(m => m.Phase != MemberPhase.DetachedLocal))
            {
                m.Phase = MemberPhase.Playing;
            }

            snap = ToSnapshot(room);
        }
        finally
        {
            room.Gate.Release();
        }

        await BroadcastAndBridgeAsync(room, snap, startItem: false, ct).ConfigureAwait(false);
        return snap;
    }

    public async Task<RoomSnapshot> PauseAsync(string joinCode, Guid callerUserId, double? positionMs = null, CancellationToken ct = default)
    {
        var room = RequireRoom(joinCode);
        RoomSnapshot snap;
        await room.Gate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            EnsureHost(room, callerUserId);
            if (room.CurrentItem is null)
            {
                throw new InvalidOperationException("Select a movie or episode before starting playback.");
            }

            var now = _clock.UtcNowMs;
            var pos = positionMs ?? CurrentTargetPositionLocked(room, now);
            room.Epoch++;
            room.State = RoomState.Paused;
            room.AnchorPositionMs = Math.Max(0, pos);
            room.AnchorServerTimeMs = now;
            room.BarrierDeadlineMs = null;
            room.PauseReason = $"Paused by {room.HostUsername}";
            room.LastActivityAtMs = now;
            snap = ToSnapshot(room);
        }
        finally
        {
            room.Gate.Release();
        }

        await BroadcastAndBridgeAsync(room, snap, startItem: false, ct).ConfigureAwait(false);
        return snap;
    }

    public async Task<RoomSnapshot> SeekAsync(string joinCode, Guid callerUserId, double positionMs, CancellationToken ct = default)
    {
        var room = RequireRoom(joinCode);
        RoomSnapshot snap;
        await room.Gate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            EnsureHost(room, callerUserId);
            if (room.CurrentItem is null)
            {
                throw new InvalidOperationException("Select a movie or episode before starting playback.");
            }

            var now = _clock.UtcNowMs;
            var clamped = Math.Max(0, positionMs);
            if (room.State == RoomState.Paused || room.State == RoomState.Lobby)
            {
                room.Epoch++;
                room.State = room.State == RoomState.Lobby ? RoomState.Paused : room.State;
                room.AnchorPositionMs = clamped;
                room.AnchorServerTimeMs = now;
                room.BarrierDeadlineMs = null;
                room.LastActivityAtMs = now;
            }
            else if (room.CurrentItem is not null)
            {
                EnterPreparingLocked(room, room.CurrentItem, room.Segments, clamped, maxBarrierSecondsOverride: 4);
            }

            snap = ToSnapshot(room);
        }
        finally
        {
            room.Gate.Release();
        }

        await BroadcastAndBridgeAsync(room, snap, startItem: false, ct).ConfigureAwait(false);
        return snap;
    }

    /// <summary>
    /// Smoothly re-anchors the live playing timeline to the Host's calibrated media position
    /// without entering a Preparing barrier (viewers gently slew to match).
    /// </summary>
    public async Task<RoomSnapshot?> SyncHostAnchorAsync(string joinCode, Guid callerUserId, double positionMs, CancellationToken ct = default)
    {
        var room = RequireRoom(joinCode);
        RoomSnapshot? snap = null;
        await room.Gate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            EnsureHost(room, callerUserId);
            if (room.State != RoomState.Playing)
            {
                return null;
            }

            var now = _clock.UtcNowMs;
            room.AnchorPositionMs = Math.Max(0, positionMs);
            room.AnchorServerTimeMs = now;
            room.LastActivityAtMs = now;
            snap = ToSnapshot(room);
        }
        finally
        {
            room.Gate.Release();
        }

        await BroadcastAndBridgeAsync(room, snap, startItem: false, ct).ConfigureAwait(false);
        return snap;
    }

    public Task<RoomSnapshot> SkipSegmentAsync(string joinCode, Guid callerUserId, double endMs, CancellationToken ct = default) =>
        SeekAsync(joinCode, callerUserId, endMs, ct);

    public async Task<RoomSnapshot> SkipEpisodeAsync(string joinCode, Guid callerUserId, int delta, CancellationToken ct = default)
    {
        var room = RequireRoom(joinCode);
        MediaQueueItem target;
        int nextIdx;
        await room.Gate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            EnsureHost(room, callerUserId);
            if (room.Queue.Count == 0)
            {
                throw new InvalidOperationException("The room queue is empty.");
            }

            nextIdx = Math.Clamp(room.QueueIndex + delta, 0, room.Queue.Count - 1);
            if (nextIdx == room.QueueIndex && delta != 0)
            {
                throw new InvalidOperationException(delta > 0 ? "Already at the last item in queue." : "Already at the first item in queue.");
            }

            target = room.Queue[nextIdx];
        }
        finally
        {
            room.Gate.Release();
        }

        var segs = await _segments.GetSegmentsAsync(target.ItemId, ct).ConfigureAwait(false);
        RoomSnapshot snap;
        await room.Gate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            EnsureHost(room, callerUserId);
            room.QueueIndex = Math.Clamp(nextIdx, 0, Math.Max(0, room.Queue.Count - 1));
            EnterPreparingLocked(room, target, segs, 0);
            snap = ToSnapshot(room);
        }
        finally
        {
            room.Gate.Release();
        }

        await BroadcastAndBridgeAsync(room, snap, startItem: true, ct).ConfigureAwait(false);
        return snap;
    }

    public async Task<RoomSnapshot> EnqueueItemAsync(string joinCode, Guid callerUserId, Guid itemId, CancellationToken ct = default)
    {
        var room = RequireRoom(joinCode);
        if (!_catalog.CanUserAccessItem(callerUserId, itemId))
        {
            throw new UnauthorizedAccessException("You do not have access to this media item.");
        }

        var item = _catalog.GetQueueItem(itemId) ?? throw new KeyNotFoundException("Media item not found.");
        RoomSnapshot snap;
        await room.Gate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            EnsureHost(room, callerUserId);
            room.Queue.Add(item);
            if (room.CurrentItem is null)
            {
                room.QueueIndex = 0;
                room.CurrentItem = item;
            }

            room.LastActivityAtMs = _clock.UtcNowMs;
            snap = ToSnapshot(room);
        }
        finally
        {
            room.Gate.Release();
        }

        await BroadcastSnapshotAsync(room, snap, ct).ConfigureAwait(false);
        return snap;
    }

    public async Task<RoomSnapshot> RemoveQueueItemAsync(string joinCode, Guid callerUserId, int index, CancellationToken ct = default)
    {
        var room = RequireRoom(joinCode);
        RoomSnapshot snap;
        await room.Gate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            EnsureHost(room, callerUserId);
            if (index >= 0 && index < room.Queue.Count && index != room.QueueIndex)
            {
                room.Queue.RemoveAt(index);
                if (index < room.QueueIndex)
                {
                    room.QueueIndex--;
                }
            }

            room.LastActivityAtMs = _clock.UtcNowMs;
            snap = ToSnapshot(room);
        }
        finally
        {
            room.Gate.Release();
        }

        await BroadcastSnapshotAsync(room, snap, ct).ConfigureAwait(false);
        return snap;
    }

    public async Task<RoomSnapshot> ReportMemberReadyAsync(
        string joinCode,
        string connectionId,
        long epoch,
        double positionMs,
        CancellationToken ct = default)
    {
        var room = RequireRoom(joinCode);
        RoomSnapshot snap;
        var transitioned = false;
        await room.Gate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            if (!room.Members.TryGetValue(connectionId, out var member))
            {
                return ToSnapshot(room);
            }

            var now = _clock.UtcNowMs;
            member.LastSeenAtMs = now;
            member.LastPositionMs = positionMs;
            if (member.Phase != MemberPhase.DetachedLocal)
            {
                member.Phase = MemberPhase.Ready;
                member.ReadyEpoch = epoch;
            }

            if (room.State == RoomState.Preparing && epoch == room.Epoch && AllActiveMembersReadyLocked(room))
            {
                CompletePreparingLocked(room, now);
                transitioned = true;
            }
            else if (room.State == RoomState.Buffering && (member.IsHost || AllActiveMembersReadyLocked(room)))
            {
                ResumeFromBufferingLocked(room, now);
                transitioned = true;
            }

            room.LastActivityAtMs = now;
            snap = ToSnapshot(room);
        }
        finally
        {
            room.Gate.Release();
        }

        if (transitioned)
        {
            await BroadcastAndBridgeAsync(room, snap, startItem: false, ct).ConfigureAwait(false);
        }
        else
        {
            await BroadcastSnapshotAsync(room, snap, ct).ConfigureAwait(false);
        }

        return snap;
    }

    public async Task<RoomSnapshot?> ReportTelemetryAsync(
        string joinCode,
        string connectionId,
        double positionMs,
        double driftMs,
        int rttMs,
        string playMethod,
        bool isBuffering,
        CancellationToken ct = default)
    {
        if (!_roomsByCode.TryGetValue(NormalizeCode(joinCode), out var room))
        {
            return null;
        }

        RoomSnapshot? broadcastSnap = null;
        var stateChanged = false;
        await room.Gate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            if (!room.Members.TryGetValue(connectionId, out var member))
            {
                return null;
            }

            var now = _clock.UtcNowMs;
            member.LastSeenAtMs = now;
            member.LastPositionMs = positionMs;
            member.DriftMs = driftMs;
            member.RttMs = Math.Max(0, rttMs);
            if (!string.IsNullOrWhiteSpace(playMethod))
            {
                member.PlayMethod = playMethod;
            }

            if (member.Phase != MemberPhase.DetachedLocal)
            {
                if (isBuffering)
                {
                    member.Phase = MemberPhase.Buffering;
                    if (room.State == RoomState.Playing)
                    {
                        var graceMs = Config.ViewerStallGraceSeconds * 1000L;
                        var cooldownMs = Config.ViewerStallCooldownSeconds * 1000L;
                        if (member.IsHost)
                        {
                            room.Epoch++;
                            room.ResumeStateAfterBuffer = RoomState.Playing;
                            room.AnchorPositionMs = CurrentTargetPositionLocked(room, now);
                            room.AnchorServerTimeMs = now;
                            room.State = RoomState.Buffering;
                            room.BarrierDeadlineMs = null;
                            room.PauseReason = $"Buffering ({member.Username})";
                            stateChanged = true;
                        }
                        else if (graceMs > 0 && now - member.LastStallPausedAtMs >= cooldownMs)
                        {
                            member.LastStallPausedAtMs = now;
                            room.Epoch++;
                            room.ResumeStateAfterBuffer = RoomState.Playing;
                            room.AnchorPositionMs = CurrentTargetPositionLocked(room, now);
                            room.AnchorServerTimeMs = now;
                            room.State = RoomState.Buffering;
                            room.BarrierDeadlineMs = now + graceMs;
                            room.PauseReason = $"Buffering ({member.Username})";
                            stateChanged = true;
                        }
                    }
                }
                else if (member.Phase == MemberPhase.Buffering)
                {
                    member.Phase = room.State == RoomState.Playing ? MemberPhase.Playing : MemberPhase.Ready;
                    if (room.State == RoomState.Buffering && (member.IsHost || AllActiveMembersRecoveredLocked(room)))
                    {
                        ResumeFromBufferingLocked(room, now);
                        stateChanged = true;
                    }
                }
            }

            if (stateChanged)
            {
                broadcastSnap = ToSnapshot(room);
            }
        }
        finally
        {
            room.Gate.Release();
        }

        if (broadcastSnap is not null)
        {
            await BroadcastAndBridgeAsync(room, broadcastSnap, startItem: false, ct).ConfigureAwait(false);
        }

        return broadcastSnap;
    }

    public async Task<RoomSnapshot?> SetMemberDetachedAsync(
        string joinCode,
        string connectionId,
        bool detached,
        CancellationToken ct = default)
    {
        if (!_roomsByCode.TryGetValue(NormalizeCode(joinCode), out var room))
        {
            return null;
        }

        RoomSnapshot snap;
        var barrierCompleted = false;
        await room.Gate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            if (!room.Members.TryGetValue(connectionId, out var member))
            {
                return null;
            }

            // Host cannot enter viewer DetachedLocal mode.
            if (member.IsHost)
            {
                return ToSnapshot(room);
            }

            var now = _clock.UtcNowMs;
            member.LastSeenAtMs = now;
            member.Phase = detached ? MemberPhase.DetachedLocal : (room.State == RoomState.Playing ? MemberPhase.Playing : MemberPhase.Ready);

            // If a viewer detaches while the room is waiting on Preparing, unblock remaining active members.
            if (detached && room.State == RoomState.Preparing && AllActiveMembersReadyLocked(room))
            {
                CompletePreparingLocked(room, now);
                barrierCompleted = true;
            }

            snap = ToSnapshot(room);
        }
        finally
        {
            room.Gate.Release();
        }

        if (barrierCompleted)
        {
            await BroadcastAndBridgeAsync(room, snap, startItem: false, ct).ConfigureAwait(false);
        }
        else
        {
            await BroadcastSnapshotAsync(room, snap, ct).ConfigureAwait(false);
        }

        return snap;
    }

    public async Task<RoomSnapshot?> SetBridgedSessionAsync(
        string joinCode,
        string connectionId,
        Guid userId,
        string? sessionId,
        CancellationToken ct = default)
    {
        if (!_roomsByCode.TryGetValue(NormalizeCode(joinCode), out var room))
        {
            return null;
        }

        var devices = _sessionBridge.GetControllableDevices(userId, null);
        var match = string.IsNullOrWhiteSpace(sessionId)
            ? null
            : devices.FirstOrDefault(d => string.Equals(d.SessionId, sessionId, StringComparison.Ordinal));

        RoomSnapshot snap;
        MediaQueueItem? itemToLaunch = null;
        double startPos = 0;
        RoomState roomState;
        await room.Gate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            if (!room.Members.TryGetValue(connectionId, out var member))
            {
                return null;
            }

            member.BridgedSessionId = match?.SessionId;
            member.BridgedDeviceName = match?.DeviceName;
            itemToLaunch = room.CurrentItem;
            roomState = room.State;
            startPos = CurrentTargetPositionLocked(room, _clock.UtcNowMs);
            snap = ToSnapshot(room);
        }
        finally
        {
            room.Gate.Release();
        }

        if (match is not null && itemToLaunch is not null && roomState != RoomState.Lobby)
        {
            await _sessionBridge.StartPlaybackAsync(match.SessionId, itemToLaunch.ItemId, startPos, ct).ConfigureAwait(false);
            if (roomState != RoomState.Playing)
            {
                await _sessionBridge.SyncPlaystateAsync(match.SessionId, roomState, startPos, ct).ConfigureAwait(false);
            }
        }

        await BroadcastSnapshotAsync(room, snap, ct).ConfigureAwait(false);
        return snap;
    }

    /// <summary>
    /// Validates whether a user is allowed to launch local playback via /BetterGroup/LaunchLocal.
    /// Blocks launching while a room is still in Lobby (host has not started playback yet),
    /// and prevents non-host viewers from launching an item other than the room's current item.
    /// </summary>
    public async Task<(bool Allowed, string? Reason)> ValidateLaunchPlaybackAsync(
        Guid userId,
        Guid itemId,
        string? joinCode = null,
        CancellationToken ct = default)
    {
        GroupRoom? room = null;
        if (!string.IsNullOrWhiteSpace(joinCode))
        {
            _roomsByCode.TryGetValue(NormalizeCode(joinCode), out room);
        }

        if (room is null)
        {
            foreach (var candidate in _roomsByCode.Values)
            {
                await candidate.Gate.WaitAsync(ct).ConfigureAwait(false);
                try
                {
                    if (candidate.Members.Values.Any(m => m.UserId == userId))
                    {
                        room = candidate;
                        break;
                    }
                }
                finally
                {
                    candidate.Gate.Release();
                }
            }
        }

        if (room is null)
        {
            return (true, null);
        }

        await room.Gate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            if (room.State == RoomState.Lobby)
            {
                return (false, "Playback has not been started by the group host yet.");
            }

            if (room.HostUserId != userId && (room.CurrentItem is null || room.CurrentItem.ItemId != itemId))
            {
                return (false, "Only the group host can choose what to play.");
            }

            return (true, null);
        }
        finally
        {
            room.Gate.Release();
        }
    }

    public async Task<RoomSnapshot> TransferHostAsync(string joinCode, Guid callerUserId, Guid targetUserId, CancellationToken ct = default)
    {
        var room = RequireRoom(joinCode);
        RoomSnapshot snap;
        await room.Gate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            EnsureHost(room, callerUserId);
            var targetMember = room.Members.Values.FirstOrDefault(m => m.UserId == targetUserId)
                ?? throw new KeyNotFoundException("Target participant is not connected.");

            room.HostUserId = targetMember.UserId;
            room.HostUsername = targetMember.Username;
            room.HostDisconnectedAtMs = null;
            foreach (var m in room.Members.Values)
            {
                m.IsHost = m.UserId == room.HostUserId;
                if (m.IsHost && m.Phase == MemberPhase.DetachedLocal)
                {
                    m.Phase = room.State == RoomState.Playing ? MemberPhase.Playing : MemberPhase.Ready;
                }
            }

            snap = ToSnapshot(room);
        }
        finally
        {
            room.Gate.Release();
        }

        await BroadcastSnapshotAsync(room, snap, ct).ConfigureAwait(false);
        return snap;
    }

    public async Task KickMemberAsync(string joinCode, Guid callerUserId, string targetConnectionId, CancellationToken ct = default)
    {
        var room = RequireRoom(joinCode);
        RoomSnapshot snap;
        await room.Gate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            EnsureHost(room, callerUserId);
            if (room.Members.TryGetValue(targetConnectionId, out var target) && target.UserId == room.HostUserId)
            {
                throw new InvalidOperationException("Host cannot kick themselves.");
            }

            room.Members.Remove(targetConnectionId);
            _roomByConnection.TryRemove(targetConnectionId, out _);
            snap = ToSnapshot(room);
        }
        finally
        {
            room.Gate.Release();
        }

        if (_subscribers.TryGetValue(targetConnectionId, out var sub))
        {
            await sub.SendKickedAsync("Removed by the host.", ct).ConfigureAwait(false);
        }

        await BroadcastSnapshotAsync(room, snap, ct).ConfigureAwait(false);
    }

    public async Task<bool> CloseRoomAsync(string joinCode, Guid callerUserId, bool isAdmin, CancellationToken ct = default)
    {
        var code = NormalizeCode(joinCode);
        if (!_roomsByCode.TryGetValue(code, out var room))
        {
            return false;
        }

        List<string> conns;
        await room.Gate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            if (!isAdmin && room.HostUserId != callerUserId)
            {
                throw new UnauthorizedAccessException("Only the host or an administrator can close this room.");
            }

            conns = room.Members.Keys.ToList();
            room.Members.Clear();
            _roomsByCode.TryRemove(code, out _);
        }
        finally
        {
            room.Gate.Release();
        }

        foreach (var c in conns)
        {
            _roomByConnection.TryRemove(c, out _);
            if (_subscribers.TryGetValue(c, out var sub))
            {
                await sub.SendKickedAsync("Watch party ended.", ct).ConfigureAwait(false);
            }
        }

        return true;
    }

    /// <summary>
    /// Periodic 250ms engine tick: resolves expired Preparing barriers, viewer stall timeouts,
    /// host disconnect grace promotions, and empty room cleanup.
    /// </summary>
    public async Task TickAsync(CancellationToken ct = default)
    {
        var now = _clock.UtcNowMs;
        foreach (var room in _roomsByCode.Values.ToList())
        {
            RoomSnapshot? broadcast = null;
            var remove = false;
            var syncBridges = false;

            await room.Gate.WaitAsync(ct).ConfigureAwait(false);
            try
            {
                if (room.State == RoomState.Preparing && room.BarrierDeadlineMs.HasValue && now >= room.BarrierDeadlineMs.Value)
                {
                    CompletePreparingLocked(room, now);
                    broadcast = ToSnapshot(room);
                    syncBridges = true;
                }
                else if (room.State == RoomState.Buffering && room.BarrierDeadlineMs.HasValue && now >= room.BarrierDeadlineMs.Value)
                {
                    ResumeFromBufferingLocked(room, now);
                    broadcast = ToSnapshot(room);
                    syncBridges = true;
                }

                if (room.Members.Count == 0 && (room.HasHadMembers || now - room.LastActivityAtMs >= UnjoinedRoomExpiryMs))
                {
                    remove = true;
                }
                else if (room.HostDisconnectedAtMs.HasValue
                         && Config.AutoPromoteHostOnTimeout
                         && now - room.HostDisconnectedAtMs.Value >= Config.HostDisconnectGraceSeconds * 1000L
                         && room.Members.Count > 0)
                {
                    PromoteNextHostLocked(room);
                    broadcast = ToSnapshot(room);
                }
            }
            finally
            {
                room.Gate.Release();
            }

            if (remove)
            {
                _roomsByCode.TryRemove(room.JoinCode, out _);
                continue;
            }

            if (broadcast is not null)
            {
                if (syncBridges)
                {
                    await BroadcastAndBridgeAsync(room, broadcast, startItem: false, ct).ConfigureAwait(false);
                }
                else
                {
                    await BroadcastSnapshotAsync(room, broadcast, ct).ConfigureAwait(false);
                }
            }
        }
    }

    private async Task RemoveUserFromAllOtherRoomsAsync(
        Guid userId,
        string? excludeCode,
        string? keepConnectionId,
        CancellationToken ct)
    {
        foreach (var other in _roomsByCode.Values.ToList())
        {
            if (excludeCode is not null && string.Equals(other.JoinCode, excludeCode, StringComparison.OrdinalIgnoreCase))
            {
                continue;
            }

            List<string> removedConns = new();
            RoomSnapshot? snap = null;
            var barrierCompleted = false;
            var removedRoom = false;

            await other.Gate.WaitAsync(ct).ConfigureAwait(false);
            try
            {
                var matching = other.Members.Values
                    .Where(m => m.UserId == userId)
                    .Select(m => m.ConnectionId)
                    .ToList();

                if (matching.Count == 0)
                {
                    // Also remove any unjoined empty room created earlier by this same host.
                    if (other.Members.Count == 0 && other.HostUserId == userId)
                    {
                        _roomsByCode.TryRemove(other.JoinCode, out _);
                    }

                    continue;
                }

                var wasHost = false;
                foreach (var cid in matching)
                {
                    if (other.Members.Remove(cid, out var m))
                    {
                        wasHost |= m.IsHost;
                        _roomByConnection.TryRemove(cid, out _);
                        removedConns.Add(cid);
                    }
                }

                other.LastActivityAtMs = _clock.UtcNowMs;

                if (other.Members.Count == 0)
                {
                    _roomsByCode.TryRemove(other.JoinCode, out _);
                    removedRoom = true;
                }
                else
                {
                    if (wasHost && !other.Members.Values.Any(m => m.UserId == other.HostUserId))
                    {
                        PromoteNextHostLocked(other);
                    }

                    if (other.State == RoomState.Preparing && AllActiveMembersReadyLocked(other))
                    {
                        CompletePreparingLocked(other, _clock.UtcNowMs);
                        barrierCompleted = true;
                    }

                    snap = ToSnapshot(other);
                }
            }
            finally
            {
                other.Gate.Release();
            }

            foreach (var cid in removedConns)
            {
                if (!string.Equals(cid, keepConnectionId, StringComparison.Ordinal)
                    && _subscribers.TryGetValue(cid, out var sub))
                {
                    try
                    {
                        await sub.SendKickedAsync("Switched to another watch party.", ct).ConfigureAwait(false);
                    }
                    catch
                    {
                        // ignore closed subscriber
                    }
                }
            }

            if (!removedRoom && snap is not null)
            {
                if (barrierCompleted)
                {
                    await BroadcastAndBridgeAsync(other, snap, startItem: false, ct).ConfigureAwait(false);
                }
                else
                {
                    await BroadcastSnapshotAsync(other, snap, ct).ConfigureAwait(false);
                }
            }
        }
    }

    private async Task LeaveRoomInternalAsync(GroupRoom room, string connectionId, bool explicitLeave)
    {
        RoomSnapshot? snap = null;
        var barrierCompleted = false;
        var removedRoom = false;
        await room.Gate.WaitAsync().ConfigureAwait(false);
        try
        {
            if (room.Members.Remove(connectionId, out var removed))
            {
                room.LastActivityAtMs = _clock.UtcNowMs;

                if (room.Members.Count == 0)
                {
                    _roomsByCode.TryRemove(room.JoinCode, out _);
                    removedRoom = true;
                    _logger.LogInformation("Better Group: removed empty room {Code}", room.JoinCode);
                }
                else
                {
                    if (removed.IsHost && !room.Members.Values.Any(m => m.UserId == room.HostUserId))
                    {
                        if (explicitLeave)
                        {
                            PromoteNextHostLocked(room);
                        }
                        else
                        {
                            room.HostDisconnectedAtMs = _clock.UtcNowMs;
                        }
                    }

                    if (room.State == RoomState.Preparing && AllActiveMembersReadyLocked(room))
                    {
                        CompletePreparingLocked(room, _clock.UtcNowMs);
                        barrierCompleted = true;
                    }

                    snap = ToSnapshot(room);
                }
            }
        }
        finally
        {
            room.Gate.Release();
        }

        if (!removedRoom && snap is not null)
        {
            if (barrierCompleted)
            {
                await BroadcastAndBridgeAsync(room, snap, startItem: false, CancellationToken.None).ConfigureAwait(false);
            }
            else
            {
                await BroadcastSnapshotAsync(room, snap, CancellationToken.None).ConfigureAwait(false);
            }
        }
    }

    private static void PromoteNextHostLocked(GroupRoom room)
    {
        if (room.Members.Count == 0)
        {
            return;
        }

        var nextHost = room.Members.Values.OrderBy(m => m.LastSeenAtMs).First();
        room.HostUserId = nextHost.UserId;
        room.HostUsername = nextHost.Username;
        room.HostDisconnectedAtMs = null;
        foreach (var m in room.Members.Values)
        {
            m.IsHost = m.UserId == nextHost.UserId;
            if (m.IsHost && m.Phase == MemberPhase.DetachedLocal)
            {
                m.Phase = room.State == RoomState.Playing ? MemberPhase.Playing : MemberPhase.Ready;
            }
        }
    }

    private void EnterPreparingLocked(
        GroupRoom room,
        MediaQueueItem item,
        IReadOnlyList<MediaSegmentDto> segs,
        double positionMs,
        int? maxBarrierSecondsOverride = null)
    {
        var now = _clock.UtcNowMs;
        room.Epoch++;
        room.CurrentItem = item;
        room.Segments = segs.ToList();
        room.AnchorPositionMs = positionMs;
        room.AnchorServerTimeMs = now;
        room.LastActivityAtMs = now;

        var activeMembers = room.Members.Values.Where(m => m.Phase != MemberPhase.DetachedLocal).ToList();
        if (activeMembers.Count <= 1)
        {
            // Solo host (or no active viewers): never force an artificial Preparing pause.
            room.State = RoomState.Playing;
            room.BarrierDeadlineMs = null;
            room.PauseReason = null;
            foreach (var m in activeMembers)
            {
                m.Phase = MemberPhase.Playing;
            }

            return;
        }

        var waitSec = Math.Max(2, maxBarrierSecondsOverride.HasValue
            ? Math.Min(maxBarrierSecondsOverride.Value, Config.MaxBarrierWaitSeconds)
            : Config.MaxBarrierWaitSeconds);
        room.State = RoomState.Preparing;
        room.BarrierDeadlineMs = now + (waitSec * 1000L);
        room.PauseReason = "Waiting for peers to buffer";

        foreach (var m in activeMembers)
        {
            m.Phase = MemberPhase.Loading;
        }
    }

    private static void CompletePreparingLocked(GroupRoom room, long now)
    {
        room.Epoch++;
        room.State = RoomState.Playing;
        room.AnchorServerTimeMs = now + CoordinatedStartLeadMs;
        room.BarrierDeadlineMs = null;
        room.PauseReason = null;
        room.LastActivityAtMs = now;

        foreach (var m in room.Members.Values)
        {
            if (m.Phase != MemberPhase.DetachedLocal)
            {
                m.Phase = MemberPhase.Playing;
            }
        }
    }

    private static void ResumeFromBufferingLocked(GroupRoom room, long now)
    {
        room.Epoch++;
        room.State = room.ResumeStateAfterBuffer == RoomState.Paused ? RoomState.Paused : RoomState.Playing;
        room.AnchorServerTimeMs = room.State == RoomState.Playing ? now + StallResumeLeadMs : now;
        room.BarrierDeadlineMs = null;
        room.PauseReason = null;
        room.LastActivityAtMs = now;

        foreach (var m in room.Members.Values)
        {
            if (m.Phase == MemberPhase.Buffering)
            {
                m.Phase = room.State == RoomState.Playing ? MemberPhase.Playing : MemberPhase.Ready;
            }
        }
    }

    private static bool AllActiveMembersReadyLocked(GroupRoom room)
    {
        var active = room.Members.Values.Where(m => m.Phase != MemberPhase.DetachedLocal).ToList();
        return active.Count > 0 && active.All(m => m.Phase == MemberPhase.Ready && m.ReadyEpoch == room.Epoch);
    }

    private static bool AllActiveMembersRecoveredLocked(GroupRoom room) =>
        !room.Members.Values.Any(m => m.Phase == MemberPhase.Buffering);

    private static double CurrentTargetPositionLocked(GroupRoom room, long nowMs)
    {
        if (room.State != RoomState.Playing)
        {
            return room.AnchorPositionMs;
        }

        var elapsed = Math.Max(0, nowMs - room.AnchorServerTimeMs);
        return room.AnchorPositionMs + (elapsed * room.PlaybackSpeed);
    }

    private static void EnsureHost(GroupRoom room, Guid callerUserId)
    {
        if (room.HostUserId != callerUserId)
        {
            throw new UnauthorizedAccessException("Only the group host can control playback.");
        }
    }

    private GroupRoom RequireRoom(string joinCode) =>
        _roomsByCode.TryGetValue(NormalizeCode(joinCode), out var room)
            ? room
            : throw new KeyNotFoundException("Watch party room not found.");

    private static string NormalizeCode(string code) => (code ?? string.Empty).Trim().ToUpperInvariant();

    private string GenerateUniqueCode()
    {
        Span<char> buf = stackalloc char[6];
        for (var attempt = 0; attempt < 16; attempt++)
        {
            for (var i = 0; i < buf.Length; i++)
            {
                buf[i] = JoinAlphabet[RandomNumberGenerator.GetInt32(JoinAlphabet.Length)];
            }

            var candidate = new string(buf);
            if (!_roomsByCode.ContainsKey(candidate))
            {
                return candidate;
            }
        }

        return Guid.NewGuid().ToString("N")[..8].ToUpperInvariant();
    }

    private RoomSnapshot ToSnapshot(GroupRoom room)
    {
        var members = room.Members.Values
            .OrderByDescending(m => m.IsHost)
            .ThenBy(m => m.Username, StringComparer.OrdinalIgnoreCase)
            .Select(m => new MemberSnapshot(
                m.ConnectionId,
                m.UserId,
                m.Username,
                m.IsHost,
                PhaseString(m.Phase),
                m.ReadyEpoch,
                m.LastPositionMs,
                m.DriftMs,
                m.RttMs,
                m.PlayMethod,
                m.BridgedSessionId,
                m.BridgedDeviceName))
            .ToList();

        return new RoomSnapshot(
            room.RoomId,
            room.JoinCode,
            room.Name,
            room.HostUserId,
            room.HostUsername,
            room.IsPublic,
            room.Epoch,
            StateString(room.State),
            room.CurrentItem,
            room.Queue.ToList(),
            room.QueueIndex,
            room.Segments.ToList(),
            room.AnchorPositionMs,
            room.AnchorServerTimeMs,
            room.PlaybackSpeed,
            room.BarrierDeadlineMs,
            room.PauseReason,
            _clock.UtcNowMs,
            members);
    }

    private async Task BroadcastSnapshotAsync(GroupRoom room, RoomSnapshot snap, CancellationToken ct)
    {
        var ids = snap.Members.Select(m => m.ConnectionId).ToList();
        await Task.WhenAll(ids.Select(async cid =>
        {
            if (_subscribers.TryGetValue(cid, out var sub))
            {
                try
                {
                    await sub.SendSnapshotAsync(snap, ct).ConfigureAwait(false);
                }
                catch (Exception ex)
                {
                    _logger.LogDebug(ex, "Better Group: failed broadcast to {ConnectionId}", cid);
                }
            }
        })).ConfigureAwait(false);
    }

    private async Task BroadcastAndBridgeAsync(GroupRoom room, RoomSnapshot snap, bool startItem, CancellationToken ct)
    {
        await BroadcastSnapshotAsync(room, snap, ct).ConfigureAwait(false);

        if (!Config.EnableNativeSessionBridge || snap.CurrentItem is null)
        {
            return;
        }

        var bridgedSessions = snap.Members
            .Where(m => !string.IsNullOrEmpty(m.BridgedSessionId))
            .Select(m => m.BridgedSessionId!)
            .Distinct(StringComparer.Ordinal)
            .ToList();

        if (bridgedSessions.Count == 0)
        {
            return;
        }

        var targetPos = snap.AnchorPositionMs;
        var parsedState = snap.State switch
        {
            "playing" => RoomState.Playing,
            "paused" => RoomState.Paused,
            "buffering" => RoomState.Buffering,
            "preparing" => RoomState.Preparing,
            _ => RoomState.Lobby
        };

        await Task.WhenAll(bridgedSessions.Select(sid =>
            startItem
                ? _sessionBridge.StartPlaybackAsync(sid, snap.CurrentItem.ItemId, targetPos, ct)
                : _sessionBridge.SyncPlaystateAsync(sid, parsedState, targetPos, ct))).ConfigureAwait(false);
    }

    private static string StateString(RoomState s) => s switch
    {
        RoomState.Lobby => "lobby",
        RoomState.Preparing => "preparing",
        RoomState.Playing => "playing",
        RoomState.Paused => "paused",
        RoomState.Buffering => "buffering",
        _ => "lobby"
    };

    private static string PhaseString(MemberPhase p) => p switch
    {
        MemberPhase.InLobby => "inLobby",
        MemberPhase.Loading => "loading",
        MemberPhase.Ready => "ready",
        MemberPhase.Playing => "playing",
        MemberPhase.Buffering => "buffering",
        MemberPhase.DetachedLocal => "detachedLocal",
        _ => "inLobby"
    };
}
