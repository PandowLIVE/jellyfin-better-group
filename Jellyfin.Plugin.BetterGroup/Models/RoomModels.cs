using System;
using System.Collections.Generic;
using System.Threading;

namespace Jellyfin.Plugin.BetterGroup.Models;

public enum RoomState
{
    Lobby,
    Preparing,
    Playing,
    Paused,
    Buffering
}

public enum MemberPhase
{
    InLobby,
    Loading,
    Ready,
    Playing,
    Buffering,
    DetachedLocal
}

public sealed record MediaSegmentDto(string Type, double StartMs, double EndMs);

public sealed record MediaQueueItem(
    Guid ItemId,
    string Title,
    string? SeriesName,
    int? SeasonNumber,
    int? EpisodeNumber,
    long RunTimeTicks,
    string? BackdropTag,
    string? PrimaryImageTag);

public sealed record BridgedDeviceDto(
    string SessionId,
    string DeviceName,
    string ClientName,
    string? NowPlayingTitle);

public sealed class RoomMember
{
    public string ConnectionId { get; init; } = string.Empty;
    public Guid UserId { get; init; }
    public string Username { get; init; } = string.Empty;
    public string DeviceId { get; set; } = string.Empty;
    public bool IsHost { get; set; }
    public MemberPhase Phase { get; set; } = MemberPhase.InLobby;
    public long ReadyEpoch { get; set; }
    public double LastPositionMs { get; set; }
    public double DriftMs { get; set; }
    public int RttMs { get; set; }
    public string PlayMethod { get; set; } = "DirectPlay";
    public long LastSeenAtMs { get; set; }
    public long LastStallPausedAtMs { get; set; } = long.MinValue / 2;
    public string? BridgedSessionId { get; set; }
    public string? BridgedDeviceName { get; set; }
}

public sealed class GroupRoom
{
    public SemaphoreSlim Gate { get; } = new(1, 1);
    public string RoomId { get; init; } = string.Empty;
    public string JoinCode { get; init; } = string.Empty;
    public string Name { get; set; } = string.Empty;
    public Guid HostUserId { get; set; }
    public string HostUsername { get; set; } = string.Empty;
    public long? HostDisconnectedAtMs { get; set; }
    public bool IsPublic { get; set; } = true;
    public bool HasHadMembers { get; set; }
    public long CreatedAtMs { get; init; }
    public long LastActivityAtMs { get; set; }

    public long Epoch { get; set; }
    public RoomState State { get; set; } = RoomState.Lobby;
    public MediaQueueItem? CurrentItem { get; set; }
    public List<MediaQueueItem> Queue { get; } = new();
    public int QueueIndex { get; set; } = -1;
    public List<MediaSegmentDto> Segments { get; set; } = new();

    public double AnchorPositionMs { get; set; }
    public long AnchorServerTimeMs { get; set; }
    public double PlaybackSpeed { get; set; } = 1.0;
    public long? BarrierDeadlineMs { get; set; }
    public string? PauseReason { get; set; }
    public RoomState ResumeStateAfterBuffer { get; set; } = RoomState.Playing;

    public Dictionary<string, RoomMember> Members { get; } = new(StringComparer.Ordinal);
}

public sealed record MemberSnapshot(
    string ConnectionId,
    Guid UserId,
    string Username,
    bool IsHost,
    string Phase,
    long ReadyEpoch,
    double LastPositionMs,
    double DriftMs,
    int RttMs,
    string PlayMethod,
    string? BridgedSessionId,
    string? BridgedDeviceName);

public sealed record RoomSummarySnapshot(
    string RoomId,
    string JoinCode,
    string Name,
    Guid HostUserId,
    string HostUsername,
    bool IsPublic,
    string State,
    MediaQueueItem? CurrentItem,
    int MemberCount);

public sealed record RoomSnapshot(
    string RoomId,
    string JoinCode,
    string Name,
    Guid HostUserId,
    string HostUsername,
    bool IsPublic,
    long Epoch,
    string State,
    MediaQueueItem? CurrentItem,
    IReadOnlyList<MediaQueueItem> Queue,
    int QueueIndex,
    IReadOnlyList<MediaSegmentDto> Segments,
    double AnchorPositionMs,
    long AnchorServerTimeMs,
    double PlaybackSpeed,
    long? BarrierDeadlineMs,
    string? PauseReason,
    long ServerNowMs,
    IReadOnlyList<MemberSnapshot> Members);
