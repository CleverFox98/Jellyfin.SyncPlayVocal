using Microsoft.AspNetCore.Mvc;

namespace Jellyfin.SyncPlayVocal.Controllers;

[ApiController]
[Route("SyncPlayVocal")]
public class SyncPlayVocalController : ControllerBase
{
    [HttpGet("ping")]
    public IActionResult Ping()
        => Ok(new { status = "ok" });
}
