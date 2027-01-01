using System.Text.Json;
using System.Data.Common;
using System.Net;
using System.Reflection;
using Microsoft.AspNetCore.SignalR;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Diagnostics;
using Microsoft.EntityFrameworkCore.Infrastructure;
using Microsoft.EntityFrameworkCore.Migrations;
using Microsoft.EntityFrameworkCore.Storage;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Options;
using Microsoft.Extensions.Logging.Abstractions;
using Nivra.Api.Domain;
using Nivra.Api.Contracts;
using Nivra.Api.Infrastructure;
using Nivra.Api.Realtime;
using Nivra.Api.Services;

var checks = 0;
void Check(bool condition, string description)
{
    if (!condition) throw new InvalidOperationException(description);
    Console.WriteLine($"PASS {description}");
    checks++;
}

var iceTime = DateTimeOffset.Parse("2026-12-06T20:00:00Z");
var temporaryTurn = new WebRtcOptions
{
    Turn = new()
    {
        SharedSecret = "fixture-only-turn-secret-at-least-thirty-two-characters",
        CredentialMinutes = 60,
        Urls = ["turn:relay.example.test:3478?transport=udp", "turns:relay.example.test:443?transport=tcp",
            "turns:relay.example.test/not-an-ice-url", "turn:bad.example.test#fragment", "stun:relay.example.test"]
    },
    IceServers =
    [
        new() { Urls = ["stun:stun.example.test:3478"] },
        new() { Urls = ["turn:relay.example.test:3478?transport=udp"], Username = "legacy", Credential = "legacy-password" },
        new() { Urls = ["turn:unauthenticated.example.test"] }
    ]
};
var clientIce = temporaryTurn.IceConfigurationFor("test-device-a", iceTime);
var relay = clientIce.IceServers[0];
Check(temporaryTurn.HasConfiguredRelay && relay.Urls.Count == 2 && clientIce.IceServers.Count == 2, "RTC configuration advertises valid authenticated relay and STUN transports only");
Check(relay.Username!.Split(':')[0] == iceTime.AddHours(1).ToUnixTimeSeconds().ToString(System.Globalization.CultureInfo.InvariantCulture), "TURN password expires at the configured UTC time");
Check(relay.Username != temporaryTurn.IceConfigurationFor("test-device-b", iceTime).IceServers[0].Username &&
    !relay.Username.Contains("test-device-a", StringComparison.Ordinal), "TURN usernames distinguish devices with an opaque value");
var expectedTurnPassword = Convert.ToBase64String(System.Security.Cryptography.HMACSHA1.HashData(
    System.Text.Encoding.UTF8.GetBytes(temporaryTurn.Turn.SharedSecret!),
    System.Text.Encoding.UTF8.GetBytes(relay.Username)));
Check(relay.Credential == expectedTurnPassword, "TURN password matches the coturn credential protocol");
var iceJson = JsonSerializer.Serialize(clientIce);
Check(!iceJson.Contains(temporaryTurn.Turn.SharedSecret!, StringComparison.Ordinal) &&
    !iceJson.Contains("legacy-password", StringComparison.Ordinal), "ICE response hides the shared secret and superseded static credentials");
temporaryTurn.RelayOnly = true;
Check(temporaryTurn.IceConfigurationFor("test-device-a", iceTime).IceServers.Count == 1, "relay-only ICE excludes direct discovery");
var noRelay = new WebRtcOptions { RelayOnly = true };
Check(!noRelay.HasConfiguredRelay && noRelay.IceConfigurationFor("test-device-a", iceTime).IceServers.Count == 0, "relay-only without a relay cannot fall back to direct connections");
Check(new WebRtcOptions().IceConfigurationFor("test-device-a", iceTime).IceServers[0].Urls.Count > 0, "STUN defaults remain available for ordinary direct calls");

bool LiveKitConfigured(string url) => new LiveKitTokenService(Options.Create(new LiveKitOptions
    { Url = url, ApiKey = "fixture-key", ApiSecret = "fixture-secret" }), TimeProvider.System).IsConfigured;
Check(LiveKitConfigured("wss://calls.example.test") && LiveKitConfigured("http://127.0.0.1:57980"), "LiveKit accepts secure hosting and loopback testing");
Check(!LiveKitConfigured("ws://calls.example.test") && !LiveKitConfigured("https://user:fake@calls.example.test"), "LiveKit refuses insecure remote signaling and credentials embedded in URLs");

CallSession NewCall(string? encryption = null) => new()
{
    MediaEncryption = encryption,
    Id = "cal-test", InitiatorUserId = "alice", InitiatorDeviceId = "phone-a", InitiatorSessionId = "tab-a",
    Type = CallType.Voice, Status = CallStatus.Ringing, ParticipantUserIds = ["alice", "bob", "carol"],
    StartedAt = DateTimeOffset.UtcNow
};

var relayCall = NewCall("livekit-e2ee-v1");
relayCall.ParticipantUserIds.Remove("carol");
CallCoordination.TryClaim(relayCall, "alice", "phone-a", "tab-a");
CallCoordination.TryClaim(relayCall, "bob", "phone-b", "tab-b");
relayCall.ParticipantSessions["alice"] = relayCall.ParticipantSessions["alice"] with { SupportsEncryptedRelay = true };
Check(!CallCoordination.TryUpgradeDirect(relayCall, "alice", "phone-a", "tab-a"), "no relay for unanswered calls");
relayCall.Status = CallStatus.Active;
Check(!CallCoordination.TryUpgradeDirect(relayCall, "alice", "phone-a", "tab-a"), "legacy peer stays on WebRTC");
relayCall.ParticipantSessions["bob"] = relayCall.ParticipantSessions["bob"] with { SupportsEncryptedRelay = true };
Check(!CallCoordination.UsesLiveKit(relayCall, null), "no direct room token before upgrade");
Check(!CallCoordination.TryUpgradeDirect(relayCall, "bob", "phone-b", "tab-b"), "callee cannot request upgrade");
Check(!CallCoordination.TryUpgradeDirect(relayCall, "alice", "phone-a", "other"), "another tab cannot switch transports");
Check(CallCoordination.TryUpgradeDirect(relayCall, "alice", "phone-a", "tab-a") && CallCoordination.UsesLiveKit(relayCall, null),
    "initiating owner authorizes one encrypted relay");
Check(CallCoordination.TryUpgradeDirect(relayCall, "alice", "phone-a", "tab-a") && relayCall.ParticipantSessions.Count == 2,
    "duplicate request keeps both original sessions");
Check(CallCoordination.TryLeave(relayCall, "bob", "phone-b", "tab-b", false, DateTimeOffset.UtcNow) &&
    !CallCoordination.UsesLiveKit(relayCall, null) && !CallCoordination.TryUpgradeDirect(relayCall, "alice", "phone-a", "tab-a"),
    "hanging up an upgraded direct call invalidates both owners");

var call = NewCall();
Check(CallCoordination.TryClaim(call, "alice", "phone-a", "tab-a"), "caller owns initiating tab");
Check(CallCoordination.TryClaim(call, "bob", "phone-b", "tab-b"), "first answering device claims participant");
Check(CallCoordination.TryClaim(call, "bob", "phone-b", "tab-b"), "same owner retry is idempotent");
Check(!CallCoordination.TryClaim(call, "bob", "phone-c", "tab-c"), "second device cannot answer the same participant");
Check(!CallCoordination.TryClaim(call, "alice", "phone-a", "tab-a2"), "second tab on the caller's device cannot steal outgoing call");
Check(!CallCoordination.TryClaim(call, "alice", "phone-a", null), "omitting session id cannot bypass existing tab owner");
foreach (var signal in new[] { "accepted", "declined", "busy", "left", "ice", "offer", "answer" })
{
    Check(!CallCoordination.TryAuthorizeSignal(call, "bob", "phone-c", "tab-c", signal), $"losing device cannot send {signal}");
}
Check(!CallCoordination.TryLeave(call, "bob", "phone-c", "tab-c", false, DateTimeOffset.UtcNow), "losing device timeout cannot end a live direct call");
Check(call.EndedAt is null && call.ParticipantSessions.Count == 2, "rejected timeout preserves active owners");
Check(CallCoordination.TryAuthorizeSignal(call, "carol", "phone-c", "tab-c", "declined") && !call.ParticipantSessions.ContainsKey("carol"), "declining a group invite does not occupy the room");
Check(CallCoordination.TryLeave(call, "alice", "phone-a", "tab-a", true, DateTimeOffset.UtcNow), "owner leaves group");
Check(call.EndedAt is null && CallCoordination.IsOwner(call, "bob", "phone-b", "tab-b"), "group continues after initiator leaves");
Check(!CallCoordination.TryAuthorizeSignal(call, "alice", "phone-a", "tab-a", "ice"), "late ICE cannot resurrect a departed owner");
Check(CallCoordination.TryClaim(call, "alice", "phone-a2", "tab-a2"), "departed participant can explicitly rejoin from another device");
Check(CallCoordination.TryLeave(call, "alice", "phone-a2", "tab-a2", true, DateTimeOffset.UtcNow), "rejoined device can leave");
Check(CallCoordination.TryLeave(call, "bob", "phone-b", "tab-b", true, DateTimeOffset.UtcNow), "last participant can close room");
Check(call.Status == CallStatus.Ended && call.EndedAt is not null && call.ParticipantSessions.Count == 0, "last departure closes group and clears owners");
Check(!CallCoordination.TryClaim(call, "alice", "phone-a", "tab-a"), "ended room cannot be claimed again");
Check(!CallCoordination.TryClaim(NewCall(), "outsider", "phone-x", "tab-x"), "nonparticipant cannot claim call");
Check(!CallCoordination.IsValidSessionId(new string('a', 129)) && !CallCoordination.IsValidSessionId("tab with spaces"), "invalid session ids are rejected");

var roomEnd = NewCall();
CallCoordination.TryClaim(roomEnd, "alice", "phone-a", "tab-a");
CallCoordination.TryClaim(roomEnd, "bob", "phone-b", "tab-b");
Check(!CallCoordination.TryEndForAll(roomEnd, "bob", "phone-b", "tab-b", DateTimeOffset.UtcNow), "ordinary participant cannot end room for everyone");
Check(!CallCoordination.TryEndForAll(roomEnd, "alice", "other-phone", "other-tab", DateTimeOffset.UtcNow), "initiator's unclaimed device cannot end room for everyone");
Check(!CallCoordination.TryEndForAll(roomEnd, "alice", "phone-a", "other-tab", DateTimeOffset.UtcNow), "initiator's other tab cannot end room for everyone");
Check(roomEnd.EndedAt is null && roomEnd.ParticipantSessions.Count == 2, "rejected room termination preserves all current owners");
Check(CallCoordination.TryEndForAll(roomEnd, "alice", "phone-a", "tab-a", DateTimeOffset.UtcNow), "explicit initiating owner can end room for everyone");
Check(roomEnd.Status == CallStatus.Ended && roomEnd.EndedAt is not null && roomEnd.ParticipantSessions.Count == 0, "explicit termination clears every room owner");
var summaryCall = NewCall(); summaryCall.ConversationId = "group";
Check(CallSummaryPolicy.TryParse("call-summary:cal_test:call-ended", out var parsedCallId, out var parsedEvent) && parsedCallId == "cal_test" && parsedEvent == "call-ended", "encrypted summary identifier binds call and final event");
Check(!CallSummaryPolicy.TryParse("call-summary:cal_test:message", out _, out _) && !CallSummaryPolicy.TryParse("call-summary:cal_test:call-ended:extra", out _, out _), "summary namespace rejects arbitrary or ambiguous events");
Check(!CallSummaryPolicy.CanPublish(summaryCall, "group", "alice", "call-ended"), "active room cannot publish a final summary");
foreach (var finalEvent in new[] { "missed-call", "call-rejected", "call-failed" })
    Check(!CallSummaryPolicy.CanPublish(summaryCall, "group", "alice", finalEvent), $"active room cannot occupy the {finalEvent} summary identifier");
summaryCall.Status = CallStatus.Ended; summaryCall.EndedAt = DateTimeOffset.UtcNow;
Check(CallSummaryPolicy.CanPublish(summaryCall, "group", "bob", "call-ended"), "remaining participant can publish summary after the initiator leaves");
Check(!CallSummaryPolicy.CanPublish(summaryCall, "other-group", "bob", "call-ended"), "summary cannot be moved to another conversation");
Check(!CallSummaryPolicy.CanPublish(summaryCall, "group", "outsider", "call-ended"), "outsider cannot occupy the global call summary identifier");
summaryCall.Status = CallStatus.Failed;
Check(!CallSummaryPolicy.CanPublish(summaryCall, "group", "alice", "call-rejected") && CallSummaryPolicy.CanPublish(summaryCall, "group", "alice", "call-failed"), "failed call permits only a compatible final event");

var transfer = NewCall();
CallCoordination.TryClaim(transfer, "alice", "phone-a", "tab-a");
CallCoordination.TryClaim(transfer, "bob", "phone-b", "tab-b");
Check(!CallCoordination.TryClaim(transfer, "bob", "phone-c", "tab-c"), "normal claim cannot silently transfer ownership");
Check(CallCoordination.TryResume(transfer, "bob", "phone-c", "tab-c"), "explicit resume recovers call after reload or device loss");
Check(CallCoordination.IsOwner(transfer, "alice", "phone-a", "tab-a") && CallCoordination.IsOwner(transfer, "bob", "phone-c", "tab-c"), "resume replaces only requesting participant's owner");
Check(!CallCoordination.TryLeave(transfer, "bob", "phone-b", "tab-b", false, DateTimeOffset.UtcNow), "old device cannot end transferred call");
Check(!CallCoordination.TryResume(transfer, "outsider", "phone-x", "tab-x"), "outsider cannot resume another participant's call");
CallSignalRecord Signal(string kind, string device, string session) => new()
{
    Id = "signal-test", CallId = transfer.Id, FromUserId = "bob", FromDeviceId = device, FromClientSessionId = session,
    TargetUserId = "alice", SignalType = kind, PayloadCiphertext = "test-ciphertext"
};
Check(!CallCoordination.IsCurrentSignalSource(transfer, Signal("offer", "phone-b", "tab-b")), "persisted old-device SDP is filtered after transfer");
Check(!CallCoordination.IsCurrentSignalSource(transfer, Signal("left", "phone-b", "tab-b")), "persisted old-device departure cannot close resumed peer");
Check(CallCoordination.IsCurrentSignalSource(transfer, Signal("offer", "phone-c", "tab-c")), "current owner SDP remains deliverable");
transfer.ParticipantSessions.Remove("bob");
Check(CallCoordination.IsCurrentSignalSource(transfer, Signal("left", "phone-c", "tab-c")) && !CallCoordination.IsCurrentSignalSource(transfer, Signal("ice", "phone-c", "tab-c")), "departure control survives while abandoned ICE is dropped");
transfer.Status = CallStatus.Ended;
Check(!CallCoordination.TryResume(transfer, "bob", "phone-c", "tab-c"), "explicit resume cannot revive ended call");
var timeoutCall = NewCall();
CallCoordination.TryClaim(timeoutCall, "alice", "phone-a", "tab-a");
Check(!CallCoordination.ShouldIgnoreTimeout(timeoutCall, "alice"), "unanswered caller can expire ringing call");
CallCoordination.TryClaim(timeoutCall, "bob", "phone-b", "tab-b");
Check(CallCoordination.ShouldIgnoreTimeout(timeoutCall, "alice"), "answer claim wins against late caller timeout even before active status event");
timeoutCall.ParticipantSessions.Remove("bob");
timeoutCall.Status = CallStatus.Active;
Check(CallCoordination.ShouldIgnoreTimeout(timeoutCall, "alice"), "late unanswered timer cannot close an active call");

// Exercise the actual EF converters, snapshots and migration SQL without opening any database connection.
using var db = new NivraDbContext(new DbContextOptionsBuilder<NivraDbContext>()
    .UseNpgsql("Host=127.0.0.1;Port=1;Database=offline_checks;Username=offline;Password=offline", options => options.EnableRetryOnFailure(3)).Options);
Check(db.Database.CreateExecutionStrategy().RetriesOnFailure, "offline context mirrors production provider retries");
await CallCoordination.RunAsync(db, () =>
{
    Check(ExecutionStrategy.Current is not null && !ExecutionStrategy.Current.RetriesOnFailure, "call transactions run in an EF strategy scope without replaying side effects");
    return Task.FromResult(true);
});
var mapped = db.Model.FindEntityType(typeof(CallSession))!.FindProperty(nameof(CallSession.ParticipantSessions))!;
var converter = mapped.GetValueConverter()!;
var original = new Dictionary<string, CallParticipantSession> { ["alice"] = new("phone-a", "tab-a") };
var serialized = (string)converter.ConvertToProvider(original)!;
var restored = (Dictionary<string, CallParticipantSession>)converter.ConvertFromProvider(serialized)!;
Check(restored["alice"] == original["alice"], "persisted ownership survives JSON roundtrip");
var snapshot = mapped.GetValueComparer()!.Snapshot(original);
original["bob"] = new("phone-b", "tab-b");
Check(!mapped.GetValueComparer()!.Equals(snapshot, original), "EF detects in-place ownership changes");
var migrationSql = db.GetService<IMigrator>().GenerateScript("20260726050348_ProfilePhotoVisibility", "20260913180837_CallSessionOwnership");
Check(migrationSql.Contains("\"ParticipantSessions\" jsonb NOT NULL DEFAULT '{}'"), "migration initializes existing calls with valid empty JSON");
Check(!migrationSql.Contains("DROP TABLE", StringComparison.OrdinalIgnoreCase) && !migrationSql.Contains("DELETE FROM", StringComparison.OrdinalIgnoreCase), "ownership migration preserves existing records");
using var parsed = JsonDocument.Parse(serialized);
Check(parsed.RootElement.GetProperty("alice").GetProperty("clientSessionId").GetString() == "tab-a", "ownership uses client-compatible JSON property names");
var clock = new ManualClock();
var inviteTime = DateTimeOffset.UtcNow;
var inviteGroup = new ConversationRecord { Id = "invite-group", CreatedByUserId = "admin", Type = ConversationType.Group };
inviteGroup.Participants.Add(new ConversationParticipant { UserId = "admin", Role = ParticipantRole.Admin });
var groupInvite = new GroupInviteLink { ConversationId = inviteGroup.Id, CreatorUserId = "admin", ExpiresAt = inviteTime.AddHours(24) };
Check(GroupInvitePolicy.CanRedeem(groupInvite, inviteGroup, "new-member", inviteTime), "active administrator invite admits a new member");
Check(!GroupInvitePolicy.CanRedeem(groupInvite, inviteGroup, "new-member", groupInvite.ExpiresAt), "invite expires at the exact deadline");
groupInvite.RevokedAt = inviteTime;
Check(!GroupInvitePolicy.CanRedeem(groupInvite, inviteGroup, "new-member", inviteTime), "revoked invite cannot be redeemed");
groupInvite.RevokedAt = null; groupInvite.Uses = groupInvite.MaxUses;
Check(!GroupInvitePolicy.CanRedeem(groupInvite, inviteGroup, "new-member", inviteTime), "exhausted invite cannot add another member");
Check(GroupInvitePolicy.CanRedeem(groupInvite, inviteGroup, "admin", inviteTime), "existing membership retries do not require another use");
groupInvite.Uses = 0;
inviteGroup.Participants.Add(new ConversationParticipant { UserId = "removed", Role = ParticipantRole.Member, RemovedAt = inviteTime });
Check(!GroupInvitePolicy.CanRedeem(groupInvite, inviteGroup, "removed", inviteTime), "an invitation cannot bypass member removal");
inviteGroup.Participants[0].Role = ParticipantRole.Member;
Check(!GroupInvitePolicy.CanRedeem(groupInvite, inviteGroup, "new-member", inviteTime), "demoting the creator invalidates their invitation");
var inviteMigration = db.GetService<IMigrator>().GenerateScript("20260914001043_AccountRecoveryEmail", "20261003163236_GroupInviteLinks");
Check(inviteMigration.Contains("CREATE TABLE public.\"GroupInviteLinks\"") && !inviteMigration.Contains("DROP TABLE"), "invitation migration adds storage without replacing history");
var qr = new QrLoginService(clock);
var challenge = qr.Start("Regression device", null, null, null);
clock.Advance(TimeSpan.FromSeconds(60));
Check(!qr.IsValid(challenge.Id, challenge.Code), "QR expires at one minute");
challenge = qr.Start("Regression device", null, null, null);
var authorization = new QrLoginAuthorizedResponse(null!, "test-ciphertext");
var attempts = await Task.WhenAll(Enumerable.Range(0, 12).Select(_ => Task.Run(() => qr.TryAuthorize(challenge.Id, challenge.Code, authorization))));
Check(attempts.Count(accepted => accepted) == 1, "simultaneous QR authorization has exactly one winner");
clock.Advance(TimeSpan.FromSeconds(30));
Check(qr.Get(challenge.Id, challenge.Code) is null, "authorized QR credentials are purged after delivery window");
challenge = qr.Start("Regression device", null, null, null);
var lease = await qr.AcquireAuthorizationAsync(challenge.Id, challenge.Code, CancellationToken.None);
var waitingLease = qr.AcquireAuthorizationAsync(challenge.Id, challenge.Code, CancellationToken.None);
Check(lease is not null && !waitingLease.IsCompleted, "second QR scan waits before issuing credentials");
qr.TryAuthorize(challenge.Id, challenge.Code, authorization);
lease!.Dispose();
Check(await waitingLease is null, "second QR scan cannot issue another session after winner completes");
Check(NivraNumbers.Normalize("849-123-456") == "849123456", "formatted Nivra ID resolves to canonical number");
Check(NivraNumbers.Normalize("@849123456") is null, "explicit alias keeps its namespace");
Check(NivraNumbers.Normalize("084912345") is null && NivraNumbers.Normalize("84912345x") is null, "invalid ID formats are rejected");
Check(Enumerable.Range(0, 1000).Select(_ => NivraNumbers.Generate()).All(value => NivraNumbers.Normalize(value) == value), "generated private identifiers satisfy database format");
Check(db.Model.FindEntityType(typeof(UserAccount))!.GetIndexes().Any(index => index.IsUnique && index.Properties.Any(property => property.Name == nameof(UserAccount.NivraNumber))), "database enforces private number uniqueness");
Check(Nivra.Api.Endpoints.RecoveryEndpoints.NormalizeEmail("test@example.com") == "test@example.com", "recovery accepts a valid email address");
Check(Nivra.Api.Endpoints.RecoveryEndpoints.NormalizeEmail("Fake <test@example.com>") is null, "recovery rejects display-name email injection");
Check(Nivra.Api.Endpoints.RecoveryEndpoints.ValidToken(new string('a', 43)) && !Nivra.Api.Endpoints.RecoveryEndpoints.ValidToken("short"), "recovery token requires full 256-bit representation");
Check(Nivra.Api.Endpoints.RecoveryEndpoints.HashToken(new string('a', 43)).Length == 64, "only SHA-256 recovery token digest is stored");
var recoveryHtml = BrevoEmailService.Html("<script>", "private", "https://example.com/?a=1&b=2", "Continue", "Notice");
Check(!recoveryHtml.Contains("<script>") && recoveryHtml.Contains("&lt;script&gt;"), "transactional template escapes interpolated content");
var acceptedDelivery = new RecordingBrevoHandler(HttpStatusCode.Created);
using (var acceptedClient = new HttpClient(acceptedDelivery))
{
    var mail = new BrevoEmailService(new FixedHttpClientFactory(acceptedClient), Options.Create(new BrevoEmailOptions
    {
        ApiKey = "test-api-key", SenderEmail = "sender@example.test", PublicAppUrl = "https://app.example.test"
    }));
    await mail.SendChallengeAsync("recipient@example.test", "reset-password", new string('a', 43), CancellationToken.None);
}
Check(acceptedDelivery.Calls == 1 && acceptedDelivery.Uri?.ToString() == "https://api.brevo.com/v3/smtp/email", "recovery delivery synchronously posts once to Brevo");
Check(acceptedDelivery.ApiKey == "test-api-key" && acceptedDelivery.Body?.Contains("recipient@example.test") == true && acceptedDelivery.Body.Contains("recover#token="), "recovery delivery sends the intended recipient and reset link");
var rejectedDelivery = new RecordingBrevoHandler(HttpStatusCode.ServiceUnavailable);
var rejected = false;
using (var rejectedClient = new HttpClient(rejectedDelivery))
{
    var mail = new BrevoEmailService(new FixedHttpClientFactory(rejectedClient), Options.Create(new BrevoEmailOptions
    {
        ApiKey = "test-api-key", SenderEmail = "sender@example.test", PublicAppUrl = "https://app.example.test"
    }));
    try { await mail.SendChallengeAsync("recipient@example.test", "reset-password", new string('b', 43), CancellationToken.None); }
    catch (HttpRequestException) { rejected = true; }
}
Check(rejected, "recovery delivery failure is observed by the request instead of a volatile queue");
Check(ClientCompatibility.RequiresCallProtocol("/calls/start", "POST") && !ClientCompatibility.RequiresCallProtocol("/calls/test/end", "POST"), "legacy clients cannot start calls but can hang up during rollout");

var outboxCall = NewCall();
db.Calls.Add(outboxCall);
CallPushOutbox.Enqueue(db, outboxCall);
CallPushOutbox.Enqueue(db, outboxCall);
var jobs = db.CallPushOutbox.Local.ToArray();
Check(jobs.Length == 2 && jobs.All(item => item.RecipientUserId != "alice"), "call creation queues each callee once and never queues the initiating account");
Check(db.Entry(outboxCall).State == EntityState.Added && jobs.All(item => db.Entry(item).State == EntityState.Added), "call and durable wakeups participate in the same database SaveChanges transaction");
var job = jobs.Single(item => item.RecipientUserId == "bob");
var started = outboxCall.StartedAt;
Check(job.ExpiresAt == started.AddSeconds(45), "retrying a wakeup cannot extend the original invitation lifetime");
Check(CallPushOutbox.ShouldSend(outboxCall, job, started), "an unanswered callee receives a timely wakeup");
Check(!CallPushOutbox.ShouldSend(null, job, started) && !CallPushOutbox.ShouldSend(outboxCall, job, job.ExpiresAt), "missing or expired invitations cannot trigger a delayed ring");
outboxCall.Status = CallStatus.Failed;
var failedDiscarded = !CallPushOutbox.ShouldSend(outboxCall, job, started);
outboxCall.Status = CallStatus.Missed;
Check(failedDiscarded && !CallPushOutbox.ShouldSend(outboxCall, job, started), "failed or missed calls cannot ring even if a legacy record lacks its ended timestamp");
outboxCall.Status = CallStatus.Ringing;
outboxCall.ParticipantSessions["bob"] = new("phone-b", "session-b");
Check(!CallPushOutbox.ShouldSend(outboxCall, job, started), "an answer on any callee device suppresses queued ringing for that account");
outboxCall.ParticipantSessions.Clear(); outboxCall.EndedAt = started.AddSeconds(1);
Check(!CallPushOutbox.ShouldSend(outboxCall, job, started.AddSeconds(2)), "a call ended before dispatch cannot send its queued wakeup");
outboxCall.EndedAt = null; outboxCall.ParticipantUserIds.Remove("bob");
Check(!CallPushOutbox.ShouldSend(outboxCall, job, started), "a removed participant cannot receive queued call metadata");
outboxCall.ParticipantUserIds.Add("bob");
var ready = CallPushOutbox.Ready(started).Compile();
Check(ready(job), "a new durable wakeup is immediately eligible");
job.LeaseUntil = started.AddSeconds(20);
Check(!ready(job), "another API instance cannot lease an in-flight delivery");
job.LeaseUntil = started;
Check(ready(job), "an expired lease permits recovery after an API process stops");
job.CompletedAt = started;
Check(!ready(job), "completed wakeups are never leased again");
Check(!CallPushOutbox.ShouldSend(outboxCall, job, started), "an acknowledged invitation cannot ring again after the participant leaves a group");
job.CompletedAt = null; job.NextAttemptAt = started.AddSeconds(2);
Check(!ready(job), "transient failures respect their retry delay"); job.NextAttemptAt = started;
Check(CallPushOutbox.RetryDelay(1) < CallPushOutbox.RetryDelay(3) && CallPushOutbox.RetryDelay(100) <= TimeSpan.FromSeconds(15), "wakeup retries use bounded exponential backoff");
Check(CallPushOutbox.ShouldExpire(outboxCall, started.AddSeconds(45)) && !CallPushOutbox.ShouldExpire(outboxCall, started.AddSeconds(44)), "the server closes orphaned ringing only after its invitation deadline");
Check(!CallPushOutbox.ShouldExpire(outboxCall, started.AddSeconds(90), isGroup: true), "a lone participant may keep a group call room open");
outboxCall.ParticipantSessions["bob"] = new("phone-b", "session-b");
Check(!CallPushOutbox.ShouldExpire(outboxCall, started.AddSeconds(90)), "an answer claim wins a race against the server ringing expiry");
outboxCall.ParticipantSessions.Clear();
var sends = 0;
var sent = await CallPushOutbox.DispatchAsync(outboxCall, job, started, (expiry, token) => { sends++; Check(expiry == job.ExpiresAt, "dispatch preserves the original signed expiry"); return Task.FromResult(true); }, CancellationToken.None);
Check(sent == CallPushDelivery.Sent && sends == 1, "durable dispatch records a successful provider result");
var discarded = await CallPushOutbox.DispatchAsync(outboxCall, job, job.ExpiresAt, (_, _) => { sends++; return Task.FromResult(true); }, CancellationToken.None);
Check(discarded == CallPushDelivery.Discard && sends == 1, "expired work is discarded before invoking any push provider");
var bounded = await CallPushOutbox.DispatchAsync(outboxCall, job, started, async (_, token) => { await Task.Delay(Timeout.Infinite, token); return false; }, CancellationToken.None, TimeSpan.FromMilliseconds(20));
Check(bounded == CallPushDelivery.Retry, "a stalled push provider times out for a later durable retry");
var blockedDatabase = new BlockedCallDatabase();
await using (var services = new ServiceCollection()
    .AddDbContext<NivraDbContext>(options => options.UseNpgsql(db.Database.GetConnectionString()).AddInterceptors(blockedDatabase))
    .BuildServiceProvider())
using (var worker = new CallPushOutboxWorker(services.GetRequiredService<IServiceScopeFactory>(), TimeProvider.System,
    NullLogger<CallPushOutboxWorker>.Instance))
{
    await worker.StartAsync(CancellationToken.None);
    try
    {
        await blockedDatabase.AllStarted.Task.WaitAsync(TimeSpan.FromSeconds(5));
        Check(blockedDatabase.Waiting == 3, "call delivery, expiry and cleanup can each start while the other database operations are stalled");
    }
    finally { await worker.StopAsync(CancellationToken.None); }
    Check(blockedDatabase.Waiting == 0, "shutdown cancels and awaits all pending call worker operations");
}
using (var stopped = new CancellationTokenSource())
{
    stopped.Cancel(); var cancelled = false;
    try { await CallPushOutbox.DispatchAsync(outboxCall, job, started, (_, token) => Task.FromCanceled<bool>(token), stopped.Token); }
    catch (OperationCanceledException) { cancelled = true; }
    Check(cancelled, "application shutdown cancellation leaves the durable lease available for recovery");
}
var outboxMapping = db.Model.FindEntityType(typeof(CallPushOutboxItem))!;
Check(outboxMapping.FindPrimaryKey()!.Properties.Select(property => property.Name).SequenceEqual(new[] { "CallId", "RecipientUserId" }), "database uniqueness prevents duplicate per-account call wakeups");
Check(outboxMapping.GetForeignKeys().All(key => key.DeleteBehavior == DeleteBehavior.Cascade), "deleting a call or account also removes its queued routing metadata");
var readySql = db.CallPushOutbox.Where(CallPushOutbox.Ready(started)).ToQueryString();
Check(readySql.Contains("LeaseUntil") && readySql.Contains("CompletedAt") && readySql.Contains("ExpiresAt"), "the actual PostgreSQL provider translates bounded lease eligibility");
var ackSql = CallPushOutbox.PendingRecipient(db, "cal-fixture", "callee-fixture").ToQueryString();
Check(ackSql.Contains("callee-fixture") && ackSql.Contains("cal-fixture") && ackSql.Contains("CompletedAt"), "answer acknowledgement is restricted to the exact call and callee account");
Check(!db.Database.HasPendingModelChanges(), "the committed migration snapshot includes the complete call outbox and expiry index model");
var latestMigration = db.Database.GetMigrations().Last();
var progressSql = db.GetService<IMigrator>().GenerateScript("20261215010000_ConversationInboxState", "20261229010000_PushDestinationProgress");
Check(progressSql.Contains("ALTER TABLE public.call_push_outbox ADD \"CompletedPushTokenIdsJson\" text NOT NULL DEFAULT '[]'") &&
      progressSql.Contains("ALTER TABLE public.push_tokens ADD \"ProviderRejectedAt\" timestamp with time zone") &&
      !progressSql.Contains("DROP ") && !progressSql.Contains("DELETE FROM"),
    "existing call invitations keep an empty progress list and registrations have no implied provider rejection");
var outboxMigration = db.GetService<IMigrator>().GenerateScript("20261026060301_StoryMusicFragment", latestMigration);
Check(outboxMigration.Contains("CREATE TABLE public.call_push_outbox") && outboxMigration.Contains("IX_calls_Status_StartedAt") && !outboxMigration.Contains("DROP TABLE") && !outboxMigration.Contains("DELETE FROM"), "the new migration adds queue and expiry index while preserving histories");
var invalidIce = new WebRtcOptions { IceServers = [new() { Urls = ["https://wrong.example", " turn:relay.example.test:3478 ", "turn:relay.example.test:3478"], Username = " user ", Credential = " secret " }] };
Check(invalidIce.IceConfigurationFor("test-device", iceTime).IceServers[0].Urls.SequenceEqual(new[]{"turn:relay.example.test:3478"}), "ICE advertisement sanitizes schemes, whitespace and duplicate addresses");
Check(invalidIce.IceConfigurationFor("test-device", iceTime).IceServers[0].Username == "user" && invalidIce.HasConfiguredRelay, "authenticated advertised TURN survives normalization");
Check(!new WebRtcOptions { IceServers = [new() { Urls = ["turn:relay.example.test:3478"] }] }.HasConfiguredRelay, "unauthenticated TURN is never advertised as a working relay");
Check(!new WebRtcOptions { IceServers = Enumerable.Range(0,8).Select(i=>new WebRtcIceServerOptions { Urls=["stun:stun"+i+".example.test:3478"] }).Append(new() { Urls=["turn:relay.example.test:3478"],Username="user",Credential="secret" }).ToList() }.HasConfiguredRelay, "relay health follows the actual bounded ICE response");
Check(!new WebRtcOptions().HasConfiguredRelay, "STUN-only configuration cannot advertise a configured relay");
Check(new WebRtcOptions { IceServers = [new() { Urls = ["turns:relay.example.test:443?transport=tcp"], Username = "fixture", Credential = "fixture" }] }.HasConfiguredRelay, "relay readiness exposes only whether authenticated TURN is configured");

var notificationDispatch = new CallNotificationDispatch(NullLogger<CallNotificationDispatch>.Instance);
var notifications = new List<(string Group, string Event, object? Payload)>();
var clients = DispatchProxy.Create<IHubClients<IClientProxy>, CallClientsFixture>();
((CallClientsFixture)(object)clients).ClientFor = group => new CallClientFixture((method, values, _) =>
{
    notifications.Add((group, method, values.Single()));
    return group == GroupsFor.User("bob")
        ? Task.FromException(new InvalidOperationException("Synthetic unavailable realtime transport"))
        : Task.CompletedTask;
});
var committedCall = new { Id = "committed-call" };
await notificationDispatch.SendToUsersAsync(clients, ["bob", "carol", "bob"], committedCall.Id, "call.started", committedCall, CancellationToken.None);
Check(notifications.SequenceEqual(new[]
{
    (GroupsFor.User("bob"), "call.started", (object?)committedCall),
    (GroupsFor.User("carol"), "call.started", (object?)committedCall)
}), "a realtime failure neither fails a committed call nor prevents another participant from receiving it");
using (var stopped = new CancellationTokenSource())
{
    stopped.Cancel();
    var cancelled = false;
    try
    {
        await notificationDispatch.SendToUsersAsync(clients, ["carol"], committedCall.Id, "call.started", committedCall, stopped.Token);
    }
    catch (OperationCanceledException) when (stopped.IsCancellationRequested) { cancelled = true; }
    Check(cancelled && notifications.Count == 2, "a cancelled request does not send additional realtime notifications");
}
Console.WriteLine($"{checks} regression checks passed. Physical devices require separate validation.");

public class CallClientsFixture : DispatchProxy
{
    public Func<string, IClientProxy> ClientFor { get; set; } = null!;

    protected override object? Invoke(MethodInfo? method, object?[]? args) =>
        method?.Name == nameof(IHubClients<IClientProxy>.Group) && args?.SingleOrDefault() is string group
            ? ClientFor(group)
            : throw new InvalidOperationException("Unexpected call fixture audience.");
}

sealed class CallClientFixture(Func<string, object?[], CancellationToken, Task> send) : IClientProxy
{
    public Task SendCoreAsync(string method, object?[] args, CancellationToken cancellationToken = default) =>
        send(method, args, cancellationToken);
}

// Hold each query before the provider opens a socket. A serialized worker
// would wait forever on the first operation without polling the other queues.
sealed class BlockedCallDatabase : DbConnectionInterceptor
{
    private int waiting;
    public int Waiting => Volatile.Read(ref waiting);
    public TaskCompletionSource AllStarted { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);

    public override async ValueTask<InterceptionResult> ConnectionOpeningAsync(DbConnection connection,
        ConnectionEventData eventData, InterceptionResult result, CancellationToken cancellationToken = default)
    {
        if (Interlocked.Increment(ref waiting) == 3) AllStarted.TrySetResult();
        try { await Task.Delay(Timeout.Infinite, cancellationToken); }
        finally { Interlocked.Decrement(ref waiting); }
        throw new InvalidOperationException("An offline call check cannot open a database connection.");
    }
}

sealed class ManualClock : TimeProvider
{
    private DateTimeOffset current = DateTimeOffset.Parse("2026-09-13T00:00:00Z");
    public override DateTimeOffset GetUtcNow() => current;
    public void Advance(TimeSpan elapsed) => current = current.Add(elapsed);
}

sealed class FixedHttpClientFactory(HttpClient client) : IHttpClientFactory
{
    public HttpClient CreateClient(string name) => client;
}

sealed class RecordingBrevoHandler(HttpStatusCode statusCode) : HttpMessageHandler
{
    public int Calls { get; private set; }
    public Uri? Uri { get; private set; }
    public string? ApiKey { get; private set; }
    public string? Body { get; private set; }

    protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
    {
        Calls++;
        Uri = request.RequestUri;
        ApiKey = request.Headers.TryGetValues("api-key", out var values) ? values.SingleOrDefault() : null;
        Body = request.Content is null ? null : await request.Content.ReadAsStringAsync(cancellationToken);
        return new HttpResponseMessage(statusCode);
    }
}
