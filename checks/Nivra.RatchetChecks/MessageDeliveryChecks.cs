using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Microsoft.EntityFrameworkCore;
using Nivra.Api.Contracts;
using Nivra.Api.Domain;
using Nivra.Api.Endpoints;
using Nivra.Api.Infrastructure;
using Nivra.Api.Services;

public static class MessageDeliveryChecks
{
    public static async Task Run(WebApplication app, IReadOnlyDictionary<string,string> tokens)
    {
        const string otherChatId="message-delivery-other";
        const string senderUser="usr-lab-alice", peerUser="usr-lab-bob";
        const string senderDevice="dev-lab-alice-hybrid", peerDevice="dev-lab-bob-hybrid";
        var json=new JsonSerializerOptions(JsonSerializerDefaults.Web);
        var passed=0;
        void Check(bool condition,string label){if(!condition)throw new InvalidOperationException(label);passed++;Console.WriteLine("PASS "+label);}
        async Task Mutate(Func<NivraDbContext,Task> action)
        {
            await using var scope=app.Services.CreateAsyncScope();
            var db=scope.ServiceProvider.GetRequiredService<NivraDbContext>();
            await action(db);await db.SaveChangesAsync();
        }
        using var client=new HttpClient {BaseAddress=new Uri(app.Urls.Single()),Timeout=TimeSpan.FromSeconds(45)};
        using var peerSocket = await ConversationInboxChecks.Connect(client.BaseAddress, tokens["bob-client-two"]);
        using var ownerSocket = await ConversationInboxChecks.Connect(client.BaseAddress, tokens["alice-client"]);
        static bool Inbox(string? target) => target is "conversation.created" or "conversation.updated";
        async Task<bool> Visible(string actor, string id)
        {
            using var request = new HttpRequestMessage(HttpMethod.Get, "/conversations");
            request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", tokens[actor]);
            using var response = await client.SendAsync(request);
            response.EnsureSuccessStatusCode();
            return (await response.Content.ReadFromJsonAsync<List<ConversationResponse>>(json))!.Any(chat => chat.Id == id);
        }
        async Task<string> Open(string actor, string peer)
        {
            using var response = await Post(actor, "/conversations", new CreateConversationRequest(
                ConversationType.Direct, [peer], null, null, null, null, null, null));
            response.EnsureSuccessStatusCode();
            return (await response.Content.ReadFromJsonAsync<ConversationResponse>(json))!.Id;
        }
        var openings = await Task.WhenAll(Open("alice-hybrid", peerUser), Open("alice-client", peerUser));
        var chatId = openings[0];
        Check(openings.Distinct().Count() == 1 && await Visible("alice", chatId) && !await Visible("bob", chatId),
            "simultaneous searches reuse one direct on the opener's devices without listing it for the peer");
        Check((await ConversationInboxChecks.DrainThroughBarrier(peerSocket, Inbox)).Count == 0 &&
            (await ConversationInboxChecks.DrainThroughBarrier(ownerSocket, Inbox)).Any(item => item.GetProperty("id").GetString() == chatId),
            "only the opener receives the new direct over SignalR");
        const string carol = "usr-lab-carol";
        var mutual = await Open("alice", carol);
        Check(!await Visible("carol", mutual) && await Open("carol", senderUser) == mutual && await Visible("carol", mutual),
            "an independent search in the reverse direction reveals the same chat without a message");
        var voice = await Open("bob", carol);
        using (var failedCall = await Post("bob", "/calls/start", new StartCallRequest(CallType.Voice, voice, null)))
            Check(!failedCall.IsSuccessStatusCode && !await Visible("carol", voice), "a rejected call cannot reveal a draft chat");
        using (var started = await Post("bob", "/calls/start", new StartCallRequest(CallType.Voice, voice, null, "first-call", ClientProtocol: 2)))
            Check(started.IsSuccessStatusCode && await Visible("carol", voice), "the first committed call reveals a direct without a message");
        await Mutate(db=>
        {
            var chat=new ConversationRecord {Id=otherChatId,Type=ConversationType.Direct,CreatedByUserId=senderUser,CreatedAt=DateTimeOffset.UtcNow,UpdatedAt=DateTimeOffset.UtcNow};
            chat.Participants.Add(new ConversationParticipant {UserId=senderUser,JoinedAt=DateTimeOffset.UtcNow});
            chat.Participants.Add(new ConversationParticipant {UserId=peerUser,JoinedAt=DateTimeOffset.UtcNow});
            db.Conversations.Add(chat);
            return Task.CompletedTask;
        });
        Check(await Visible("bob", otherChatId), "older empty directs stay visible");
        await ConversationInboxChecks.DrainThroughBarrier(peerSocket, Inbox);
        string senderIdentity;
        int senderRegistration;
        await using(var scope=app.Services.CreateAsyncScope())
        {
            var db=scope.ServiceProvider.GetRequiredService<NivraDbContext>();
            var sender=await db.Set<RatchetPilotDevice>().SingleAsync(row=>row.DeviceId==senderDevice);
            senderIdentity=sender.IdentityKey;senderRegistration=sender.RegistrationId;
            Check(await db.Devices.AnyAsync(row=>row.UserId==peerUser&&row.IsTrusted&&row.RevokedAt==null
                && !db.Set<RatchetPilotDevice>().Any(registration=>registration.DeviceId==row.Id&&registration.AddressMode==2)),
                "delivery fixture contains an extra trusted legacy device that must not block a ready hybrid device");
        }
        string Binary(int length)=>Convert.ToBase64String(RandomNumberGenerator.GetBytes(length));
        SendMessageRequest Frame(string id)
        {
            var digest=Convert.ToBase64String(SHA256.HashData(Encoding.UTF8.GetBytes(id))).TrimEnd('=').Replace('+','-').Replace('/','_');
            var ownHeader=JsonSerializer.Serialize(new {v=4,alg=RatchetMessagePolicy.HybridAlgorithm,senderDeviceId=senderDevice,recipientDeviceId=senderDevice,identityKey=senderIdentity,registrationId=senderRegistration,local=true});
            var header=JsonSerializer.Serialize(new {v=4,alg=RatchetMessagePolicy.HybridAlgorithm,senderDeviceId=senderDevice,recipientDeviceId=peerDevice,identityKey=senderIdentity,registrationId=senderRegistration,payloadIv=Binary(12),payloadCiphertext=Binary(32)});
            var ciphertext=JsonSerializer.Serialize(new {v=3,suite="NIVRA-PQXDH-MLKEM768-A256GCM-1",type=3,keyMessage=Binary(32),iv=Binary(12),ciphertext=Binary(32),context=new {conversationId=chatId,messageId=digest,sender=senderDevice+".1",recipient=peerDevice+".1"}});
            return new(id,MessageKind.Text,[new(senderUser,senderDevice,"local-history-v1",ownHeader,null),new(peerUser,peerDevice,ciphertext,header,null)],null,null,false);
        }
        async Task<HttpResponseMessage> Post(string? actor,string path,object body)
        {
            using var request=new HttpRequestMessage(HttpMethod.Post,path){Content=JsonContent.Create(body,options:json)};
            if(actor is not null)request.Headers.Authorization=new AuthenticationHeaderValue("Bearer",tokens[actor]);
            return await client.SendAsync(request);
        }
        var sendPath=$"/conversations/{chatId}/messages/ratchet";
        var frame=Frame("delivery-"+Guid.NewGuid().ToString("N"));
        using(var denied=await Post(null,sendPath,frame))Check(denied.StatusCode==HttpStatusCode.Unauthorized,"real message endpoint rejects an anonymous encrypted send");
        using(var omitted=await Post("alice-hybrid",sendPath,frame with {Recipients=[frame.Recipients[0]]}))
            Check(omitted.StatusCode==HttpStatusCode.BadRequest,"a ready-device subset must still include every conversation participant");
        using(var invalidLegacy=await Post("alice-hybrid",sendPath,frame with {Recipients=[frame.Recipients[0],frame.Recipients[1] with {DeviceId="dev-lab-bob"}]}))
            Check(invalidLegacy.StatusCode==HttpStatusCode.BadRequest,"an unregistered legacy recipient never permits a hybrid downgrade");
        Check(!await Visible("bob-hybrid", chatId), "a failed send cannot reveal the draft chat");
        string messageId;
        using(var sent=await Post("alice-hybrid",sendPath,frame))
        {
            Check(sent.StatusCode==HttpStatusCode.Created,"real hybrid message sends with one ready device per participant while older linked devices remain offline");
            messageId=(await sent.Content.ReadFromJsonAsync<MessageResponse>(json))!.Id;
        }
        Check(await Visible("bob-hybrid", chatId) && await Visible("bob-client-two", chatId)
            && (await ConversationInboxChecks.DrainThroughBarrier(peerSocket, Inbox)).Single().GetProperty("id").GetString() == chatId,
            "the first committed encrypted send reveals the chat across all peer devices with one silent index update");
        ownerSocket.Dispose();
        peerSocket.Dispose();
        const string statusPath="/messages/sent-status";
        var lookup=new MessageSentStatusRequest(chatId,frame.ClientMessageId);
        using(var status=await Post("alice-hybrid",statusPath,lookup))
        {
            var body=await status.Content.ReadFromJsonAsync<JsonElement>(json);
            Check(status.StatusCode==HttpStatusCode.OK && status.Headers.CacheControl?.NoStore==true &&
                body.EnumerateObject().Count()==1 && body.GetProperty("messageId").GetString()==messageId,
                "originating device recovers only the committed ID after losing the send response");
        }
        using(var denied=await Post(null,statusPath,lookup))
            Check(denied.StatusCode==HttpStatusCode.Unauthorized,"anonymous clients cannot probe send acknowledgements");
        foreach(var actor in new[]{"alice-client","bob-hybrid"})
        {
            using var denied=await Post(actor,statusPath,lookup);
            Check(denied.StatusCode==HttpStatusCode.NoContent,"send lookup is private to the sending device, excluding "+actor);
        }
        using(var wrong=await Post("alice-hybrid",statusPath,lookup with {ConversationId=otherChatId}))
            Check(wrong.StatusCode==HttpStatusCode.NoContent,"another chat cannot reconcile an unrelated local send");
        var retries=await Task.WhenAll(Enumerable.Range(0,12).Select(async _=>
        {
            using var response=await Post("alice-hybrid",sendPath,frame);
            if(response.StatusCode!=HttpStatusCode.OK)throw new InvalidOperationException("An idempotent real send retry did not return its stored acknowledgement.");
            return (await response.Content.ReadFromJsonAsync<MessageResponse>(json))!.Id;
        }));
        Check(retries.All(id=>id==messageId),"twelve concurrent retries recover the same persisted message acknowledgement");
        await using(var scope=app.Services.CreateAsyncScope())
        {
            var db=scope.ServiceProvider.GetRequiredService<NivraDbContext>();
            Check(await db.Messages.CountAsync(row=>row.SenderUserId==senderUser&&row.ClientMessageId==frame.ClientMessageId)==1,
                "connection-loss retries cannot create duplicate persisted messages");
        }
        using(var conflict=await Post("alice-hybrid",$"/conversations/{otherChatId}/messages/ratchet",frame))
            Check(conflict.StatusCode==HttpStatusCode.Conflict,"a durable message id cannot be redirected into another conversation");
        using(var receipt=await Post("bob-hybrid",$"/messages/{messageId}/receipt",new ReceiptRequest(ReceiptKind.Delivered,null)))
        {
            Check(receipt.StatusCode==HttpStatusCode.OK,"recipient acknowledges delivery through the real receipt endpoint");
            var restored=(await receipt.Content.ReadFromJsonAsync<MessageResponse>(json))!;
            Check(restored.Receipts.Single(row=>row.UserId==peerUser&&row.DeviceId==peerDevice).DeliveredAt is not null,
                "delivered status comes from the recipient acknowledgement rather than local send success");
        }
        // A pre-existing envelope for a second installation must still be
        // retrieved when its owner has already read the message elsewhere.
        const string siblingDevice = "dev-lab-bob-client-two";
        await Mutate(async db =>
        {
            var original = await db.Messages.SingleAsync(m => m.Id == messageId);
            original.Recipients.Add(new() { UserId = peerUser, DeviceId = siblingDevice, Ciphertext = Binary(48) });
            original.Receipts.Add(new() { UserId = peerUser, DeviceId = siblingDevice });
        });
        using(var read=await Post("bob-hybrid",$"/messages/{messageId}/receipt",new ReceiptRequest(ReceiptKind.Read,false)))
            Check(read.StatusCode==HttpStatusCode.OK,"recipient can confirm read after persisted delivery");
        async Task<MessageResponse?> SiblingPending()
        {
            using var request = new HttpRequestMessage(HttpMethod.Get, "/messages/pending?take=100");
            request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", tokens["bob-client-two"]);
            using var response = await client.SendAsync(request);
            response.EnsureSuccessStatusCode();
            return (await response.Content.ReadFromJsonAsync<List<MessageResponse>>(json))!.SingleOrDefault(row => row.Id == messageId);
        }
        var waiting = await SiblingPending();
        Check(waiting is not null && waiting.Recipients.Single().DeviceId == siblingDevice &&
              waiting.Receipts.Any(row => row.DeviceId == siblingDevice && row.ReadAt != null && row.DeliveredAt == null),
            "a public read syncs account state without acknowledging an offline installation's encrypted copy");
        using (var delivery = await Post("bob-client-two", "/messages/sync/ack", new MessageSyncAckRequest([messageId])))
            Check((await delivery.Content.ReadFromJsonAsync<MessageSyncAckResponse>(json))?.Acknowledged == 1 &&
                  await SiblingPending() is null, "only a real sibling delivery takes that device's copy out of pending");
        // Exercise the production HTTP/transaction/deduplication boundary under
        // bounded parallel load. Frames are synthetic opaque protocol fixtures;
        // the separate WASM tests exercise actual hybrid encryption.
        const int loadMessages=240,concurrentPairs=8;
        var loadPrefix="delivery-load-"+Guid.NewGuid().ToString("N")+"-";
        var frames=Enumerable.Range(0,loadMessages).Select(index=>Frame(loadPrefix+index)).ToArray();
        using var loadGate=new SemaphoreSlim(concurrentPairs,concurrentPairs);
        var elapsed=System.Diagnostics.Stopwatch.StartNew();
        var persistedIds=await Task.WhenAll(frames.Select(async loadFrame=>
        {
            await loadGate.WaitAsync();
            try
            {
                var responses=await Task.WhenAll(Post("alice-hybrid",sendPath,loadFrame),Post("alice-hybrid",sendPath,loadFrame));
                try
                {
                    if(responses.Any(response=>response.StatusCode is not (HttpStatusCode.Created or HttpStatusCode.OK)))
                        throw new InvalidOperationException("Bounded load send failed: "+string.Join(',',responses.Select(response=>(int)response.StatusCode)));
                    var acknowledgements=await Task.WhenAll(responses.Select(response=>response.Content.ReadFromJsonAsync<MessageResponse>(json)));
                    if(acknowledgements[0]!.Id!=acknowledgements[1]!.Id)throw new InvalidOperationException("Concurrent duplicate load send produced two message identifiers.");
                    return acknowledgements[0]!.Id;
                }
                finally {foreach(var response in responses)response.Dispose();}
            }
            finally {loadGate.Release();}
        }));
        elapsed.Stop();
        Check(persistedIds.Distinct().Count()==loadMessages,"bounded load returns one stable acknowledgement per message across 480 concurrent original and duplicate HTTP sends");
        await using(var scope=app.Services.CreateAsyncScope())
        {
            var db=scope.ServiceProvider.GetRequiredService<NivraDbContext>();
            Check(await db.Messages.CountAsync(row=>row.SenderUserId==senderUser&&row.ClientMessageId.StartsWith(loadPrefix))==loadMessages,
                "bounded concurrent load persists 240 unique messages without loss or duplicate rows");
            Check(await db.MessagePushOutbox.CountAsync(row=>persistedIds.Contains(row.MessageId)&&row.RecipientUserId==peerUser)==loadMessages,
                "each committed load message has one atomically persisted receiving-user notification job");
        }
        // A delayed client may still send a public receipt after a privacy
        // change. Neither the live event nor later history may disclose it.
        var delayedRead = persistedIds[26];
        await Mutate(async db => (await db.Users.SingleAsync(u => u.Id == peerUser)).PrivacySettings.ReadReceipts = false);
        try
        {
            using var sender = await ConversationInboxChecks.Connect(client.BaseAddress!, tokens["alice-hybrid"]);
            using var late = await Post("bob-hybrid", $"/messages/{delayedRead}/receipt", new ReceiptRequest(ReceiptKind.Read, false));
            late.EnsureSuccessStatusCode();
            Check((await ConversationInboxChecks.DrainThroughBarrier(sender, target => target == "message.receipt"))
                .All(item => item.GetProperty("messageId").GetString() != delayedRead), "disabled receipts suppress late public read events");
            await Mutate(async db =>
            {
                var row = (await db.Messages.SingleAsync(m => m.Id == delayedRead)).Receipts.Single(r => r.DeviceId == peerDevice);
                Check(row.ReadAt == null && row.AccountReadAt != null && row.DeliveredAt != null,
                    "a late read stays private while confirming only the reading device's delivery");
            });
        }
        finally { await Mutate(async db => (await db.Users.SingleAsync(u => u.Id == peerUser)).PrivacySettings.ReadReceipts = true); }
        var privateReadId = persistedIds[24];
        var oneViewId = persistedIds[25];
        await Mutate(async db => (await db.Messages.SingleAsync(row => row.Id == oneViewId)).DeleteAfterRead = true);
        using (var response = await Post("bob-hybrid", "/messages/sync/read", new AccountMessageReadRequest(chatId, [oneViewId])))
            Check((await response.Content.ReadFromJsonAsync<MessageSyncAckResponse>(json))?.Acknowledged == 1,
                "viewing the one-view card acknowledges it privately without consuming it");
        using (var response = await Post("bob-client-two", "/messages/sync/read-state", new MessageSyncAckRequest([oneViewId])))
            Check((await response.Content.ReadFromJsonAsync<List<AccountMessageReadState>>(json))?.Single().MessageId == oneViewId,
                "another device recovers the one-view card account acknowledgment");
        await Mutate(async db =>
        {
            var message = await db.Messages.SingleAsync(row => row.Id == oneViewId);
            var receipt = message.Receipts.Single(row => row.UserId == peerUser && row.DeviceId == peerDevice);
            Check(receipt.AccountReadAt is not null && receipt.ReadAt is null && receipt.DeletedAt is null,
                "a card acknowledgment neither leaks a public read receipt nor destroys the one-view content");
        });
        using (var response = await Post(null, "/messages/sync/read", new AccountMessageReadRequest(chatId, [privateReadId])))
            Check(response.StatusCode == HttpStatusCode.Unauthorized, "private read synchronization requires authentication");
        using (var response = await Post("stranger", "/messages/sync/read", new AccountMessageReadRequest(chatId, [privateReadId])))
            Check((await response.Content.ReadFromJsonAsync<MessageSyncAckResponse>(json))?.Acknowledged == 0, "another account cannot mark the recipient message read");
        using (var response = await Post("bob-hybrid", "/messages/sync/read", new AccountMessageReadRequest(otherChatId, [privateReadId])))
            Check((await response.Content.ReadFromJsonAsync<MessageSyncAckResponse>(json))?.Acknowledged == 0, "a receipt cannot be moved into another conversation");
        using (var response = await Post("bob-hybrid", "/messages/sync/read", new AccountMessageReadRequest(chatId, [privateReadId, privateReadId])))
            Check((await response.Content.ReadFromJsonAsync<MessageSyncAckResponse>(json))?.Acknowledged == 1, "private read acknowledgements are durable and deduplicate message IDs");
        using (var response = await Post("bob-client-two", "/messages/sync/read-state", new MessageSyncAckRequest([privateReadId, persistedIds[1]])))
            Check((await response.Content.ReadFromJsonAsync<List<AccountMessageReadState>>(json))?.Single().MessageId == privateReadId,
                "a disconnected device can recover only the messages read on the same account");
        using (var response = await Post("alice-hybrid", "/messages/sync/read-state", new MessageSyncAckRequest([privateReadId])))
            Check((await response.Content.ReadFromJsonAsync<List<AccountMessageReadState>>(json))?.Count == 0, "the sender cannot query a recipient private read");
        using (var response = await Post("bob-client-two", "/messages/history-recovery", new MessageHistoryRecoveryRequest([privateReadId])))
            Check((await response.Content.ReadFromJsonAsync<MessageHistoryRecoveryResponse>(json))?.Messages.Single().Receipts
                .Any(receipt => receipt.UserId == peerUser && receipt.ReadAt is not null) == true, "private reads survive history hydration on the recipient other device");
        using (var response = await Post("alice-hybrid", "/messages/history-recovery", new MessageHistoryRecoveryRequest([privateReadId])))
            Check((await response.Content.ReadFromJsonAsync<MessageHistoryRecoveryResponse>(json))?.Messages.Single().Receipts
                .All(receipt => receipt.UserId != peerUser || receipt.ReadAt is null) == true, "private reads remain private in the sender history response");
        await Mutate(async db =>
        {
            var message = await db.Messages.SingleAsync(row => row.Id == privateReadId);
            message.Receipts.Single(receipt => receipt.UserId == peerUser && receipt.DeviceId == peerDevice).DeletedAt = DateTimeOffset.UtcNow;
        });
        using (var response = await Post("bob-client-two", "/messages/history-recovery", new MessageHistoryRecoveryRequest([privateReadId])))
        {
            var state = await response.Content.ReadFromJsonAsync<MessageHistoryRecoveryResponse>(json);
            Check(state?.Messages.Count == 0 && state.DeletedMessages.Single().MessageId == privateReadId,
                "history recovery confirms account deletion without returning its encrypted envelope");
        }
        using(var outsider=await Post("stranger",sendPath,Frame(loadPrefix+"outsider")))
            Check(outsider.StatusCode==HttpStatusCode.NotFound,"a different account cannot inject a message into the loaded conversation");
        using(var outsider=await Post("stranger",$"/messages/{persistedIds[0]}/receipt",new ReceiptRequest(ReceiptKind.Delivered,null)))
            Check(outsider.StatusCode==HttpStatusCode.NotFound,"a different account cannot forge delivery acknowledgements during load");
        foreach(var id in persistedIds.Take(24))
        {
            using var receipt=await Post("bob-hybrid",$"/messages/{id}/receipt",new ReceiptRequest(ReceiptKind.Delivered,null));
            if(receipt.StatusCode!=HttpStatusCode.OK)throw new InvalidOperationException("A load message could not be acknowledged by its recipient.");
        }
        await using(var scope=app.Services.CreateAsyncScope())
        {
            var db=scope.ServiceProvider.GetRequiredService<NivraDbContext>();var received=persistedIds.Take(24).ToList();
            Check(await db.Messages.CountAsync(row=>received.Contains(row.Id)&&row.Receipts.Any(receipt=>receipt.UserId==peerUser&&receipt.DeviceId==peerDevice&&receipt.DeliveredAt!=null))==24,
                "recipient acknowledgements persist correctly after the concurrent load burst");
        }
        var batch = persistedIds.Skip(32).Take(96).ToList();
        var readTime = System.Diagnostics.Stopwatch.StartNew();
        var receivedCounts = await Task.WhenAll(new[] { "bob-hybrid", "bob-client-two" }.Select(async account =>
        {
            using var response = await Post(account, "/messages/sync/read",
                new AccountMessageReadRequest(chatId, [..batch, batch[0], privateReadId]));
            return (await response.Content.ReadFromJsonAsync<MessageSyncAckResponse>(json))?.Acknowledged;
        }));
        readTime.Stop();
        Check(receivedCounts.All(count => count == batch.Count),
            "two sessions acknowledge the same batch without duplicates or reviving a deleted message");
        using (var state = await Post("bob-client", "/messages/sync/read-state",
            new MessageSyncAckRequest([..batch, privateReadId, persistedIds[128]])))
        {
            var rows = await state.Content.ReadFromJsonAsync<List<AccountMessageReadState>>(json);
            Check(rows?.Count == batch.Count && batch.ToHashSet().SetEquals(rows.Select(row => row.MessageId)),
                "a third session sees the exact batch while the next message stays unread");
        }
        using (var state = await Post("alice-hybrid", "/messages/sync/read-state", new MessageSyncAckRequest(batch)))
            Check((await state.Content.ReadFromJsonAsync<List<AccountMessageReadState>>(json))?.Count == 0,
                "concurrent account reads never expose a private acknowledgment to the sender");
        Console.WriteLine($"READ_LOAD sessions=2 messages={batch.Count} elapsedMs={readTime.ElapsedMilliseconds}");
        Console.WriteLine($"LOAD messages={loadMessages} httpSends={loadMessages*2} maxConcurrentRequests={concurrentPairs*2} elapsedMs={elapsed.ElapsedMilliseconds} errors=0 duplicates=0 lost=0; isolated PostgreSQL synthetic frames, not a production capacity estimate");
        await Mutate(async db=>(await db.Devices.SingleAsync(row=>row.Id==peerDevice)).RevokedAt=DateTimeOffset.UtcNow);
        try
        {
            using var revoked=await Post("alice-hybrid",sendPath,Frame("revoked-"+Guid.NewGuid().ToString("N")));
            Check(revoked.StatusCode==HttpStatusCode.BadRequest,"revoking the selected device prevents later sends instead of silently dropping its participant");
        }
        finally {await Mutate(async db=>(await db.Devices.SingleAsync(row=>row.Id==peerDevice)).RevokedAt=null);}
        Console.WriteLine($"PASS {passed} real PostgreSQL message send, retry and receipt checks");
    }
}
