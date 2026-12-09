using System.Text.RegularExpressions;

namespace Shop.Messaging.Observability;

/// <summary>
/// Requirement 6: the correlation ID, one ID that follows a request everywhere: nginx creates it, the API keeps it,
/// gRPC carries it to the inventory service, RabbitMQ carries it to the email worker, and every log line has it.
/// </summary>
public static partial class Correlation
{
    /// <summary>The HTTP header (nginx -> API, and back to the browser).</summary>
    public const string Header = "X-Correlation-ID";

    /// <summary>The gRPC metadata key (API -> inventory). gRPC keys are lower-case.</summary>
    public const string GrpcKey = "x-correlation-id";

    private static readonly AsyncLocal<string?> CurrentId = new();

    /// <summary>
    /// The ID of the work being done right now (this request, or this message). AsyncLocal: every request has its
    /// own value, even with many requests at the same time, and it follows "await" to other threads.
    /// </summary>
    public static string? Current
    {
        get => CurrentId.Value;
        set => CurrentId.Value = value;
    }

    /// <summary>A new ID: 32 hex characters, the same shape as nginx's $request_id.</summary>
    public static string NewId() => Guid.NewGuid().ToString("N");

    /// <summary>
    /// An ID from outside (a header, a message) is used only if it looks like an ID: letters, digits, '-' and '_',
    /// at most 64 characters. Anything else could break the log format or fill the logs, so we make a new one.
    /// </summary>
    public static bool IsValid(string? id) => id is not null && ValidId().IsMatch(id);

    [GeneratedRegex("^[A-Za-z0-9_-]{1,64}$")]
    private static partial Regex ValidId();
}