using Microsoft.AspNetCore.SignalR;
using Microsoft.EntityFrameworkCore;
using Nivra.Api.Contracts;
using Nivra.Api.Domain;
using Nivra.Api.Infrastructure;
using Nivra.Api.Realtime;
using Nivra.Api.Services;

namespace Nivra.Api.Endpoints;

public static partial class EndpointExtensions
{
    private static Task<IResult> OpenDirectAsync(string owner, string peer, CreateConversationRequest request,
        HttpContext http, INivraStore store, NivraDbContext db, TimeProvider clock,
        IHubContext<NivraHub> hub, CancellationToken ct) => CallCoordination.RunAsync<IResult>(db, async () =>
    {
        // Reject an existing block without taking a write lock. The second check
        // inside the transaction must stay to cover a concurrent block on another node.
        if (await ContactBlockPolicy.BetweenAsync(db, owner, peer, ct))
            return Error("communication_unavailable", "No se puede abrir este chat.", StatusCodes.Status403Forbidden);

        // Both directions and all replicas share the same lock as direct sends and blocks.
        await using var transaction = await CallCoordination.LockAsync(db, ContactBlockPolicy.LockKey(owner, peer), ct);
        if (await ContactBlockPolicy.BetweenAsync(db, owner, peer, ct))
            return Error("communication_unavailable", "No se puede abrir este chat.", StatusCodes.Status403Forbidden);

        var chat = await db.Conversations
            .Where(row => row.Type == ConversationType.Direct
                && row.Participants.Any(member => member.UserId == owner && member.RemovedAt == null)
                && row.Participants.Any(member => member.UserId == peer && member.RemovedAt == null))
            .OrderByDescending(row => row.LastMessageAt ?? row.UpdatedAt)
            .ThenBy(row => row.Id)
            .FirstOrDefaultAsync(ct);
        var created = chat is null;
        if (chat is null)
        {
            var now = clock.GetUtcNow();
            chat = new ConversationRecord
            {
                Id = NivraIds.NewId("con"), Type = ConversationType.Direct,
                CreatedByUserId = owner, TitleCiphertext = request.TitleCiphertext,
                PrivacySettings = request.PrivacySettings ?? PrivacySettings.Default(),
                CreatedAt = now, UpdatedAt = now
            };
            chat.Participants.Add(new ConversationParticipant
            {
                UserId = owner, Role = ParticipantRole.Owner, CanInvite = true,
                CanChangePrivacy = true, JoinedAt = now
            });
            // Keep both participants available for key discovery and the very first send.
            chat.Participants.Add(new ConversationParticipant
            {
                UserId = peer, Role = ParticipantRole.Member, AwaitingFirstContact = true, JoinedAt = now
            });
            await store.AddConversationAsync(chat, ct);
        }
        else
        {
            var member = chat.Participants.Single(person => person.UserId == owner);
            if (member.AwaitingFirstContact)
            {
                member.AwaitingFirstContact = false;
                await store.SaveChangesAsync(ct);
            }
        }
        await transaction.CommitAsync(ct);
        var response = await ToConversationResponseAsync(chat, store, ct);
        // A silent update for the opener's own devices. "conversation.created" generates
        // a second push in older clients and must never advertise an empty direct.
        await NotifyCommittedGroupAsync(http, token => NotifyGroupUsersAsync(hub, [owner], "conversation.updated", response, token));
        return created ? Results.Created($"/conversations/{chat.Id}", response) : Results.Ok(response);
    });

    // Update the tracked participant in the same transaction as the message/call.
    internal static string? RevealDirect(ConversationRecord? chat)
    {
        if (chat?.Type != ConversationType.Direct) return null;
        var peer = chat.Participants.FirstOrDefault(member => member.RemovedAt is null && member.AwaitingFirstContact);
        if (peer is null) return null;
        peer.AwaitingFirstContact = false;
        return peer.UserId;
    }

    internal static async Task NotifyFirstContactAsync(string? peer, ConversationRecord? chat, INivraStore store,
        IHubClients<IClientProxy> clients, ILogger log)
    {
        if (peer is null || chat is null) return;
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(3));
        try
        {
            var response = await ToConversationResponseAsync(chat, store, timeout.Token);
            await clients.Group(GroupsFor.User(peer)).SendAsync("conversation.updated", response, timeout.Token);
        }
        catch (Exception error)
        {
            log.LogWarning(error, "First contact committed. The inbox will recover on refresh.");
        }
    }
}
