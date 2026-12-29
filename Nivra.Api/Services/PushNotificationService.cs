using System.Net;
using System.Collections.Concurrent;
using System.Buffers.Binary;
using System.Net.Http.Headers;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;
using FirebaseAdmin;
using Google.Apis.Auth.OAuth2;
using Microsoft.AspNetCore.DataProtection;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Options;
using Nivra.Api.Domain;
using Nivra.Api.Infrastructure;

namespace Nivra.Api.Services;

public sealed class NivraPushOptions
{
    public bool Enabled { get; init; }
    public string Provider { get; init; } = "Fcm";
    public bool IncludeNotificationPayload { get; init; }
    public FcmPushOptions Fcm { get; init; } = new();
    public StandardWebPushOptions WebPush { get; init; } = new();
}

public sealed class FcmPushOptions
{
    public string ProjectId { get; init; } = "";
    public string ServiceAccountPath { get; init; } = "";
    public string ServiceAccountJson { get; init; } = "";
    public string ServiceAccountJsonBase64 { get; init; } = "";
    public string TokenUri { get; init; } = "https://oauth2.googleapis.com/token";
}

public sealed class StandardWebPushOptions
{
    public bool Enabled { get; init; } = true;
    public string PublicKey { get; init; } = "";
    public string PrivateKey { get; init; } = "";
    public string Subject { get; init; } = "mailto:security@nivra.local";
    public int TtlSeconds { get; init; } = 86400;
}

public sealed class PushNotificationService(
    IServiceScopeFactory scopeFactory,
    IHttpClientFactory httpClientFactory,
    IDataProtectionProvider dataProtectionProvider,
    IConfiguration configuration,
    IOptionsMonitor<NivraPushOptions> options,
    ILogger<PushNotificationService> logger)
{
    internal const int ParallelBatchSize = 4;
    private static readonly object FirebaseAppLock = new();
    private static readonly JsonSerializerOptions JsonOptions = new(JsonSerializerDefaults.Web)
    {
        DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull
    };

    private readonly IDataProtector _tokenProtector = dataProtectionProvider.CreateProtector("Nivra.PushTokens.v1");
    private readonly PushTokenCipher? _durableTokenCipher = string.IsNullOrWhiteSpace(configuration["Security:TokenSigningKey"])
        ? null : new PushTokenCipher(configuration["Security:TokenSigningKey"]!);
    private readonly SemaphoreSlim _accessTokenLock = new(1, 1);
    // Keep the bearer, scope and deadline in a single snapshot. A late 401
    // for the old credential must not evict a replacement used by other phones.
    private sealed record FcmAccess(string CredentialKey, string Value, DateTimeOffset ExpiresAt, DateTimeOffset RetryAfter);
    private volatile FcmAccess? _accessToken;

    public bool IsConfigured
    {
        get
        {
            try
            {
                return ResolveFcmRuntimeConfig(options.CurrentValue, initializeFirebaseApp: true) is not null ||
                    ResolveStandardWebPushRuntimeConfig(options.CurrentValue) is not null;
            }
            catch
            {
                try
                {
                    return ResolveStandardWebPushRuntimeConfig(options.CurrentValue) is not null;
                }
                catch
                {
                    return false;
                }
            }
        }
    }

    public bool IsFcmConfigured
    {
        get
        {
            try { return ResolveFcmRuntimeConfig(options.CurrentValue, initializeFirebaseApp: true) is not null; }
            catch { return false; }
        }
    }

    public bool IsWebPushConfigured
    {
        get
        {
            try { return ResolveStandardWebPushRuntimeConfig(options.CurrentValue) is not null; }
            catch { return false; }
        }
    }

    public string StandardWebPushPublicKey
    {
        get
        {
            try
            {
                return ResolveStandardWebPushRuntimeConfig(options.CurrentValue)?.PublicKey ?? "";
            }
            catch
            {
                return "";
            }
        }
    }

    public bool TryEnsureFirebaseAdminApp()
    {
        try
        {
            var fcmOptions = EffectiveFcmOptions(options.CurrentValue.Fcm);
            if (!HasFcmCredentialSource(fcmOptions))
            {
                return false;
            }

            _ = FcmServiceAccount.FromOptions(fcmOptions, initializeFirebaseApp: true);
            return FirebaseApp.DefaultInstance is not null;
        }
        catch (Exception exception)
        {
            logger.LogWarning(exception, "Firebase Admin could not be initialized.");
            return false;
        }
    }

    public string ProtectToken(string token)
    {
        return _durableTokenCipher?.Protect(token) ?? _tokenProtector.Protect(token);
    }

    public Task SendMessageAsync(
        string userId,
        string conversationId,
        string messageId,
        string senderUserId,
        CancellationToken cancellationToken)
        => DispatchMessageAsync(userId, conversationId, messageId, senderUserId, cancellationToken);

    public Task<bool> DispatchMessageAsync(string userId, string conversationId, string messageId,
        string senderUserId, CancellationToken cancellationToken, IReadOnlySet<string>? completedPushTokenIds = null,
        Func<string, Task>? completePushToken = null, int destinationOffset = 0, DateTimeOffset? expiresAt = null,
        DateTimeOffset? queuedAt = null, Func<CancellationToken, Task<bool>>? canContinue = null) => SendToUserAsync(
            userId,
            "Nivra",
            "Nuevo mensaje privado",
            new Dictionary<string, string>
            {
                ["type"] = "message",
                ["conversationId"] = conversationId,
                ["messageId"] = messageId,
                ["senderUserId"] = senderUserId,
                ["expiresAt"] = (expiresAt ?? DateTimeOffset.UtcNow.AddDays(1)).ToUnixTimeMilliseconds().ToString(System.Globalization.CultureInfo.InvariantCulture),
                ["tag"] = $"nivra-message-{conversationId}"
            },
            cancellationToken, parallelDelivery: true, completedPushTokenIds: completedPushTokenIds, completePushToken: completePushToken,
            destinationOffset: destinationOffset, queuedAt: queuedAt, canContinue: canContinue);

    public async Task SendIncomingCallAsync(
        string userId,
        string? conversationId,
        string callId,
        string callerUserId,
        string callerName,
        CallType callType,
        CancellationToken cancellationToken)
    {
        await SendToUserAsync(
            userId,
            "Nivra",
            callType == CallType.Video ? $"{callerName} te llama por video" : $"{callerName} te llama",
            new Dictionary<string, string>
            {
                ["type"] = "incoming_call",
                ["callId"] = callId,
                ["callerId"] = callerUserId,
                ["callerUserId"] = callerUserId,
                ["callerName"] = callerName,
                ["callType"] = callType.ToString(),
                ["expiresAt"] = DateTimeOffset.UtcNow.Add(CallPushOutbox.InvitationLifetime).ToUnixTimeMilliseconds().ToString(System.Globalization.CultureInfo.InvariantCulture),
                ["conversationId"] = conversationId ?? "",
                ["pushIntent"] = "wake_call",
                ["silent"] = "1",
                ["tag"] = $"nivra-call-{callId}"
            },
            cancellationToken,
            silentDataOnly: true);
    }

    public Task<bool> DispatchIncomingCallAsync(string userId, string? conversationId, string callId,
        string callerUserId, string callerName, CallType callType, DateTimeOffset expiresAt, CancellationToken cancellationToken,
        int destinationOffset = 0, Func<CancellationToken, Task<bool>>? canContinue = null,
        IReadOnlySet<string>? completedPushTokenIds = null, Func<string, Task>? completePushToken = null,
        DateTimeOffset? queuedAt = null) =>
        SendToUserAsync(userId, "Nivra", callType == CallType.Video ? $"{callerName} te llama por video" : $"{callerName} te llama",
            new Dictionary<string, string>
            {
                ["type"] = "incoming_call", ["callId"] = callId, ["callerId"] = callerUserId,
                ["callerUserId"] = callerUserId, ["callerName"] = callerName, ["callType"] = callType.ToString(),
                ["expiresAt"] = expiresAt.ToUnixTimeMilliseconds().ToString(System.Globalization.CultureInfo.InvariantCulture),
                ["conversationId"] = conversationId ?? "", ["pushIntent"] = "wake_call", ["silent"] = "1",
                ["tag"] = $"nivra-call-{callId}"
            }, cancellationToken, silentDataOnly: true, parallelDelivery: true, destinationOffset: destinationOffset,
            canContinue: canContinue, completedPushTokenIds: completedPushTokenIds, completePushToken: completePushToken, queuedAt: queuedAt);

    public Task<bool> DispatchCallAnsweredElsewhereAsync(string userId,string callId,string answeredDeviceId,DateTimeOffset expiresAt,CancellationToken ct,
        int destinationOffset = 0) =>
        SendToUserAsync(userId,"Nivra","Llamada contestada en otro dispositivo",new Dictionary<string,string>
        {
            ["type"]="call_answered_elsewhere",["callId"]=callId,["answeredByDeviceId"]=answeredDeviceId,
            ["tag"]=$"nivra-call-{callId}",["silent"]="1",
            ["expiresAt"]=expiresAt.ToUnixTimeMilliseconds().ToString(System.Globalization.CultureInfo.InvariantCulture)
        },ct,silentDataOnly:true,parallelDelivery:true,excludeDeviceId:answeredDeviceId,destinationOffset:destinationOffset);

    public async Task SendCallEndedAsync(
        string userId,
        string? conversationId,
        string callId,
        string endedByUserId,
        CallType callType,
        CancellationToken cancellationToken)
    {
        await SendToUserAsync(
            userId,
            "Nivra",
            "Llamada finalizada",
            new Dictionary<string, string>
            {
                ["type"] = "end_call",
                ["callId"] = callId,
                ["endedByUserId"] = endedByUserId,
                ["callType"] = callType.ToString(),
                ["conversationId"] = conversationId ?? "",
                ["tag"] = $"nivra-call-{callId}"
            },
            cancellationToken,
            includeNotificationPayloadOverride: true);
    }

    public async Task SendMissedCallAsync(
        string userId,
        string? conversationId,
        string callerUserId,
        CallType callType,
        CancellationToken cancellationToken)
    {
        await SendToUserAsync(
            userId,
            "Nivra",
            callType == CallType.Video ? "Videollamada perdida" : "Llamada perdida",
            new Dictionary<string, string>
            {
                ["type"] = "missed_call",
                ["callerUserId"] = callerUserId,
                ["callType"] = callType.ToString(),
                ["conversationId"] = conversationId ?? "",
                ["tag"] = $"nivra-missed-call-{conversationId ?? callerUserId}"
            },
            cancellationToken);
    }

    public async Task SendEventAsync(
        string userId,
        string title,
        string body,
        string type,
        string tag,
        Dictionary<string, string>? data,
        CancellationToken cancellationToken)
    {
        var payload = data is null
            ? new Dictionary<string, string>(StringComparer.Ordinal)
            : new Dictionary<string, string>(data, StringComparer.Ordinal);
        payload["type"] = type;
        payload["tag"] = tag;

        await SendToUserAsync(userId, title, body, payload, cancellationToken);
    }

    public async Task SendContactJoinedAsync(string userId, CancellationToken cancellationToken)
    {
        await SendToUserAsync(
            userId,
            "Nivra",
            "Un contacto de tu agenda se ha unido a Nivra.",
            new Dictionary<string, string>
            {
                ["type"] = "contact_joined",
                ["radarHint"] = "1",
                ["tag"] = "nivra-contact-joined"
            },
            cancellationToken,
            silentDataOnly: true);
    }

    public async Task SendForceWipeAsync(
        string userId,
        string deviceId,
        string? hardwareId,
        DateTimeOffset revokedAt,
        CancellationToken cancellationToken)
    {
        if (string.IsNullOrWhiteSpace(userId) || string.IsNullOrWhiteSpace(deviceId))
        {
            return;
        }

        await SendToUserAsync(
            userId,
            "Nivra",
            "Sesion revocada",
            new Dictionary<string, string>
            {
                ["type"] = "force_wipe",
                ["code"] = "FORCE_WIPE",
                ["action"] = "FORCE_WIPE",
                ["deviceId"] = deviceId,
                ["hardwareId"] = hardwareId ?? "",
                ["revokedAt"] = revokedAt.ToString("O"),
                ["pushIntent"] = "force_wipe",
                ["tag"] = $"nivra-force-wipe-{deviceId}"
            },
            cancellationToken,
            includeNotificationPayloadOverride: false,
            silentDataOnly: true,
            targetDeviceId: deviceId);
    }

    private async Task<bool> SendToUserAsync(
        string userId,
        string title,
        string body,
        Dictionary<string, string> data,
        CancellationToken cancellationToken,
        bool? includeNotificationPayloadOverride = null,
        bool silentDataOnly = false,
        string? targetDeviceId = null,
        bool parallelDelivery = false,
        string? excludeDeviceId = null,
        IReadOnlySet<string>? completedPushTokenIds = null,
        Func<string, Task>? completePushToken = null,
        int destinationOffset = 0,
        DateTimeOffset? queuedAt = null,
        Func<CancellationToken, Task<bool>>? canContinue = null)
    {
        var pushOptions = options.CurrentValue;
        FcmRuntimeConfig? fcmConfig = null;
        try
        {
            fcmConfig = ResolveFcmRuntimeConfig(pushOptions, initializeFirebaseApp: true);
        }
        catch (Exception exception)
        {
            logger.LogWarning(exception, "Push notification skipped because FCM is not ready.");
        }

        StandardWebPushRuntimeConfig? webPushConfig = null;
        try
        {
            webPushConfig = ResolveStandardWebPushRuntimeConfig(pushOptions);
        }
        catch (Exception exception)
        {
            logger.LogWarning(exception, "Standard Web Push is not ready; FCM delivery can continue.");
        }
        if (fcmConfig is null && webPushConfig is null)
        {
            return false;
        }

        using var scope = scopeFactory.CreateScope();
        var db = scope.ServiceProvider.GetRequiredService<NivraDbContext>();
        var pushType = data.TryGetValue("type", out var pushedType) ? pushedType : "unknown";
        var now = DateTimeOffset.UtcNow;
        if (PushExpired(data, now)) return true;
        if (await ContactBlockPolicy.SuppressPushAsync(db, userId, data, cancellationToken)) return true;
        var destinations = PushDestinations(db.PushTokens, db.Devices, userId, data, targetDeviceId)
            .Where(token => excludeDeviceId == null || token.DeviceId != excludeDeviceId);
        if (pushType is "message" or "incoming_call" or "call_answered_elsewhere" or "end_call")
        {
            if (!await db.Users.AnyAsync(user => user.Id == userId && user.DisabledAt == null, cancellationToken)) return true;
            var sessions = db.Sessions.Where(session => session.UserId == userId && session.RevokedAt == null && session.ExpiresAt > now);
            destinations = destinations.Where(token => sessions.Any(session => session.DeviceId == token.DeviceId));
            if (pushType == "incoming_call" && data.TryGetValue("conversationId", out var conversationId) &&
                !string.IsNullOrEmpty(conversationId))
            {
                // Reuse the membership check so even a cold phone can present the correct actions.
                var groupMembership = await db.Conversations
                    .Where(c => c.Id == conversationId && c.Type == ConversationType.Group)
                    .Select(c => (bool?)c.Participants.Any(p => p.UserId == userId && p.RemovedAt == null))
                    .FirstOrDefaultAsync(cancellationToken);
                if (groupMembership == false) return true;
                if (groupMembership == true) data["isGroup"] = "1";
            }
        }
        var tokens = await destinations.AsNoTracking().ToListAsync(cancellationToken);
        if (tokens.Count == 0)
        {
            return excludeDeviceId != null; // No other linked device needs to stop ringing.
        }
        // A phone whose old address was rejected by another job can disappear
        // from the query while another session is already acknowledged. Keep the
        // original job available for its replacement, without resending to the PC.
        // Use the actual snapshot above so a concurrent registration cannot be
        // mistaken for a destination that we already tried.
        var waitingForRotation = false;
        if (pushType is "message" or "incoming_call" && queuedAt is { } queued && completedPushTokenIds is not null)
        {
            // A second alert can be created between a provider rejection and
            // native renewal. Cover that burst without holding future alerts
            // indefinitely for a retired installation or an explicit opt-out.
            var recentRejection = now.AddMinutes(-2);
            var activeDevices = tokens.Select(token => token.DeviceId).Distinct().ToArray();
            var acknowledged = completedPushTokenIds.ToArray();
            waitingForRotation = await db.PushTokens.AsNoTracking().AnyAsync(old =>
                old.UserId == userId && (old.RevokedAt > queued ||
                    (old.ProviderRejectedAt > recentRejection && old.ProviderRejectedAt == old.RevokedAt)) &&
                !acknowledged.Contains(old.Id) &&
                !activeDevices.Contains(old.DeviceId) &&
                db.Devices.Any(device => device.UserId == userId && device.Id == old.DeviceId &&
                    device.IsTrusted && device.RevokedAt == null) &&
                db.Sessions.Any(session => session.UserId == userId && session.DeviceId == old.DeviceId &&
                    session.RevokedAt == null && session.ExpiresAt > now), cancellationToken);
        }
        // Keep a bounded send batch. Both durable dispatchers record progress.
        if (completedPushTokenIds is not null) tokens.RemoveAll(token => completedPushTokenIds.Contains(token.Id));
        if (tokens.Count == 0) return !waitingForRotation;
        // Advance the starting batch on durable retries too: permanently slow
        // early destinations must not keep a later, healthy device unattempted.
        if (parallelDelivery)
        {
            tokens = tokens.OrderBy(token => token.Id, StringComparer.Ordinal).ToList();
            var offset = Math.Max(0, destinationOffset) % tokens.Count;
            tokens = tokens.Skip(offset).Concat(tokens.Take(offset)).ToList();
        }

        var invalid = new ConcurrentQueue<PushTokenRecord>();
        var sentCount = 0;
        var unreadableCount = 0;
        var skippedCount = 0;
        var transientCount = 0;
        var includeNotificationPayload = includeNotificationPayloadOverride ?? pushOptions.IncludeNotificationPayload;
        async Task DeliverAsync(PushTokenRecord token)
        {
            cancellationToken.ThrowIfCancellationRequested();
            if (PushExpired(data, DateTimeOffset.UtcNow)) return;
            var rawToken = TryUnprotectToken(token.TokenCiphertext);
            if (string.IsNullOrWhiteSpace(rawToken))
            {
                Interlocked.Increment(ref unreadableCount);
                logger.LogWarning(
                    "Push destination {PushTokenId} for user {UserId} needs re-registration. Legacy DataProtection keys may not be persisted.",
                    token.Id,
                    userId);
                return;
            }

            FcmSendResult result;
            var scopedData = new Dictionary<string, string>(data, StringComparer.Ordinal)
            {
                ["recipientUserId"] = token.UserId,
                ["recipientDeviceId"] = token.DeviceId
            };
            using var budget = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
            if (parallelDelivery) budget.CancelAfter(TimeSpan.FromSeconds(5));
            try
            {
            if (IsStandardWebPushProvider(token.Provider))
            {
                if (webPushConfig is null)
                {
                    Interlocked.Increment(ref skippedCount);
                    return;
                }
                result = await SendStandardWebPushAsync(webPushConfig, rawToken, title, body, scopedData, includeNotificationPayload, silentDataOnly, budget.Token);
            }
            else
            {
                if (fcmConfig is null)
                {
                    Interlocked.Increment(ref skippedCount);
                    return;
                }
                result = await SendFcmAsync(fcmConfig, rawToken, title, body, scopedData, includeNotificationPayload, silentDataOnly, budget.Token);
            }
            }
            catch (OperationCanceledException) when (!cancellationToken.IsCancellationRequested) { result = FcmSendResult.TransientFailure; }
            if (result.Sent)
            {
                Interlocked.Increment(ref sentCount);
            }
            if (result.InvalidToken) invalid.Enqueue(token);
            else if (!result.Sent) Interlocked.Increment(ref transientCount);
            if (result.Sent && completePushToken is not null)
                await completePushToken(token.Id);
        }

        var superseded = false;
        if (parallelDelivery)
        {
            // A slow provider can hold up the next devices for several seconds.
            // Recheck reads and answers after the previous batch has settled,
            // when its per-destination progress writes have also finished.
            var firstBatch = true;
            foreach (var batch in tokens.Chunk(ParallelBatchSize))
            {
                if (!firstBatch && canContinue is not null && !await canContinue(cancellationToken))
                {
                    superseded = true;
                    break;
                }
                firstBatch = false;
                await Task.WhenAll(batch.Select(DeliverAsync));
            }
        }
        else foreach (var token in tokens) await DeliverAsync(token);

        // A native renewal can replace the protected value in the same row while
        // the provider is processing our request. Retire only the snapshot sent.
        // Run updates serially after parallel delivery: DbContext is not thread-safe.
        var obsoleteRejection = false;
        foreach (var rejected in invalid)
        {
            var retiredAt = DateTimeOffset.UtcNow;
            var retired = await db.PushTokens.Where(current =>
                    current.Id == rejected.Id && current.UserId == userId && current.DeviceId == rejected.DeviceId &&
                    current.RevokedAt == null && current.Provider == rejected.Provider &&
                    current.TokenHash == rejected.TokenHash && current.TokenCiphertext == rejected.TokenCiphertext)
                .ExecuteUpdateAsync(update => update.SetProperty(current => current.RevokedAt, retiredAt)
                    .SetProperty(current => current.ProviderRejectedAt, retiredAt), cancellationToken);
            if (retired == 0) obsoleteRejection = true;
        }

        if (pushType.Contains("call", StringComparison.OrdinalIgnoreCase) || sentCount == 0)
        {
            logger.LogInformation(
                "Push delivery summary for {PushType} to user {UserId}: tokens={TokenCount}, sent={SentCount}, invalid={InvalidCount}, unreadable={UnreadableCount}, skipped={SkippedCount}.",
                pushType,
                userId,
                tokens.Count,
                sentCount,
                invalid.Count,
                unreadableCount,
                skippedCount);
        }
        if (superseded) return true;
        // Keep an undelivered wake-up eligible while Android rotates its token.
        // Durable jobs can recheck partial failures without ringing accepted destinations again.
        if (!invalid.IsEmpty && (sentCount == 0 || obsoleteRejection || completePushToken is not null)) return false;
        return !waitingForRotation && transientCount == 0 && unreadableCount == 0 && skippedCount == 0;
    }

    private static IQueryable<PushTokenRecord> PushDestinations(
        IQueryable<PushTokenRecord> tokens,
        IQueryable<DeviceRecord> devices,
        string userId,
        IReadOnlyDictionary<string, string> data,
        string? targetDeviceId)
    {
        var isForceWipe = data.TryGetValue("type", out var type) && type == "force_wipe";
        var scopedForceWipe = isForceWipe && !string.IsNullOrWhiteSpace(targetDeviceId) &&
            data.TryGetValue("code", out var code) && code == "FORCE_WIPE" &&
            data.TryGetValue("deviceId", out var deviceId) && deviceId == targetDeviceId;

        // Revocation is persisted before this command is sent. Only that exact
        // account/device command may reach a revoked device; destination tokens
        // explicitly revoked or reassigned to another account remain excluded.
        return tokens.Where(token => token.UserId == userId &&
            (!isForceWipe || scopedForceWipe) &&
            (targetDeviceId == null || token.DeviceId == targetDeviceId) &&
            token.RevokedAt == null &&
            devices.Any(device => device.Id == token.DeviceId && device.UserId == userId && device.IsTrusted &&
                (device.RevokedAt == null || scopedForceWipe)) &&
            (token.Provider == "fcm" ||
             token.Provider == "Fcm" ||
             token.Provider == "FCM" ||
             token.Provider == "fcm-fid" ||
             token.Provider == "FcmFid" ||
             token.Provider == "FCM-FID" ||
             token.Provider == "webpush" ||
             token.Provider == "WebPush"));
    }

    private async Task<FcmSendResult> SendFcmAsync(
        FcmRuntimeConfig fcmConfig,
        string token,
        string title,
        string body,
        Dictionary<string, string> data,
        bool includeNotificationPayload,
        bool silentDataOnly,
        CancellationToken cancellationToken)
    {
        try
        {
            using var client = httpClientFactory.CreateClient();
            FcmAccess? rejected = null;
            for (var attempt = 0; attempt < 2; attempt++)
            {
                if (PushExpired(data, DateTimeOffset.UtcNow)) return FcmSendResult.TransientFailure;
                var access = await GetAccessTokenAsync(fcmConfig, cancellationToken, rejected);
                if (access is null || PushExpired(data, DateTimeOffset.UtcNow)) return FcmSendResult.TransientFailure;
                using var request = new HttpRequestMessage(
                    HttpMethod.Post,
                    $"https://fcm.googleapis.com/v1/projects/{Uri.EscapeDataString(fcmConfig.ProjectId)}/messages:send");
                request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", access.Value);
                request.Content = new StringContent(
                    JsonSerializer.Serialize(new { message = CreateFcmMessage(token, title, body, data, includeNotificationPayload, silentDataOnly) }, JsonOptions),
                    Encoding.UTF8, "application/json");
                using var response = await client.SendAsync(request, cancellationToken);
                if (response.IsSuccessStatusCode) return FcmSendResult.Success;

                // A rejected server credential is different from an invalid
                // recipient. Retry only this unaccepted request, never a timeout.
                if (attempt == 0 && response.StatusCode == HttpStatusCode.Unauthorized)
                {
                    rejected = access;
                    continue;
                }
                var result = response.StatusCode == HttpStatusCode.NotFound
                    ? FcmSendResult.FromNotFound(await response.Content.ReadAsStringAsync(cancellationToken))
                    : FcmSendResult.TransientFailure;
                logger.LogWarning("FCM rejected a push notification with status {StatusCode}. Token unregistered: {Unregistered}.",
                    response.StatusCode, result.InvalidToken);
                return result;
            }
            return FcmSendResult.TransientFailure;
        }
        catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
        {
            throw;
        }
        catch (Exception exception)
        {
            logger.LogWarning(exception, "Could not send FCM push notification.");
            return FcmSendResult.TransientFailure;
        }
    }

    private async Task<FcmSendResult> SendStandardWebPushAsync(
        StandardWebPushRuntimeConfig webPushConfig,
        string subscriptionJson,
        string title,
        string body,
        Dictionary<string, string> data,
        bool includeNotificationPayload,
        bool silentDataOnly,
        CancellationToken cancellationToken)
    {
        _ = title;
        _ = body;
        _ = includeNotificationPayload;
        _ = silentDataOnly;
        try
        {
            var subscription = JsonSerializer.Deserialize<StandardWebPushSubscription>(subscriptionJson, JsonOptions);
            if (subscription is null ||
                string.IsNullOrWhiteSpace(subscription.Endpoint) ||
                string.IsNullOrWhiteSpace(subscription.Keys?.P256dh) ||
                string.IsNullOrWhiteSpace(subscription.Keys.Auth))
            {
                return FcmSendResult.Invalid;
            }

            var pushData = data.ToDictionary(pair => pair.Key, pair => pair.Value ?? "", StringComparer.Ordinal);
            pushData.Remove("title");
            pushData.Remove("body");
            pushData["nivraWebPush"] = "1";
            var payloadBytes = JsonSerializer.SerializeToUtf8Bytes(new { data = pushData }, JsonOptions);
            var encrypted = EncryptStandardWebPushPayload(webPushConfig, subscription, payloadBytes);

            var client = httpClientFactory.CreateClient();
            using var request = new HttpRequestMessage(HttpMethod.Post, subscription.Endpoint);
            request.Headers.TryAddWithoutValidation("TTL", NotificationTtlSeconds(data, webPushConfig.TtlSeconds).ToString(System.Globalization.CultureInfo.InvariantCulture));
            request.Headers.TryAddWithoutValidation("Urgency", "high");
            request.Headers.TryAddWithoutValidation("Authorization", CreateVapidAuthorizationHeader(webPushConfig, subscription.Endpoint));
            request.Content = new ByteArrayContent(encrypted);
            request.Content.Headers.ContentType = new MediaTypeHeaderValue("application/octet-stream");
            request.Content.Headers.ContentEncoding.Add("aes128gcm");

            using var response = await client.SendAsync(request, cancellationToken);
            if (response.IsSuccessStatusCode)
            {
                return FcmSendResult.Success;
            }

            logger.LogWarning("Web Push rejected a notification with status {StatusCode}.", response.StatusCode);
            return response.StatusCode is HttpStatusCode.Gone or HttpStatusCode.NotFound
                ? FcmSendResult.Invalid
                : FcmSendResult.TransientFailure;
        }
        catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
        {
            throw;
        }
        catch (Exception exception)
        {
            logger.LogWarning(exception, "Could not send standard Web Push notification.");
            return FcmSendResult.TransientFailure;
        }
    }

    private static Dictionary<string, object?> CreateFcmMessage(
        string token,
        string title,
        string body,
        Dictionary<string, string> data,
        bool includeNotificationPayload,
        bool silentDataOnly)
    {
        _ = title;
        _ = body;
        _ = includeNotificationPayload;
        var tag = data.TryGetValue("tag", out var value) ? value : "nivra-event";
        var normalizedType = data.TryGetValue("type", out var type)
            ? type.Replace('_', '-').ToLowerInvariant()
            : "";
        var isTerminalCall = normalizedType is "end-call" or "missed-call" or "call-ended" or "call-rejected" or "call-timeout" or "call-failed" or "call-answered-elsewhere";
        var isIncomingCall = normalizedType.Contains("call", StringComparison.Ordinal) && !isTerminalCall;
        var ttl = NotificationTtlSeconds(data, isIncomingCall ? 75 : isTerminalCall ? 300 : 86400);
        var webTtl = ttl.ToString(System.Globalization.CultureInfo.InvariantCulture);
        var androidTtl = $"{webTtl}s";
        var pushData = data.ToDictionary(pair => pair.Key, pair => pair.Value ?? "", StringComparer.Ordinal);
        pushData.Remove("title");
        pushData.Remove("body");
        if (silentDataOnly)
        {
            pushData["silent"] = "1";
            pushData["contentAvailable"] = "1";
        }
        var android = new Dictionary<string, object?>
        {
            ["priority"] = "HIGH",
            ["ttl"] = androidTtl
        };
        // Keep transport delivery independent for chat; FCM retains only four
        // distinct collapse keys per offline device. The native tray still uses the chat tag.
        if (normalizedType != "message") android["collapse_key"] = tag;
        var aps = new Dictionary<string, object?>
        {
            ["content-available"] = 1
        };
        var message = new Dictionary<string, object?>
        {
            ["token"] = token,
            ["data"] = pushData,
            ["android"] = android,
            ["apns"] = new Dictionary<string, object?>
            {
                ["headers"] = new Dictionary<string, string>
                {
                    ["apns-priority"] = "5",
                    ["apns-push-type"] = "background",
                    ["apns-expiration"] = DateTimeOffset.UtcNow
                        .AddSeconds(int.Parse(webTtl, System.Globalization.CultureInfo.InvariantCulture))
                        .ToUnixTimeSeconds()
                        .ToString(System.Globalization.CultureInfo.InvariantCulture)
                },
                ["payload"] = new Dictionary<string, object?>
                {
                    ["aps"] = aps
                }
            },
            ["webpush"] = new Dictionary<string, object?>
            {
                ["headers"] = new Dictionary<string, string>
                {
                    ["Urgency"] = "high",
                    ["TTL"] = webTtl
                }
            }
        };

        return message;
    }

    private static bool IsStandardWebPushProvider(string provider)
    {
        return string.Equals(provider, "webpush", StringComparison.OrdinalIgnoreCase) ||
            string.Equals(provider, "web-push", StringComparison.OrdinalIgnoreCase);
    }

    private static int NotificationTtlSeconds(IReadOnlyDictionary<string, string> data, int fallback)
    {
        if (!data.TryGetValue("expiresAt", out var raw) || !long.TryParse(raw, out var expires)) return fallback;
        var remaining = Math.Floor((expires - DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()) / 1000d);
        return (int)Math.Clamp(remaining, 0, fallback);
    }

    private static bool PushExpired(IReadOnlyDictionary<string, string> data, DateTimeOffset now) =>
        data.TryGetValue("expiresAt", out var raw) && long.TryParse(raw, out var expires) && expires <= now.ToUnixTimeMilliseconds();

    private static byte[] EncryptStandardWebPushPayload(
        StandardWebPushRuntimeConfig webPushConfig,
        StandardWebPushSubscription subscription,
        byte[] payload)
    {
        var receiverPublicKey = Base64UrlDecode(subscription.Keys.P256dh);
        var authSecret = Base64UrlDecode(subscription.Keys.Auth);
        var salt = RandomNumberGenerator.GetBytes(16);

        using var sender = ECDiffieHellman.Create(ECCurve.NamedCurves.nistP256);
        using var receiver = ECDiffieHellman.Create(RawPublicKeyParameters(receiverPublicKey));
        var sharedSecret = sender.DeriveRawSecretAgreement(receiver.PublicKey);
        var senderPublicKey = RawPublicKey(sender.ExportParameters(false));

        var prk = HkdfExtract(authSecret, sharedSecret);
        var info = Combine(Encoding.ASCII.GetBytes("WebPush: info\0"), receiverPublicKey, senderPublicKey);
        var ikm = HkdfExpand(prk, info, 32);
        var cek = Hkdf(salt, ikm, Encoding.ASCII.GetBytes("Content-Encoding: aes128gcm\0"), 16);
        var nonce = Hkdf(salt, ikm, Encoding.ASCII.GetBytes("Content-Encoding: nonce\0"), 12);
        var plaintext = Combine(payload, [0x02]);
        var ciphertext = new byte[plaintext.Length];
        var tag = new byte[16];
        using (var aes = new AesGcm(cek, 16))
        {
            aes.Encrypt(nonce, plaintext, ciphertext, tag);
        }

        var recordSize = new byte[4];
        BinaryPrimitives.WriteUInt32BigEndian(recordSize, 4096);
        return Combine(
            salt,
            recordSize,
            [(byte)senderPublicKey.Length],
            senderPublicKey,
            ciphertext,
            tag);
    }

    private static string CreateVapidAuthorizationHeader(StandardWebPushRuntimeConfig webPushConfig, string endpoint)
    {
        var uri = new Uri(endpoint);
        var audience = $"{uri.Scheme}://{uri.Host}{(uri.IsDefaultPort ? "" : $":{uri.Port}")}";
        var now = DateTimeOffset.UtcNow;
        var header = Base64Url(JsonSerializer.SerializeToUtf8Bytes(new Dictionary<string, object>
        {
            ["typ"] = "JWT",
            ["alg"] = "ES256"
        }));
        var payload = Base64Url(JsonSerializer.SerializeToUtf8Bytes(new Dictionary<string, object>
        {
            ["aud"] = audience,
            ["exp"] = now.AddHours(12).ToUnixTimeSeconds(),
            ["sub"] = webPushConfig.Subject
        }));
        var unsigned = $"{header}.{payload}";
        using var signer = ECDsa.Create(webPushConfig.PrivateKey);
        var signature = signer.SignData(
            Encoding.ASCII.GetBytes(unsigned),
            HashAlgorithmName.SHA256,
            DSASignatureFormat.IeeeP1363FixedFieldConcatenation);
        return $"vapid t={unsigned}.{Base64Url(signature)}, k={webPushConfig.PublicKey}";
    }

    private StandardWebPushRuntimeConfig? ResolveStandardWebPushRuntimeConfig(NivraPushOptions pushOptions)
    {
        if (!pushOptions.Enabled)
        {
            return null;
        }

        var webPushOptions = EffectiveStandardWebPushOptions(pushOptions.WebPush);
        if (!webPushOptions.Enabled)
        {
            return null;
        }

        var privateKey = ResolveStandardWebPushPrivateKey(webPushOptions);
        var publicKey = Base64Url(RawPublicKey(privateKey));
        var subject = FirstNonBlank(webPushOptions.Subject, "mailto:security@nivra.local");
        var ttl = Math.Clamp(webPushOptions.TtlSeconds <= 0 ? 86400 : webPushOptions.TtlSeconds, 60, 2_419_200);
        return new StandardWebPushRuntimeConfig(publicKey, privateKey, subject, ttl);
    }

    private StandardWebPushOptions EffectiveStandardWebPushOptions(StandardWebPushOptions options)
    {
        return new StandardWebPushOptions
        {
            Enabled = FirstBoolean(
                configuration["Push:WebPush:Enabled"],
                configuration["Push__WebPush__Enabled"],
                options.Enabled),
            PublicKey = FirstNonBlank(options.PublicKey, configuration["Push:WebPush:PublicKey"], configuration["Push__WebPush__PublicKey"]),
            PrivateKey = FirstNonBlank(options.PrivateKey, configuration["Push:WebPush:PrivateKey"], configuration["Push__WebPush__PrivateKey"]),
            Subject = FirstNonBlank(options.Subject, configuration["Push:WebPush:Subject"], configuration["Push__WebPush__Subject"], "mailto:security@nivra.local"),
            TtlSeconds = FirstInt(
                options.TtlSeconds,
                configuration["Push:WebPush:TtlSeconds"],
                configuration["Push__WebPush__TtlSeconds"],
                86400)
        };
    }

    private ECParameters ResolveStandardWebPushPrivateKey(StandardWebPushOptions webPushOptions)
    {
        if (!string.IsNullOrWhiteSpace(webPushOptions.PrivateKey))
        {
            return ImportWebPushPrivateKey(webPushOptions.PrivateKey);
        }

        var seed = FirstNonBlank(
            configuration["Push:WebPush:Seed"],
            configuration["Push__WebPush__Seed"],
            configuration["Security:TokenSigningKey"],
            configuration["Security__TokenSigningKey"],
            "nivra-local-standard-webpush-seed-v1");
        for (var attempt = 0; attempt < 128; attempt++)
        {
            var candidate = SHA256.HashData(Encoding.UTF8.GetBytes($"{seed}:standard-webpush:{attempt}"));
            try
            {
                using var key = ECDsa.Create(new ECParameters
                {
                    Curve = ECCurve.NamedCurves.nistP256,
                    D = candidate
                });
                return key.ExportParameters(true);
            }
            catch (CryptographicException)
            {
                // Try the next deterministic candidate if this scalar is outside the curve order.
            }
        }

        throw new InvalidOperationException("Could not derive a valid standard Web Push VAPID key.");
    }

    private static ECParameters ImportWebPushPrivateKey(string value)
    {
        var clean = CleanConfigValue(value);
        if (clean.Contains("BEGIN", StringComparison.OrdinalIgnoreCase))
        {
            using var pemKey = ECDsa.Create();
            pemKey.ImportFromPem(clean);
            return pemKey.ExportParameters(true);
        }

        var raw = Base64UrlDecode(clean);
        if (raw.Length != 32)
        {
            throw new InvalidOperationException("Push:WebPush:PrivateKey must be a PEM key or a base64url P-256 private scalar.");
        }

        using var key = ECDsa.Create(new ECParameters
        {
            Curve = ECCurve.NamedCurves.nistP256,
            D = raw
        });
        return key.ExportParameters(true);
    }

    private static ECParameters RawPublicKeyParameters(byte[] rawPublicKey)
    {
        if (rawPublicKey.Length != 65 || rawPublicKey[0] != 0x04)
        {
            throw new InvalidOperationException("Web Push subscription p256dh key is not an uncompressed P-256 public key.");
        }

        return new ECParameters
        {
            Curve = ECCurve.NamedCurves.nistP256,
            Q = new ECPoint
            {
                X = rawPublicKey[1..33],
                Y = rawPublicKey[33..65]
            }
        };
    }

    private static byte[] RawPublicKey(ECParameters parameters)
    {
        if (parameters.Q.X is null || parameters.Q.Y is null)
        {
            throw new InvalidOperationException("P-256 public key is missing coordinates.");
        }

        return Combine([0x04], parameters.Q.X, parameters.Q.Y);
    }

    private static byte[] Hkdf(byte[] salt, byte[] ikm, byte[] info, int length)
    {
        return HkdfExpand(HkdfExtract(salt, ikm), info, length);
    }

    private static byte[] HkdfExtract(byte[] salt, byte[] ikm)
    {
        using var hmac = new HMACSHA256(salt);
        return hmac.ComputeHash(ikm);
    }

    private static byte[] HkdfExpand(byte[] prk, byte[] info, int length)
    {
        var output = new List<byte>(length);
        var previous = Array.Empty<byte>();
        byte counter = 1;
        while (output.Count < length)
        {
            using var hmac = new HMACSHA256(prk);
            var blockInput = Combine(previous, info, [counter++]);
            previous = hmac.ComputeHash(blockInput);
            output.AddRange(previous);
        }

        return output.Take(length).ToArray();
    }

    private static byte[] Combine(params byte[][] values)
    {
        var length = values.Sum(value => value.Length);
        var output = new byte[length];
        var offset = 0;
        foreach (var value in values)
        {
            Buffer.BlockCopy(value, 0, output, offset, value.Length);
            offset += value.Length;
        }

        return output;
    }

    private FcmRuntimeConfig? ResolveFcmRuntimeConfig(NivraPushOptions pushOptions, bool initializeFirebaseApp)
    {
        if (!pushOptions.Enabled)
        {
            return null;
        }

        if (!string.Equals(pushOptions.Provider, "Fcm", StringComparison.OrdinalIgnoreCase))
        {
            return null;
        }

        try
        {
            var fcmOptions = EffectiveFcmOptions(pushOptions.Fcm);
            if (!HasFcmCredentialSource(fcmOptions))
            {
                throw new InvalidOperationException(
                    "FCM is enabled but no service account credentials were configured. Set Push__Fcm__ServiceAccountPath to the Render secret file path, for example /etc/secrets/firebase-key.json.");
            }

            var account = FcmServiceAccount.FromOptions(fcmOptions, initializeFirebaseApp);
            var projectId = FirstNonBlank(fcmOptions.ProjectId, account.ProjectId);
            if (string.IsNullOrWhiteSpace(projectId))
            {
                throw new InvalidOperationException(
                    "FCM project id is missing. Set Push__Fcm__ProjectId or include project_id in the Firebase service account JSON.");
            }

            if (string.IsNullOrWhiteSpace(account.ClientEmail) || string.IsNullOrWhiteSpace(account.PrivateKey))
            {
                throw new InvalidOperationException(
                    "FCM service account JSON is missing client_email or private_key.");
            }

            return new FcmRuntimeConfig(projectId, fcmOptions, account);
        }
        catch (Exception exception)
        {
            logger.LogError(exception, "FCM could not be configured. Check Push__Fcm__ServiceAccountPath and the Render secret file.");
            throw new InvalidOperationException(
                "FCM could not be configured. Check Push__Fcm__ServiceAccountPath and the Render secret file.",
                exception);
        }
    }

    private FcmPushOptions EffectiveFcmOptions(FcmPushOptions fcmOptions)
    {
        return new FcmPushOptions
        {
            ProjectId = FirstNonBlank(fcmOptions.ProjectId, configuration["Push:Fcm:ProjectId"], configuration["Push__Fcm__ProjectId"]),
            ServiceAccountPath = FirstNonBlank(
                fcmOptions.ServiceAccountPath,
                configuration["Push:Fcm:ServiceAccountPath"],
                configuration["Push__Fcm__ServiceAccountPath"],
                LocalFirebaseAdminPath()),
            ServiceAccountJson = FirstNonBlank(fcmOptions.ServiceAccountJson, configuration["Push:Fcm:ServiceAccountJson"], configuration["Push__Fcm__ServiceAccountJson"]),
            ServiceAccountJsonBase64 = FirstNonBlank(fcmOptions.ServiceAccountJsonBase64, configuration["Push:Fcm:ServiceAccountJsonBase64"], configuration["Push__Fcm__ServiceAccountJsonBase64"]),
            TokenUri = FirstNonBlank(fcmOptions.TokenUri, configuration["Push:Fcm:TokenUri"], configuration["Push__Fcm__TokenUri"], "https://oauth2.googleapis.com/token")
        };
    }

    private static string LocalFirebaseAdminPath()
    {
        var candidates = new[]
        {
            Path.Combine(Directory.GetCurrentDirectory(), "firebase-admin.json"),
            Path.Combine(Directory.GetCurrentDirectory(), "Nivra.Api", "firebase-admin.json"),
            Path.Combine(AppContext.BaseDirectory, "firebase-admin.json")
        };
        return candidates.FirstOrDefault(File.Exists) ?? "";
    }

    private async Task<FcmAccess?> GetAccessTokenAsync(FcmRuntimeConfig fcmConfig, CancellationToken cancellationToken,
        FcmAccess? rejected)
    {
        var now = DateTimeOffset.UtcNow;
        var credentialKey = $"{fcmConfig.ProjectId}:{fcmConfig.Account.ClientEmail}";
        var cached = _accessToken;
        if (cached is not null && !ReferenceEquals(cached, rejected) &&
            cached.CredentialKey == credentialKey && cached.ExpiresAt > now) return cached;

        await _accessTokenLock.WaitAsync(cancellationToken);
        try
        {
            now = DateTimeOffset.UtcNow;
            cached = _accessToken;
            if (cached is not null && cached.CredentialKey == credentialKey && cached.ExpiresAt > now)
            {
                if (!ReferenceEquals(cached, rejected)) return cached;
                // A provider-wide authentication problem must not trigger a
                // fresh OAuth request for every destination and retry batch.
                if (cached.RetryAfter > now) return null;
                _accessToken = null;
            }

            var assertion = CreateJwtAssertion(fcmConfig.Account, fcmConfig.Options.TokenUri, now);
            using var content = new FormUrlEncodedContent(new Dictionary<string, string>
            {
                ["grant_type"] = "urn:ietf:params:oauth:grant-type:jwt-bearer",
                ["assertion"] = assertion
            });

            using var client = httpClientFactory.CreateClient();
            using var response = await client.PostAsync(fcmConfig.Options.TokenUri, content, cancellationToken);
            var responseBody = await response.Content.ReadAsStringAsync(cancellationToken);
            response.EnsureSuccessStatusCode();
            var token = JsonSerializer.Deserialize<OAuthTokenResponse>(responseBody, JsonOptions)
                ?? throw new InvalidOperationException("FCM OAuth response did not include an access token.");

            if (string.IsNullOrWhiteSpace(token.AccessToken) || token.ExpiresIn <= 0)
                throw new InvalidOperationException("FCM returned an invalid OAuth token.");
            var skew = Math.Min(360, token.ExpiresIn / 5);
            var current = new FcmAccess(credentialKey, token.AccessToken, now.AddSeconds(token.ExpiresIn - skew),
                rejected is null ? DateTimeOffset.MinValue : now.AddSeconds(30));
            _accessToken = current;
            return current;
        }
        finally
        {
            _accessTokenLock.Release();
        }
    }

    private static string CreateJwtAssertion(FcmServiceAccount account, string tokenUri, DateTimeOffset now)
    {
        var header = Base64Url(JsonSerializer.SerializeToUtf8Bytes(new Dictionary<string, object>
        {
            ["alg"] = "RS256",
            ["typ"] = "JWT"
        }));
        var payload = Base64Url(JsonSerializer.SerializeToUtf8Bytes(new Dictionary<string, object>
        {
            ["iss"] = account.ClientEmail,
            ["scope"] = "https://www.googleapis.com/auth/firebase.messaging",
            ["aud"] = tokenUri,
            ["iat"] = now.ToUnixTimeSeconds(),
            ["exp"] = now.AddMinutes(55).ToUnixTimeSeconds()
        }));
        var unsigned = $"{header}.{payload}";

        using var rsa = RSA.Create();
        rsa.ImportFromPem(account.PrivateKey);
        var signature = rsa.SignData(Encoding.ASCII.GetBytes(unsigned), HashAlgorithmName.SHA256, RSASignaturePadding.Pkcs1);
        return $"{unsigned}.{Base64Url(signature)}";
    }

    private string? TryUnprotectToken(string? tokenCiphertext)
    {
        if (string.IsNullOrWhiteSpace(tokenCiphertext))
        {
            return null;
        }

        try
        {
            return tokenCiphertext.StartsWith(PushTokenCipher.Prefix, StringComparison.Ordinal)
                ? _durableTokenCipher?.Unprotect(tokenCiphertext)
                : _tokenProtector.Unprotect(tokenCiphertext);
        }
        catch (Exception exception)
        {
            logger.LogWarning(exception, "Stored push token could not be unprotected.");
            return null;
        }
    }

    private static bool HasFcmCredentialSource(FcmPushOptions fcmOptions)
    {
        return !string.IsNullOrWhiteSpace(fcmOptions.ServiceAccountPath) ||
            !string.IsNullOrWhiteSpace(fcmOptions.ServiceAccountJson) ||
            !string.IsNullOrWhiteSpace(fcmOptions.ServiceAccountJsonBase64);
    }

    private static string FirstNonBlank(params string?[] values)
    {
        foreach (var value in values)
        {
            var clean = CleanConfigValue(value);
            if (!string.IsNullOrWhiteSpace(clean))
            {
                return clean;
            }
        }

        return "";
    }

    private static string CleanConfigValue(string? value)
    {
        return string.IsNullOrWhiteSpace(value)
            ? ""
            : value.Trim().Trim('"', '\'').Trim();
    }

    private static void EnsureDefaultFirebaseAppFromFile(string path)
    {
        if (FirebaseApp.DefaultInstance == null)
        {
            lock (FirebaseAppLock)
            {
                if (FirebaseApp.DefaultInstance == null)
                {
#pragma warning disable CS0618
                    FirebaseApp.Create(new AppOptions()
                    {
                        Credential = GoogleCredential.FromFile(path)
                    });
#pragma warning restore CS0618
                }
            }
        }
    }

    private static void EnsureDefaultFirebaseAppFromJson(string json)
    {
        if (FirebaseApp.DefaultInstance == null)
        {
            lock (FirebaseAppLock)
            {
                if (FirebaseApp.DefaultInstance == null)
                {
#pragma warning disable CS0618
                    FirebaseApp.Create(new AppOptions
                    {
                        Credential = GoogleCredential.FromJson(json)
                    });
#pragma warning restore CS0618
                }
            }
        }
    }

    private static string Base64Url(byte[] value)
    {
        return Convert.ToBase64String(value)
            .TrimEnd('=')
            .Replace('+', '-')
            .Replace('/', '_');
    }

    private static byte[] Base64UrlDecode(string value)
    {
        var normalized = CleanConfigValue(value)
            .Replace('-', '+')
            .Replace('_', '/');
        normalized = normalized.PadRight((normalized.Length + 3) / 4 * 4, '=');
        return Convert.FromBase64String(normalized);
    }

    private static bool FirstBoolean(string? first, string? second, bool fallback)
    {
        if (bool.TryParse(CleanConfigValue(first), out var parsedFirst))
        {
            return parsedFirst;
        }

        if (bool.TryParse(CleanConfigValue(second), out var parsedSecond))
        {
            return parsedSecond;
        }

        return fallback;
    }

    private static int FirstInt(int optionValue, string? first, string? second, int fallback)
    {
        if (optionValue > 0)
        {
            return optionValue;
        }

        if (int.TryParse(CleanConfigValue(first), out var parsedFirst) && parsedFirst > 0)
        {
            return parsedFirst;
        }

        if (int.TryParse(CleanConfigValue(second), out var parsedSecond) && parsedSecond > 0)
        {
            return parsedSecond;
        }

        return fallback;
    }

    private sealed record OAuthTokenResponse(
        [property: JsonPropertyName("access_token")] string AccessToken,
        [property: JsonPropertyName("expires_in")] int ExpiresIn);

    private sealed record FcmRuntimeConfig(
        string ProjectId,
        FcmPushOptions Options,
        FcmServiceAccount Account);

    private sealed record StandardWebPushRuntimeConfig(
        string PublicKey,
        ECParameters PrivateKey,
        string Subject,
        int TtlSeconds);

    private sealed record StandardWebPushSubscription(
        string Endpoint,
        StandardWebPushSubscriptionKeys Keys,
        long? ExpirationTime);

    private sealed record StandardWebPushSubscriptionKeys(
        string P256dh,
        string Auth);

    private sealed record FcmSendResult(bool InvalidToken, bool Sent)
    {
        public static readonly FcmSendResult Success = new(false, true);
        public static readonly FcmSendResult TransientFailure = new(false, false);
        public static readonly FcmSendResult Invalid = new(true, false);

        public static FcmSendResult FromNotFound(string responseBody)
        {
            // A missing project or intermediary route also returns 404. Only the
            // FCM-specific detail confirms that this particular token was retired.
            try
            {
                using var json = JsonDocument.Parse(responseBody);
                if (json.RootElement.ValueKind == JsonValueKind.Object &&
                    json.RootElement.TryGetProperty("error", out var error) && error.ValueKind == JsonValueKind.Object &&
                    error.TryGetProperty("details", out var details) && details.ValueKind == JsonValueKind.Array)
                {
                    foreach (var detail in details.EnumerateArray())
                    {
                        if (detail.ValueKind == JsonValueKind.Object &&
                            detail.TryGetProperty("@type", out var type) && type.ValueKind == JsonValueKind.String &&
                            type.ValueEquals("type.googleapis.com/google.firebase.fcm.v1.FcmError") &&
                            detail.TryGetProperty("errorCode", out var code) && code.ValueKind == JsonValueKind.String &&
                            code.ValueEquals("UNREGISTERED")) return Invalid;
                    }
                }
            }
            catch (JsonException) { /* An unrecognized provider response does not revoke a device. */ }
            return TransientFailure;
        }
    }

    private sealed record FcmServiceAccount(string ProjectId, string ClientEmail, string PrivateKey)
    {
        public static FcmServiceAccount FromOptions(FcmPushOptions options, bool initializeFirebaseApp)
        {
            var json = options.ServiceAccountJson;
            if (string.IsNullOrWhiteSpace(json) && !string.IsNullOrWhiteSpace(options.ServiceAccountJsonBase64))
            {
                json = Encoding.UTF8.GetString(Convert.FromBase64String(options.ServiceAccountJsonBase64));
                if (initializeFirebaseApp)
                {
                    EnsureDefaultFirebaseAppFromJson(json);
                }
            }
            if (string.IsNullOrWhiteSpace(json) && !string.IsNullOrWhiteSpace(options.ServiceAccountPath))
            {
                var path = ResolveConfiguredPath(options.ServiceAccountPath);
                if (!File.Exists(path))
                {
                    throw new FileNotFoundException(
                        $"FCM service account file was not found at '{path}'. Check Render Secret Files and Push__Fcm__ServiceAccountPath.",
                        path);
                }

                if (initializeFirebaseApp)
                {
                    EnsureDefaultFirebaseAppFromFile(path);
                }

                json = File.ReadAllText(path);
            }
            else if (initializeFirebaseApp && !string.IsNullOrWhiteSpace(json))
            {
                EnsureDefaultFirebaseAppFromJson(json);
            }

            if (string.IsNullOrWhiteSpace(json))
            {
                throw new InvalidOperationException("Push:Fcm service account credentials are not configured.");
            }

            using var document = JsonDocument.Parse(json);
            var root = document.RootElement;
            return new FcmServiceAccount(
                root.TryGetProperty("project_id", out var projectId) ? projectId.GetString() ?? options.ProjectId : options.ProjectId,
                root.GetProperty("client_email").GetString() ?? "",
                root.GetProperty("private_key").GetString() ?? "");
        }

        private static string ResolveConfiguredPath(string path)
        {
            var expanded = Environment.ExpandEnvironmentVariables(path.Trim());
            if (expanded.StartsWith("~/", StringComparison.Ordinal) ||
                expanded.StartsWith("~\\", StringComparison.Ordinal))
            {
                var home = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
                expanded = Path.Combine(home, expanded[2..]);
            }

            return Path.GetFullPath(expanded);
        }
    }
}
