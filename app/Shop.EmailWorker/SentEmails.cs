using StackExchange.Redis;

namespace Shop.EmailWorker;

/// <summary>
/// Requirement 5: 3 workers read the same queue, and RabbitMQ delivers "at least once". The same order can arrive
/// twice: the outbox published it again after a crash, or a worker sent the email but died before its ack.
/// This remembers, in Redis (shared by the 3 workers), which order confirmations are already sent.
///   shop:email:order-confirmation:{orderId} = "sending" (one worker has it, for 2 minutes at most) or "sent"
/// </summary>
public class SentEmails
{
    public enum Claim
    {
        /// <summary>Nobody sent it yet: this worker sends it now.</summary>
        Mine,
        /// <summary>Already sent: a duplicate, just ack it.</summary>
        AlreadySent,
        /// <summary>Another worker is sending it right now: put it back and look again later.</summary>
        OtherWorker,
    }

    // If a worker dies while sending, its "sending" mark disappears after this, and the message can be sent again.
    // Longer than all the retries together (2 + 5 + 10 s plus the SMTP timeouts).
    private static readonly TimeSpan SendingLifetime = TimeSpan.FromMinutes(2);
    private static readonly TimeSpan SentLifetime = TimeSpan.FromDays(7);

    // Numbers for the Scaling checks page (read by the API: ScalingChecksController).
    private const string SentByKey = "shop:email:sent-by";
    private const string DuplicatesKey = "shop:email:duplicates-skipped";

    private readonly IConnectionMultiplexer _redis;
    private readonly ILogger<SentEmails> _logger;

    public SentEmails(IConnectionMultiplexer redis, ILogger<SentEmails> logger)
    {
        _redis = redis;
        _logger = logger;
    }

    private static string KeyFor(Guid orderId) => $"shop:email:order-confirmation:{orderId}";

    public async Task<Claim> TryClaimAsync(Guid orderId)
    {
        try
        {
            var db = _redis.GetDatabase();
            // SET ... NX is atomic: if two workers try at the same moment, only one gets true.
            if (await db.StringSetAsync(KeyFor(orderId), "sending", SendingLifetime, When.NotExists))
                return Claim.Mine;

            if (await db.StringGetAsync(KeyFor(orderId)) == "sent")
            {
                await db.StringIncrementAsync(DuplicatesKey);
                return Claim.AlreadySent;
            }
            return Claim.OtherWorker;
        }
        catch (Exception e) when (e is RedisException or RedisTimeoutException)
        {
            // Redis is down: send anyway. A rare duplicate email is better than a lost one.
            _logger.LogWarning(e, "Redis is not answering; sending the email for order {OrderId} without the duplicate check", orderId);
            return Claim.Mine;
        }
    }

    public async Task MarkSentAsync(Guid orderId)
    {
        try
        {
            var db = _redis.GetDatabase();
            await db.StringSetAsync(KeyFor(orderId), "sent", SentLifetime);
            await db.HashIncrementAsync(SentByKey, Environment.MachineName); // which worker sent it
        }
        catch (Exception e) when (e is RedisException or RedisTimeoutException)
        {
            _logger.LogWarning(e, "Could not mark the email for order {OrderId} as sent in Redis", orderId);
        }
    }

    /// <summary>The send failed for good (the message goes to the DLQ): let it be sent again if it comes back.</summary>
    public async Task ReleaseAsync(Guid orderId)
    {
        try
        {
            await _redis.GetDatabase().KeyDeleteAsync(KeyFor(orderId));
        }
        catch (Exception e) when (e is RedisException or RedisTimeoutException)
        {
            _logger.LogWarning(e, "Could not release the email for order {OrderId} in Redis", orderId);
        }
    }
}