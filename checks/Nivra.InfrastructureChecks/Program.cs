using System.Collections.Concurrent;
using System.Security.Cryptography;
using System.Text.Json;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;
using Nivra.Api.Contracts;
using Nivra.Api.Domain;
using Nivra.Api.Infrastructure;
using Nivra.Api.Services;
using Nivra.Api.Security;
using Npgsql;

var passed = 0;
void Check(bool value, string name) { if (!value) throw new InvalidOperationException(name); Console.WriteLine($"PASS {name}"); passed++; }
var sessionPool = new NpgsqlConnectionStringBuilder(PostgresConnection.ToNpgsqlConnectionString("Host=aws-1-example.pooler.supabase.com;Port=5432;Database=postgres;Username=fixture;Password=fixture"));
Check(sessionPool.MaxPoolSize == 3 && sessionPool.MinPoolSize == 0, "two session-pool APIs and rolling deployments use a bounded shared connection budget");
Check(sessionPool.ConnectionIdleLifetime == 30 && sessionPool.ConnectionPruningInterval == 5, "idle session-pool connections are released promptly");
var explicitPool = new NpgsqlConnectionStringBuilder(PostgresConnection.ToNpgsqlConnectionString("Host=aws-1-example.pooler.supabase.com;Port=5432;Database=postgres;Username=fixture;Password=fixture;Maximum Pool Size=2;Timeout=18;Include Error Detail=true;SSL Mode=VerifyFull"));
Check(explicitPool.MaxPoolSize == 2 && explicitPool.Timeout == 18 && explicitPool.SslMode == SslMode.VerifyFull && !explicitPool.IncludeErrorDetail, "connection budgets and stricter TLS survive normalization without enabling sensitive database details");
var uriPool = new NpgsqlConnectionStringBuilder(PostgresConnection.ToNpgsqlConnectionString("postgresql://fixture:p%40ss%3Aword@aws-1-example.pooler.supabase.com:5432/postgres?max_pool_size=2&connect_timeout=17"));
Check(uriPool.MaxPoolSize == 2 && uriPool.Timeout == 17 && uriPool.Password == "p@ss:word", "URL pool budgets and encoded credentials survive normalization");
var transactionPool = new NpgsqlConnectionStringBuilder(PostgresConnection.ToNpgsqlConnectionString("Host=aws-1-example.pooler.supabase.com;Port=6543;Database=postgres;Username=fixture;Password=fixture;Max Auto Prepare=10"));
Check(transactionPool.MaxAutoPrepare == 0, "transaction-mode poolers disable session-scoped prepared statements");
var exhaustedPool = new PostgresException("(EMAXCONNSESSION) max clients reached in session mode", "FATAL", "FATAL", "XX000");
Check(PostgresAvailability.IsUnavailable(new InvalidOperationException("request failed", exhaustedPool)), "pool exhaustion is a temporary dependency outage instead of a generic HTTP 500");
Check(!PostgresAvailability.IsUnavailable(new PostgresException("invalid syntax", "ERROR", "ERROR", "42601")), "database programming errors cannot masquerade as recoverable capacity failures");
var bindingSourceKey = JsonSerializer.Serialize(new { kty = "EC", crv = "P-256", x = new string('A',43), y = new string('B',43) });
var bindingSource = RatchetDirectoryService.Coordinates(bindingSourceKey)!;
var bindingTarget = new string('C',43) + ":" + new string('D',43);
var continuityBinding = new RatchetDeviceBinding { SourceDeviceId="source", TargetDeviceId="target", TargetIdentity=bindingTarget,
    Header=JsonSerializer.Serialize(new { v=1, alg="ECDH-P256-A256GCM", senderPublicKey=JsonSerializer.Deserialize<JsonElement>(bindingSourceKey) }), Ciphertext="opaque encrypted proof" };
Check(RatchetDirectoryService.BindingMatchesCurrentIdentities(continuityBinding,bindingTarget,bindingSource), "current encrypted continuity proofs remain available to their intended device");
Check(!RatchetDirectoryService.BindingMatchesCurrentIdentities(continuityBinding,new string('E',43)+":"+new string('F',43),bindingSource), "repairing the recipient key suppresses the old undecryptable binding");
Check(!RatchetDirectoryService.BindingMatchesCurrentIdentities(continuityBinding,bindingTarget,new string('E',43)+":"+new string('F',43)), "repairing the source key suppresses a binding signed by its previous legacy identity");
Check(!RatchetDirectoryService.BindingMatchesCurrentIdentities(continuityBinding,bindingTarget,null)
    && !RatchetDirectoryService.BindingMatchesCurrentIdentities(continuityBinding,null,bindingSource), "a missing public identity cannot authenticate a continuity proof");
continuityBinding.Header="{malformed";
Check(!RatchetDirectoryService.BindingMatchesCurrentIdentities(continuityBinding,bindingTarget,bindingSource), "a malformed stored proof is omitted without taking down the device directory");
var settings = new Dictionary<string, string?>
{
    ["MultiInstance:Enabled"] = "true", ["Security:TokenSigningKey"] = new string('x', 48),
    ["ConnectionStrings:Supabase"] = "Host=db.example.test;Database=postgres;Username=app;Password=fixture",
    ["ConnectionStrings:RealtimeRedis"] = "redis.example.test:6380,ssl=true,password=fixture",
    ["Storage:Provider"] = "S3", ["Storage:Endpoint"] = "https://storage.example.test", ["Storage:Bucket"] = "encrypted",
    ["Storage:AccessKeyId"] = "fixture", ["Storage:SecretAccessKey"] = "fixture", ["Push:Fcm:ProjectId"] = "project-fixture",
    ["LiveKit:Url"] = "wss://live.example.test", ["LiveKit:ApiKey"] = "fixture", ["LiveKit:ApiSecret"] = "fixture"
};
IConfiguration Config(Dictionary<string, string?> values) => new ConfigurationBuilder().AddInMemoryCollection(values).Build();
var config = Config(settings);
Check(TrustedProxyConfiguration.Read(config) is null, "unconfigured forwarded headers do not trust caller-supplied IPs");
var proxySettings = new Dictionary<string, string?> { ["ReverseProxy:Enabled"] = "true", ["ReverseProxy:KnownProxies:0"] = "192.0.2.2" };
var trustedProxy = TrustedProxyConfiguration.Read(Config(proxySettings))!;
Check(trustedProxy.KnownProxies.Count == 1 && trustedProxy.KnownProxies[0].ToString() == "192.0.2.2" && trustedProxy.KnownIPNetworks.Count == 0, "forwarded headers trust only explicitly configured proxies");
proxySettings = new() { ["ReverseProxy:Enabled"] = "true", ["ReverseProxy:KnownNetworks:0"] = "192.0.2.0/24" };
Check(TrustedProxyConfiguration.Read(Config(proxySettings))!.KnownIPNetworks.Count == 1, "explicit proxy networks retain bounded CIDR scope");
foreach (var network in new[] { "0.0.0.0/0", "::/0", "not-a-network", "192.0.2.0/99" })
{
    var rejected = false;
    try { TrustedProxyConfiguration.Read(Config(new() { ["ReverseProxy:Enabled"] = "true", ["ReverseProxy:KnownNetworks:0"] = network })); } catch (InvalidOperationException) { rejected = true; }
    Check(rejected, "malformed or all-network proxy trust is rejected");
}
var emptyProxyRejected = false;
try { TrustedProxyConfiguration.Read(Config(new() { ["ReverseProxy:Enabled"] = "true" })); } catch (InvalidOperationException) { emptyProxyRejected = true; }
Check(emptyProxyRejected, "enabled forwarded headers cannot start with an empty trust list");
var infrastructure = new InfrastructureReadiness(config);
Check(infrastructure.ClusterFingerprint?.Length == 64, "configured cluster has an opaque compatibility pin");
Check(SharedAuthRateLimiter.ScopeKey("user-fixture", "first-ip") == SharedAuthRateLimiter.ScopeKey("user-fixture", "second-ip"), "authenticated shared limits cannot reset by changing IP");
Check(SharedAuthRateLimiter.ScopeKey(null, "first-ip") != SharedAuthRateLimiter.ScopeKey(null, "second-ip"), "anonymous shared limits separate client IP scopes");
Check(!SharedAuthRateLimiter.ScopeKey("user-fixture", null).Contains("user-fixture") && SharedAuthRateLimiter.ScopeKey("user-fixture", null).Length == 64, "shared authentication keys do not store raw identities");
Check(infrastructure.IsApiFailoverReady(true, true, true), "healthy shared message infrastructure advertises core API failover ready");
Check(!infrastructure.IsMultiInstanceReady(true, false, true), "missing FCM preserves incomplete full readiness without blocking core API failover");
Check(!infrastructure.IsMultiInstanceReady(true, true, false), "missing Web Push preserves incomplete full readiness");
Check(infrastructure.IsMultiInstanceReady(true, true, true), "full readiness still requires both configured push transports");
Check(!infrastructure.IsMultiInstanceReady(false, true, true), "configured push cannot conceal unavailable core API dependencies");
Check(!infrastructure.IsApiFailoverReady(false, true, true), "unavailable database cannot advertise core API failover ready");
Check(!infrastructure.IsApiFailoverReady(true, false, true), "failed Redis PING cannot advertise core API failover ready");
Check(!infrastructure.IsApiFailoverReady(true, true, false), "unshared file storage cannot advertise core API failover ready");
var noPushProject = new InfrastructureReadiness(Config(new(settings) { ["Push:Fcm:ProjectId"] = "" }));
Check(noPushProject.IsApiFailoverReady(true, true, true) && !noPushProject.IsMultiInstanceReady(true, true, true), "missing FCM project permits core recovery while full readiness remains false");
var singleInstance = new InfrastructureReadiness(Config(new(settings) { ["MultiInstance:Enabled"] = "false" }));
Check(!singleInstance.IsApiFailoverReady(true, true, true), "single-instance mode cannot advertise core API failover ready");
Check(!infrastructure.ClusterFingerprint!.Contains("fixture"), "cluster pin exposes no credential or hostname");
Check(new InfrastructureReadiness(Config(new(settings))).ClusterFingerprint == infrastructure.ClusterFingerprint, "identically configured hosts match");
foreach (var pair in new Dictionary<string, string?>
{
    ["ConnectionStrings:Supabase"] = "Host=other.example.test;Database=postgres;Username=app;Password=fixture",
    ["ConnectionStrings:RealtimeRedis"] = "other.example.test:6380,ssl=true,password=fixture",
    ["MultiInstance:Namespace"] = "other-app", ["Security:TokenSigningKey"] = new string('y', 48),
    ["Storage:Bucket"] = "other", ["LiveKit:ApiSecret"] = "other", ["Push:Fcm:ProjectId"] = "other"
})
{
    var altered = new Dictionary<string, string?>(settings) { [pair.Key] = pair.Value };
    Check(new InfrastructureReadiness(Config(altered)).ClusterFingerprint != infrastructure.ClusterFingerprint, $"mismatched {pair.Key} cannot join the cluster");
}
foreach (var pair in new Dictionary<string, string?> { ["Security:TokenSigningKey"] = "weak", ["Storage:Provider"] = "Local", ["ConnectionStrings:RealtimeRedis"] = "" })
{
    var altered = new Dictionary<string, string?>(settings) { [pair.Key] = pair.Value };
    Check(!new InfrastructureReadiness(Config(altered)).IsApiFailoverReady(true, true, true), $"unsafe multi-instance {pair.Key} cannot advertise core API failover ready even with successful probes");
    var rejected = false;
    try { new InfrastructureReadiness(Config(altered)).ValidateStartup(false); } catch (InvalidOperationException) { rejected = true; }
    Check(rejected, $"unsafe multi-instance {pair.Key} fails at startup");
}
foreach (var pair in new Dictionary<string, string?>
{
    ["Security:TokenSigningKey"] = new string(' ', 48), ["Storage:Endpoint"] = "", ["Storage:SecretAccessKey"] = ""
})
{
    var altered = new Dictionary<string, string?>(settings) { [pair.Key] = pair.Value };
    Check(!new InfrastructureReadiness(Config(altered)).IsApiFailoverReady(true, true, true), $"incomplete {pair.Key} cannot advertise core API failover ready");
}
var cipher = new SharedStateCipher(settings["Security:TokenSigningKey"]!);
var encrypted = cipher.Protect("session-credentials");
Check(cipher.Unprotect(encrypted) == "session-credentials", "shared authorization round-trips encrypted");
Check(cipher.Protect("session-credentials") != encrypted && !encrypted.Contains("session-credentials"), "shared state uses a fresh nonce and hides credentials");
var bytes = Convert.FromBase64String(encrypted); bytes[^1] ^= 1;
var tamperRejected = false;
try { cipher.Unprotect(Convert.ToBase64String(bytes)); } catch (CryptographicException) { tamperRejected = true; }
Check(tamperRejected, "modified shared credentials are rejected");
var wrongKeyRejected = false;
try { new SharedStateCipher("wrong-cluster-secret").Unprotect(encrypted); } catch (CryptographicException) { wrongKeyRejected = true; }
Check(wrongKeyRejected, "another cluster cannot decrypt authorization");
var downloadNow = DateTimeOffset.UtcNow;
Check(EncryptedDownloadPolicy.Deadline(downloadNow, null) == downloadNow.AddSeconds(60), "download authorization expires after sixty seconds");
Check(EncryptedDownloadPolicy.Deadline(downloadNow, downloadNow.AddSeconds(8)) == downloadNow.AddSeconds(8), "download cannot outlive the encrypted file");
Check(EncryptedDownloadPolicy.IsValidUrl("https://store.example.test/bucket/object?X-Amz-Signature=fixture", "https://store.example.test/storage/v1/s3"), "signed download remains on its configured HTTPS storage host");
foreach (var url in new[] { "http://store.example.test/bucket/object", "https://attacker.example.test/object", "https://user@store.example.test/object", "https://store.example.test:8443/object", "https://store.example.test/object#fragment" })
    Check(!EncryptedDownloadPolicy.IsValidUrl(url, "https://store.example.test/storage/v1/s3"), "unsafe signed download origin rejected");
var source = new MemoryStream([1, 2, 3]);
var owner = new TestDisposable(source.Dispose);
var owned = new OwnedReadStream(source, owner);
Check(owned.ReadByte() == 1 && !owned.CanWrite, "fallback download reads the source without copying or allowing writes");
await owned.DisposeAsync(); owned.Dispose();
Check(owner.Count == 1 && !source.CanRead, "fallback download releases its S3 response exactly once");
var clock = new TestClock();
var committedMessage = new MessageEnvelope
{
    Id = "persisted-message", ConversationId = "group", ClientMessageId = "client-message",
    SenderUserId = "sender", SenderDeviceId = "sender-phone",
    Recipients = [
        new() { UserId = "sender", DeviceId = "sender-phone", Ciphertext = "encrypted" },
        new() { UserId = "bob", DeviceId = "bob-phone", Ciphertext = "encrypted" },
        new() { UserId = "bob", DeviceId = "bob-desktop", Ciphertext = "encrypted" },
        new() { UserId = "carol", DeviceId = "carol-phone", Ciphertext = "encrypted" }
    ]
};
var notifiedDevices = new List<string>();
var notifiedUsers = new List<string>();
await MessageDeliveryDispatch.NotifyAsync(committedMessage,
    (recipient, _) =>
    {
        notifiedDevices.Add(recipient.DeviceId);
        return recipient.DeviceId == "sender-phone" ? Task.FromException(new IOException("realtime disconnected")) : Task.CompletedTask;
    },
    (userId, _) => { notifiedUsers.Add(userId); return Task.CompletedTask; },
    NullLogger.Instance, CancellationToken.None);
Check(notifiedDevices.SequenceEqual(committedMessage.Recipients.Select(recipient => recipient.DeviceId)), "a failed realtime notification does not suppress other devices after message commit");
Check(notifiedUsers.SequenceEqual(new[] { "bob", "carol" }), "realtime failure still attempts push once per receiving user and excludes the sender");
var stalledDevice = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
var realtimeDelivered = new System.Collections.Concurrent.ConcurrentBag<string>();
try
{
    await MessageDeliveryDispatch.NotifyCommittedRealtimeAsync(committedMessage, async (recipient, _) =>
    {
        if (recipient.DeviceId == "sender-phone") await stalledDevice.Task;
        realtimeDelivered.Add(recipient.DeviceId);
    }, NullLogger.Instance, TimeSpan.FromSeconds(1));
    Check(realtimeDelivered.Order().SequenceEqual(new[] { "bob-desktop", "bob-phone", "carol-phone" }),
        "a stalled realtime device leaves the other devices free to receive the committed message");
}
finally { stalledDevice.TrySetResult(); }
var announced = new List<string>();
await MessageDeliveryDispatch.NotifyCommittedRealtimeAsync(committedMessage, (_, _) => Task.CompletedTask,
    NullLogger.Instance, notifyAccounts: (accounts, _) => {
        announced.AddRange(accounts);
        return Task.FromException(new IOException("unavailable hub"));
    });
Check(announced.SequenceEqual(committedMessage.Recipients.Select(item => item.UserId).Distinct()),
    "announce once per addressed account, including sender siblings, without failing a committed send");
committedMessage.DeleteAfterRead = true;
await MessageDeliveryDispatch.NotifyCommittedRealtimeAsync(committedMessage, (_, _) => Task.CompletedTask,
    NullLogger.Instance, notifyAccounts: (_, _) => { announced.Clear(); return Task.CompletedTask; });
Check(announced.Count > 0, "view-once invitations never fan out to sibling recovery");
committedMessage.DeleteAfterRead = false;
notifiedUsers.Clear();
await MessageDeliveryDispatch.NotifyAsync(committedMessage,
    (_, _) => Task.FromException(new IOException("realtime unavailable")),
    (userId, _) =>
    {
        notifiedUsers.Add(userId);
        return userId == "bob" ? Task.FromException(new HttpRequestException("push unavailable")) : Task.CompletedTask;
    },
    NullLogger.Instance, CancellationToken.None);
Check(notifiedUsers.SequenceEqual(new[] { "bob", "carol" }), "failed push and realtime transports cannot turn a committed message into a false failure or suppress later recipients");
using (var deliveryCancellation = new CancellationTokenSource())
{
    var cancellationObserved = false;
    notifiedDevices.Clear(); notifiedUsers.Clear();
    try
    {
        await MessageDeliveryDispatch.NotifyAsync(committedMessage,
            (recipient, token) => { notifiedDevices.Add(recipient.DeviceId); deliveryCancellation.Cancel(); token.ThrowIfCancellationRequested(); return Task.CompletedTask; },
            (userId, _) => { notifiedUsers.Add(userId); return Task.CompletedTask; },
            NullLogger.Instance, deliveryCancellation.Token);
    }
    catch (OperationCanceledException) { cancellationObserved = true; }
    Check(cancellationObserved && notifiedDevices.Count == 1 && notifiedUsers.Count == 0, "request cancellation stops notification work without being mistaken for a transport outage");
}
var pushNow = DateTimeOffset.UtcNow;
var pushMessage = new MessageEnvelope { Id="push-policy", ConversationId="chat", ClientMessageId="push-client", SenderUserId="sender", SenderDeviceId="sender-phone", ServerReceivedAt=pushNow,
    Recipients=[new() { UserId="recipient", DeviceId="phone", Ciphertext="opaque" }] };
var pushJob = new MessagePushOutboxItem { MessageId=pushMessage.Id, RecipientUserId="recipient", CreatedAt=pushNow, ExpiresAt=pushNow.AddHours(1), NextAttemptAt=pushNow };
var providerCalls = 0;
MessagePushOutbox.Route? PushRoute() => MessagePushOutbox.RoutesFor(new[] { pushMessage }.AsQueryable(), pushJob).SingleOrDefault();
Task<bool> SendPush(CancellationToken _) { providerCalls++; return Task.FromResult(true); }
Check(await MessagePushOutbox.DispatchAsync(PushRoute(),pushJob,pushNow,SendPush,CancellationToken.None)==MessagePushDelivery.Sent && providerCalls==1,
    "durable notification delivery accepts a live encrypted message without accessing plaintext");
pushMessage.Receipts.Add(new() { UserId="recipient",DeviceId="other-phone",ReadAt=pushNow });
Check(await MessagePushOutbox.DispatchAsync(PushRoute(),pushJob,pushNow,SendPush,CancellationToken.None)==MessagePushDelivery.Discard && providerCalls==1,
    "a read acknowledgement on another device suppresses stale message notifications");
pushMessage.Receipts.Clear();
pushMessage.Receipts.Add(new() { UserId="recipient", DeviceId="desktop", AccountReadAt=pushNow });
Check(PushRoute() is null, "a private account read suppresses a pending alert even with public receipts disabled");
pushMessage.Receipts.Clear();
pushMessage.Receipts.Add(new() { UserId="sender", DeviceId="other-phone", AccountReadAt=pushNow });
Check(PushRoute() is not null, "another account's read cannot suppress this recipient's alert");
pushMessage.Receipts.Clear(); pushMessage.ExpiresAt=pushNow;
Check(await MessagePushOutbox.DispatchAsync(PushRoute(),pushJob,pushNow,SendPush,CancellationToken.None)==MessagePushDelivery.Discard && providerCalls==1,
    "expired message privacy policy prevents durable notification retries");
pushMessage.ExpiresAt=null; pushJob.CompletedAt=pushNow;
Check(await MessagePushOutbox.DispatchAsync(PushRoute(),pushJob,pushNow,SendPush,CancellationToken.None)==MessagePushDelivery.Discard && providerCalls==1,
    "a completed notification job cannot dispatch again");
pushJob.CompletedAt=null;
Check(await MessagePushOutbox.DispatchAsync(PushRoute(),pushJob,pushNow,async token=>{await Task.Delay(Timeout.Infinite,token);return true;},CancellationToken.None,TimeSpan.FromMilliseconds(20))==MessagePushDelivery.Retry,
    "a stalled notification transport releases its bounded lease for a later durable retry");
using(var shutdown = new CancellationTokenSource())
{
    shutdown.Cancel(); var propagated=false;
    try { await MessagePushOutbox.DispatchAsync(PushRoute(),pushJob,pushNow,token=>Task.FromCanceled<bool>(token),shutdown.Token); }
    catch(OperationCanceledException) { propagated=true; }
    Check(propagated,"worker shutdown cancellation is preserved rather than acknowledged as a successful notification");
}
pushJob.CompletedPushTokenIdsJson="[\"token-1\",\"token-1\",null,\"\"]";
Check(MessagePushOutbox.CompletedDestinations(pushJob).SetEquals(["token-1"]),"durable push progress contains only bounded opaque destination ids");
pushJob.CompletedPushTokenIdsJson="{broken";
Check(MessagePushOutbox.CompletedDestinations(pushJob).Count==0,"malformed progress cannot silently acknowledge undelivered notifications");
var shared = new TestState(clock);
var first = new QrLoginService(clock, shared);
var second = new QrLoginService(clock, shared);
var challenge = first.Start("New device", null, "identity-key", "hardware");
Check(second.GetPending(challenge.Id, challenge.Code)?.PublicKey == "identity-key", "QR opened on one instance is recognized by another");
second.AttachConnection(challenge.Id, challenge.Code, "connection-on-second-host");
Check(first.GetPending(challenge.Id, challenge.Code)?.ConnectionId == "connection-on-second-host", "QR connection routing is shared across hosts");
Check(second.GetPending(challenge.Id, "000000x") is null, "cross-host QR does not bypass the challenge code");
using (var lease = await first.AcquireAuthorizationAsync(challenge.Id, challenge.Code, CancellationToken.None))
{
    Check(lease is not null && await second.AcquireAuthorizationAsync(challenge.Id, challenge.Code, CancellationToken.None) is null, "simultaneous cross-host scans cannot issue duplicate sessions");
    Check(first.TryAuthorize(challenge.Id, challenge.Code, new QrLoginAuthorizedResponse(null!, "encrypted-payload")), "shared QR authorization wins once");
    Check(!second.TryAuthorize(challenge.Id, challenge.Code, new QrLoginAuthorizedResponse(null!, "replay")), "another host rejects an already authorized QR");
}
Check(second.Get(challenge.Id, challenge.Code)?.Authorization?.EncryptedPayload == "encrypted-payload", "authorized QR payload can be delivered from the replacement host");
clock.Advance(TimeSpan.FromSeconds(30));
Check(second.Get(challenge.Id, challenge.Code) is null, "shared QR credentials expire after delivery");
challenge = first.Start("Expired", null, null, null); clock.Advance(TimeSpan.FromSeconds(60));
Check(!second.IsValid(challenge.Id, challenge.Code), "shared pending QR expires exactly at one minute");
var otpFirst = new PhoneOtpService(clock, NullLogger<PhoneOtpService>.Instance, shared);
var otpSecond = new PhoneOtpService(clock, NullLogger<PhoneOtpService>.Instance, shared);
var otp = otpFirst.Start("+10000000000");
Check(otpSecond.TryVerify(otp.Phone, otp.Code) && !otpFirst.TryVerify(otp.Phone, otp.Code), "legacy OTP succeeds on another host exactly once");
var setup = otpFirst.CreateAliasSetup("user-fixture", otp.Phone);
Check(otpSecond.TryGetAliasSetup(setup.Token, out var found) && found.UserId == "user-fixture", "phone alias completion survives a host switch");
otpSecond.ConsumeAliasSetup(setup.Token);
Check(!otpFirst.TryGetAliasSetup(setup.Token, out _), "consumed alias setup cannot be reused on the original host");
Console.WriteLine($"{passed} infrastructure checks passed.");

sealed class TestClock : TimeProvider
{
    private DateTimeOffset now = DateTimeOffset.FromUnixTimeSeconds(1700000000);
    public override DateTimeOffset GetUtcNow() => now;
    public void Advance(TimeSpan span) => now += span;
}
sealed class TestDisposable(Action action) : IDisposable { public int Count { get; private set; } public void Dispose() { Count++; action(); } }
sealed class TestState(TestClock clock) : ISharedEphemeralState
{
    private readonly Dictionary<string, (string value, DateTimeOffset until)> entries = [];
    private readonly HashSet<string> leases = [];
    public string? Read(string key) { lock (entries) return entries.TryGetValue(key, out var value) && value.until > clock.GetUtcNow() ? value.value : null; }
    public void Write(string key, string value, TimeSpan lifetime) { lock (entries) entries[key] = (value, clock.GetUtcNow() + lifetime); }
    public bool CompareExchange(string key, string expected, string replacement, TimeSpan lifetime) { lock (entries) { if (Read(key) != expected) return false; Write(key, replacement, lifetime); return true; } }
    public bool TryTake(string key, string expected) { lock (entries) { if (Read(key) != expected) return false; return entries.Remove(key); } }
    public void Remove(string key) { lock (entries) entries.Remove(key); }
    public Task<IDisposable?> AcquireLeaseAsync(string key, TimeSpan lifetime, CancellationToken cancellationToken) { cancellationToken.ThrowIfCancellationRequested(); lock (leases) return Task.FromResult<IDisposable?>(leases.Add(key) ? new Lease(() => { lock (leases) leases.Remove(key); }) : null); }
    private sealed class Lease(Action release) : IDisposable { public void Dispose() => release(); }
}
