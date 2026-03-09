using System;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Routing;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;

namespace Jellyfin.SyncPlayVocal;

internal static class VocalHost
{
    private static IHost? _host;

    public static void Start(ILogger logger)
    {
        if (_host is not null) return;

        logger.LogInformation("Starting SyncPlay Vocal SignalR host…");

        _host = Host.CreateDefaultBuilder()
            .ConfigureWebHostDefaults(webBuilder =>
            {
                webBuilder
                    .UseKestrel()
                    .UseUrls("http://localhost:8097")
                    .ConfigureServices(services =>
                    {
                        services.AddSignalR();

                        // CORS strict : seulement les origines Jellyfin attendues
                        services.AddCors(options =>
                        {
                            options.AddPolicy("SyncPlayVocalCors", policy =>
                            {
                                policy
                                    .WithOrigins(
                                        "PLACEYOUR_DOMAIN_HERE",
                                        "http://localhost:8096",
                                        "http://localhost:8096"
                                    )
                                    .AllowAnyHeader()
                                    .AllowAnyMethod()
                                    .AllowCredentials();
                            });
                        });
                    })
                    .Configure(app =>
                    {
                        app.Use(async (ctx, next) =>
                        {
                            try
                            {
                                await next();
                            }
                            catch (Exception ex)
                            {
                                try
                                {
                                    var log = ctx.RequestServices
                                        .GetRequiredService<ILoggerFactory>()
                                        .CreateLogger("SyncPlayVocalHost");
                                    log.LogError(ex, "Unhandled exception on {Method} {Path}", ctx.Request.Method, ctx.Request.Path);
                                }
                                catch { }

                                if (!ctx.Response.HasStarted)
                                {
                                    ctx.Response.StatusCode = StatusCodes.Status500InternalServerError;
                                    await ctx.Response.WriteAsync($"SyncPlayVocalHost error: {ex.GetType().Name} - {ex.Message}");
                                }
                            }
                        });

                        app.UseRouting();
                        app.UseCors("SyncPlayVocalCors");

                        app.UseEndpoints(endpoints =>
                        {
                            endpoints.MapHub<SignalR.SyncPlayVocalHub>("/syncplayvocalhub");
                        });
                    });
            })
            .Build();

        _host.Start();

        logger.LogInformation("SyncPlay Vocal SignalR host is listening on localhost:8097");
    }

    public static void Stop()
    {
        _host?.Dispose();
        _host = null;
    }
}