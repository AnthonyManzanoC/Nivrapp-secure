using Microsoft.EntityFrameworkCore;
using Nivra.Api.Domain;
using Nivra.Api.Infrastructure;

namespace Nivra.Api.Services;

public static class AccountMessageReads
{
    public static async Task<List<string>> RecordAsync(
        NivraDbContext db, string conversationId, List<string> ids, string userId, DateTimeOffset at,
        CancellationToken cancellationToken)
    {
        if (ids.Count == 0) return [];
        var eligible = EligibleMessages(db, ids, userId, at)
            .Where(message => message.ConversationId == conversationId);
        // Mark up to 500 messages in one guarded update. A concurrent reader
        // cannot overwrite the first acknowledgment. No ciphertext is loaded.
        await eligible.SelectMany(message => message.Receipts)
            .Where(receipt => receipt.UserId == userId && receipt.AccountReadAt == null)
            .ExecuteUpdateAsync(update => update.SetProperty(receipt => receipt.AccountReadAt,
                receipt => receipt.ReadAt ?? at), cancellationToken);
        // A retry on another device must confirm rows already acknowledged,
        // while still enforcing membership and deletion at the time of reply.
        return await eligible.Where(message => message.Receipts.Any(receipt =>
                receipt.UserId == userId && receipt.AccountReadAt != null))
            .Select(message => message.Id).ToListAsync(cancellationToken);
    }

    internal static async Task NotifyCommittedAsync(Func<CancellationToken, Task> broadcast, ILogger logger)
    {
        // The device that just read the chat can disconnect immediately after
        // the write. Its request lifetime must not cancel the sibling update.
        using var budget = new CancellationTokenSource(TimeSpan.FromSeconds(2));
        try { await broadcast(budget.Token).WaitAsync(budget.Token); }
        catch (Exception error)
        {
            logger.LogWarning(error, "Live read update unavailable after commit. Linked sessions can recover the saved read state.");
        }
    }

    public static IQueryable<MessageEnvelope> EligibleMessages(
        NivraDbContext db, List<string> ids, string userId, DateTimeOffset now) => db.Messages
        .Where(message => ids.Contains(message.Id) && message.SenderUserId != userId)
        .Where(message => message.ExpiresAt == null || message.ExpiresAt > now)
        .Where(message => message.Receipts.Any(receipt => receipt.UserId == userId) &&
            !message.Receipts.Any(receipt => receipt.UserId == userId && receipt.DeletedAt != null))
        .Where(message => db.Conversations.Any(conversation => conversation.Id == message.ConversationId &&
            conversation.Participants.Any(participant => participant.UserId == userId && participant.RemovedAt == null)));

    public static List<DeliveryReceipt> ForViewer(List<DeliveryReceipt> receipts, string userId) => receipts.Select(receipt =>
        receipt.UserId == userId && receipt.AccountReadAt is { } accountReadAt &&
        (!receipt.ReadAt.HasValue || accountReadAt < receipt.ReadAt.Value)
            ? new DeliveryReceipt
            {
                UserId = receipt.UserId,
                DeviceId = receipt.DeviceId,
                DeliveredAt = receipt.DeliveredAt,
                ReadAt = accountReadAt,
                DeletedAt = receipt.DeletedAt
            }
            : receipt).ToList();
}
