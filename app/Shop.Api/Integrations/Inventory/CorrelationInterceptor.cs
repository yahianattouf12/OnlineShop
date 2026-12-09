using Grpc.Core;
using Grpc.Core.Interceptors;
using Shop.Messaging.Observability;

namespace Shop.Api.Integrations.Inventory;

/// <summary>
/// Requirement 6: every gRPC call to the inventory service carries the correlation ID of the current request,
/// as gRPC metadata (gRPC's headers). The inventory service reads "x-correlation-id" and writes it in its logs.
/// An interceptor runs around every call of the client, so no call can forget it.
/// </summary>
public class CorrelationInterceptor : Interceptor
{
    public override AsyncUnaryCall<TResponse> AsyncUnaryCall<TRequest, TResponse>(
        TRequest request,
        ClientInterceptorContext<TRequest, TResponse> context,
        AsyncUnaryCallContinuation<TRequest, TResponse> continuation)
    {
        if (Correlation.Current is { } id)
        {
            var headers = context.Options.Headers ?? new Metadata();
            headers.Add(Correlation.GrpcKey, id);
            context = new ClientInterceptorContext<TRequest, TResponse>(
                context.Method, context.Host, context.Options.WithHeaders(headers));
        }
        return continuation(request, context);
    }
}