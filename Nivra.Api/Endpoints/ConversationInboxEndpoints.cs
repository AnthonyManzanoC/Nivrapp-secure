using Microsoft.AspNetCore.SignalR;
using Microsoft.EntityFrameworkCore;
using Nivra.Api.Contracts;
using Nivra.Api.Infrastructure;
using Nivra.Api.Realtime;
using Nivra.Api.Security;
using Nivra.Api.Services;

namespace Nivra.Api.Endpoints;

internal static class ConversationInboxEndpoints
{
    public static void MapConversationInboxEndpoint(this RouteGroupBuilder conversations)
    {
        conversations.MapPut("/{conversationId}/inbox-state", async Task<IResult> (
            string conversationId, ChangeConversationInboxRequest request, HttpContext http,
            NivraDbContext db, TimeProvider clock, IHubContext<NivraHub> hub,
            ILoggerFactory logs, CancellationToken ct) =>
        {
            if (http.GetCurrentUser() is not { } current) return Results.Unauthorized();
            http.Response.Headers.CacheControl = "no-store";
            if (conversationId.Length is < 1 or > 64 || request.ExpectedRevision < 0
                || request.Action is not ("read" or "unread" or "opened"))
                return Results.BadRequest(new { code = "invalid_inbox_state" });

            var state = await CallCoordination.RunAsync(db, async () =>
            {
                await using var tx = await CallCoordination.LockAsync(db, $"conversation-inbox:{conversationId}:{current.UserId}", ct);
                var saved = await db.Conversations.AsNoTracking()
                    .Where(item => item.Id == conversationId)
                    .SelectMany(item => item.Participants)
                    .Where(item => item.UserId == current.UserId && item.RemovedAt == null)
                    .Select(item => new ConversationInboxState(item.InboxMarkedUnread, item.InboxRevision))
                    .SingleOrDefaultAsync(ct);
                if (saved is null) return (State: saved, Changed: false, Conflict: false);
                if (saved.Revision != request.ExpectedRevision)
                    return (State: saved, Changed: false, Conflict: request.Action != "opened");
                if (request.Action == "opened" && !saved.MarkedUnread)
                    return (State: saved, Changed: false, Conflict: false);

                var next = new ConversationInboxState(request.Action == "unread", checked(saved.Revision + 1));
                // Lock the active member's row while updating its account-only
                // read state so removing membership cannot race the receipt write.
                var changed = await db.Database.ExecuteSqlInterpolatedAsync($"""
                    UPDATE public.conversation_participants
                    SET inbox_marked_unread = {next.MarkedUnread}, inbox_revision = {next.Revision}
                    WHERE conversation_id = {conversationId} AND user_id = {current.UserId}
                      AND removed_at IS NULL AND inbox_revision = {saved.Revision}
                    """, ct);
                if (changed == 0) return (State: (ConversationInboxState?)null, Changed: false, Conflict: false);

                if (request.Action == "read")
                {
                    // PostgreSQL updates only rows visible to this statement.
                    // A send committed after it remains unread, regardless of
                    // timestamp ties or clock skew between API hosts.
                    var now = clock.GetUtcNow();
                    await db.Database.ExecuteSqlInterpolatedAsync($"""
                        UPDATE public.message_receipts AS receipt
                        SET account_read_at = {now}
                        FROM public.messages AS message
                        WHERE message."ConversationId" = {conversationId}
                          AND message."Id" = receipt.message_id AND receipt.user_id = {current.UserId}
                          AND message."SenderUserId" <> {current.UserId}
                          AND (message."ExpiresAt" IS NULL OR message."ExpiresAt" > {now})
                          AND receipt.account_read_at IS NULL AND receipt.read_at IS NULL
                          AND receipt.deleted_at IS NULL
                          AND NOT EXISTS (
                              SELECT 1 FROM public.message_receipts AS deleted
                              WHERE deleted.message_id = message."Id" AND deleted.user_id = {current.UserId}
                                AND deleted.deleted_at IS NOT NULL
                          )
                        """, ct);
                }
                await tx.CommitAsync(ct);
                return (State: next, Changed: true, Conflict: false);
            });

            if (state.State is null) return Results.NotFound();
            if (state.Conflict) return Results.Conflict(state.State);
            if (state.Changed)
            {
                try
                {
                    await hub.Clients.Group(GroupsFor.User(current.UserId)).SendAsync("conversation.inboxState", new
                    {
                        userId = current.UserId, conversationId, state = state.State, markedRead = request.Action == "read"
                    }, ct);
                }
                catch (Exception error) when (error is not OperationCanceledException)
                {
                    logs.CreateLogger(nameof(ConversationInboxEndpoints)).LogWarning(error, "Realtime inbox state notification failed after the change committed.");
                }
            }
            return Results.Ok(state.State);
        });
    }
}
