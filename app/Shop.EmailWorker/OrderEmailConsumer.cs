using System.Text.Json;
using Microsoft.Extensions.Options;
using RabbitMQ.Client;
using RabbitMQ.Client.Events;
using RabbitMQ.Client.Exceptions;
using Shop.Messaging;
using Shop.Messaging.Observability;

namespace Shop.EmailWorker;

/// <summary>
/// Requirement 4, the worker: takes "order.created" messages from RabbitMQ and sends the confirmation email.
/// Nothing is lost:
///  * ack only AFTER the email is sent. If the worker stops or crashes before that, RabbitMQ gives the
///    message to the worker again when it is back.
///  * a failed send is tried again (3 more times, waiting longer each time).
///  * a message that still fails, or cannot even be read, is rejected without requeue: RabbitMQ moves it,
///    through the dead-letter exchange, to the DLQ. It does not block the queue, and it is not deleted.
/// </summary>
public class OrderEmailConsumer : BackgroundService
{
    private static readonly TimeSpan[] RetryDelays = [TimeSpan.FromSeconds(2), TimeSpan.FromSeconds(5), TimeSpan.FromSeconds(10)];

    private readonly RabbitMqOptions _rabbit;
    private readonly EmailSender _emails;
    private readonly SentEmails _sentEmails;
    private readonly ILogger<OrderEmailConsumer> _logger;

    public OrderEmailConsumer(IOptions<RabbitMqOptions> rabbit, EmailSender emails, SentEmails sentEmails,
        ILogger<OrderEmailConsumer> logger)
    {
        _rabbit = rabbit.Value;
        _emails = emails;
        _sentEmails = sentEmails;
        _logger = logger;
    }

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        await using var connection = await ConnectAsync(stoppingToken);
        await using var channel = await connection.CreateChannelAsync(cancellationToken: stoppingToken);
        await Topology.DeclareAsync(channel, stoppingToken);

        // prefetch 1: RabbitMQ gives us ONE message at a time and the next only after the ack. So an unsent
        // email is never sitting in this worker's memory while others wait; they stay safe in the queue.
        await channel.BasicQosAsync(prefetchSize: 0, prefetchCount: 1, global: false, stoppingToken);

        var consumer = new AsyncEventingBasicConsumer(channel);
        consumer.ReceivedAsync += (_, delivery) => HandleAsync(channel, delivery, stoppingToken);

        // autoAck: false is the key line: the message is deleted only when WE say so (BasicAckAsync).
        await channel.BasicConsumeAsync(Topology.EmailQueue, autoAck: false, consumer, stoppingToken);
        _logger.LogInformation("Waiting for messages on {Queue}", Topology.EmailQueue);

        try
        {
            await Task.Delay(Timeout.Infinite, stoppingToken); // the consumer does the work; we just stay alive
        }
        catch (OperationCanceledException)
        {
            _logger.LogInformation("Stopping. Messages not acked yet go back to the queue.");
        }
    }

    private async Task HandleAsync(IChannel channel, BasicDeliverEventArgs delivery, CancellationToken stoppingToken)
    {
        // Requirement 6: the correlation ID that came with the message: every log line about it carries it.
        var sent = delivery.BasicProperties.CorrelationId;
        Correlation.Current = Correlation.IsValid(sent) ? sent : null;
        
        OrderCreatedEvent? order = null;
        try
        {
            order = JsonSerializer.Deserialize<OrderCreatedEvent>(delivery.Body.Span, MessageJson.Options);
        }
        catch (JsonException e)
        {
            _logger.LogError(e, "Message {MessageId} is not valid JSON", delivery.BasicProperties.MessageId);
        }

        // Valid JSON is not enough: {"test":1} is valid JSON but not an order. Without an address or items
        // there is nothing to send, and trying again would fail the same way: straight to the DLQ.
        if (order is null || string.IsNullOrWhiteSpace(order.CustomerEmail) || order.Items is null)
        {
            _logger.LogError("Message {MessageId} is not a valid order.created event; moving it to the DLQ",
                delivery.BasicProperties.MessageId);
            await channel.BasicNackAsync(delivery.DeliveryTag, multiple: false, requeue: false, CancellationToken.None);
            return;
        }

        // Requirement 5: 3 workers, "at least once" delivery: make sure each order gets ONE confirmation email.
        switch (await _sentEmails.TryClaimAsync(order.OrderId))
        {
            case SentEmails.Claim.AlreadySent:
                _logger.LogInformation("Email for order {OrderId} was already sent; duplicate message skipped", order.OrderId);
                await channel.BasicAckAsync(delivery.DeliveryTag, multiple: false, CancellationToken.None);
                return;
            case SentEmails.Claim.OtherWorker:
                // Another worker is sending it right now. Wait a moment, then put it back in the queue: if that worker
                // finishes, this copy is skipped next time; if it died, its mark expires and this one is sent.
                await Task.Delay(TimeSpan.FromSeconds(1), stoppingToken);
                await channel.BasicNackAsync(delivery.DeliveryTag, multiple: false, requeue: true, CancellationToken.None);
                return;
        }

        for (var attempt = 1; ; attempt++)
        {
            try
            {
                await _emails.SendOrderConfirmationAsync(order, stoppingToken);
                await _sentEmails.MarkSentAsync(order.OrderId); // before the ack: a redelivery after this is skipped

                // Only now: "done, delete it". CancellationToken.None: the email is out, so the ack must go too.
                await channel.BasicAckAsync(delivery.DeliveryTag, multiple: false, CancellationToken.None);
                _logger.LogInformation("Email for order {OrderId} sent to {Email} (attempt {Attempt}{Redelivered})",
                    order.OrderId, order.CustomerEmail, attempt, delivery.Redelivered ? ", redelivered" : "");
                return;
            }
            catch (Exception e) when (e is not OperationCanceledException)
            {
                if (attempt > RetryDelays.Length)
                {
                    _logger.LogError(e, "Email for order {OrderId} failed {Attempts} times; moving it to the DLQ",
                        order.OrderId, attempt);
                    await _sentEmails.ReleaseAsync(order.OrderId); // if it is moved back from the DLQ, it may be sent
                    await channel.BasicNackAsync(delivery.DeliveryTag, multiple: false, requeue: false, CancellationToken.None);
                    return;
                }

                // Requirement 5: 3 workers can fail at the same moment (the mail service allows only so many emails per
                // second). With the same delays they would all try again at the same moment and fail again.
                // A random extra wait (jitter, up to 1 s per attempt) spreads the retries out.
                var delay = RetryDelays[attempt - 1] + TimeSpan.FromMilliseconds(Random.Shared.Next(0, 1000 * attempt));
                _logger.LogWarning("Email for order {OrderId} failed (attempt {Attempt}: {Error}); trying again in {Delay}",
                    order.OrderId, attempt, e.Message, delay);
                // If the worker is stopped during this wait, the message is not acked, so it goes back to the queue.
                await Task.Delay(delay, stoppingToken);
            }
        }
    }

    /// <summary>When everything starts together, RabbitMQ may not be ready yet: keep trying.</summary>
    private async Task<IConnection> ConnectAsync(CancellationToken ct)
    {
        while (true)
        {
            try
            {
                var connection = await _rabbit.CreateFactory("shop-email-worker").CreateConnectionAsync(ct);
                _logger.LogInformation("Connected to RabbitMQ at {Host}", _rabbit.Host);
                return connection;
            }
            catch (BrokerUnreachableException e)
            {
                _logger.LogWarning("RabbitMQ is not reachable yet ({Error}); trying again in 5 s", e.Message);
                await Task.Delay(TimeSpan.FromSeconds(5), ct);
            }
        }
    }
}
