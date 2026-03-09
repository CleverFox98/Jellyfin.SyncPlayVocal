using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Security.Cryptography;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;

namespace Jellyfin.SyncPlayVocal.Controllers;

[ApiController]
[Route("SyncPlayVocal/web")]
public class SyncPlayVocalWebController : ControllerBase
{
    private static readonly Assembly ThisAsm = typeof(SyncPlayVocalWebController).Assembly;

    // Whitelist stricte : seuls ces fichiers sont servis
    // NoStore=true : jamais en cache (pratique pour dev / hotfix)
    // NoStore=false : cache long (perf mobile)
    private static readonly Dictionary<string, (string ContentType, bool NoStore)> Files = new(StringComparer.OrdinalIgnoreCase)
    {
        ["overlay.html"]           = ("text/html; charset=utf-8", true),
        ["overlay.js"]             = ("text/javascript; charset=utf-8", true),
        ["overlay.css"]            = ("text/css; charset=utf-8", true),

        // Injecteur UI Jellyfin (petit, on le garde en no-store pour itérer vite)
        ["inject.js"]              = ("text/javascript; charset=utf-8", true),
        ["inject.css"]             = ("text/css; charset=utf-8", true),

        // Libs : cache long (gagne beaucoup sur iOS / réseaux)
        ["signalr.min.js"]         = ("text/javascript; charset=utf-8", false),

        // LiveKit SDK (UMD) servi localement (CSP 'self' compatible) : cache long aussi
        ["livekit-client.umd.js"]  = ("text/javascript; charset=utf-8", false),
    };

    // ✅ Catch-all pour éviter les surprises (slash final, réécritures proxy, etc.)
    [HttpGet("{*fileName}")]
    [HttpHead("{*fileName}")]
    public IActionResult Get(string? fileName)
    {
        fileName = NormalizeFileName(fileName);

        // Harden : pas de chemins, même si whitelist protège déjà
        if (!IsSafeFileName(fileName))
        {
            return NotFound();
        }

        if (!Files.TryGetValue(fileName, out var meta))
        {
            return NotFound();
        }

        // 1) ✅ Priorité: fichier sur disque (dossier du plugin)
        // Ex: C:\ProgramData\Jellyfin\Server\plugins\Jellyfin.SyncPlayVocal\web\overlay.js
        var pluginDir = GetPluginDirectory();
        if (!string.IsNullOrWhiteSpace(pluginDir))
        {
            var diskPath = Path.Combine(pluginDir, "web", fileName);
            if (System.IO.File.Exists(diskPath))
            {
                var bytes = System.IO.File.ReadAllBytes(diskPath);
                return ServeBytes(bytes, meta.ContentType, meta.NoStore);
            }
        }

        // 2) Fallback: ressource embarquée: <DefaultNamespace>.Web.<file>
        var resourceSuffix = ".Web." + fileName.Replace('/', '.').Replace('\\', '.');
        var resourceName = ThisAsm.GetManifestResourceNames()
            .FirstOrDefault(n => n.EndsWith(resourceSuffix, StringComparison.OrdinalIgnoreCase));

        if (resourceName is null)
        {
            return NotFound();
        }

        using var stream = ThisAsm.GetManifestResourceStream(resourceName);
        if (stream is null)
        {
            return NotFound();
        }

        using var ms = new MemoryStream();
        stream.CopyTo(ms);
        var embeddedBytes = ms.ToArray();

        return ServeBytes(embeddedBytes, meta.ContentType, meta.NoStore);
    }

    private static string NormalizeFileName(string? fileName)
    {
        var s = (fileName ?? "").Trim();

        // Par sécurité : si jamais une URL complète / query string arrive, on coupe
        var q = s.IndexOf('?', StringComparison.Ordinal);
        if (q >= 0) s = s.Substring(0, q);

        var h = s.IndexOf('#', StringComparison.Ordinal);
        if (h >= 0) s = s.Substring(0, h);

        // Évite "/inject.js" -> "inject.js"
        s = s.Trim().TrimStart('/').TrimStart('\\');

        return s;
    }

    private static bool IsSafeFileName(string fileName)
    {
        if (string.IsNullOrWhiteSpace(fileName)) return false;

        // Interdit toute tentative de traversal / chemin
        if (fileName.Contains("..", StringComparison.Ordinal)) return false;
        if (fileName.Contains('/', StringComparison.Ordinal)) return false;
        if (fileName.Contains('\\', StringComparison.Ordinal)) return false;

        return true;
    }

    private IActionResult ServeBytes(byte[] bytes, string contentType, bool noStore)
    {
        ApplySecurityHeaders();

        // Cache policy
        if (noStore)
        {
            Response.Headers["Cache-Control"] = "no-store";
            Response.Headers["Pragma"] = "no-cache";
        }
        else
        {
            // Cache long (immutable) => perf
            Response.Headers["Cache-Control"] = "public, max-age=31536000, immutable";

            // ETag => 304 Not Modified
            var etag = ComputeWeakEtag(bytes);
            Response.Headers["ETag"] = etag;

            // If-None-Match => 304
            if (Request.Headers.TryGetValue("If-None-Match", out var inm) &&
                inm.Any(v => string.Equals(v?.Trim(), etag, StringComparison.Ordinal)))
            {
                return StatusCode(304);
            }
        }

        // HEAD: pas de body
        if (HttpMethods.IsHead(Request.Method))
        {
            return File(Array.Empty<byte>(), contentType);
        }

        return File(bytes, contentType);
    }

    private static string? GetPluginDirectory()
    {
        try
        {
            var loc = ThisAsm.Location;
            if (string.IsNullOrWhiteSpace(loc)) return null;
            return Path.GetDirectoryName(loc);
        }
        catch
        {
            return null;
        }
    }

    private void ApplySecurityHeaders()
    {
        Response.Headers["Content-Security-Policy"] =
            "default-src 'self'; " +
            "script-src 'self' 'unsafe-inline'; " +
            "style-src 'self' 'unsafe-inline'; " +
            "connect-src 'self' wss: https:; " +
            "img-src 'self' data:;";

        Response.Headers["X-Content-Type-Options"] = "nosniff";
        Response.Headers["Referrer-Policy"] = "no-referrer";
    }

    private static string ComputeWeakEtag(byte[] bytes)
    {
        using var sha = SHA256.Create();
        var hash = sha.ComputeHash(bytes);
        return "W/\"" + Convert.ToBase64String(hash) + "\"";
    }
}