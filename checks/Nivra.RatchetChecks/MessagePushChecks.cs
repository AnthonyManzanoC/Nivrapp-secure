using System.Collections.Concurrent;
using System.Net;
using System.Security.Cryptography;
using System.Text.Json;
using Microsoft.AspNetCore.DataProtection;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Options;
using Nivra.Api.Domain;
using Nivra.Api.Infrastructure;
using Nivra.Api.Services;

public static class MessagePushChecks
{
    public static async Task Run(IServiceProvider appServices)
    {
        var passed=0;
        void Check(bool value,string label) { if(!value)throw new InvalidOperationException(label);passed++;Console.WriteLine("PASS "+label); }
        string connection;
        await using(var scope=appServices.CreateAsyncScope()) connection=scope.ServiceProvider.GetRequiredService<NivraDbContext>().Database.GetConnectionString()!;
        var transport=new FixturePushTransport();
        var services=new ServiceCollection();
        services.AddDbContext<NivraDbContext>(options=>options.UseNpgsql(connection));
        services.AddSingleton<IHttpClientFactory>(transport);
        services.AddSingleton<IDataProtectionProvider>(new EphemeralDataProtectionProvider());
        services.AddSingleton<IConfiguration>(new ConfigurationBuilder().Build());
        services.AddSingleton<IOptionsMonitor<NivraPushOptions>>(new FixtureOptions(new() {Enabled=true,Provider="Synthetic",WebPush=new() {Enabled=true}}));
        services.AddLogging(); services.AddSingleton<PushNotificationService>();
        await using var provider=services.BuildServiceProvider();
        var pushes=provider.GetRequiredService<PushNotificationService>();
        var scopes=provider.GetRequiredService<IServiceScopeFactory>();
        var now=DateTimeOffset.UtcNow;
        const string recipient="usr-push-recipient",sender="usr-push-sender",chatId="chat-push-lab",firstMessage="msg-push-first";
        async Task Mutate(Func<NivraDbContext,Task> action)
        {
            await using var scope=provider.CreateAsyncScope();var db=scope.ServiceProvider.GetRequiredService<NivraDbContext>();
            await action(db);await db.SaveChangesAsync();
        }
        string B64(byte[] bytes)=>Convert.ToBase64String(bytes).TrimEnd('=').Replace('+','-').Replace('/','_');
        string Subscription(string id)
        {
            using var key=ECDsa.Create(ECCurve.NamedCurves.nistP256);var point=key.ExportParameters(false).Q;
            return JsonSerializer.Serialize(new {endpoint="https://push-fixture.invalid/"+id,keys=new {p256dh=B64([4,..point.X!,..point.Y!]),auth=B64(RandomNumberGenerator.GetBytes(16))}});
        }
        DeviceRecord Device(string id,string user,bool revoked=false)=>new() {Id=id,UserId=user,Name="Synthetic push destination",IsTrusted=true,CreatedAt=now,RevokedAt=revoked?now:null};
        MessageEnvelope Message(string id, DateTimeOffset? received = null)=>new() {Id=id,ClientMessageId=id,ConversationId=chatId,SenderUserId=sender,SenderDeviceId="dev-push-sender",ServerReceivedAt=received ?? now,
            Recipients=[new() {UserId=sender,DeviceId="dev-push-sender",Ciphertext="opaque"},new() {UserId=recipient,DeviceId="dev-push-00",Ciphertext="opaque"}]};
        await Mutate(db=>
        {
            foreach(var id in new[]{recipient,sender}) db.Users.Add(new() {Id=id,Alias=id,PasswordHash=new("fixture",1,"fixture","fixture"),CreatedAt=now,UpdatedAt=now});
            db.Devices.Add(Device("dev-push-sender",sender));
            for(var index=0;index<13;index++)
            {
                var destination=Device($"dev-push-{index:00}",recipient,index==9);
                destination.LastSeenAt=now.AddDays(-6);
                db.Devices.Add(destination);
                db.Sessions.Add(new()
                {
                    Id=$"ses-push-{index:00}",UserId=recipient,DeviceId=destination.Id,RefreshTokenHash=$"refresh-push-{index:00}",
                    CreatedAt=now.AddDays(-10),ExpiresAt=index==11?now.AddDays(-1):now.AddDays(20),RevokedAt=index==12?now.AddDays(-1):null
                });
            }
            var chat=new ConversationRecord {Id=chatId,Type=ConversationType.Direct,CreatedByUserId=sender,CreatedAt=now,UpdatedAt=now};
            chat.Participants.Add(new() {UserId=sender,JoinedAt=now});chat.Participants.Add(new() {UserId=recipient,JoinedAt=now});db.Conversations.Add(chat);
            for(var index=0;index<13;index++)
            {
                var id=$"push-token-{index:00}";
                db.PushTokens.Add(new() {Id=id,UserId=recipient,DeviceId=$"dev-push-{index:00}",Provider="webpush",TokenHash=id,TokenCiphertext=pushes.ProtectToken(Subscription(id)),CreatedAt=now,RevokedAt=index==10?now:null});
            }
            db.PushTokens.Add(new() {Id="push-token-foreign",UserId="usr-lab-carol",DeviceId="dev-lab-carol",Provider="webpush",TokenHash="push-token-foreign",TokenCiphertext=pushes.ProtectToken(Subscription("foreign")),CreatedAt=now});
            db.PushTokens.Add(new() {Id="push-token-mismatched",UserId=recipient,DeviceId="dev-lab-carol",Provider="webpush",TokenHash="push-token-mismatched",TokenCiphertext=pushes.ProtectToken(Subscription("mismatched")),CreatedAt=now});
            var message=Message(firstMessage);db.Messages.Add(message);MessagePushOutbox.Enqueue(db,message);
            return Task.CompletedTask;
        });
        async Task<MessagePushOutboxItem> ReadJob(string id)
        {
            await using var scope=provider.CreateAsyncScope();return await scope.ServiceProvider.GetRequiredService<NivraDbContext>().MessagePushOutbox.AsNoTracking().SingleAsync(row=>row.MessageId==id);
        }
        var first=await ReadJob(firstMessage);
        Check(first.RecipientUserId==recipient,"persisting a message enqueues one opaque notification job and excludes its sender");
        // Eight transports never answer. A short outer deadline models the real
        // worker budget without waiting for external services or using the network.
        for(var attempt=0;attempt<3;attempt++)
        {
            first=await ReadJob(firstMessage);var completed=MessagePushOutbox.CompletedDestinations(first);
            async Task Acknowledge(string tokenId)
            {
                completed.Add(tokenId);
                await Mutate(async db=>{(await db.MessagePushOutbox.SingleAsync(row=>row.MessageId==firstMessage)).CompletedPushTokenIdsJson=JsonSerializer.Serialize(completed);});
            }
            using var deadline=new CancellationTokenSource(TimeSpan.FromMilliseconds(250));
            try { await pushes.DispatchMessageAsync(recipient,chatId,firstMessage,sender,deadline.Token,completed,Acknowledge,attempt*4); }
            catch(OperationCanceledException) when(deadline.IsCancellationRequested) { }
        }
        first=await ReadJob(firstMessage);
        Check(transport.Succeeded.GetValueOrDefault("push-token-08")==1 && MessagePushOutbox.CompletedDestinations(first).Contains("push-token-08"),
            "a ninth healthy destination is acknowledged durably despite eight permanently stalled earlier destinations");
        Check(!transport.Attempts.ContainsKey("push-token-09")&&!transport.Attempts.ContainsKey("push-token-10")&&!transport.Attempts.ContainsKey("foreign")&&!transport.Attempts.ContainsKey("mismatched"),
            "push routing excludes revoked devices, revoked tokens, other accounts and mismatched device ownership");
        Check(!transport.Attempts.ContainsKey("push-token-11")&&!transport.Attempts.ContainsKey("push-token-12") && transport.Succeeded.ContainsKey("push-token-08"),
            "a device last seen six days ago receives push with a live refresh session, while expired or logged-out sessions cannot receive it");
        transport.Stall=false;
        var worker=new MessagePushOutboxWorker(scopes,TimeProvider.System,NullLogger<MessagePushOutboxWorker>.Instance);
        await worker.RunOnceAsync(CancellationToken.None);
        first=await ReadJob(firstMessage);
        Check(first.CompletedAt is not null && MessagePushOutbox.CompletedDestinations(first).Count==9 && transport.Succeeded["push-token-08"]==1,
            "a replacement worker resumes persisted per-destination progress without notifying an already acknowledged device again");
        const string voluntary = "msg-after-voluntary-unregister";
        await Mutate(db =>
        {
            var message = Message(voluntary, DateTimeOffset.UtcNow);
            db.Messages.Add(message);
            MessagePushOutbox.Enqueue(db, message);
            return Task.CompletedTask;
        });
        await worker.RunOnceAsync(CancellationToken.None);
        Check((await ReadJob(voluntary)).CompletedAt is not null && !transport.Attempts.ContainsKey("push-token-10"),
            "a recently disabled address neither receives nor holds subsequent alerts");
        transport.Attempts.Clear();transport.Succeeded.Clear();
        const string privateRead="msg-push-account-read";
        await Mutate(db=>
        {
            var message=Message(privateRead);
            message.Receipts.Add(new() {UserId=recipient,DeviceId="dev-push-00",AccountReadAt=now});
            db.Messages.Add(message);MessagePushOutbox.Enqueue(db,message);
            return Task.CompletedTask;
        });
        await worker.RunOnceAsync(CancellationToken.None);
        Check((await ReadJob(privateRead)).CompletedAt is not null&&transport.Attempts.IsEmpty,
            "marking read with public receipts disabled suppresses delayed delivery on every linked device");
        const string readDuringDelivery = "msg-push-read-while-sending";
        await Mutate(db =>
        {
            var message = Message(readDuringDelivery);
            db.Messages.Add(message);
            MessagePushOutbox.Enqueue(db, message);
            return Task.CompletedTask;
        });
        transport.RejectAsync = async id =>
        {
            if (id == "push-token-00") await Mutate(async db =>
            {
                var message = await db.Messages.SingleAsync(row => row.Id == readDuringDelivery);
                message.Receipts.Add(new() { UserId = recipient, DeviceId = "dev-push-00", AccountReadAt = DateTimeOffset.UtcNow });
            });
            return false;
        };
        await worker.RunOnceAsync(CancellationToken.None);
        Check((await ReadJob(readDuringDelivery)).CompletedAt is not null && transport.Attempts.Count == 4 &&
            !transport.Attempts.ContainsKey("push-token-04"),
            "a private read during the first batch cancels remaining message wake-ups");
        transport.Attempts.Clear(); transport.Succeeded.Clear();
        const string answeredDuringDelivery = "cal-push-answered-while-sending";
        await Mutate(db =>
        {
            var call = new CallSession
            {
                Id = answeredDuringDelivery, ConversationId = chatId, InitiatorUserId = sender, InitiatorDeviceId = "dev-push-sender",
                InitiatorSessionId = "push-caller", Type = CallType.Video, Status = CallStatus.Ringing,
                StartedAt = DateTimeOffset.UtcNow, ParticipantUserIds = [sender, recipient]
            };
            db.Calls.Add(call);
            CallPushOutbox.Enqueue(db, call);
            return Task.CompletedTask;
        });
        transport.RejectAsync = async id =>
        {
            if (id == "push-token-00") await Mutate(async db =>
            {
                await CallPushOutbox.AcknowledgeAsync(db, answeredDuringDelivery, recipient, "dev-push-00",
                    DateTimeOffset.UtcNow, CancellationToken.None);
            });
            return false;
        };
        var callWorker = new CallPushOutboxWorker(scopes, TimeProvider.System, NullLogger<CallPushOutboxWorker>.Instance);
        await callWorker.RunOnceAsync(CancellationToken.None);
        await Mutate(async db =>
        {
            var wake = await db.CallPushOutbox.SingleAsync(row => row.CallId == answeredDuringDelivery);
            Check(wake.AnsweredDeviceId == "dev-push-00" && wake.DismissedAt is null &&
                transport.Attempts.Count == 4 && !transport.Attempts.ContainsKey("push-token-04"),
                "an answer during the first batch stops later ringing alerts and preserves the silent dismissal");
        });
        transport.RejectAsync = null;
        transport.Attempts.Clear(); transport.Succeeded.Clear();
        await callWorker.RunOnceAsync(CancellationToken.None);
        Check(transport.Succeeded.Count == 8 && !transport.Attempts.ContainsKey("push-token-00") &&
            transport.Succeeded.Values.All(count => count == 1),
            "a silent answer reaches each sibling even when its ringing notification was already acknowledged");
        transport.Attempts.Clear(); transport.Succeeded.Clear();
        const string racingMessage="msg-push-racing";
        await Mutate(db=>{var message=Message(racingMessage);db.Messages.Add(message);MessagePushOutbox.Enqueue(db,message);return Task.CompletedTask;});
        var otherWorker=new MessagePushOutboxWorker(scopes,TimeProvider.System,NullLogger<MessagePushOutboxWorker>.Instance);
        await Task.WhenAll(worker.RunOnceAsync(CancellationToken.None),otherWorker.RunOnceAsync(CancellationToken.None));
        var raced=await ReadJob(racingMessage);
        Check(raced.CompletedAt is not null&&transport.Succeeded.Count==9&&transport.Succeeded.Values.All(count=>count==1),
            "two PostgreSQL workers atomically lease a message job and notify each active destination once");
        transport.Attempts.Clear();transport.Succeeded.Clear();
        const string removedMessage="msg-push-removed";
        await Mutate(async db=>
        {
            var message=Message(removedMessage);db.Messages.Add(message);MessagePushOutbox.Enqueue(db,message);
            (await db.Conversations.SingleAsync(row=>row.Id==chatId)).Participants.Single(row=>row.UserId==recipient).RemovedAt=now;
        });
        await worker.RunOnceAsync(CancellationToken.None);
        Check((await ReadJob(removedMessage)).CompletedAt is not null&&transport.Attempts.Count==0,
            "removed conversation membership suppresses a previously queued notification before transport delivery");
        transport.Ttls.Clear();
        await pushes.DispatchMessageAsync(recipient,chatId,"msg-push-short-ttl",sender,CancellationToken.None,expiresAt:DateTimeOffset.UtcNow.AddSeconds(1));
        Check(transport.Ttls.Count==9&&transport.Ttls.All(ttl=>ttl is >=0 and <=1),
            "provider queue retention is bounded by the message privacy expiration instead of a day-long default");
        transport.Attempts.Clear();transport.Succeeded.Clear();transport.Stall=true;
        for(var attempt=0;attempt<3;attempt++)
        {
            using var deadline=new CancellationTokenSource(TimeSpan.FromMilliseconds(250));
            try { await pushes.DispatchIncomingCallAsync(recipient,chatId,"call-push-fairness",sender,"Synthetic",CallType.Voice,now.AddSeconds(75),deadline.Token,attempt*4); }
            catch(OperationCanceledException) when(deadline.IsCancellationRequested) { }
        }
        Check(transport.Succeeded.GetValueOrDefault("push-token-08")==1 && !transport.Attempts.ContainsKey("push-token-11") && !transport.Attempts.ContainsKey("push-token-12"),
            "call retries rotate to a later healthy linked device after its app has been closed for six days");
        transport.Attempts.Clear();transport.Stall=false;
        await pushes.DispatchIncomingCallAsync(recipient,chatId,"call-push-stale",sender,"Synthetic",CallType.Voice,DateTimeOffset.UtcNow.AddSeconds(-1),CancellationToken.None);
        Check(transport.Attempts.Count==0,"an expired invitation is never posted to the provider");
        await Mutate(async db=>(await db.Conversations.SingleAsync(item=>item.Id==chatId)).Type=ConversationType.Group);
        var suppressed=await pushes.DispatchIncomingCallAsync(recipient,chatId,"call-push-removed",sender,"Synthetic",CallType.Voice,DateTimeOffset.UtcNow.AddSeconds(30),CancellationToken.None);
        Check(suppressed&&transport.Attempts.Count==0,"a removed group member receives no incoming call alert even if the job is still live");

        transport.Attempts.Clear();transport.Succeeded.Clear();
        const string renewingMessage="msg-push-renewing";
        await Mutate(async db=>
        {
            var chat=await db.Conversations.SingleAsync(row=>row.Id==chatId);
            chat.Participants.Single(row=>row.UserId==recipient).RemovedAt=null;
            var message=Message(renewingMessage);db.Messages.Add(message);MessagePushOutbox.Enqueue(db,message);
        });
        async Task<bool> RenewPhone(string tokenHash,string subscription)
        {
            await using var scope=provider.CreateAsyncScope();
            var store=new PgSqlNivraStore(scope.ServiceProvider.GetRequiredService<NivraDbContext>());
            return await store.TryRenewNativePushTokenAsync(new PushTokenRecord {
                Id="psh-fixture-"+tokenHash,UserId=recipient,DeviceId="dev-push-08",Provider="webpush",
                TokenHash=tokenHash,TokenCiphertext=pushes.ProtectToken(subscription),CreatedAt=DateTimeOffset.UtcNow
            },"refresh-push-08");
        }
        // The device refreshes its protected registration between dispatch and
        // the negative provider response, reusing the same opaque membership ID.
        transport.RejectAsync=async id=>
        {
            if(id!="push-token-08")return false;
            return await RenewPhone(id,Subscription("refreshed-phone"));
        };
        await worker.RunOnceAsync(CancellationToken.None);
        var pending=await ReadJob(renewingMessage);
        Check(pending.CompletedAt is null && MessagePushOutbox.CompletedDestinations(pending).Count==8 &&
              !MessagePushOutbox.CompletedDestinations(pending).Contains("push-token-08"),
            "a delayed invalid response records only the eight destinations that accepted the message");
        transport.RejectAsync=null;
        await Mutate(async db=>
        {
            Check(await db.PushTokens.AnyAsync(token=>token.Id=="push-token-08"&&token.RevokedAt==null),
                "a late rejection cannot disable a background renewal of the same phone");
            (await db.MessagePushOutbox.SingleAsync(row=>row.MessageId==renewingMessage)).NextAttemptAt=DateTimeOffset.UtcNow.AddSeconds(-1);
        });
        await otherWorker.RunOnceAsync(CancellationToken.None);
        Check((await ReadJob(renewingMessage)).CompletedAt is not null && transport.Succeeded.GetValueOrDefault("refreshed-phone")==1 &&
            transport.Succeeded.Count==9 && transport.Succeeded.Values.All(count=>count==1),
            "a replacement worker delivers to the renewed destination without replaying successful devices");

        // A healthy PC accepts the message. The mobile address expires, and
        // the worker retries before the phone can renew its registration.
        const string partial="msg-push-partial-rotation";
        transport.Attempts.Clear();transport.Succeeded.Clear();
        transport.RejectAsync=id=>Task.FromResult(id=="push-token-07");
        await Mutate(db=>{var message=Message(partial);db.Messages.Add(message);MessagePushOutbox.Enqueue(db,message);return Task.CompletedTask;});
        await worker.RunOnceAsync(CancellationToken.None);
        transport.RejectAsync=null;
        await Mutate(async db=>(await db.MessagePushOutbox.SingleAsync(row=>row.MessageId==partial)).NextAttemptAt=DateTimeOffset.UtcNow.AddSeconds(-1));
        await otherWorker.RunOnceAsync(CancellationToken.None);
        var partialJob=await ReadJob(partial);
        Check(partialJob.CompletedAt is null && partialJob.Attempts==2 && transport.Succeeded.Count==8 &&
            transport.Succeeded.Values.All(count=>count==1), "desktop acceptance cannot strand an inactive phone during token rotation");
        await using(var renewScope=provider.CreateAsyncScope())
        {
            var store=new PgSqlNivraStore(renewScope.ServiceProvider.GetRequiredService<NivraDbContext>());
            Check(await store.TryRenewNativePushTokenAsync(new PushTokenRecord {
                Id="replacement-07",UserId=recipient,DeviceId="dev-push-07",Provider="webpush",TokenHash="replacement-hash-07",
                TokenCiphertext=pushes.ProtectToken(Subscription("replacement-07")),CreatedAt=DateTimeOffset.UtcNow
            },"refresh-push-07"),"the previously inactive phone can renew without relaunching");
        }
        await worker.RunOnceAsync(CancellationToken.None);
        Check((await ReadJob(partial)).CompletedAt is not null && transport.Succeeded.GetValueOrDefault("replacement-07")==1 &&
            transport.Succeeded.Count==9 && transport.Succeeded.Values.All(count=>count==1),
            "replacement mobile address receives the pending message once without replaying other sessions");

        // The recipient last opened the phone six days ago. A provider can
        // reject that route during a call before the message worker even starts.
        const string rotatingCall = "cal-rotate-with-pc", duringCall = "msg-rotate-with-pc";
        await Mutate(db =>
        {
            var call = new CallSession { Id=rotatingCall, ConversationId=chatId, InitiatorUserId=sender,
                ParticipantUserIds=[sender,recipient], StartedAt=DateTimeOffset.UtcNow, Status=CallStatus.Ringing, Type=CallType.Video };
            db.Calls.Add(call);
            CallPushOutbox.Enqueue(db, call);
            var message = Message(duringCall);
            db.Messages.Add(message);
            MessagePushOutbox.Enqueue(db, message);
            return Task.CompletedTask;
        });
        transport.Attempts.Clear(); transport.Succeeded.Clear();
        transport.RejectAsync = id => Task.FromResult(id == "refreshed-phone");
        await callWorker.RunOnceAsync(CancellationToken.None);
        transport.RejectAsync = null;
        await Mutate(async db =>
        {
            var row = await db.CallPushOutbox.SingleAsync(item => item.CallId == rotatingCall);
            Check(row.CompletedAt is null && JsonSerializer.Deserialize<string[]>(row.CompletedPushTokenIdsJson)!.Length == 8
                && transport.Succeeded.Count == 8, "a PC accepting a video call cannot mask a rejected phone address");
            row.NextAttemptAt = DateTimeOffset.UtcNow.AddSeconds(-1);
        });
        var restarted = new CallPushOutboxWorker(scopes, TimeProvider.System, NullLogger<CallPushOutboxWorker>.Instance);
        await restarted.RunOnceAsync(CancellationToken.None);
        Check(transport.Succeeded.Count == 8 && transport.Succeeded.Values.All(n => n == 1),
            "a replacement worker preserves accepted rings while the phone has no route");
        await worker.RunOnceAsync(CancellationToken.None);
        Check((await ReadJob(duringCall)).CompletedAt is null && transport.Succeeded.Values.All(n => n == 2),
            "a first message attempt notices the phone address rejected by a concurrent call");
        const string afterRejection = "msg-after-invalid-address";
        await Mutate(db =>
        {
            var message = Message(afterRejection, DateTimeOffset.UtcNow);
            db.Messages.Add(message);
            MessagePushOutbox.Enqueue(db, message);
            return Task.CompletedTask;
        });
        await worker.RunOnceAsync(CancellationToken.None);
        Check((await ReadJob(afterRejection)).CompletedAt is null && transport.Succeeded.Values.All(n => n == 3),
            "a message arriving just after the rejection also waits for the phone to renew");
        Check(await RenewPhone("recovered-route", Subscription("recovered-route")), "the sleeping phone registers a fresh address");
        await restarted.RunOnceAsync(CancellationToken.None);
        await worker.RunOnceAsync(CancellationToken.None);
        await Mutate(async db =>
        {
            var row = await db.CallPushOutbox.SingleAsync(item => item.CallId == rotatingCall);
            Check(row.CompletedAt is not null && (await ReadJob(duringCall)).CompletedAt is not null &&
                (await ReadJob(afterRejection)).CompletedAt is not null &&
                transport.Succeeded.GetValueOrDefault("recovered-route") == 3 &&
                transport.Succeeded.Count == 9 && transport.Succeeded.Values.All(n => n == 3),
                "the replacement route receives the call and both messages once without repeating other devices");
        });

        // Simulate an installation whose only remaining address just expired.
        await Mutate(async db=>
        {
            foreach(var token in await db.PushTokens.Where(token=>token.UserId==recipient && token.DeviceId!="dev-push-08").ToListAsync())
                token.RevokedAt=now;
        });
        transport.Attempts.Clear();transport.Succeeded.Clear();
        transport.RejectAsync=id=>Task.FromResult(id=="recovered-route");
        var callExpiry=DateTimeOffset.UtcNow.AddSeconds(60);
        async Task<bool> RingPhone()=>await pushes.DispatchIncomingCallAsync(recipient,chatId,"call-push-renewed",sender,
            "Synthetic",CallType.Voice,callExpiry,CancellationToken.None);
        Check(!await RingPhone() && transport.Attempts.GetValueOrDefault("recovered-route")==1 && transport.Succeeded.IsEmpty,
            "an invitation with only a retired destination stays retryable until its original deadline");
        transport.RejectAsync=null;
        const string awaitingAddress="msg-push-waiting-address", pendingCall="call-awaiting-address";
        var backoff=DateTimeOffset.UtcNow.AddMinutes(4);
        await Mutate(db=>
        {
            var message=Message(awaitingAddress);
            db.Messages.Add(message);MessagePushOutbox.Enqueue(db,message);
            var job=db.MessagePushOutbox.Local.Single(row=>row.MessageId==awaitingAddress);
            job.Attempts=8;job.NextAttemptAt=backoff;
            var call=new CallSession {Id=pendingCall,InitiatorUserId=sender,ConversationId=chatId,
                ParticipantUserIds=[sender,recipient],StartedAt=DateTimeOffset.UtcNow,Status=CallStatus.Ringing,Type=CallType.Voice};
            db.Calls.Add(call);CallPushOutbox.Enqueue(db,call);
            var invitation=db.CallPushOutbox.Local.Single(row=>row.CallId==pendingCall);
            invitation.Attempts=4;invitation.NextAttemptAt=DateTimeOffset.UtcNow.AddSeconds(15);
            return Task.CompletedTask;
        });
        Check(!await RenewPhone("push-token-08",Subscription("retired")) && (await ReadJob(awaitingAddress)).NextAttemptAt>DateTimeOffset.UtcNow,
            "rejected renewal cannot trigger pending delivery");
        Check(!await RenewPhone("push-token-08",Subscription("retired")) &&
              await RenewPhone("rotated-phone",Subscription("rotated-phone")),
            "background renewal cannot resurrect a retired address but can register its replacement");
        var awakened=await ReadJob(awaitingAddress);
        Check(awakened.NextAttemptAt<=DateTimeOffset.UtcNow && awakened.Attempts==8 && awakened.CompletedAt is null,
            "replacement address wakes a waiting message without resetting prior attempts");
        await Mutate(async db=>
        {
            var invitation=await db.CallPushOutbox.SingleAsync(item=>item.CallId==pendingCall);
            Check(invitation.NextAttemptAt<=DateTimeOffset.UtcNow && invitation.Attempts==4 && invitation.CompletedAt is null,
                "replacement address wakes the pending invitation before its backoff elapses");
            db.Calls.Remove(await db.Calls.SingleAsync(item=>item.Id==pendingCall));
        });
        Check(await RingPhone() && transport.Succeeded.GetValueOrDefault("rotated-phone")==1 && transport.Succeeded.Count==1,
            "an invitation retry reaches the replacement address without reopening the app");
        await worker.RunOnceAsync(CancellationToken.None);
        Check((await ReadJob(awaitingAddress)).CompletedAt is not null && transport.Succeeded.GetValueOrDefault("rotated-phone")==2,
            "the queued message also arrives on the renewed address before the previous four-minute delay");

        await using(var renewalScope=provider.CreateAsyncScope())
        {
            var store=new PgSqlNivraStore(renewalScope.ServiceProvider.GetRequiredService<NivraDbContext>());
            PushTokenRecord Renewal(string index)=>new() {Id=$"psh-renew-{index}",UserId=recipient,DeviceId=$"dev-push-{index}",
                Provider="fcm",TokenHash=$"renewed-push-{index}",TokenCiphertext="opaque",CreatedAt=DateTimeOffset.UtcNow};
            Check(await store.TryRenewNativePushTokenAsync(Renewal("00"),"refresh-push-00"),"inactive-app renewal creates a new destination with an unexpired existing session");
            Check(!await store.TryRenewNativePushTokenAsync(Renewal("01"),"refresh-push-00") &&
                !await store.TryRenewNativePushTokenAsync(Renewal("11"),"refresh-push-11") && !await store.TryRenewNativePushTokenAsync(Renewal("12"),"refresh-push-12"),
                "atomic native renewal rejects cross-device, expired and revoked refresh credentials before saving a new token");
        }
        Console.WriteLine($"PASS {passed} durable multi-device push and privacy checks");
    }

    private sealed class FixtureOptions(NivraPushOptions value):IOptionsMonitor<NivraPushOptions>
    {
        public NivraPushOptions CurrentValue=>value;
        public NivraPushOptions Get(string? name)=>value;
        public IDisposable? OnChange(Action<NivraPushOptions,string?> listener)=>null;
    }
    private sealed class FixturePushTransport:HttpMessageHandler,IHttpClientFactory
    {
        public bool Stall=true;
        public Func<string,Task<bool>>? RejectAsync;
        public ConcurrentDictionary<string,int> Attempts {get;}=new();
        public ConcurrentDictionary<string,int> Succeeded {get;}=new();
        public ConcurrentBag<int> Ttls {get;}=new();
        public HttpClient CreateClient(string name)=>new(this,disposeHandler:false);
        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request,CancellationToken ct)
        {
            if(request.RequestUri?.Host!="push-fixture.invalid")throw new InvalidOperationException("A push fixture attempted real network access.");
            var id=request.RequestUri.AbsolutePath.Trim('/');Attempts.AddOrUpdate(id,1,(_,count)=>count+1);
            Ttls.Add(int.Parse(request.Headers.GetValues("TTL").Single(),System.Globalization.CultureInfo.InvariantCulture));
            if(Stall&&id!="push-token-08")await Task.Delay(Timeout.Infinite,ct);
            if(RejectAsync is { } reject && await reject(id))return new(HttpStatusCode.Gone);
            Succeeded.AddOrUpdate(id,1,(_,count)=>count+1);
            return new(HttpStatusCode.Created);
        }
    }
}
