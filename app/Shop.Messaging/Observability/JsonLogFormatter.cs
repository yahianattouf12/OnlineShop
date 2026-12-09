using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Logging.Console;
using Microsoft.Extensions.Options;

namespace Shop.Messaging.Observability;

public class JsonLogFormatterOptions : ConsoleFormatterOptions
{
    /// <summary>Which program wrote the line: "api" or "email-worker".</summary>
    public string Service { get; set; } = "unknown";
}

/// <summary>
/// Requirement 6: every log line is ONE JSON object, so it can be searched and filtered by any field
/// (in Grafana: {service="app"} | json | correlation_id="..."). For example:
///   {"time":"...","level":"info","service":"api","instance":"09b821ba8a55","category":"OrdersService",
///    "message":"Order 3f2a... created for user 7c1d...","correlation_id":"a1b2c3...","order_id":"3f2a...","user_id":"7c1d..."}
/// The named values of the message ({OrderId}, {UserId}) become their own fields (order_id, user_id).
/// Secrets never get in: fields named like a password, token or secret are replaced by "[REDACTED]", e-mail
/// addresses are shortened (n***@test.local), and anything that looks like a JWT is removed from the text.
/// </summary>
public sealed partial class JsonLogFormatter : ConsoleFormatter
{
    public const string FormatterName = "shop-json";

    private readonly JsonLogFormatterOptions _options;
    private static readonly string Instance = Environment.MachineName;

    public JsonLogFormatter(IOptions<JsonLogFormatterOptions> options) : base(FormatterName) => _options = options.Value;

    public override void Write<TState>(in LogEntry<TState> logEntry, IExternalScopeProvider? scopeProvider, TextWriter textWriter)
    {
        var message = logEntry.Formatter?.Invoke(logEntry.State, logEntry.Exception);
        if (message is null && logEntry.Exception is null)
            return;

        // The named values of the message, e.g. {OrderId} -> "order_id". "{OriginalFormat}" is the template itself.
        var fields = new List<(string Name, object? Value)>();
        if (logEntry.State is IReadOnlyList<KeyValuePair<string, object?>> values)
        {
            foreach (var (key, value) in values)
            {
                if (key == "{OriginalFormat}")
                    continue;
                var name = SnakeCase(key);
                var safe = Protect(name, value);
                if (message is not null && value is string { Length: > 0 } text && !ReferenceEquals(safe, value))
                    message = message.Replace(text, safe?.ToString()); // the same value inside the text
                fields.Add((name, safe));
            }
        }

        using var buffer = new MemoryStream();
        using (var json = new Utf8JsonWriter(buffer))
        {
            json.WriteStartObject();
            json.WriteString("time", DateTime.UtcNow.ToString("O"));
            json.WriteString("level", LevelName(logEntry.LogLevel));
            json.WriteString("service", _options.Service);
            json.WriteString("instance", Instance);
            json.WriteString("category", ShortCategory(logEntry.Category));
            json.WriteString("message", RemoveJwts(message ?? ""));
            if (Correlation.Current is { } id)
                json.WriteString("correlation_id", id);
            foreach (var (name, value) in fields)
            {
                if (name is "time" or "level" or "service" or "instance" or "category" or "message" or "correlation_id")
                    continue; // never overwrite the fixed fields
                json.WritePropertyName(name);
                WriteValue(json, value);
            }
            if (logEntry.Exception is { } e)
            {
                json.WriteString("error_type", e.GetType().Name);
                json.WriteString("error", RemoveJwts(e.ToString()));
            }
            json.WriteEndObject();
        }
        textWriter.WriteLine(Encoding.UTF8.GetString(buffer.ToArray()));
    }

    private static void WriteValue(Utf8JsonWriter json, object? value)
    {
        switch (value)
        {
            case null: json.WriteNullValue(); break;
            case bool b: json.WriteBooleanValue(b); break;
            case int or long or short or byte: json.WriteNumberValue(Convert.ToInt64(value)); break;
            case double or float or decimal: json.WriteNumberValue(Convert.ToDouble(value)); break;
            default: json.WriteStringValue(RemoveJwts(value.ToString() ?? "")); break;
        }
    }

    /// <summary>Fields that must never be readable in the logs.</summary>
    private static object? Protect(string name, object? value)
    {
        if (SecretName().IsMatch(name))
            return "[REDACTED]";
        if (name.Contains("email") && value is string email)
            return MaskEmail(email);
        return value;
    }

    /// <summary>nattouf@test.local -> n***@test.local: enough to tell customers apart, not enough to write to them.</summary>
    private static string MaskEmail(string email)
    {
        var at = email.IndexOf('@');
        return at <= 0 ? "***" : $"{email[0]}***{email[at..]}";
    }

    private static string RemoveJwts(string text) => Jwt().Replace(text, "[REDACTED-JWT]");

    private static string SnakeCase(string name) => UpperCase().Replace(name, "$1_$2").ToLowerInvariant();

    private static string ShortCategory(string category) => category[(category.LastIndexOf('.') + 1)..];

    private static string LevelName(LogLevel level) => level switch
    {
        LogLevel.Trace => "trace",
        LogLevel.Debug => "debug",
        LogLevel.Information => "info",
        LogLevel.Warning => "warn",
        LogLevel.Error => "error",
        LogLevel.Critical => "fatal",
        _ => "none",
    };

    [GeneratedRegex("password|passwd|token|secret|authorization|api_?key|cookie", RegexOptions.IgnoreCase)]
    private static partial Regex SecretName();

    // A JWT: three base64url parts separated by dots, the first two start with "eyJ" ({" in base64).
    [GeneratedRegex(@"eyJ[A-Za-z0-9_-]{5,}\.eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]+")]
    private static partial Regex Jwt();

    [GeneratedRegex("([a-z0-9])([A-Z])")]
    private static partial Regex UpperCase();
}

public static class JsonLoggingSetup
{
    /// <summary>Console logs as one JSON object per line (instead of the default text). Call it from Program.cs.</summary>
    public static ILoggingBuilder AddJsonLogs(this ILoggingBuilder logging, string service)
    {
        logging.ClearProviders(); // no second (text) copy of each line
        logging.AddConsole(options => options.FormatterName = JsonLogFormatter.FormatterName);
        logging.AddConsoleFormatter<JsonLogFormatter, JsonLogFormatterOptions>(options => options.Service = service);
        return logging;
    }
}