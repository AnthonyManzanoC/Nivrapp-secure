using Nivra.Api.Domain;

namespace Nivra.Api.Services;

/// <summary>Notifies recipients after persistence without letting one transport suppress the others.</summary>
public static class MessageDeliveryDispatch
{
    private const int MaxConcurrentRealtimeSends = 8;

    public static async Task NotifyCommittedRealtimeAsync(MessageEnvelope message,
        Func<RecipientCiphertext, CancellationToken, Task> sendRealtime, ILogger logger, TimeSpan? sendBudget = null)
    {
        using var deadline = new CancellationTokenSource(sendBudget ?? TimeSpan.FromSeconds(2));
        // Persistence and durable push already succeeded. Closing the sending client must not
        // cancel delivery to the other party or turn that commit into a retryable HTTP error.
        try
        {
            ValueTask Send(RecipientCiphertext recipient, CancellationToken ct) => NotifyRealtimeAsync(message.Id, recipient, sendRealtime, logger, ct);
            var delivery = message.Recipients.Count <= MaxConcurrentRealtimeSends
                ? Task.WhenAll(message.Recipients.Select(recipient => Send(recipient, deadline.Token).AsTask()))
                : Parallel.ForEachAsync(message.Recipients,
                    new ParallelOptions { MaxDegreeOfParallelism = MaxConcurrentRealtimeSends, CancellationToken = deadline.Token }, Send);
            await delivery.WaitAsync(deadline.Token);
        }
        catch (OperationCanceledException) when (deadline.IsCancellationRequested)
        {
            logger.LogWarning("Realtime notification budget elapsed for persisted message {MessageId}; durable push and pending-message recovery remain available.", message.Id);
        }
    }

    public static async Task NotifyAsync(
        MessageEnvelope message,
        Func<RecipientCiphertext, CancellationToken, Task> sendRealtime,
        Func<string, CancellationToken, Task> sendPush,
        ILogger logger,
        CancellationToken cancellationToken)
    {
        // The message is already committed. A notification failure must not turn that successful
        // write into an HTTP failure, and other devices and push transports still need an attempt.
        foreach (var recipient in message.Recipients)
        {
            cancellationToken.ThrowIfCancellationRequested();
            await NotifyRealtimeAsync(message.Id, recipient, sendRealtime, logger, cancellationToken);
        }

        foreach (var userId in message.Recipients
            .Where(recipient => recipient.UserId != message.SenderUserId)
            .Select(recipient => recipient.UserId)
            .Distinct(StringComparer.Ordinal))
        {
            cancellationToken.ThrowIfCancellationRequested();
            try
            {
                await sendPush(userId, cancellationToken);
            }
            catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
            {
                throw;
            }
            catch (Exception exception)
            {
                logger.LogWarning(exception, "Push notification failed for persisted message {MessageId} and user {UserId}; other notifications will continue.", message.Id, userId);
            }
        }
    }

    private static async ValueTask NotifyRealtimeAsync(string messageId, RecipientCiphertext recipient,
        Func<RecipientCiphertext, CancellationToken, Task> sendRealtime, ILogger logger, CancellationToken ct)
    {
        try { await sendRealtime(recipient, ct); }
        catch (OperationCanceledException) when (ct.IsCancellationRequested) { throw; }
        catch (Exception exception)
        {
            logger.LogWarning(exception, "Realtime notification failed for persisted message {MessageId} and device {DeviceId}; other notifications will continue.", messageId, recipient.DeviceId);
        }
    }
}
