using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.Mvc.Filters;
using StackExchange.Redis;

namespace Shop.Api.Common.Security;

public static class RateLimitingSetup
{
    /// <summary>Put [ServiceFilter&lt;LoginRateLimitFilter&gt;] on the login endpoint.</summary>
    public static IServiceCollection AddLoginRateLimiting(this IServiceCollection services)
    {
        services.AddScoped<LoginRateLimitFilter>();
        return services;
    }
}

/// <summary>
/// Brute-force protection: each IP address may try to log in 5 times per minute; the 6th try gets
/// 429 Too Many Requests until the minute is over.
/// Requirement 5: the counter lives in Redis, not in this copy's memory. With 3 copies behind nginx, a counter in
/// memory would give every copy its own 5, so an attacker would get 15 tries per minute.
/// </summary>
public class LoginRateLimitFilter : IAsyncActionFilter
{
    private const int PermitLimit = 5;
    private static readonly TimeSpan Window = TimeSpan.FromMinutes(1);

    private readonly IConnectionMultiplexer _redis;
    private readonly ILogger<LoginRateLimitFilter> _logger;

    public LoginRateLimitFilter(IConnectionMultiplexer redis, ILogger<LoginRateLimitFilter> logger)
    {
        _redis = redis;
        _logger = logger;
    }

    public async Task OnActionExecutionAsync(ActionExecutingContext context, ActionExecutionDelegate next)
    {
        // The real address of the user (UseForwardedHeaders has already replaced nginx's address with it).
        var ip = context.HttpContext.Connection.RemoteIpAddress?.ToString() ?? "unknown";
        var key = $"shop:login-limit:{ip}";

        try
        {
            var db = _redis.GetDatabase();
            // INCR is atomic: two copies counting at the same moment never lose a try.
            var tries = await db.StringIncrementAsync(key);
            // The first try starts the minute. HasNoExpiry: later tries do not move the end of the minute.
            await db.KeyExpireAsync(key, Window, ExpireWhen.HasNoExpiry);

            if (tries > PermitLimit)
            {
                var wait = await db.KeyTimeToLiveAsync(key) ?? Window;
                context.HttpContext.Response.Headers.RetryAfter = ((int)Math.Ceiling(wait.TotalSeconds)).ToString();
                context.Result = new ObjectResult(new ProblemDetails
                {
                    Status = StatusCodes.Status429TooManyRequests,
                    Title = "Too many requests",
                    Detail = "Too many login attempts. Please wait a minute and try again.",
                })
                { StatusCode = StatusCodes.Status429TooManyRequests };
                return; // the login itself does not run
            }
        }
        catch (Exception e) when (e is RedisException or RedisTimeoutException)
        {
            // Redis is down: let the login through (the shop keeps working), and say so in the log.
            _logger.LogWarning(e, "Login limit skipped: Redis is not answering");
        }

        await next();
    }
}