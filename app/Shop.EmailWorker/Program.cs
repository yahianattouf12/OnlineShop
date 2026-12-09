using Shop.EmailWorker;
using Shop.Messaging;
using Shop.Messaging.Observability;
using StackExchange.Redis;

// Requirement 4: a separate program (its own container) that only sends the order confirmation emails.
// It can be stopped and started without touching the shop: the messages wait in RabbitMQ.
var builder = Host.CreateApplicationBuilder(args);
builder.Logging.AddJsonLogs(service: "email-worker"); // Requirement 6: one JSON object per log line

builder.Services.Configure<RabbitMqOptions>(builder.Configuration.GetSection(RabbitMqOptions.SectionName));

// A missing SMTP host or sender stops the worker at startup, not at the first email.
builder.Services.AddOptions<SmtpOptions>()
    .Bind(builder.Configuration.GetSection(SmtpOptions.SectionName))
    .ValidateDataAnnotations()
    .ValidateOnStart();

builder.Services.AddSingleton<EmailSender>();
// Requirement 5: Redis, shared by the 3 workers, remembers which order emails are already sent (no duplicates).
var redis = builder.Configuration.GetConnectionString("Redis")
    ?? throw new InvalidOperationException("Set ConnectionStrings:Redis (in Docker: ConnectionStrings__Redis).");
builder.Services.AddSingleton<IConnectionMultiplexer>(_ => ConnectionMultiplexer.Connect(redis));
builder.Services.AddSingleton<SentEmails>();
builder.Services.AddHostedService<OrderEmailConsumer>();

builder.Build().Run();
