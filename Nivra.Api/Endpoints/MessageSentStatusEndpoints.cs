using Microsoft.EntityFrameworkCore;
using Nivra.Api.Infrastructure;
using Nivra.Api.Security;
using Nivra.Api.Services;

namespace Nivra.Api.Endpoints;

public sealed record MessageSentStatusRequest(string? ConversationId, string? ClientMessageId);

public static partial class EndpointExtensions
{
    // Only the device that submitted the original request can look up its
    // acknowledgement. The normal history endpoint still controls access to the envelope.
    private static void MapMessageSentStatusEndpoint(this WebApplication app)
    {
        app.MapPost("/messages/sent-status", async Task<IResult> (MessageSentStatusRequest request,
            HttpContext http, NivraDbContext db, TimeProvider clock, CancellationToken ct) =>
        {
            http.Response.Headers.CacheControl = "no-store";
            var current = http.GetCurrentUser();
            if (current is null) return Results.Unauthorized();
            if (string.IsNullOrWhiteSpace(request.ConversationId) || request.ConversationId.Length > 128 ||
                string.IsNullOrWhiteSpace(request.ClientMessageId) || request.ClientMessageId.Length > 128)
                return Results.BadRequest();

            var conversation = await db.Conversations.AsNoTracking().Include(c => c.Participants)
                .SingleOrDefaultAsync(c => c.Id == request.ConversationId &&
                    c.Participants.Any(p => p.UserId == current.UserId && p.RemovedAt == null), ct);
            if (conversation is null || await ContactBlockPolicy.BlocksConversationAsync(db, conversation, current.UserId, ct))
                return Results.NoContent();

            var now = clock.GetUtcNow();
            var messageId = await db.Messages.AsNoTracking()
                .Where(m => m.SenderUserId == current.UserId && m.SenderDeviceId == current.DeviceId &&
                    m.ClientMessageId == request.ClientMessageId && m.ConversationId == request.ConversationId &&
                    !m.DeleteAfterRead && (m.ExpiresAt == null || m.ExpiresAt > now) &&
                    !m.Receipts.Any(r => r.UserId == current.UserId && r.DeletedAt != null) &&
                    m.Recipients.Any(r => r.UserId == current.UserId && r.DeviceId == current.DeviceId))
                .Select(m => m.Id).SingleOrDefaultAsync(ct);
            return messageId is null ? Results.NoContent() : Results.Ok(new { messageId });
        });
    }
}
