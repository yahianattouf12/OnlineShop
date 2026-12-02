using Microsoft.AspNetCore.HttpOverrides;
using StackExchange.Redis;

namespace Shop.Api.Common.Scaling;

/// <summary>
/// Requirement 5: the API runs as 3 copies (instances) behind nginx, the load balancer.
/// Anything one copy keeps for itself (memory, files) is invisible to the other two, so shared things live in
/// shared services: PostgreSQL, Redis, RabbitMQ.
/// </summary>
public static class ScalingSetup
{
    /// <summary>The response header that says which copy answered.</summary>
    public const string InstanceHeader = "X-Instance";

    /// <summary>This copy's name: in Docker, the container's hostname (its short ID, as in "docker ps").</summary>
    public static readonly string InstanceName = Environment.MachineName;

    public static IServiceCollection AddScaling(this IServiceCollection services, IConfiguration configuration)
    {
        // Behind nginx, every request comes FROM nginx: RemoteIpAddress would be nginx's address for every user.
        // nginx puts the real address in X-Forwarded-For; this makes ASP.NET Core use it.
        services.Configure<ForwardedHeadersOptions>(options =>
        {
            options.ForwardedHeaders = ForwardedHeaders.XForwardedFor | ForwardedHeaders.XForwardedProto;
            // By default only a proxy on localhost is trusted. Ours is another container: trust the Docker network.
            // Safe because the API has no port of its own any more: only nginx can reach it.
            options.KnownIPNetworks.Clear();
            options.KnownProxies.Clear();
        });

        // One Redis connection for the whole copy (thread-safe, meant to be shared). abortConnect=false (in the
        // connection string): the API starts even if Redis is down, and connects when it is back.
        var redis = configuration.GetConnectionString("Redis")
            ?? throw new InvalidOperationException("Set ConnectionStrings:Redis (in Docker: ConnectionStrings__Redis).");
        services.AddSingleton<IConnectionMultiplexer>(_ => ConnectionMultiplexer.Connect(redis));

        return services;
    }

    /// <summary>Must run first: everything after it (the login limit, the logs) sees the user's real address.</summary>
    public static IApplicationBuilder UseScaling(this IApplicationBuilder app)
    {
        app.UseForwardedHeaders();

        // Every answer says which copy made it. The load-balancing proof counts this header.
        // OnStarting: added at the last moment, just before the answer leaves. Set earlier, it would be lost on
        // error answers (401, 500, ...), because the error handler clears the headers.
        app.Use(async (context, next) =>
        {
            context.Response.OnStarting(() =>
            {
                context.Response.Headers[InstanceHeader] = InstanceName;
                return Task.CompletedTask;
            });
            await next();
        });

        return app;
    }
}