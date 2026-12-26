using System.Linq.Expressions;
using System.Text.Json;
using Microsoft.EntityFrameworkCore;
using Nivra.Api.Domain;
using Nivra.Api.Infrastructure;

namespace Nivra.Api.Services;

public enum MessagePushDelivery { Sent, Retry, Discard }

public static class MessagePushOutbox
{
    public static readonly TimeSpan Lifetime = TimeSpan.FromDays(1);
    public static readonly TimeSpan LeaseLifetime = TimeSpan.FromSeconds(20);
    public static readonly TimeSpan SendBudget = TimeSpan.FromSeconds(10);

    /// <summary>Persisted atomically with the encrypted message, including on explicit caller transactions.</summary>
    public static void Enqueue(NivraDbContext db, MessageEnvelope message)
    {
        var expires = message.ServerReceivedAt + Lifetime;
        if (message.ExpiresAt is { } ttl && ttl < expires) expires = ttl;
        var queued = db.MessagePushOutbox.Local.Where(row => row.MessageId == message.Id)
            .Select(row => row.RecipientUserId).ToHashSet(StringComparer.Ordinal);
        foreach (var recipient in message.Recipients)
        {
            var userId = recipient.UserId;
            if (userId == message.SenderUserId || !queued.Add(userId)) continue;
            db.MessagePushOutbox.Add(new MessagePushOutboxItem
            {
                MessageId = message.Id, RecipientUserId = userId, CreatedAt = message.ServerReceivedAt,
                ExpiresAt = expires, NextAttemptAt = message.ServerReceivedAt
            });
        }
    }

    public static Expression<Func<MessagePushOutboxItem, bool>> Ready(DateTimeOffset now) => row =>
        row.CompletedAt == null && row.ExpiresAt > now && row.NextAttemptAt <= now &&
        (row.LeaseUntil == null || row.LeaseUntil <= now);

    public sealed record Route(string MessageId, string ConversationId, string SenderUserId, DateTimeOffset? ExpiresAt);

    // Ask PostgreSQL only for routing fields. Loading an entire encrypted group
    // envelope once per recipient also loads every other device's ciphertext.
    public static IQueryable<Route> RoutesFor(IQueryable<MessageEnvelope> messages, MessagePushOutboxItem row) =>
        messages.Where(message => message.Id == row.MessageId && message.SenderUserId != row.RecipientUserId &&
            message.Recipients.Any(recipient => recipient.UserId == row.RecipientUserId) &&
            !message.Receipts.Any(receipt => receipt.UserId == row.RecipientUserId &&
                (receipt.AccountReadAt != null || receipt.ReadAt != null || receipt.DeletedAt != null)))
            .Select(message => new Route(message.Id, message.ConversationId, message.SenderUserId, message.ExpiresAt));

    public static TimeSpan RetryDelay(int attempts) => TimeSpan.FromSeconds(Math.Min(300, Math.Pow(2, Math.Clamp(attempts, 1, 9))));

    public static HashSet<string> CompletedDestinations(MessagePushOutboxItem row)
    {
        try { return (JsonSerializer.Deserialize<string[]>(row.CompletedPushTokenIdsJson) ?? [])
            .Where(id => !string.IsNullOrWhiteSpace(id) && id.Length <= 64).ToHashSet(StringComparer.Ordinal); }
        catch (JsonException) { return new(StringComparer.Ordinal); }
    }

    public static Task<int> TryLeaseAsync(NivraDbContext db, string messageId, string userId, string leaseId, DateTimeOffset now, CancellationToken ct) =>
        db.MessagePushOutbox.Where(Ready(now)).Where(row => row.MessageId == messageId && row.RecipientUserId == userId)
            .ExecuteUpdateAsync(update => update.SetProperty(row => row.LeaseId, leaseId)
                .SetProperty(row => row.LeaseUntil, now + LeaseLifetime).SetProperty(row => row.Attempts, row => row.Attempts + 1), ct);

    public static async Task<MessagePushDelivery> DispatchAsync(Route? message, MessagePushOutboxItem row, DateTimeOffset now,
        Func<CancellationToken, Task<bool>> send, CancellationToken ct, TimeSpan? sendBudget = null)
    {
        if (message is null || message.MessageId != row.MessageId || row.CompletedAt != null ||
            message.SenderUserId == row.RecipientUserId) return MessagePushDelivery.Discard;
        var deadlineAt = message.ExpiresAt is { } ttl && ttl < row.ExpiresAt ? ttl : row.ExpiresAt;
        if (deadlineAt <= now) return MessagePushDelivery.Discard;
        var budget = deadlineAt - now;
        if (budget > (sendBudget ?? SendBudget)) budget = sendBudget ?? SendBudget;
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(ct);
        deadline.CancelAfter(budget);
        try { return await send(deadline.Token) ? MessagePushDelivery.Sent : MessagePushDelivery.Retry; }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested) { return MessagePushDelivery.Retry; }
        catch when (!ct.IsCancellationRequested) { return MessagePushDelivery.Retry; }
    }
}
