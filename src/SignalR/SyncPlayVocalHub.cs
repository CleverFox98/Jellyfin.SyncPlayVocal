using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Linq;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Security.Claims;
using System.Text.Json;
using System.Threading.Tasks;
using System.Text.RegularExpressions;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.SignalR;

namespace Jellyfin.SyncPlayVocal.SignalR;

[AllowAnonymous]
public class SyncPlayVocalHub : Hub
{
    private static readonly ConcurrentDictionary<string, Participant> ByConnId = new();
    private static readonly ConcurrentDictionary<string, string> OwnerConnByRoom = new(); // roomId -> connId owner

    // ✅ forced mute state (roomId -> connId -> muted)
    private static readonly ConcurrentDictionary<string, ConcurrentDictionary<string, bool>> ForcedMuteByRoom
        = new(StringComparer.OrdinalIgnoreCase);

    private static readonly Uri JellyfinBaseUri = new("http://localhost:8096");

    private static readonly HttpClient JellyfinHttp = new()
    {
        BaseAddress = JellyfinBaseUri,
        Timeout = TimeSpan.FromSeconds(5),
    };

    // =============================
    // 🔐 SECURITY HARDENING (safe)
    // =============================

    // RoomId rules: 1..64, only a-z A-Z 0-9 _ -
    private static readonly Regex RoomIdRx = new(@"^[a-zA-Z0-9_\-]{1,64}$", RegexOptions.Compiled);

    // Basic per-connection rate limit (action key -> last ticks)
    private static readonly ConcurrentDictionary<string, ConcurrentDictionary<string, long>> RateByConn
        = new(StringComparer.OrdinalIgnoreCase);

    private const int MIN_MS_JOIN_LEAVE = 400;      // avoid spam join/leave
    private const int MIN_MS_MODERATION = 250;      // avoid spam moderation

    private static string Norm(string? s) => (s ?? "").Trim();

    private static void ValidateRoomIdOrThrow(string? roomId)
    {
        var r = Norm(roomId);
        if (string.IsNullOrWhiteSpace(r) || !RoomIdRx.IsMatch(r))
            throw new HubException("roomId invalide.");
    }

    private void RateLimitOrThrow(string actionKey, int minMs)
    {
        var connId = Context.ConnectionId;
        var now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();

        var map = RateByConn.GetOrAdd(connId, _ => new ConcurrentDictionary<string, long>(StringComparer.OrdinalIgnoreCase));

        var last = map.TryGetValue(actionKey, out var v) ? v : 0;
        if (last > 0 && (now - last) < minMs)
            throw new HubException("Trop de requêtes, réessaie.");
        map[actionKey] = now;
    }

    private static void ClearRateLimitsForConn(string connId)
        => RateByConn.TryRemove(connId, out _);

    private void LogInfo(string message, params object?[] args)
        => Plugin.Instance?.LogInfo(message, args);

    // =============================
    // CONNECTION
    // =============================

    public override async Task OnConnectedAsync()
    {
        var connId = Context.ConnectionId;
        var http = Context.GetHttpContext();

        // ✅ Robust token retrieval:
        // - SignalR accessTokenFactory usually sends it as query: access_token=...
        // - Some clients send Authorization: Bearer <token>
        // - Jellyfin also supports X-Emby-Token / X-MediaBrowser-Token
        string? token = null;

        token = http?.Request.Query["access_token"].FirstOrDefault()?.Trim();

        if (string.IsNullOrWhiteSpace(token))
        {
            var auth = http?.Request.Headers["Authorization"].FirstOrDefault();
            if (!string.IsNullOrWhiteSpace(auth) && auth.StartsWith("Bearer ", StringComparison.OrdinalIgnoreCase))
                token = auth.Substring("Bearer ".Length).Trim();
        }

        if (string.IsNullOrWhiteSpace(token))
            token = http?.Request.Headers["X-Emby-Token"].FirstOrDefault()?.Trim();

        if (string.IsNullOrWhiteSpace(token))
            token = http?.Request.Headers["X-MediaBrowser-Token"].FirstOrDefault()?.Trim();

        if (string.IsNullOrWhiteSpace(token))
        {
            LogInfo("VocalHub connected: ConnId={0} -> NO TOKEN, abort.", connId);
            Context.Abort();
            return;
        }

        var me = await TryGetJellyfinMeAsync(token).ConfigureAwait(false);
        if (me is null)
        {
            LogInfo("VocalHub connected: ConnId={0} -> /Users/Me failed, abort.", connId);
            Context.Abort();
            return;
        }

        Context.Items["UserId"] = me.Value.UserId;
        Context.Items["Username"] = me.Value.Username;
        Context.Items["IsJellyfinAdmin"] = me.Value.IsAdmin;

        LogInfo("VocalHub connected: ConnId={0} UserId={1} Username={2} IsAdmin={3}",
            connId, me.Value.UserId, me.Value.Username, me.Value.IsAdmin);
        await base.OnConnectedAsync().ConfigureAwait(false);
    }

    public override async Task OnDisconnectedAsync(Exception? exception)
    {
        var connId = Context.ConnectionId;

        // 🔐 cleanup rate limits for this conn
        ClearRateLimitsForConn(connId);

        if (ByConnId.TryRemove(connId, out var leaving))
        {
            foreach (var roomId in leaving.Rooms.ToArray())
            {
                await Groups.RemoveFromGroupAsync(connId, roomId);

                // Clean forced mute
                if (ForcedMuteByRoom.TryGetValue(roomId, out var map))
                    map.TryRemove(connId, out _);

                if (OwnerConnByRoom.TryGetValue(roomId, out var ownerConn) && ownerConn == connId)
                {
                    var nextOwner = ByConnId.Values.FirstOrDefault(p => p.Rooms.Contains(roomId));
                    if (nextOwner is not null)
                    {
                        OwnerConnByRoom[roomId] = nextOwner.ConnId;
        await Clients.Group(roomId).SendAsync("OwnerChanged", new
                        {
                            roomId,
                            ownerConnId = nextOwner.ConnId,
                            ownerUserId = nextOwner.UserId,
                            ownerUsername = nextOwner.Username
                        });
        await PushRoomSnapshot(roomId);
}
                    else
                    {
                        OwnerConnByRoom.TryRemove(roomId, out _);
                    }
                }

                await Clients.Group(roomId).SendAsync("UserLeft", new { roomId, connId });
        await PushRoomSnapshot(roomId);
}
        }

        await base.OnDisconnectedAsync(exception);
    }

    // =============================
    // ✅ SNAPSHOT PUSH (keeps UI in sync)
    // =============================

    private object BuildRoomSnapshot(string roomId)
    {
        roomId = Norm(roomId);

        var ownerConnId = OwnerConnByRoom.TryGetValue(roomId, out var oc) ? oc : null;

        ForcedMuteByRoom.TryGetValue(roomId, out var muteMap);

        var users = ByConnId.Values
            .Where(p => p.Rooms.Contains(roomId))
            .Select(p => new
            {
                connId = p.ConnId,
                userId = p.UserId,
                username = p.Username,
                isJellyfinAdmin = p.IsJellyfinAdmin,
                isOwner = ownerConnId != null && p.ConnId == ownerConnId,
                isForceMuted = muteMap != null && muteMap.TryGetValue(p.ConnId, out var fm) && fm
            })
            .ToList();

        return new { roomId, ownerConnId, users };
    }

    private Task PushRoomSnapshot(string roomId)
        => Clients.Group(roomId).SendAsync("RoomSnapshot", BuildRoomSnapshot(roomId));

    // =============================
    // ROOM LOGIC
    // =============================

        public async Task JoinRoom(string roomId)
    {
        ValidateRoomIdOrThrow(roomId);
        RateLimitOrThrow("join", MIN_MS_JOIN_LEAVE);

        roomId = Norm(roomId);

        var connId = Context.ConnectionId;

        // ✅ Keep your fallback, but normally OnConnectedAsync already filled Context.Items
        var userId = GetUserId() ?? Guid.NewGuid().ToString("N");
        var username = GetUsername() ?? $"user-{userId}";
        var isAdmin = GuessIsAdmin();

        var participant = ByConnId.GetOrAdd(connId, _ => new Participant
        {
            ConnId = connId,
            UserId = userId,
            Username = username,
            IsJellyfinAdmin = isAdmin
        });

        // ✅ important: keep identity up to date (safe)
        participant.UserId = userId;
        participant.Username = username;
        participant.IsJellyfinAdmin = isAdmin;

        participant.Rooms.Add(roomId);

        await Groups.AddToGroupAsync(connId, roomId);

        // first joiner becomes owner (if none yet)
        OwnerConnByRoom.TryAdd(roomId, connId);

        // Notify others (optional UX)
        await Clients.OthersInGroup(roomId).SendAsync("UserJoined", new
        {
            roomId,
            user = new
            {
                connId = connId,
                userId = participant.UserId,
                username = participant.Username,
                isJellyfinAdmin = participant.IsJellyfinAdmin,
                isOwner = OwnerConnByRoom.TryGetValue(roomId, out var oc) && oc == connId,
                isForceMuted = ForcedMuteByRoom.TryGetValue(roomId, out var mm) && mm.TryGetValue(connId, out var fm) && fm
            }
        });

        // OwnerChanged broadcast (optional UX)
        var ownerConnId = OwnerConnByRoom.TryGetValue(roomId, out var owner) ? owner : connId;
        if (ByConnId.TryGetValue(ownerConnId, out var ownerP))
        {
            await Clients.Group(roomId).SendAsync("OwnerChanged", new
            {
                roomId,
                ownerConnId,
                ownerUserId = ownerP.UserId,
                ownerUsername = ownerP.Username
            });
        }

        // ✅ Force immediate snapshot to the joining caller first,
        // then push the authoritative snapshot to the whole room.
        var snapshot = BuildRoomSnapshot(roomId);
        await Clients.Caller.SendAsync("RoomSnapshot", snapshot);
        await Clients.Group(roomId).SendAsync("RoomSnapshot", snapshot);
    }

            public async Task LeaveRoom(string roomId)
    {
        roomId = Norm(roomId);
        if (string.IsNullOrWhiteSpace(roomId))
            return;

        if (!RoomIdRx.IsMatch(roomId))
            return;

        RateLimitOrThrow("leave", MIN_MS_JOIN_LEAVE);

        var connId = Context.ConnectionId;

        if (ByConnId.TryGetValue(connId, out var p))
            p.Rooms.Remove(roomId);

        await Groups.RemoveFromGroupAsync(connId, roomId);

        if (ForcedMuteByRoom.TryGetValue(roomId, out var map))
            map.TryRemove(connId, out _);

        // If leaving user was owner, pick next participant as owner
        if (OwnerConnByRoom.TryGetValue(roomId, out var ownerConn) && ownerConn == connId)
        {
            var nextOwner = ByConnId.Values.FirstOrDefault(x => x.Rooms.Contains(roomId));
            if (nextOwner is not null)
            {
                OwnerConnByRoom[roomId] = nextOwner.ConnId;

                await Clients.Group(roomId).SendAsync("OwnerChanged", new
                {
                    roomId,
                    ownerConnId = nextOwner.ConnId,
                    ownerUserId = nextOwner.UserId,
                    ownerUsername = nextOwner.Username
                });
            }
            else
            {
                OwnerConnByRoom.TryRemove(roomId, out _);
            }
        }

        await Clients.Group(roomId).SendAsync("UserLeft", new { roomId, connId });

        // ✅ Always push authoritative snapshot to everyone
        await PushRoomSnapshot(roomId);
    }

    // =============================
    // ✅ NEW: Resolve connId OR userId OR username
    // =============================

    private string? ResolveTargetConnId(string roomId, string targetConnIdOrUserIdOrUsername)
    {
        roomId = Norm(roomId);
        targetConnIdOrUserIdOrUsername = Norm(targetConnIdOrUserIdOrUsername);

        if (string.IsNullOrWhiteSpace(roomId) || string.IsNullOrWhiteSpace(targetConnIdOrUserIdOrUsername))
            return null;

        // 1) If it's already a connId in room
        if (IsInRoom(targetConnIdOrUserIdOrUsername, roomId))
            return targetConnIdOrUserIdOrUsername;

        // 2) Treat as userId
        var pByUserId = ByConnId.Values.FirstOrDefault(x =>
            x.Rooms.Contains(roomId) &&
            string.Equals(x.UserId, targetConnIdOrUserIdOrUsername, StringComparison.OrdinalIgnoreCase));

        if (pByUserId?.ConnId is string c1 && !string.IsNullOrWhiteSpace(c1))
            return c1;

        // 3) Fallback: treat as username (case-insensitive)
        var pByName = ByConnId.Values.FirstOrDefault(x =>
            x.Rooms.Contains(roomId) &&
            string.Equals(x.Username, targetConnIdOrUserIdOrUsername, StringComparison.OrdinalIgnoreCase));

        return pByName?.ConnId;
    }

    private string ResolveTargetOrThrow(string roomId, string targetConnIdOrUserIdOrUsername)
    {
        var resolved = ResolveTargetConnId(roomId, targetConnIdOrUserIdOrUsername);
        if (string.IsNullOrWhiteSpace(resolved))
            throw new HubException("ConnId cible introuvable.");
        return resolved;
    }

    // =============================
    // MODERATION METHODS
    // =============================

            public async Task TransferOwner(string roomId, string targetConnId)
    {
        ValidateRoomIdOrThrow(roomId);
        RateLimitOrThrow("transferOwner", MIN_MS_MODERATION);

        roomId = Norm(roomId);
        targetConnId = Norm(targetConnId);

        // ✅ resolve target: accepts connId OR userId OR username
        targetConnId = ResolveTargetOrThrow(roomId, targetConnId);

        // ✅ permission + membership checks (uses resolved connId)
        RequireOwnerTransfer(roomId, targetConnId);

        OwnerConnByRoom[roomId] = targetConnId;

        if (ByConnId.TryGetValue(targetConnId, out var p))
        {
            await Clients.Group(roomId).SendAsync("OwnerChanged", new
            {
                roomId,
                ownerConnId = targetConnId,
                ownerUserId = p.UserId,
                ownerUsername = p.Username
            });
        }

        // ✅ Always push authoritative snapshot to everyone
        await PushRoomSnapshot(roomId);
    }

    public async Task KickUser(string roomId, string targetConnId)
    {
        ValidateRoomIdOrThrow(roomId);
        RateLimitOrThrow("kick", MIN_MS_MODERATION);

        roomId = Norm(roomId);
        targetConnId = Norm(targetConnId);

        // ✅ resolve target: accepts connId OR userId OR username
        targetConnId = ResolveTargetOrThrow(roomId, targetConnId);

        RequireModeration(roomId, targetConnId);
        await Clients.Client(targetConnId).SendAsync("Kicked", new { roomId });
        await Groups.RemoveFromGroupAsync(targetConnId, roomId);

        if (ByConnId.TryGetValue(targetConnId, out var p))
            p.Rooms.Remove(roomId);

        if (ForcedMuteByRoom.TryGetValue(roomId, out var map))
            map.TryRemove(targetConnId, out _);
        await Clients.Group(roomId).SendAsync("UserLeft", new { roomId, connId = targetConnId });
        await PushRoomSnapshot(roomId);
}

    public async Task MuteForAll(string roomId, string targetConnId, bool muted)
    {
        ValidateRoomIdOrThrow(roomId);
        RateLimitOrThrow("muteForAll", MIN_MS_MODERATION);

        roomId = Norm(roomId);
        targetConnId = Norm(targetConnId);

        // ✅ resolve target: accepts connId OR userId OR username
        targetConnId = ResolveTargetOrThrow(roomId, targetConnId);

        RequireModeration(roomId, targetConnId);

        var map = ForcedMuteByRoom.GetOrAdd(roomId,
            _ => new ConcurrentDictionary<string, bool>(StringComparer.OrdinalIgnoreCase));

        map[targetConnId] = muted;

        string? userId = null;
        string? username = null;

        if (ByConnId.TryGetValue(targetConnId, out var p))
        {
            userId = p.UserId;
            username = p.Username;
        }

        // ✅ broadcast to everyone (UI)
        await Clients.Group(roomId).SendAsync("ForcedMuteChanged", new
        {
            roomId,
            targetConnId,
            userId,
            username,
            muted
        });

        // ✅ direct message to the targeted client (actually toggle mic there)
        await Clients.Client(targetConnId).SendAsync("ForceMute", new
        {
            roomId,
            muted
        });
        await PushRoomSnapshot(roomId);
}

    // =============================
    // PERMISSIONS
    // =============================

    private bool IsOwner(string roomId)
        => OwnerConnByRoom.TryGetValue(roomId, out var owner) &&
           owner == Context.ConnectionId;

    private bool IsAdmin()
        => GuessIsAdmin();

    private bool IsInRoom(string connId, string roomId)
        => ByConnId.TryGetValue(connId, out var p) &&
           p.Rooms.Contains(roomId);

    /// <summary>
    /// ✅ Modération:
    /// - Admin Jellyfin: peut tout faire
    /// - Owner: peut modérer tout le monde sauf admins Jellyfin
    /// - On refuse uniquement si targetConnId == callerConnId (même connexion)
    /// - On exige que caller ET target soient dans la room
    /// </summary>
    private void RequireModeration(string roomId, string targetConnId)
    {
        roomId = Norm(roomId);
        targetConnId = Norm(targetConnId);

        if (string.IsNullOrWhiteSpace(roomId) || string.IsNullOrWhiteSpace(targetConnId))
            throw new HubException("Not allowed.");

        var callerConnId = Context.ConnectionId;

        // ✅ refuse self (same connection only) — but allow other tab even if same userId
        if (string.Equals(callerConnId, targetConnId, StringComparison.OrdinalIgnoreCase))
            throw new HubException("Not allowed.");

        // ✅ must both be in room
        if (!IsInRoom(callerConnId, roomId) || !IsInRoom(targetConnId, roomId))
            throw new HubException("Not allowed.");

        if (IsAdmin())
            return;

        if (IsOwner(roomId))
        {
            if (ByConnId.TryGetValue(targetConnId, out var p) && p.IsJellyfinAdmin)
                throw new HubException("Owner cannot moderate Jellyfin admin.");
            return;
        }

        throw new HubException("Not allowed.");
    }

    /// <summary>
    /// Transfert de propriété:
    /// - Admin: OK
    /// - Owner: OK (mais doit être dans room)
    /// - Target doit être dans room
    /// - Interdit si targetConnId == callerConnId (même connexion)
    /// </summary>
    private void RequireOwnerTransfer(string roomId, string targetConnId)
    {
        roomId = Norm(roomId);
        targetConnId = Norm(targetConnId);

        if (string.IsNullOrWhiteSpace(roomId) || string.IsNullOrWhiteSpace(targetConnId))
            throw new HubException("Not allowed.");

        var callerConnId = Context.ConnectionId;

        if (!IsInRoom(callerConnId, roomId))
            throw new HubException("Not allowed.");

        if (!IsInRoom(targetConnId, roomId))
            throw new HubException("Target not in room.");

        if (string.Equals(callerConnId, targetConnId, StringComparison.OrdinalIgnoreCase))
            throw new HubException("Not allowed.");

        if (IsAdmin()) return;
        if (IsOwner(roomId)) return;

        throw new HubException("Not allowed.");
    }

    // =============================
    // USER HELPERS
    // =============================

    private string? GetUserId()
        => Context.Items.TryGetValue("UserId", out var v) ? v as string : null;

    private string? GetUsername()
       	=> Context.Items.TryGetValue("Username", out var v) ? v as string : null;

    private bool GuessIsAdmin()
        => Context.Items.TryGetValue("IsJellyfinAdmin", out var v) && v is bool b && b;

    private static async Task<(string UserId, string Username, bool IsAdmin)?> TryGetJellyfinMeAsync(string token)
    {
        try
        {
            using var req = new HttpRequestMessage(HttpMethod.Get, "/Users/Me");
            req.Headers.Add("X-Emby-Token", token);
            req.Headers.Accept.Add(new MediaTypeWithQualityHeaderValue("application/json"));

            using var resp = await JellyfinHttp.SendAsync(req);
            if (!resp.IsSuccessStatusCode) return null;

            var json = await resp.Content.ReadAsStringAsync();
            using var doc = JsonDocument.Parse(json);
            var root = doc.RootElement;

            var id = root.GetProperty("Id").GetString();
            var name = root.GetProperty("Name").GetString();

            // ✅ Admin detection (robust across Jellyfin responses)
            bool isAdmin = false;

            // Case 1: root.IsAdministrator
            if (root.TryGetProperty("IsAdministrator", out var ia) &&
                (ia.ValueKind == JsonValueKind.True || ia.ValueKind == JsonValueKind.False))
            {
                isAdmin = ia.GetBoolean();
            }
            else
            {
                // Case 2: root.Policy.IsAdministrator
                if (root.TryGetProperty("Policy", out var pol) &&
                    pol.ValueKind == JsonValueKind.Object &&
                    pol.TryGetProperty("IsAdministrator", out var pia) &&
                    (pia.ValueKind == JsonValueKind.True || pia.ValueKind == JsonValueKind.False))
                {
                    isAdmin = pia.GetBoolean();
                }
            }

            if (string.IsNullOrWhiteSpace(id) || string.IsNullOrWhiteSpace(name)) return null;
            return (id!, name!, isAdmin);
        }
        catch
        {
            return null;
        }
    }

    private sealed class Participant
    {
        public string ConnId { get; init; } = "";
        public string UserId { get; set; } = "";
        public string Username { get; set; } = "";
        public bool IsJellyfinAdmin { get; set; }
        public HashSet<string> Rooms { get; } = new(StringComparer.OrdinalIgnoreCase);
    }
}










