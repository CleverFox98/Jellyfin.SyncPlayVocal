using System;
using System.Linq;
using System.Security.Claims;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;

namespace Jellyfin.SyncPlayVocal.Controllers;

[ApiController]
[Route("SyncPlayVocal/users")]
public class SyncPlayVocalUsersController : ControllerBase
{
    [Authorize]
    [HttpGet("me")]
    public IActionResult Me()
    {
        var userId = GetUserIdFromClaims();
        if (userId == Guid.Empty)
            return Unauthorized(new { error = "Unable to resolve user id" });

        var username =
            User?.Identity?.Name
            ?? User?.Claims?.FirstOrDefault(c => c.Type == ClaimTypes.Name)?.Value
            ?? $"user-{userId:N}";

        // Vérifie admin via claim (Jellyfin ajoute généralement role/claim)
        var isAdmin =
            User?.Claims?.Any(c =>
                c.Type.EndsWith("role", StringComparison.OrdinalIgnoreCase) &&
                c.Value.Contains("Administrator", StringComparison.OrdinalIgnoreCase)
            ) ?? false;

        var avatarUrl = $"/Users/{userId}/Images/Primary";

        return Ok(new
        {
            userId = userId.ToString("N"),
            username,
            isJellyfinAdmin = isAdmin,
            avatarUrl
        });
    }

    private Guid GetUserIdFromClaims()
    {
        var raw = User?.Claims?.FirstOrDefault(c =>
                c.Type == ClaimTypes.NameIdentifier ||
                c.Type.EndsWith("/nameidentifier", StringComparison.OrdinalIgnoreCase))
            ?.Value;

        return Guid.TryParse(raw, out var g) ? g : Guid.Empty;
    }
}