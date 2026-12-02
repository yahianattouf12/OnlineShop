using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using Microsoft.EntityFrameworkCore;
using Shop.Api.Common;
using Shop.Api.Common.Auth;
using Shop.Api.Common.Scaling;
using StackExchange.Redis;

namespace Shop.Api.Modules.Orders;

/// <summary>
/// Requirement 5, for the "Scaling checks" page (web/src/pages/ScalingChecksPage.tsx). Admins only.
/// Which copy answered, and what the 3 email workers did (they write their numbers to Redis: SentEmails.cs
/// in Shop.EmailWorker; this only reads them).
/// </summary>
[ApiController]
[Route(ApiRoutes.V1 + "/scaling-checks")]
[Authorize(Roles = Roles.Admin)]
public class ScalingChecksController : ControllerBase
{
    // The same names as in Shop.EmailWorker/SentEmails.cs.
    private const string SentByKey = "shop:email:sent-by";
    private const string DuplicatesKey = "shop:email:duplicates-skipped";

    private readonly IConnectionMultiplexer _redis;
    private readonly OrdersDbContext _db;

    public ScalingChecksController(IConnectionMultiplexer redis, OrdersDbContext db)
    {
        _redis = redis;
        _db = db;
    }

    public record EmailStats(Dictionary<string, long> SentBy, long DuplicatesSkipped);
    public record ScalingStatus(string Instance, bool RedisReachable, EmailStats? Emails);
    public record DuplicateResponse(Guid MessageId);

    [HttpGet("status")]
    public async Task<ScalingStatus> Status()
    {
        try
        {
            var db = _redis.GetDatabase();
            var sentBy = await db.HashGetAllAsync(SentByKey);
            var duplicates = await db.StringGetAsync(DuplicatesKey);
            var emails = new EmailStats(
                sentBy.ToDictionary(e => e.Name.ToString(), e => (long)e.Value),
                duplicates.HasValue ? (long)duplicates : 0);
            return new ScalingStatus(ScalingSetup.InstanceName, true, emails);
        }
        catch (Exception e) when (e is RedisException or RedisTimeoutException)
        {
            return new ScalingStatus(ScalingSetup.InstanceName, false, null);
        }
    }

    /// <summary>
    /// Development only: puts the order.created event of an order in the outbox a SECOND time, as if the outbox
    /// had published it twice (that really happens after a crash: "at least once"). A worker must skip it.
    /// </summary>
    [HttpPost("duplicate-event/{orderId:guid}")]
    public async Task<IActionResult> DuplicateEvent(Guid orderId, [FromServices] IWebHostEnvironment env, CancellationToken ct)
    {
        if (!env.IsDevelopment())
            return NotFound();

        // The payload is a jsonb column; ->> reads one field of it as text (see OrderCreatedEvent: "orderId").
        var original = await _db.OutboxMessages
            .FromSql($"""
                SELECT * FROM orders."OutboxMessages"
                WHERE "Payload"->>'orderId' = {orderId.ToString()}
                ORDER BY "CreatedAt"
                LIMIT 1
                """)
            .FirstOrDefaultAsync(ct);
        if (original is null)
            return NotFound();

        var copy = new OutboxMessage
        {
            Id = Guid.NewGuid(),
            Type = original.Type,
            Payload = original.Payload, // the same order, the same email address, the same items
            CreatedAt = DateTime.UtcNow,
        };
        _db.OutboxMessages.Add(copy);
        await _db.SaveChangesAsync(ct);
        return Accepted(new DuplicateResponse(copy.Id));
    }
}