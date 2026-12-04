using System;
using System.Collections.Concurrent;
using System.Security.Cryptography;

namespace Jellyfin.Plugin.BetterGroup.Services;

public sealed record TicketEntry(
    Guid UserId,
    string Username,
    bool IsAdmin,
    string? DeviceId,
    long ExpiresAtMs);

/// <summary>
/// Issues short-lived single-use 128-bit tickets for WebSocket and SSE authentication
/// so Jellyfin access tokens never appear in query strings or reverse-proxy logs.
/// </summary>
public sealed class TicketStore
{
    private readonly ConcurrentDictionary<string, TicketEntry> _tickets = new(StringComparer.Ordinal);
    private readonly IClock _clock;
    private readonly long _ttlMs;

    public TicketStore(IClock clock, TimeSpan? ttl = null)
    {
        _clock = clock;
        _ttlMs = (long)(ttl ?? TimeSpan.FromSeconds(30)).TotalMilliseconds;
    }

    public string Issue(Guid userId, string username, bool isAdmin, string? deviceId)
    {
        PruneExpired();
        var token = Convert.ToHexString(RandomNumberGenerator.GetBytes(16)).ToLowerInvariant();
        _tickets[token] = new TicketEntry(userId, username, isAdmin, deviceId, _clock.UtcNowMs + _ttlMs);
        return token;
    }

    public bool TryConsume(string? token, out TicketEntry? entry)
    {
        entry = null;
        if (string.IsNullOrWhiteSpace(token))
        {
            return false;
        }

        if (!_tickets.TryRemove(token.Trim(), out var found))
        {
            return false;
        }

        if (found.ExpiresAtMs < _clock.UtcNowMs)
        {
            return false;
        }

        entry = found;
        return true;
    }

    private void PruneExpired()
    {
        var now = _clock.UtcNowMs;
        foreach (var kv in _tickets)
        {
            if (kv.Value.ExpiresAtMs < now)
            {
                _tickets.TryRemove(kv.Key, out _);
            }
        }
    }
}
