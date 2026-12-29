using Microsoft.AspNetCore.SignalR;
using Microsoft.EntityFrameworkCore;
using Nivra.Api.Contracts;
using Nivra.Api.Domain;
using Nivra.Api.Infrastructure;
using Nivra.Api.Realtime;

namespace Nivra.Api.Services;

public sealed class CallPushOutboxWorker(IServiceScopeFactory scopes, TimeProvider clock,
    ILogger<CallPushOutboxWorker> logger) : BackgroundService
{
    // An old call can wait on a database lock or a slow SignalR client. Keep
    // polling for new invitations throughout that wait, with one loop per job.
    protected override Task ExecuteAsync(CancellationToken stoppingToken) => Task.WhenAll(
        RunPeriodicallyAsync(RunOnceAsync, TimeSpan.FromSeconds(1), "delivery", stoppingToken),
        RunPeriodicallyAsync(ExpireRingingAsync, TimeSpan.FromSeconds(5), "expiry", stoppingToken),
        RunPeriodicallyAsync(PruneAsync, TimeSpan.FromMinutes(1), "cleanup", stoppingToken));

    private async Task RunPeriodicallyAsync(Func<CancellationToken, Task> run, TimeSpan interval, string operation, CancellationToken stoppingToken)
    {
        using var timer = new PeriodicTimer(interval, clock);
        do
        {
            try { await run(stoppingToken); }
            catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested) { break; }
            catch (Exception error) { logger.LogWarning(error, "Call notification {Operation} will retry after a dependency failure.", operation); }
        } while (await timer.WaitForNextTickAsync(stoppingToken));
    }

    private async Task PruneAsync(CancellationToken ct)
    {
        await using var scope = scopes.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<NivraDbContext>();
        var cutoff = clock.GetUtcNow().AddDays(-1);
        await db.CallPushOutbox.Where(item => item.ExpiresAt < cutoff).Take(250).ExecuteDeleteAsync(ct);
    }

    public async Task RunOnceAsync(CancellationToken ct)
    {
        List<CallPushOutboxItem> jobs;
        await using (var scope = scopes.CreateAsyncScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<NivraDbContext>();
            var now = clock.GetUtcNow();
            jobs = await db.CallPushOutbox.AsNoTracking().Where(CallPushOutbox.Ready(now))
                .OrderByDescending(item => item.AnsweredDeviceId != null).ThenBy(item => item.NextAttemptAt).Take(8).ToListAsync(ct);
        }
        await Parallel.ForEachAsync(jobs, new ParallelOptions { MaxDegreeOfParallelism = 2, CancellationToken = ct },
            async (job, token) =>
            {
                try { await DispatchAsync(job, token); }
                catch (Exception error) when (!token.IsCancellationRequested)
                {
                    logger.LogWarning(error, "Call notification job {CallId} could not finish and will be retried.", job.CallId);
                }
            });
    }

    private async Task DispatchAsync(CallPushOutboxItem job, CancellationToken ct)
    {
        await using var scope = scopes.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<NivraDbContext>();
        var now = clock.GetUtcNow();
        var lease = Guid.NewGuid().ToString("N");
        if (await CallPushOutbox.TryLeaseAsync(db, job.CallId, job.RecipientUserId, lease, now, ct) != 1) return;
        // An answer can change a wake-up into a dismissal between selection and lease.
        var leased = await db.CallPushOutbox.AsNoTracking().FirstOrDefaultAsync(item => item.CallId == job.CallId && item.RecipientUserId == job.RecipientUserId && item.LeaseId == lease, ct);
        if (leased is null) return;
        job = leased;
        var call = await db.Calls.AsNoTracking().FirstOrDefaultAsync(item => item.Id == job.CallId, ct);
        var caller = call is null || job.AnsweredDeviceId != null ? null : await db.Users.AsNoTracking().FirstOrDefaultAsync(user => user.Id == call.InitiatorUserId, ct);
        var pushes = scope.ServiceProvider.GetRequiredService<PushNotificationService>();
        var destinationOffset = (job.Attempts - 1) * PushNotificationService.ParallelBatchSize;
        var owned = db.CallPushOutbox.Where(item => item.CallId == job.CallId &&
            item.RecipientUserId == job.RecipientUserId && item.LeaseId == lease);
        // Only deduplicate the invitation. Once someone answers, every other
        // device still needs the separate silent dismissal, even if it rang.
        using var progress = new PushDeliveryProgress(job.CompletedPushTokenIdsJson, json =>
            owned.Where(item => item.CompletedAt == null && item.AnsweredDeviceId == null)
                .ExecuteUpdateAsync(update => update.SetProperty(item => item.CompletedPushTokenIdsJson, json), ct));
        var result = await CallPushOutbox.DispatchAsync(call, job, clock.GetUtcNow(), (expires, token) => job.AnsweredDeviceId is { } answeredDevice
            ? pushes.DispatchCallAnsweredElsewhereAsync(job.RecipientUserId, job.CallId, call?.ParticipantSessions.GetValueOrDefault(job.RecipientUserId)?.DeviceId ?? answeredDevice, expires, token, destinationOffset)
            : pushes.DispatchIncomingCallAsync(job.RecipientUserId, call!.ConversationId, call.Id, call.InitiatorUserId,
                caller?.DisplayName ?? caller?.Alias ?? "Nivra", call.Type, expires, token, destinationOffset,
                next => CallPushOutbox.PendingRecipient(db, job.CallId, job.RecipientUserId).AnyAsync(item =>
                    item.LeaseId == lease && item.AnsweredDeviceId == null && db.Calls.Any(current =>
                        current.Id == item.CallId && current.EndedAt == null &&
                        (current.Status == CallStatus.Ringing || current.Status == CallStatus.Active)), next),
                progress.Completed, id => progress.RecordAsync(id, ct), job.CreatedAt), ct);
        now = clock.GetUtcNow();
        if (result != CallPushDelivery.Retry || now >= job.ExpiresAt)
            await owned.ExecuteUpdateAsync(update => update.SetProperty(item => item.CompletedAt, now)
                .SetProperty(item => item.DismissedAt, job.AnsweredDeviceId == null ? (DateTimeOffset?)null : now)
                .SetProperty(item => item.LeaseUntil, (DateTimeOffset?)null).SetProperty(item => item.LeaseId, (string?)null), ct);
        else
            await owned.ExecuteUpdateAsync(update => update.SetProperty(item => item.NextAttemptAt, now + CallPushOutbox.RetryDelay(job.Attempts))
                .SetProperty(item => item.LeaseUntil, (DateTimeOffset?)null).SetProperty(item => item.LeaseId, (string?)null), ct);
    }

    private async Task ExpireRingingAsync(CancellationToken ct)
    {
        List<string> expired;
        await using (var scope = scopes.CreateAsyncScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<NivraDbContext>();
            var before = clock.GetUtcNow() - CallPushOutbox.InvitationLifetime;
            expired = await db.Calls.AsNoTracking().Where(call => call.Status == CallStatus.Ringing && call.EndedAt == null && call.StartedAt <= before &&
                    !db.Conversations.Any(conversation => conversation.Id == call.ConversationId && conversation.Type == ConversationType.Group))
                .OrderBy(call => call.StartedAt).Take(10).Select(call => call.Id).ToListAsync(ct);
        }
        foreach (var id in expired)
        {
            await using var scope = scopes.CreateAsyncScope();
            var db = scope.ServiceProvider.GetRequiredService<NivraDbContext>();
            var ended = await CallCoordination.RunAsync<CallSession?>(db, async () =>
            {
                await using var transaction = await CallCoordination.LockAsync(db, $"call:{id}", ct);
                var call = await db.Calls.FirstOrDefaultAsync(item => item.Id == id, ct);
                var now = clock.GetUtcNow();
                if (call is null) return null;
                var isGroup = await db.Conversations.AnyAsync(conversation => conversation.Id == call.ConversationId && conversation.Type == ConversationType.Group, ct);
                if (!CallPushOutbox.ShouldExpire(call, now, isGroup)) return null;
                call.Status = CallStatus.Ended; call.EndedAt = now; call.ParticipantSessions.Clear();
                await db.SaveChangesAsync(ct);
                await db.CallPushOutbox.Where(item => item.CallId == id && item.CompletedAt == null)
                    .ExecuteUpdateAsync(update => update.SetProperty(item => item.CompletedAt, now), ct);
                await transaction.CommitAsync(ct);
                return call;
            });
            if (ended is null) continue;
            var hub = scope.ServiceProvider.GetRequiredService<IHubContext<NivraHub>>();
            var notifications = scope.ServiceProvider.GetRequiredService<CallNotificationDispatch>();
            var response = new CallResponse(ended.Id, ended.ConversationId, ended.InitiatorUserId, ended.Type, ended.Status,
                ended.ParticipantUserIds.ToList(), ended.StartedAt, ended.EndedAt, ended.InitiatorDeviceId, ended.InitiatorSessionId,
                new(ended.ParticipantSessions, StringComparer.Ordinal), ended.MediaEncryption);
            await notifications.SendToUsersAsync(hub.Clients, ended.ParticipantUserIds, ended.Id, "call.ended", response, ct);
        }
    }
}
