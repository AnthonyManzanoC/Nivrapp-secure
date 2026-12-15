using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using Microsoft.EntityFrameworkCore;
using Nivra.Api.Contracts;
using Nivra.Api.Domain;
using Nivra.Api.Infrastructure;

internal static class ConversationInboxChecks
{
    public static async Task Run(WebApplication app, IReadOnlyDictionary<string, string> tokens)
    {
        const string chat = "chat-inbox-synthetic";
        const string sender = "usr-lab-alice";
        const string reader = "usr-lab-bob";
        const string device = "dev-lab-bob-hybrid";
        const string normal = "msg-inbox-first";
        const string oneView = "msg-inbox-once";
        const string late = "msg-inbox-next";
        var now = DateTimeOffset.UtcNow;
        var assertions = 0;
        void Check(bool condition, string label)
        {
            if (!condition) throw new InvalidOperationException("Inbox state: " + label);
            assertions++;
            Console.WriteLine("PASS inbox " + label);
        }

        await using (var scope = app.Services.CreateAsyncScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<NivraDbContext>();
            var conversation = new ConversationRecord { Id = chat, Type = ConversationType.Direct,
                CreatedByUserId = sender, CreatedAt = now, UpdatedAt = now };
            conversation.Participants.Add(new ConversationParticipant { UserId = sender, JoinedAt = now });
            conversation.Participants.Add(new ConversationParticipant { UserId = reader, JoinedAt = now });
            db.Conversations.Add(conversation);
            db.Messages.Add(Row(normal));
            db.Messages.Add(Row(oneView, viewOnce: true));
            await db.SaveChangesAsync();
        }

        using var client = new HttpClient { BaseAddress = new Uri(app.Urls.Single()) };
        MessageEnvelope Row(string id, bool viewOnce = false) => new()
        {
            Id = id, ClientMessageId = id, ConversationId = chat, Kind = MessageKind.Text,
            SenderUserId = sender, SenderDeviceId = "dev-lab-alice-hybrid",
            // Deliberately tie timestamps to verify late commits remain unread.
            ServerReceivedAt = now, DeleteAfterRead = viewOnce,
            Recipients = [new() { UserId = reader, DeviceId = device, Ciphertext = "synthetic" }],
            Receipts = [new() { UserId = reader, DeviceId = device }],
        };

        async Task<HttpResponseMessage> Send(HttpMethod method, string path, string? actor, object? body = null)
        {
            using var request = new HttpRequestMessage(method, path);
            if (actor is not null) request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", tokens[actor]);
            if (body is not null) request.Content = JsonContent.Create(body);
            return await client.SendAsync(request);
        }

        Task<HttpResponseMessage> State(string? actor, string action, long revision) =>
            Send(HttpMethod.Put, $"/conversations/{chat}/inbox-state", actor, new ChangeConversationInboxRequest(action, revision));
        async Task<ConversationInboxState> IndexState(string actor)
        {
            using var response = await Send(HttpMethod.Get, "/conversations", actor);
            response.EnsureSuccessStatusCode();
            return (await response.Content.ReadFromJsonAsync<List<ConversationResponse>>())!
                .Single(row => row.Id == chat).InboxState!;
        }

        using (var anonymous = await State(null, "unread", 0))
            Check(anonymous.StatusCode == HttpStatusCode.Unauthorized, "marking requires a session");
        using (var outsider = await State("stranger", "unread", 0))
            Check(outsider.StatusCode == HttpStatusCode.NotFound, "an unrelated account cannot change chat state");
        using (var marked = await State("bob-hybrid", "unread", 0))
            Check(await marked.Content.ReadFromJsonAsync<ConversationInboxState>() == new ConversationInboxState(true, 1),
                "mark unread stores a private account reminder");
        Check(await IndexState("bob-client-two") == new ConversationInboxState(true, 1), "a sibling loads the reminder from the chat list");
        Check(await IndexState("alice-hybrid") == new ConversationInboxState(false, 0), "the contact learns nothing about the reminder");

        using (var stale = await State("bob-client-two", "opened", 0))
            Check(await stale.Content.ReadFromJsonAsync<ConversationInboxState>() == new ConversationInboxState(true, 1),
                "a stale open event cannot clear a newer reminder");
        using (var opened = await State("bob-client-two", "opened", 1))
            Check(await opened.Content.ReadFromJsonAsync<ConversationInboxState>() == new ConversationInboxState(false, 2),
                "opening removes the reminder without writing read receipts");
        await using (var scope = app.Services.CreateAsyncScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<NivraDbContext>();
            var row = await db.Messages.AsNoTracking().SingleAsync(item => item.Id == normal);
            Check(row.Receipts.Single().AccountReadAt is null, "opening alone doesn't claim unread content was read");
        }

        using (var changed = await State("bob-client-two", "read", 2))
            Check(await changed.Content.ReadFromJsonAsync<ConversationInboxState>() == new ConversationInboxState(false, 3),
                "mark read confirms the committed conversation receipts");
        using (var replay = await State("bob-hybrid", "unread", 2))
            Check(replay.StatusCode == HttpStatusCode.Conflict, "replaying an earlier action cannot overwrite a newer intent");

        await using (var scope = app.Services.CreateAsyncScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<NivraDbContext>();
            db.Messages.Add(Row(late));
            await db.SaveChangesAsync();
            var rows = await db.Messages.AsNoTracking().Where(item => item.ConversationId == chat).ToDictionaryAsync(item => item.Id);
            Check(rows[normal].Receipts.Single() is { AccountReadAt: not null, ReadAt: null },
                "mark read sets private evidence without sending a public visto");
            Check(rows[oneView].Receipts.Single() is { AccountReadAt: not null, DeletedAt: null },
                "mark read does not consume a one-view message");
            Check(rows[late].Receipts.Single().AccountReadAt is null,
                "a message committed later stays unread even with the same server timestamp");
        }
        Console.WriteLine($"PASS {assertions} isolated conversation inbox checks");
    }
}
