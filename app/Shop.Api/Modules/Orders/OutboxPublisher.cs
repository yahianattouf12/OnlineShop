using System.Text;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Options;
using RabbitMQ.Client;
using Shop.Messaging;
using Shop.Messaging.Observability;

namespace Shop.Api.Modules.Orders;

/// <summary>
/// Requirement 4: runs in the background of the API and moves saved outbox messages to RabbitMQ.
/// A message is marked as published only after RabbitMQ confirms it has stored it (publisher confirms).
/// If RabbitMQ is down, nothing is lost: the messages wait in the database and go out when it is back.
/// </summary>
public class OutboxPublisher : BackgroundService
{
    private static readonly TimeSpan PollInterval = TimeSpan.FromSeconds(1);
    private static readonly TimeSpan RetryDelay = TimeSpan.FromSeconds(5);
    private const int BatchSize = 50;

    private readonly IServiceScopeFactory _scopes;
    private readonly RabbitMqOptions _options;
    private readonly ILogger<OutboxPublisher> _logger;

    private IConnection? _connection;
    private IChannel? _channel;

    public OutboxPublisher(IServiceScopeFactory scopes, IOptions<RabbitMqOptions> options, ILogger<OutboxPublisher> logger)
    {
        _scopes = scopes;
        _options = options.Value;
        _logger = logger;
    }

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        while (!stoppingToken.IsCancellationRequested)
        {
            try
            {
                var published = await PublishBatchAsync(stoppingToken);
                if (published == BatchSize)
                    continue; // a full batch: there may be more waiting, so go again at once
                await Task.Delay(PollInterval, stoppingToken);
            }
            catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested)
            {
                break; // the API is shutting down
            }
            catch (Exception e)
            {
                // RabbitMQ is down, or the database is: try again later. The messages stay in the outbox.
                _logger.LogWarning(e, "Could not publish the outbox to RabbitMQ; trying again in {Delay}", RetryDelay);
                await CloseAsync();
                await Task.Delay(RetryDelay, stoppingToken);
            }
        }

        await CloseAsync();
    }

    private async Task<int> PublishBatchAsync(CancellationToken ct)
    {
        // A BackgroundService lives as long as the app, but a DbContext must live short: one scope per batch.
        using var scope = _scopes.CreateScope();
        // The same settings as the normal OrdersDbContext, but without EF's SQL log: this query runs every second,
        // and its log lines would bury everything else (and break the "count the SQL queries" checks of Requirement 3).
        var options = new DbContextOptionsBuilder<OrdersDbContext>(
                scope.ServiceProvider.GetRequiredService<DbContextOptions<OrdersDbContext>>())
            .UseLoggerFactory(NullLoggerFactory.Instance)
            .Options;
        await using var db = new OrdersDbContext(options);

        // Requirement 5: the API runs as 3 copies, and each copy runs this publisher. Without a lock, all 3 read the
        // same new rows in the same second and each publishes them: 2 or 3 emails for one order.
        // FOR UPDATE locks the rows we take until the transaction ends; SKIP LOCKED makes the other copies skip
        // those rows (no waiting) and take the next ones. So every message is taken by exactly one copy.
        await using var transaction = await db.Database.BeginTransactionAsync(ct);
        var messages = await db.OutboxMessages
            .FromSql($"""
                SELECT * FROM orders."OutboxMessages"
                WHERE "PublishedAt" IS NULL
                ORDER BY "CreatedAt"
                LIMIT {BatchSize}
                FOR UPDATE SKIP LOCKED
                """)
            .ToListAsync(ct);
        if (messages.Count == 0)
            return 0; // nothing to do; the transaction is rolled back when it is disposed

        var channel = await GetChannelAsync(ct);
        foreach (var message in messages)
        {
            // Requirement 6: the correlation ID of the request that placed the order (saved in the event). It goes
            // on the RabbitMQ message (CorrelationId, a standard property) and on this log line.
            Correlation.Current = CorrelationIdOf(message.Payload);
            var properties = new BasicProperties
            {
                Persistent = true, // RabbitMQ writes it to disk: it survives a RabbitMQ restart
                MessageId = message.Id.ToString(),
                Type = message.Type,
                ContentType = "application/json",
                CorrelationId = Correlation.Current,
            };

            // Publisher confirms are on (see GetChannelAsync), so this waits until RabbitMQ has the message,
            // and throws if RabbitMQ refuses it or no queue takes it (mandatory: true).
            await channel.BasicPublishAsync(Topology.Exchange, message.Type, mandatory: true, properties,
                Encoding.UTF8.GetBytes(message.Payload), ct);

            // Saved after every message (inside the transaction). If the API crashes before the commit, the rows are
            // unlocked and sent again next time: "at least once". The worker must therefore cope with a duplicate.
            message.PublishedAt = DateTime.UtcNow;
            await db.SaveChangesAsync(ct);
            _logger.LogInformation("Published {Type} {MessageId} to RabbitMQ", message.Type, message.Id);
        }

        Correlation.Current = null; // the next batch's lines belong to no request

        // Only now the other copies can see these rows again (already marked as published).
        await transaction.CommitAsync(ct);
        return messages.Count;
    }

    private async Task<IChannel> GetChannelAsync(CancellationToken ct)
    {
        if (_channel is { IsOpen: true })
            return _channel;

        await CloseAsync();
        _connection = await _options.CreateFactory("shop-api (outbox)").CreateConnectionAsync(ct);
        _channel = await _connection.CreateChannelAsync(
            new CreateChannelOptions(publisherConfirmationsEnabled: true, publisherConfirmationTrackingEnabled: true),
            ct);
        await Topology.DeclareAsync(_channel, ct);
        _logger.LogInformation("Connected to RabbitMQ at {Host}", _options.Host);
        return _channel;
    }

    private async Task CloseAsync()
    {
        try
        {
            if (_channel is not null) await _channel.DisposeAsync();
            if (_connection is not null) await _connection.DisposeAsync();
        }
        catch (Exception e)
        {
            _logger.LogDebug(e, "Error while closing the RabbitMQ connection");
        }
        finally
        {
            _channel = null;
            _connection = null;
        }
    }

    /// <summary>The "correlationId" field of an event's JSON, if it has a valid one.</summary>
    private static string? CorrelationIdOf(string payload)
    {
        try
        {
            using var json = System.Text.Json.JsonDocument.Parse(payload);
            return json.RootElement.TryGetProperty("correlationId", out var id) && Correlation.IsValid(id.GetString())
                ? id.GetString()
                : null;
        }
        catch (System.Text.Json.JsonException)
        {
            return null; // e.g. the broken test message of the Queue checks page
        }
    }
}
