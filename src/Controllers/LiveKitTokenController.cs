using System;
using System.Collections.Generic;
using System.Linq;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Security.Claims;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Jellyfin.SyncPlayVocal;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;

namespace Jellyfin.SyncPlayVocal.Controllers;

public sealed class LiveKitTokenRequest
{
    public string? RoomId { get; set; }   // JSON: { roomId: "..." }
    public string? Room { get; set; }     // compat si un client envoie room
    public int Debug { get; set; }        // JSON: { debug: 1 }
}

[ApiController]
public class LiveKitTokenController : ControllerBase
{
    private static readonly JsonSerializerOptions JsonOpts = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        WriteIndented = false
    };

    private static readonly HttpClient JellyfinHttp = new()
    {
        BaseAddress = new Uri("http://localhost:8096"),
        Timeout = TimeSpan.FromSeconds(5),
    };

    // ------------------------------------------------------------
    // 1) Endpoint historique (GET)
    //    /SyncPlayVocal/livekit/token?room=xxx&debug=1
    // ------------------------------------------------------------
    [Authorize]
    [HttpGet]
    [Route("SyncPlayVocal/livekit/token")]
    public IActionResult GetToken([FromQuery] string room, [FromQuery] int debug = 0)
        => IssueToken(room, debug);

    // ------------------------------------------------------------
    // 2) Endpoint attendu par l’overlay (POST JSON)
    //    /SyncPlayVocal/api/livekit/token   body: { roomId: "xxx" }
    // ------------------------------------------------------------
    [Authorize]
    [HttpPost]
    [Route("SyncPlayVocal/api/livekit/token")]
    public IActionResult PostToken([FromBody] LiveKitTokenRequest body)
    {
        var room = (body?.RoomId ?? body?.Room ?? "").Trim();
        var debug = body?.Debug ?? 0;
        return IssueToken(room, debug);
    }

    // ------------------------------------------------------------
    // CORE: génère le token LiveKit
    // IMPORTANT: identity LiveKit = Jellyfin UserId (pas spoofable)
    // ------------------------------------------------------------
    private IActionResult IssueToken(string room, int debug)
    {
        room = (room ?? "").Trim();
        if (string.IsNullOrWhiteSpace(room))
            return BadRequest(new { error = "room is required" });

        var plugin = Plugin.Instance;
        if (plugin == null)
            return StatusCode(500, new { error = "Plugin is not initialized yet" });

        var (urlRaw, apiKeyRaw, apiSecretRaw) = plugin.GetLiveKitSettings();

        var url = (urlRaw ?? "").Trim();
        var apiKey = (apiKeyRaw ?? "").Trim();
        var apiSecret = (apiSecretRaw ?? "").Trim();

        if (string.IsNullOrWhiteSpace(url))
            return StatusCode(500, new { error = "LiveKit URL is not configured" });

        if (string.IsNullOrWhiteSpace(apiKey))
            return StatusCode(500, new { error = "LiveKit API key is not configured" });

        if (string.IsNullOrWhiteSpace(apiSecret))
            return StatusCode(500, new { error = "LiveKit API secret is not configured" });

        url = NormalizeLiveKitUrlForClient(url);

        // Identity = REAL Jellyfin Users/Me.Id (not claim NameIdentifier)
        var accessToken =
            Request?.Headers["X-Emby-Token"].FirstOrDefault()?.Trim()
            ?? Request?.Headers["X-MediaBrowser-Token"].FirstOrDefault()?.Trim();

        if (string.IsNullOrWhiteSpace(accessToken))
        {
            var auth = Request?.Headers["Authorization"].FirstOrDefault();
            if (!string.IsNullOrWhiteSpace(auth) &&
                auth.StartsWith("Bearer ", StringComparison.OrdinalIgnoreCase))
            {
                accessToken = auth.Substring("Bearer ".Length).Trim();
            }
        }

        if (string.IsNullOrWhiteSpace(accessToken))
        {
            accessToken = User?.Claims?.FirstOrDefault(c =>
                string.Equals(c.Type, "access_token", StringComparison.OrdinalIgnoreCase) ||
                c.Type.EndsWith("/access_token", StringComparison.OrdinalIgnoreCase)
            )?.Value;
        }

        var me = TryGetJellyfinMe(accessToken);
        var userId = me?.UserId ?? Guid.NewGuid().ToString("N");
        var username = me?.Username ?? User?.Identity?.Name;

        if (string.IsNullOrWhiteSpace(username))
        {
            username = User?.Claims?.FirstOrDefault(c => c.Type == ClaimTypes.Name)?.Value
                       ?? $"user-{userId}";
        }

        var now = DateTimeOffset.UtcNow.ToUnixTimeSeconds();
        var exp = now + (6 * 60 * 60);

        var video = new Dictionary<string, object?>
        {
            ["roomJoin"] = true,
            ["room"] = room,
            ["canPublish"] = true,
            ["canSubscribe"] = true,
            ["canPublishData"] = true
        };

        var payload = new Dictionary<string, object?>
        {
            ["iss"] = apiKey,
            ["sub"] = userId,
            ["name"] = username,
            ["nbf"] = now,
            ["iat"] = now,
            ["exp"] = exp,
            ["video"] = video
        };

        var token = CreateJwtHs256(apiSecret, payload);

        if (debug == 1)
        {
            return Ok(new
            {
                url,
                apiKey,
                secretLen = apiSecret.Length,
                secretSha256 = Sha256Hex(apiSecret),
                token,
                identity = userId,
                name = username,
                room
            });
        }

        return Ok(new
        {
            url,
            token,
            identity = userId,
            name = username,
            room
        });
    }

    private static (string UserId, string Username)? TryGetJellyfinMe(string? token)
    {
        try
        {
            token = (token ?? "").Trim();
            if (string.IsNullOrWhiteSpace(token))
                return null;

            using var req = new HttpRequestMessage(HttpMethod.Get, "/Users/Me");
            req.Headers.Add("X-Emby-Token", token);
            req.Headers.Accept.Add(new MediaTypeWithQualityHeaderValue("application/json"));

            using var resp = JellyfinHttp.Send(req);
            if (!resp.IsSuccessStatusCode)
                return null;

            var json = resp.Content.ReadAsStringAsync().GetAwaiter().GetResult();
            using var doc = JsonDocument.Parse(json);
            var root = doc.RootElement;

            var id = root.TryGetProperty("Id", out var idEl) ? idEl.GetString() : null;
            var name = root.TryGetProperty("Name", out var nameEl) ? nameEl.GetString() : null;

            if (string.IsNullOrWhiteSpace(id) || string.IsNullOrWhiteSpace(name))
                return null;

            return (id!, name!);
        }
        catch
        {
            return null;
        }
    }

    private static string NormalizeLiveKitUrlForClient(string raw)
    {
        raw = (raw ?? "").Trim();
        if (string.IsNullOrWhiteSpace(raw))
            return raw;

        if (!Uri.TryCreate(raw, UriKind.Absolute, out var u))
            return raw;

        var scheme = u.Scheme;
        if (scheme.Equals("ws", StringComparison.OrdinalIgnoreCase) ||
            scheme.Equals("http", StringComparison.OrdinalIgnoreCase))
            scheme = "wss";
        else if (!scheme.Equals("wss", StringComparison.OrdinalIgnoreCase) &&
                 !scheme.Equals("https", StringComparison.OrdinalIgnoreCase))
            scheme = "wss";

        var pathLooksLegacy = u.AbsolutePath.StartsWith("/livekit", StringComparison.OrdinalIgnoreCase);

        var builder = new UriBuilder(u)
        {
            Scheme = "wss",
            Path = "",
            Query = ""
        };

        if (pathLooksLegacy)
            builder.Port = 8443;

        return builder.Uri.ToString().TrimEnd('/');
    }

    private static string CreateJwtHs256(string secret, Dictionary<string, object?> payload)
    {
        var header = new Dictionary<string, object?>
        {
            ["alg"] = "HS256",
            ["typ"] = "JWT"
        };

        var headerJson = JsonSerializer.Serialize(header, JsonOpts);
        var payloadJson = JsonSerializer.Serialize(payload, JsonOpts);

        var headerB64 = Base64UrlEncode(Encoding.UTF8.GetBytes(headerJson));
        var payloadB64 = Base64UrlEncode(Encoding.UTF8.GetBytes(payloadJson));

        var signingInput = $"{headerB64}.{payloadB64}";
        var sig = HmacSha256(Encoding.UTF8.GetBytes(secret), Encoding.UTF8.GetBytes(signingInput));
        var sigB64 = Base64UrlEncode(sig);

        return $"{signingInput}.{sigB64}";
    }

    private static byte[] HmacSha256(byte[] key, byte[] data)
    {
        using var h = new HMACSHA256(key);
        return h.ComputeHash(data);
    }

    private static string Base64UrlEncode(byte[] bytes)
    {
        return Convert.ToBase64String(bytes)
            .TrimEnd('=')
            .Replace('+', '-')
            .Replace('/', '_');
    }

    private static string Sha256Hex(string s)
    {
        using var sha = SHA256.Create();
        var b = sha.ComputeHash(Encoding.UTF8.GetBytes(s));
        var sb = new StringBuilder(b.Length * 2);
        foreach (var x in b) sb.Append(x.ToString("x2"));
        return sb.ToString();
    }
}