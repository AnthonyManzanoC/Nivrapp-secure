using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Net.WebSockets;
using System.Text;
using System.Text.Json;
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
        using var phone = await Connect(client.BaseAddress!, tokens["bob-hybrid"]);
        using var desktop = await Connect(client.BaseAddress!, tokens["bob-client-two"]);
        using var contact = await Connect(client.BaseAddress!, tokens["alice-hybrid"]);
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
        {
            var result = await changed.Content.ReadFromJsonAsync<JsonElement>();
            Check(result.Deserialize<ConversationInboxState>(JsonSerializerOptions.Web) == new ConversationInboxState(false, 3),
                "mark read confirms the committed conversation receipts");
            var read = result.GetProperty("read");
            Check(read.GetProperty("at").TryGetDateTimeOffset(out _)
                && read.GetProperty("messageIds").Deserialize<string[]>()!.Order().SequenceEqual(new[] { normal, oneView }.Order()),
                "mark read includes exact private evidence for delayed deliveries, including a one-view card");
        }
        using (var replay = await State("bob-hybrid", "unread", 2))
            Check(replay.StatusCode == HttpStatusCode.Conflict, "replaying an earlier action cannot overwrite a newer intent");

        foreach (var (name, socket) in new[] { ("phone", phone), ("desktop", desktop) })
        {
            var events = await DrainThroughBarrier(socket);
            Check(events.Select(item => item.GetProperty("state").GetProperty("revision").GetInt64()).SequenceEqual([1L, 2L, 3L])
                && events.All(item => item.GetProperty("userId").GetString() == reader && item.GetProperty("conversationId").GetString() == chat)
                && events.Select(item => item.GetProperty("state").GetProperty("markedUnread").GetBoolean()).SequenceEqual([true, false, false]),
                $"{name} receives unread, opened and read over a live SignalR connection in order");
            Check(events[2].GetProperty("read").GetProperty("messageIds").Deserialize<string[]>()!.Order().SequenceEqual(new[] { normal, oneView }.Order()),
                $"{name} receives exact committed reads over SignalR");
        }
        Check((await DrainThroughBarrier(contact)).Count == 0, "the connected contact receives no private reminder or read event");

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
            db.Messages.AddRange(Enumerable.Range(0, 260).Select(index => Row($"msg-inbox-bulk-{index:D3}")));
            await db.SaveChangesAsync();
        }
        using (var bulk = await State("bob-hybrid", "read", 3))
        {
            var result = await bulk.Content.ReadFromJsonAsync<JsonElement>();
            var ids = result.GetProperty("read").GetProperty("messageIds").Deserialize<string[]>()!;
            Check(ids.Distinct().Count() == 256 && ids.Length == 256 && !ids.Contains(normal) && !ids.Contains(oneView),
                "realtime evidence is bounded and does not replay prior reads");
            await using var scope = app.Services.CreateAsyncScope();
            var db = scope.ServiceProvider.GetRequiredService<NivraDbContext>();
            Check(!await db.Messages.AnyAsync(item => item.ConversationId == chat
                && item.Receipts.Any(receipt => receipt.UserId == reader && receipt.AccountReadAt == null)),
                "all eligible messages are marked even when the event is capped");
        }
        Console.WriteLine($"PASS {assertions} isolated conversation inbox checks");
    }

    // Use the real hub and a loopback WebSocket. The invocation completion
    // provides an ordered barrier instead of waiting an arbitrary number of ms.
    internal static async Task<ClientWebSocket> Connect(Uri host, string token)
    {
        if (!host.IsLoopback) throw new InvalidOperationException("Loopback fixture required");
        var socket = new ClientWebSocket();
        try
        {
            using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(15));
            socket.Options.SetRequestHeader("Authorization", "Bearer " + token);
            await socket.ConnectAsync(new UriBuilder(host) { Scheme = "ws", Path = "/hubs/realtime" }.Uri, deadline.Token);
            await socket.SendAsync("{\"protocol\":\"json\",\"version\":1}\u001e"u8.ToArray().AsMemory(), WebSocketMessageType.Text, true, deadline.Token);
            await DrainThroughBarrier(socket);
            return socket;
        }
        catch { socket.Dispose(); throw; }
    }

    internal static async Task<List<JsonElement>> DrainThroughBarrier(ClientWebSocket socket, Func<string?, bool>? include = null)
    {
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(15));
        var barrier = Guid.NewGuid().ToString("N");
        var command = JsonSerializer.Serialize(new { type = 1, invocationId = barrier, target = "Presence", arguments = new[] { Array.Empty<string>() } });
        await socket.SendAsync(Encoding.UTF8.GetBytes(command + '\u001e').AsMemory(), WebSocketMessageType.Text, true, deadline.Token);
        var events = new List<JsonElement>();
        var buffer = new byte[4096];
        using var record = new MemoryStream();
        while (true)
        {
            var frame = await socket.ReceiveAsync(buffer.AsMemory(), deadline.Token);
            if (frame.MessageType != WebSocketMessageType.Text) throw new InvalidOperationException("Inbox socket closed before barrier");
            for (var i = 0; i < frame.Count; i++)
            {
                if (record.Length > 64 * 1024) throw new InvalidOperationException("Unexpectedly large SignalR event");
                if (buffer[i] != 0x1e) { record.WriteByte(buffer[i]); continue; }
                var packet = JsonSerializer.Deserialize<JsonElement>(record.ToArray());
                record.SetLength(0);
                if (packet.TryGetProperty("error", out _)) throw new InvalidOperationException("SignalR fixture returned an error");
                if (!packet.TryGetProperty("type", out var type)) continue; // handshake
                if (type.GetInt32() == 3 && packet.GetProperty("invocationId").GetString() == barrier) return events;
                if (type.GetInt32() != 1) continue;
                var target = packet.GetProperty("target").GetString();
                if (include?.Invoke(target) ?? target == "conversation.inboxState")
                    events.Add(packet.GetProperty("arguments")[0]);
            }
        }
    }
}
