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
        var messages = await EligibleMessages(db, ids, userId, at)
            .Where(message => message.ConversationId == conversationId)
            .Include(message => message.Receipts.Where(receipt => receipt.UserId == userId))
            .ToListAsync(cancellationToken);
        foreach (var message in messages)
        {
            foreach (var receipt in message.Receipts)
            {
                receipt.AccountReadAt ??= receipt.ReadAt ?? at;
            }
        }
        await db.SaveChangesAsync(cancellationToken);
        return messages.Select(message => message.Id).ToList();
    }

    public static IQueryable<MessageEnvelope> EligibleMessages(
        NivraDbContext db, List<string> ids, string userId, DateTimeOffset now) => db.Messages
        .Where(message => ids.Contains(message.Id) && message.SenderUserId != userId && !message.DeleteAfterRead)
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
