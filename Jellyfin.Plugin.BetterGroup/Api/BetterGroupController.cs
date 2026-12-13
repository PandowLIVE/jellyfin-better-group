using System;
using System.Collections.Generic;
using System.IO;
using System.Net;
using System.Net.WebSockets;
using System.Text;
using System.Text.Json;
using System.Threading;
using System.Threading.Channels;
using System.Threading.Tasks;
using Jellyfin.Plugin.BetterGroup.Configuration;
using Jellyfin.Plugin.BetterGroup.Models;
using Jellyfin.Plugin.BetterGroup.Services;
using MediaBrowser.Controller.Library;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.BetterGroup.Api;

[ApiController]
[Route("BetterGroup")]
public sealed class BetterGroupController : ControllerBase
{
    private static readonly JsonSerializerOptions JsonOptions = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        PropertyNameCaseInsensitive = true
    };

    private readonly RoomManager _rooms;
    private readonly TicketStore _tickets;
    private readonly IClock _clock;
    private readonly ISessionBridge _sessionBridge;
    private readonly ILibraryCatalog _catalog;
    private readonly IUserManager _userManager;
    private readonly ILogger<BetterGroupController> _logger;

    public BetterGroupController(
        RoomManager rooms,
        TicketStore tickets,
        IClock clock,
        ISessionBridge sessionBridge,
        ILibraryCatalog catalog,
        IUserManager userManager,
        ILogger<BetterGroupController> logger)
    {
        _rooms = rooms;
        _tickets = tickets;
        _clock = clock;
        _sessionBridge = sessionBridge;
        _catalog = catalog;
        _userManager = userManager;
        _logger = logger;
    }

    private static PluginConfiguration Config => Plugin.Instance?.Configuration ?? new PluginConfiguration();

    [HttpGet("client.js")]
    [AllowAnonymous]
    public IActionResult GetClientScript()
    {
        var stream = typeof(BetterGroupController).Assembly
            .GetManifestResourceStream("Jellyfin.Plugin.BetterGroup.Web.better-group.js");
        if (stream is null)
        {
            return NotFound();
        }

        Response.Headers.CacheControl = "no-cache, no-store, must-revalidate";
        return File(stream, "application/javascript; charset=utf-8");
    }

    /// <summary>
    /// Shareable invite landing page with OpenGraph preview tags.
    /// Stores the room code in sessionStorage so login redirects still return the user to the Lobby.
    /// </summary>
    [HttpGet("Join/{code}")]
    [AllowAnonymous]
    public async Task<IActionResult> JoinLink([FromRoute] string code)
    {
        var normalized = (code ?? string.Empty).Trim().ToUpperInvariant();
        if (string.IsNullOrWhiteSpace(normalized) || normalized.Length > 16)
        {
            return BadRequest();
        }

        var snap = await _rooms.GetSnapshotAsync(normalized).ConfigureAwait(false);
        var baseUrl = string.IsNullOrWhiteSpace(Config.PublicBaseUrl)
            ? $"{Request.Scheme}://{Request.Host}{Request.PathBase}"
            : Config.PublicBaseUrl.TrimEnd('/');

        var title = snap?.CurrentItem is not null
            ? $"Watch Party: {snap.CurrentItem.Title}"
            : $"Jellyfin Watch Party ({normalized})";
        var desc = snap is not null
            ? $"Hosted by {snap.HostUsername} · {snap.Members.Count} watching now on Jellyfin Better Group"
            : "Join synchronized group playback on Jellyfin Better Group";
        var ogImage = snap?.CurrentItem is not null
            ? $"{baseUrl}/Items/{snap.CurrentItem.ItemId}/Images/Primary?maxWidth=600"
            : string.Empty;

        var encodedTitle = WebUtility.HtmlEncode(title);
        var encodedDesc = WebUtility.HtmlEncode(desc);
        var encodedCode = WebUtility.HtmlEncode(normalized);
        var targetHash = "#/bettergroup?join=" + Uri.EscapeDataString(normalized);
        var redirectUrl = "../../web/index.html" + targetHash;
        var imageMeta = string.IsNullOrEmpty(ogImage)
            ? string.Empty
            : $"<meta property=\"og:image\" content=\"{WebUtility.HtmlEncode(ogImage)}\" />";

        var html = $@"<!DOCTYPE html>
<html lang=""en"">
<head>
  <meta charset=""utf-8"" />
  <meta name=""viewport"" content=""width=device-width,initial-scale=1"" />
  <title>{encodedTitle}</title>
  <meta property=""og:type"" content=""website"" />
  <meta property=""og:title"" content=""{encodedTitle}"" />
  <meta property=""og:description"" content=""{encodedDesc}"" />
  {imageMeta}
  <meta http-equiv=""refresh"" content=""0;url={WebUtility.HtmlEncode(redirectUrl)}"" />
</head>
<body style=""background:#101010;color:#fff;font-family:sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;"">
  <p>Joining Watch Party <strong>{encodedCode}</strong>…</p>
  <script>
    try {{ sessionStorage.setItem('bg_join', {JsonSerializer.Serialize(normalized)}); }} catch (e) {{}}
    location.replace({JsonSerializer.Serialize(redirectUrl)});
  </script>
</body>
</html>";

        Response.Headers.CacheControl = "no-store";
        return Content(html, "text/html; charset=utf-8");
    }

    [HttpGet("Config")]
    [Authorize]
    public IActionResult GetClientConfig()
    {
        var (userId, username, isAdmin) = CurrentUser();
        if (userId is null)
        {
            return Unauthorized();
        }

        var c = Config;
        return OkJson(new
        {
            userId,
            username,
            isAdmin,
            replaceSyncPlay = c.ReplaceDefaultSyncPlay,
            nav = c.EnableNavigationEntry,
            nativeBridge = c.EnableNativeSessionBridge,
            maxDriftDirectMs = c.MaxDriftDirectPlayMs,
            maxDriftTranscodeMs = c.MaxDriftTranscodeMs,
            syncSettleDelayMs = c.SyncSettleDelayMs,
            softSyncCeilingMs = c.SoftSyncCeilingMs,
            publicBaseUrl = string.IsNullOrWhiteSpace(c.PublicBaseUrl) ? null : c.PublicBaseUrl.TrimEnd('/'),
            serverNowMs = _clock.UtcNowMs
        });
    }

    [HttpPost("Ticket")]
    [Authorize]
    public IActionResult CreateTicket([FromQuery] string? deviceId = null)
    {
        var (userId, username, isAdmin) = CurrentUser();
        if (userId is null || string.IsNullOrWhiteSpace(username))
        {
            return Unauthorized();
        }

        var ticket = _tickets.Issue(userId.Value, username, isAdmin, deviceId);
        return OkJson(new { ticket, expiresInMs = 30_000 });
    }

    [HttpGet("Rooms")]
    [Authorize]
    public IActionResult ListRooms([FromQuery] bool all = false)
    {
        var (userId, _, isAdmin) = CurrentUser();
        if (userId is null)
        {
            return Unauthorized();
        }

        var rooms = _rooms.ListRooms(includePrivate: all && isAdmin);
        return OkJson(new { rooms });
    }

    public sealed record CreateRoomRequest(Guid? ItemId, string? Name, bool IsPublic = true);

    [HttpPost("Rooms")]
    [Authorize]
    public async Task<IActionResult> CreateRoom([FromBody] CreateRoomRequest? body, CancellationToken ct)
    {
        var (userId, username, _) = CurrentUser();
        if (userId is null || string.IsNullOrWhiteSpace(username))
        {
            return Unauthorized();
        }

        try
        {
            var snap = await _rooms.CreateRoomAsync(
                userId.Value,
                username,
                body?.ItemId,
                body?.Name,
                body?.IsPublic ?? true,
                ct).ConfigureAwait(false);
            return OkJson(snap);
        }
        catch (UnauthorizedAccessException ex)
        {
            return StatusCode(StatusCodes.Status403Forbidden, new { message = ex.Message });
        }
        catch (KeyNotFoundException ex)
        {
            return NotFound(new { message = ex.Message });
        }
    }

    [HttpGet("Rooms/{code}")]
    [Authorize]
    public async Task<IActionResult> GetRoom([FromRoute] string code)
    {
        var (userId, _, _) = CurrentUser();
        if (userId is null)
        {
            return Unauthorized();
        }

        var snap = await _rooms.GetSnapshotAsync(code).ConfigureAwait(false);
        if (snap is null)
        {
            return NotFound(new { message = "Watch party room not found." });
        }

        if (snap.CurrentItem is not null && !_catalog.CanUserAccessItem(userId.Value, snap.CurrentItem.ItemId))
        {
            return StatusCode(StatusCodes.Status403Forbidden, new { message = "You do not have permission to view this library item." });
        }

        return OkJson(snap);
    }

    [HttpDelete("Rooms/{code}")]
    [Authorize]
    public async Task<IActionResult> CloseRoom([FromRoute] string code, CancellationToken ct)
    {
        var (userId, _, isAdmin) = CurrentUser();
        if (userId is null)
        {
            return Unauthorized();
        }

        try
        {
            var closed = await _rooms.CloseRoomAsync(code, userId.Value, isAdmin, ct).ConfigureAwait(false);
            return closed ? OkJson(new { closed = true }) : NotFound();
        }
        catch (UnauthorizedAccessException ex)
        {
            return StatusCode(StatusCodes.Status403Forbidden, new { message = ex.Message });
        }
    }

    [HttpGet("Devices")]
    [Authorize]
    public IActionResult GetDevices([FromQuery] string? excludeDeviceId = null)
    {
        var (userId, _, _) = CurrentUser();
        if (userId is null)
        {
            return Unauthorized();
        }

        if (!Config.EnableNativeSessionBridge)
        {
            return OkJson(new { devices = Array.Empty<BridgedDeviceDto>() });
        }

        var devices = _sessionBridge.GetControllableDevices(userId.Value, excludeDeviceId);
        return OkJson(new { devices });
    }

    public sealed record LaunchLocalRequest(string DeviceId, Guid ItemId, double PositionMs, string? JoinCode = null);

    [HttpPost("LaunchLocal")]
    [Authorize]
    public async Task<IActionResult> LaunchLocal([FromBody] LaunchLocalRequest req, CancellationToken ct)
    {
        var (userId, _, _) = CurrentUser();
        if (userId is null)
        {
            return Unauthorized();
        }

        if (string.IsNullOrWhiteSpace(req.DeviceId) || req.ItemId == Guid.Empty)
        {
            return BadRequest();
        }

        if (!_catalog.CanUserAccessItem(userId.Value, req.ItemId))
        {
            return StatusCode(StatusCodes.Status403Forbidden, new { message = "Access denied." });
        }

        var (allowed, reason) = await _rooms.ValidateLaunchPlaybackAsync(userId.Value, req.ItemId, req.JoinCode, ct).ConfigureAwait(false);
        if (!allowed)
        {
            return StatusCode(StatusCodes.Status403Forbidden, new { message = reason ?? "Only the group host can start playback." });
        }

        await _sessionBridge.LaunchOnWebSessionAsync(userId.Value, req.DeviceId, req.ItemId, req.PositionMs, ct).ConfigureAwait(false);
        return OkJson(new { ok = true });
    }

    /// <summary>Primary bidirectional WebSocket transport authenticated via one-time 30s ticket.</summary>
    [HttpGet("ws")]
    [AllowAnonymous]
    public async Task WebSocketEndpoint([FromQuery] string ticket, CancellationToken ct)
    {
        if (!HttpContext.WebSockets.IsWebSocketRequest)
        {
            HttpContext.Response.StatusCode = StatusCodes.Status400BadRequest;
            return;
        }

        if (!_tickets.TryConsume(ticket, out var entry) || entry is null)
        {
            HttpContext.Response.StatusCode = StatusCodes.Status401Unauthorized;
            return;
        }

        using var ws = await HttpContext.WebSockets.AcceptWebSocketAsync().ConfigureAwait(false);
        var connId = Guid.NewGuid().ToString("N");
        var subscriber = new WebSocketSubscriber(ws, JsonOptions);
        _rooms.RegisterSubscriber(connId, subscriber);

        try
        {
            await subscriber.SendRawAsync(new { type = "hello", connectionId = connId, serverNowMs = _clock.UtcNowMs }, ct).ConfigureAwait(false);

            var buffer = new byte[16 * 1024];
            while (ws.State == WebSocketState.Open && !ct.IsCancellationRequested)
            {
                using var ms = new MemoryStream();
                WebSocketReceiveResult result;
                do
                {
                    result = await ws.ReceiveAsync(buffer, ct).ConfigureAwait(false);
                    if (result.MessageType == WebSocketMessageType.Close)
                    {
                        await ws.CloseOutputAsync(WebSocketCloseStatus.NormalClosure, "bye", CancellationToken.None).ConfigureAwait(false);
                        return;
                    }

                    ms.Write(buffer, 0, result.Count);
                } while (!result.EndOfMessage);

                if (result.MessageType != WebSocketMessageType.Text)
                {
                    continue;
                }

                var raw = Encoding.UTF8.GetString(ms.ToArray());
                await HandleClientEnvelopeAsync(raw, connId, entry, subscriber, ct).ConfigureAwait(false);
            }
        }
        catch (OperationCanceledException)
        {
            // client closed
        }
        catch (WebSocketException)
        {
            // socket dropped
        }
        finally
        {
            await _rooms.UnregisterConnectionAsync(connId).ConfigureAwait(false);
        }
    }

    /// <summary>Server-Sent Events fallback stream when reverse proxies block WebSockets.</summary>
    [HttpGet("Events")]
    [AllowAnonymous]
    public async Task EventsEndpoint([FromQuery] string ticket, CancellationToken ct)
    {
        if (!_tickets.TryConsume(ticket, out var entry) || entry is null)
        {
            Response.StatusCode = StatusCodes.Status401Unauthorized;
            return;
        }

        Response.Headers.ContentType = "text/event-stream; charset=utf-8";
        Response.Headers.CacheControl = "no-cache";
        Response.Headers["X-Accel-Buffering"] = "no";

        var connId = Guid.NewGuid().ToString("N");
        var subscriber = new SseSubscriber(JsonOptions);
        _rooms.RegisterSubscriber(connId, subscriber);

        try
        {
            await WriteSseEventAsync("hello", JsonSerializer.Serialize(new { type = "hello", connectionId = connId, serverNowMs = _clock.UtcNowMs }, JsonOptions), ct).ConfigureAwait(false);

            while (!ct.IsCancellationRequested)
            {
                using var heartbeatCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
                heartbeatCts.CancelAfter(TimeSpan.FromSeconds(15));
                try
                {
                    var payload = await subscriber.Channel.Reader.ReadAsync(heartbeatCts.Token).ConfigureAwait(false);
                    await WriteSseEventAsync("message", payload, ct).ConfigureAwait(false);
                }
                catch (OperationCanceledException) when (!ct.IsCancellationRequested)
                {
                    await Response.WriteAsync(": ping\n\n", ct).ConfigureAwait(false);
                    await Response.Body.FlushAsync(ct).ConfigureAwait(false);
                }
            }
        }
        catch (OperationCanceledException)
        {
            // disconnected
        }
        finally
        {
            await _rooms.UnregisterConnectionAsync(connId).ConfigureAwait(false);
        }
    }

    /// <summary>HTTP command channel paired with /BetterGroup/Events for SSE fallback mode.</summary>
    [HttpPost("Command")]
    [Authorize]
    public async Task<IActionResult> PostCommand([FromQuery] string connectionId, CancellationToken ct)
    {
        var (userId, username, isAdmin) = CurrentUser();
        if (userId is null || string.IsNullOrWhiteSpace(username))
        {
            return Unauthorized();
        }

        using var reader = new StreamReader(Request.Body, Encoding.UTF8);
        var raw = await reader.ReadToEndAsync(ct).ConfigureAwait(false);
        var entry = new TicketEntry(userId.Value, username, isAdmin, null, long.MaxValue);

        try
        {
            var result = await DispatchCommandAsync(raw, connectionId, entry, ct).ConfigureAwait(false);
            return OkJson(result ?? new { ok = true });
        }
        catch (UnauthorizedAccessException ex)
        {
            return StatusCode(StatusCodes.Status403Forbidden, new { message = ex.Message });
        }
        catch (KeyNotFoundException ex)
        {
            return NotFound(new { message = ex.Message });
        }
        catch (Exception ex) when (ex is InvalidOperationException or JsonException)
        {
            return BadRequest(new { message = ex.Message });
        }
    }

    private async Task HandleClientEnvelopeAsync(
        string raw,
        string connId,
        TicketEntry entry,
        WebSocketSubscriber subscriber,
        CancellationToken ct)
    {
        try
        {
            using var doc = JsonDocument.Parse(raw);
            var root = doc.RootElement;
            var type = root.TryGetProperty("type", out var tProp) ? tProp.GetString() : null;
            if (string.Equals(type, "ping", StringComparison.OrdinalIgnoreCase))
            {
                var t1 = _clock.UtcNowMs;
                var t0 = root.TryGetProperty("t0", out var t0Prop) ? t0Prop.GetDouble() : 0;
                var t2 = _clock.UtcNowMs;
                await subscriber.SendRawAsync(new { type = "pong", t0, t1, t2 }, ct).ConfigureAwait(false);
                return;
            }

            var response = await DispatchCommandAsync(raw, connId, entry, ct).ConfigureAwait(false);
            if (response is not null)
            {
                await subscriber.SendRawAsync(response, ct).ConfigureAwait(false);
            }
        }
        catch (UnauthorizedAccessException ex)
        {
            await subscriber.SendRawAsync(new { type = "error", code = 403, message = ex.Message }, ct).ConfigureAwait(false);
        }
        catch (Exception ex) when (ex is KeyNotFoundException or InvalidOperationException or JsonException)
        {
            await subscriber.SendRawAsync(new { type = "error", code = 400, message = ex.Message }, ct).ConfigureAwait(false);
        }
    }

    private async Task<object?> DispatchCommandAsync(string raw, string connId, TicketEntry entry, CancellationToken ct)
    {
        using var doc = JsonDocument.Parse(raw);
        var root = doc.RootElement;
        var type = root.TryGetProperty("type", out var tProp) ? tProp.GetString() ?? string.Empty : string.Empty;
        var code = root.TryGetProperty("code", out var cProp) ? cProp.GetString() ?? string.Empty : string.Empty;

        switch (type)
        {
            case "join":
            {
                var deviceId = root.TryGetProperty("deviceId", out var dProp) ? dProp.GetString() ?? connId : connId;
                var snap = await _rooms.JoinRoomAsync(code, connId, entry.UserId, entry.Username, deviceId, ct).ConfigureAwait(false);
                return new { type = "state", room = snap };
            }
            case "leave":
                await _rooms.LeaveCurrentRoomAsync(connId).ConfigureAwait(false);
                return null;
            case "ready":
            {
                var epoch = root.TryGetProperty("epoch", out var eProp) ? eProp.GetInt64() : 0;
                var posMs = root.TryGetProperty("positionMs", out var pProp) ? pProp.GetDouble() : 0;
                await _rooms.ReportMemberReadyAsync(code, connId, epoch, posMs, ct).ConfigureAwait(false);
                return null;
            }
            case "telemetry":
            {
                var posMs = root.TryGetProperty("positionMs", out var pProp) ? pProp.GetDouble() : 0;
                var driftMs = root.TryGetProperty("driftMs", out var drProp) ? drProp.GetDouble() : 0;
                var rttMs = root.TryGetProperty("rttMs", out var rProp) ? rProp.GetInt32() : 0;
                var playMethod = root.TryGetProperty("playMethod", out var pmProp) ? pmProp.GetString() ?? "DirectPlay" : "DirectPlay";
                var buffering = root.TryGetProperty("buffering", out var bProp) && bProp.GetBoolean();
                await _rooms.ReportTelemetryAsync(code, connId, posMs, driftMs, rttMs, playMethod, buffering, ct).ConfigureAwait(false);
                return null;
            }
            case "detached":
            {
                var detached = root.TryGetProperty("detached", out var detProp) && detProp.GetBoolean();
                await _rooms.SetMemberDetachedAsync(code, connId, detached, ct).ConfigureAwait(false);
                return null;
            }
            case "bridgeDevice":
            {
                var sessionId = root.TryGetProperty("sessionId", out var sProp) ? sProp.GetString() : null;
                await _rooms.SetBridgedSessionAsync(code, connId, entry.UserId, sessionId, ct).ConfigureAwait(false);
                return null;
            }
            case "setItem":
            {
                var itemId = Guid.Parse(root.GetProperty("itemId").GetString()!);
                var posMs = root.TryGetProperty("positionMs", out var pProp) ? pProp.GetDouble() : 0;
                await _rooms.SetItemAsync(code, entry.UserId, itemId, posMs, ct).ConfigureAwait(false);
                return null;
            }
            case "start":
            {
                var posMs = root.TryGetProperty("positionMs", out var pProp) ? pProp.GetDouble() : 0;
                await _rooms.StartAsync(code, entry.UserId, posMs, ct).ConfigureAwait(false);
                return null;
            }
            case "play":
            {
                double? posMs = root.TryGetProperty("positionMs", out var pProp) && pProp.ValueKind == JsonValueKind.Number ? pProp.GetDouble() : null;
                await _rooms.PlayAsync(code, entry.UserId, posMs, ct).ConfigureAwait(false);
                return null;
            }
            case "pause":
            {
                double? posMs = root.TryGetProperty("positionMs", out var pProp) && pProp.ValueKind == JsonValueKind.Number ? pProp.GetDouble() : null;
                await _rooms.PauseAsync(code, entry.UserId, posMs, ct).ConfigureAwait(false);
                return null;
            }
            case "seek":
            {
                var posMs = root.GetProperty("positionMs").GetDouble();
                await _rooms.SeekAsync(code, entry.UserId, posMs, ct).ConfigureAwait(false);
                return null;
            }
            case "hostAnchor":
            {
                var posMs = root.GetProperty("positionMs").GetDouble();
                await _rooms.SyncHostAnchorAsync(code, entry.UserId, posMs, ct).ConfigureAwait(false);
                return null;
            }
            case "skipSegment":
            {
                var endMs = root.GetProperty("endMs").GetDouble();
                await _rooms.SkipSegmentAsync(code, entry.UserId, endMs, ct).ConfigureAwait(false);
                return null;
            }
            case "nextEpisode":
                await _rooms.SkipEpisodeAsync(code, entry.UserId, +1, ct).ConfigureAwait(false);
                return null;
            case "prevEpisode":
                await _rooms.SkipEpisodeAsync(code, entry.UserId, -1, ct).ConfigureAwait(false);
                return null;
            case "queueAdd":
            {
                var itemId = Guid.Parse(root.GetProperty("itemId").GetString()!);
                await _rooms.EnqueueItemAsync(code, entry.UserId, itemId, ct).ConfigureAwait(false);
                return null;
            }
            case "queueRemove":
            {
                var index = root.GetProperty("index").GetInt32();
                await _rooms.RemoveQueueItemAsync(code, entry.UserId, index, ct).ConfigureAwait(false);
                return null;
            }
            case "transferHost":
            {
                var targetUserId = Guid.Parse(root.GetProperty("targetUserId").GetString()!);
                await _rooms.TransferHostAsync(code, entry.UserId, targetUserId, ct).ConfigureAwait(false);
                return null;
            }
            case "kick":
            {
                var targetConn = root.GetProperty("connectionId").GetString()!;
                await _rooms.KickMemberAsync(code, entry.UserId, targetConn, ct).ConfigureAwait(false);
                return null;
            }
            default:
                return null;
        }
    }

    private async Task WriteSseEventAsync(string eventName, string json, CancellationToken ct)
    {
        await Response.WriteAsync($"event: {eventName}\ndata: {json}\n\n", ct).ConfigureAwait(false);
        await Response.Body.FlushAsync(ct).ConfigureAwait(false);
    }

    private (Guid? Id, string? Username, bool IsAdmin) CurrentUser()
    {
        var claim = User?.FindFirst("Jellyfin-UserId")?.Value;
        if (!Guid.TryParse(claim, out var id) || id == Guid.Empty)
        {
            return (null, null, false);
        }

        var user = _userManager.GetUserById(id);
        if (user is null)
        {
            return (null, null, false);
        }

        var isAdmin = User?.IsInRole("Administrator") ?? false;
        return (id, user.Username, isAdmin);
    }

    private ContentResult OkJson(object value) => new()
    {
        Content = JsonSerializer.Serialize(value, JsonOptions),
        ContentType = "application/json; charset=utf-8",
        StatusCode = StatusCodes.Status200OK
    };

    private sealed class WebSocketSubscriber : IRoomSubscriber
    {
        private readonly WebSocket _ws;
        private readonly JsonSerializerOptions _json;
        private readonly SemaphoreSlim _sendLock = new(1, 1);

        public WebSocketSubscriber(WebSocket ws, JsonSerializerOptions json)
        {
            _ws = ws;
            _json = json;
        }

        public Task SendSnapshotAsync(RoomSnapshot snapshot, CancellationToken ct) =>
            SendRawAsync(new { type = "state", room = snapshot }, ct);

        public Task SendKickedAsync(string reason, CancellationToken ct) =>
            SendRawAsync(new { type = "kicked", reason }, ct);

        public async Task SendRawAsync(object payload, CancellationToken ct)
        {
            if (_ws.State != WebSocketState.Open)
            {
                return;
            }

            var bytes = Encoding.UTF8.GetBytes(JsonSerializer.Serialize(payload, _json));
            await _sendLock.WaitAsync(ct).ConfigureAwait(false);
            try
            {
                if (_ws.State == WebSocketState.Open)
                {
                    await _ws.SendAsync(bytes, WebSocketMessageType.Text, true, ct).ConfigureAwait(false);
                }
            }
            finally
            {
                _sendLock.Release();
            }
        }
    }

    private sealed class SseSubscriber : IRoomSubscriber
    {
        private readonly JsonSerializerOptions _json;
        public Channel<string> Channel { get; } = System.Threading.Channels.Channel.CreateBounded<string>(64);

        public SseSubscriber(JsonSerializerOptions json) => _json = json;

        public Task SendSnapshotAsync(RoomSnapshot snapshot, CancellationToken ct)
        {
            Channel.Writer.TryWrite(JsonSerializer.Serialize(new { type = "state", room = snapshot }, _json));
            return Task.CompletedTask;
        }

        public Task SendKickedAsync(string reason, CancellationToken ct)
        {
            Channel.Writer.TryWrite(JsonSerializer.Serialize(new { type = "kicked", reason }, _json));
            return Task.CompletedTask;
        }
    }
}
