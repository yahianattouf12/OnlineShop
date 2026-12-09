using Prometheus;
using Shop.Messaging.Observability;

namespace Shop.Api.Common.Observability;

/// <summary>
/// Requirement 6: what happens inside the API can be seen from outside.
///  * Logs: one JSON object per line, with the correlation ID (JsonLogFormatter in Shop.Messaging).
///  * Correlation ID: taken from nginx (X-Correlation-ID) or made here, kept for the whole request, sent back.
///  * Metrics: GET /metrics in the Prometheus text format (prometheus-net). Prometheus reads it every 5 seconds.
/// </summary>
public static class ObservabilitySetup
{
    public static WebApplicationBuilder AddObservability(this WebApplicationBuilder builder)
    {
        builder.Logging.AddJsonLogs(service: "api");

        // prometheus-net also publishes dozens of .NET internal counters (QUIC, sockets, ...): 144 metric families,
        // 660 lines per copy. We keep the request metrics plus the process ones (memory, CPU, threads) and drop the rest:
        // Prometheus stores less, and /metrics stays readable.
        Metrics.SuppressDefaultMetrics(new SuppressDefaultMetricOptions
        {
            SuppressEventCounters = true,
            SuppressMeters = true,
            SuppressDebugMetrics = true,
        });

        // Every metric of this copy gets the label instance_name="<container ID>" (the same as X-Instance), so the
        // dashboard can show requests per copy.
        Metrics.DefaultRegistry.SetStaticLabels(new Dictionary<string, string>
        {
            ["instance_name"] = Environment.MachineName,
        });
        return builder;
    }

    /// <summary>Right after UseScaling: the correlation ID must exist before anything logs.</summary>
    public static IApplicationBuilder UseObservability(this IApplicationBuilder app)
    {
        app.Use(async (context, next) =>
        {
            var sent = context.Request.Headers[Correlation.Header].ToString();
            Correlation.Current = Correlation.IsValid(sent) ? sent : Correlation.NewId();
            context.Response.OnStarting(() =>
            {
                // The browser (and the TA) can read it, then search the logs for it.
                context.Response.Headers[Correlation.Header] = Correlation.Current;
                return Task.CompletedTask;
            });
            await next();
        });

        // Counts every request and measures how long it took: http_request_duration_seconds{code, method, controller,
        // action}. A histogram (buckets), so Prometheus can compute the p95, not only the average.
        app.UseHttpMetrics();
        return app;
    }
}
