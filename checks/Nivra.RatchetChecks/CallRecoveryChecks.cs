using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text.Json;
using Microsoft.AspNetCore.WebUtilities;
using Microsoft.EntityFrameworkCore;
using Nivra.Api.Contracts;
using Nivra.Api.Domain;
using Nivra.Api.Infrastructure;
using Nivra.Api.Services;

internal static class CallRecoveryChecks
{
    public static async Task Run(WebApplication app, IReadOnlyDictionary<string, string> tokens)
    {
        const string groupId = "call-recovery-fixture";
        const string alice = "usr-lab-alice";
        const string bob = "usr-lab-bob";
        var now = DateTimeOffset.UtcNow;
        async Task Mutate(Func<NivraDbContext, Task> change)
        {
            await using var scope = app.Services.CreateAsyncScope();
            var db = scope.ServiceProvider.GetRequiredService<NivraDbContext>();
            await change(db);
            await db.SaveChangesAsync();
        }
        await Mutate(db =>
        {
            var conversation = new ConversationRecord
            {
                Id = groupId, Type = ConversationType.Group, CreatedByUserId = alice, CreatedAt = now, UpdatedAt = now
            };
            conversation.Participants.AddRange([new() { UserId = alice, JoinedAt = now }, new() { UserId = bob, JoinedAt = now }]);
            db.Conversations.Add(conversation);
            return Task.CompletedTask;
        });

        using var client = new HttpClient { BaseAddress = new Uri(app.Urls.Single()), Timeout = TimeSpan.FromSeconds(30) };
        async Task<HttpResponseMessage> Request(string actor, string path, object? body = null)
        {
            using var request = new HttpRequestMessage(body is null ? HttpMethod.Get : HttpMethod.Post, path);
            request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", tokens[actor]);
            if (body is not null) request.Content = JsonContent.Create(body);
            return await client.SendAsync(request);
        }
        static void Check(bool ok, string message)
        {
            if (!ok) throw new InvalidOperationException(message);
            Console.WriteLine("PASS " + message);
        }
        static async Task<string> Room(HttpResponseMessage response)
        {
            response.EnsureSuccessStatusCode();
            Check(response.Headers.CacheControl?.NoStore == true, "LiveKit room credentials cannot be cached");
            var grant = await response.Content.ReadFromJsonAsync<LiveKitRoomTokenResponse>() ?? throw new InvalidOperationException("Missing fixture token.");
            using var payload = JsonDocument.Parse(WebEncoders.Base64UrlDecode(grant.Token.Split('.')[1]));
            return payload.RootElement.GetProperty("video").GetProperty("room").GetString()!;
        }

        using var started = await Request("alice", "/calls/start", new StartCallRequest(CallType.Video, groupId, null, "alice-now", "livekit-e2ee-v1", 2));
        started.EnsureSuccessStatusCode();
        var call = await started.Content.ReadFromJsonAsync<CallResponse>() ?? throw new InvalidOperationException("Missing fixture call.");
        var prefix = $"/calls/{call.Id}";
        using var joined = await Request("bob", prefix + "/claim", new CallSessionRequest("bob-now"));
        joined.EnsureSuccessStatusCode();
        using var currentToken = await Request("alice", prefix + "/room-token?clientSessionId=alice-now");
        using var groupToken = await Request("bob", $"/api/calls/room-token/{groupId}?clientSessionId=bob-now");
        Check(await Room(currentToken) == LiveKitTokenService.CallRoomName(call.Id) && await Room(groupToken) == LiveKitTokenService.CallRoomName(call.Id),
            "both LiveKit credential routes join the same call-specific room");

        CallSignalRecord Signal(string id, string from, string to, string incomingTab, string outgoingTab, string kind, DateTimeOffset at) => new()
        {
            Id = id, CallId = call.Id, FromUserId = from, FromDeviceId = from == alice ? "dev-lab-alice" : "dev-lab-bob",
            TargetUserId = to, TargetDeviceId = to == alice ? "dev-lab-alice" : "dev-lab-bob", FromClientSessionId = outgoingTab,
            TargetClientSessionId = incomingTab, SignalType = kind, PayloadCiphertext = "fixture-opaque", CreatedAt = at, ExpiresAt = at.AddMinutes(10)
        };
        await Mutate(db =>
        {
            db.CallSignals.Add(Signal("current-offer", alice, bob, "bob-now", "alice-now", "offer", now));
            db.CallSignals.Add(Signal("current-answer", bob, alice, "alice-now", "bob-now", "answer", now));
            db.CallSignals.Add(Signal("retired-departure", alice, bob, "bob-now", "alice-previous", "left", now.AddSeconds(1)));
            db.CallSignals.AddRange(Enumerable.Range(0, 205).Select(index => Signal($"retired-signal-{index}", alice, bob,
                "bob-now", "alice-previous", "ice", now.AddSeconds(2))));
            return Task.CompletedTask;
        });
        using var replay = await Request("bob", prefix + "/signals?clientSessionId=bob-now");
        replay.EnsureSuccessStatusCode();
        Check((await replay.Content.ReadFromJsonAsync<List<CallSignalResponse>>())?.Select(signal => signal.Id).SequenceEqual(["current-offer"]) == true,
            "signals from a replaced owner cannot push the valid offer out of the bounded replay window");
        using var otherTab = await Request("bob", prefix + "/signals?clientSessionId=bob-other");
        Check(otherTab.StatusCode == HttpStatusCode.Conflict, "a different tab cannot replay the current call's signals");

        await Mutate(async db => (await db.Conversations.SingleAsync(item => item.Id == groupId)).Participants.Single(item => item.UserId == bob).RemovedAt = now);
        using var removedState = await Request("bob", prefix);
        using var removedReplay = await Request("bob", prefix + "/signals?clientSessionId=bob-now");
        using var inactiveTarget = await Request("alice", prefix + "/signal", new CallSignalRequest(bob, "offer", "fixture-opaque", "alice-now"));
        using var inactiveInvite = await Request("alice", prefix + "/invite", new InviteCallParticipantRequest(bob, "alice-now"));
        using var removedToken = await Request("bob", prefix + "/room-token?clientSessionId=bob-now");
        Check(new[] { removedState, removedReplay, inactiveTarget, inactiveInvite, removedToken }.All(response => response.StatusCode == HttpStatusCode.NotFound),
            "a removed member cannot read call state, exchange signals, receive an invitation or obtain a LiveKit token");
        using var remainingReplay = await Request("alice", prefix + "/signals?clientSessionId=alice-now");
        remainingReplay.EnsureSuccessStatusCode();
        Check((await remainingReplay.Content.ReadFromJsonAsync<List<CallSignalResponse>>())?.Count == 0,
            "a previously saved signal from a removed participant is excluded from recovery");

        using var directStart = await Request("alice", "/calls/start", new StartCallRequest(CallType.Voice, null, [bob], "alice-direct", "livekit-e2ee-v1", 2));
        directStart.EnsureSuccessStatusCode();
        var direct = await directStart.Content.ReadFromJsonAsync<CallResponse>() ?? throw new InvalidOperationException("Missing fixture direct call.");
        using var directToken = await Request("alice", $"/calls/{direct.Id}/room-token?clientSessionId=alice-direct");
        Check(directToken.StatusCode == HttpStatusCode.NotFound, "a direct WebRTC call cannot obtain a group LiveKit room token");
        await Mutate(async db => await db.Calls.Where(item => item.Id == direct.Id)
            .ExecuteUpdateAsync(set => set.SetProperty(item => item.StartedAt, now.Subtract(CallPushOutbox.InvitationLifetime.Add(TimeSpan.FromSeconds(5))))));
        using var expiredClaim = await Request("bob", $"/calls/{direct.Id}/claim", new CallSessionRequest("bob-direct"));
        using var expiredSignal = await Request("bob", $"/calls/{direct.Id}/signal", new CallSignalRequest(alice, "accepted", "fixture-opaque", "bob-direct"));
        Check(expiredClaim.StatusCode == HttpStatusCode.Conflict && expiredSignal.StatusCode == HttpStatusCode.Conflict,
            "an expired direct invitation cannot be answered through either path before background expiry cleanup");
    }
}
