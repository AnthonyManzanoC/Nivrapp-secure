using Microsoft.EntityFrameworkCore;
using Nivra.Api.Domain;
using Nivra.Api.Infrastructure;

namespace Nivra.Api.Services;

public sealed class MessagePushOutboxWorker(IServiceScopeFactory scopes, TimeProvider clock,
    ILogger<MessagePushOutboxWorker> logger) : BackgroundService
{
    private DateTimeOffset nextPrune;

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        using var timer = new PeriodicTimer(TimeSpan.FromSeconds(1));
        do
        {
            try { await RunOnceAsync(stoppingToken); }
            catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested) { break; }
            catch (Exception error) { logger.LogWarning(error, "Message notification outbox will retry after a dependency failure."); }
        } while (await timer.WaitForNextTickAsync(stoppingToken));
    }

    public async Task RunOnceAsync(CancellationToken ct)
    {
        List<MessagePushOutboxItem> jobs;
        await using (var scope = scopes.CreateAsyncScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<NivraDbContext>();
            var now = clock.GetUtcNow();
            jobs = await db.MessagePushOutbox.AsNoTracking().Where(MessagePushOutbox.Ready(now))
                .OrderBy(row => row.NextAttemptAt).Take(16).ToListAsync(ct);
            if (now >= nextPrune)
            {
                nextPrune = now.AddMinutes(1);
                try { await db.MessagePushOutbox.Where(row => row.ExpiresAt < now.AddDays(-1)).Take(250).ExecuteDeleteAsync(ct); }
                catch (Exception error) when (!ct.IsCancellationRequested)
                {
                    logger.LogWarning(error, "Message notification cleanup will retry; notification delivery can continue.");
                }
            }
        }
        await Parallel.ForEachAsync(jobs, new ParallelOptions { MaxDegreeOfParallelism = 2, CancellationToken = ct },
            async (job, token) =>
            {
                try { await DispatchAsync(job, token); }
                catch (Exception error) when (!token.IsCancellationRequested)
                {
                    // Keep the lease for a bounded retry and continue with other
                    // recipients if this job lost its connection during delivery.
                    logger.LogWarning(error, "Message notification job {MessageId} could not finish and will be retried.", job.MessageId);
                }
            });
    }

    private async Task DispatchAsync(MessagePushOutboxItem job, CancellationToken ct)
    {
        await using var scope = scopes.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<NivraDbContext>();
        var lease = Guid.NewGuid().ToString("N");
        if (await MessagePushOutbox.TryLeaseAsync(db, job.MessageId, job.RecipientUserId, lease, clock.GetUtcNow(), ct) != 1) return;
        var leased = await db.MessagePushOutbox.AsNoTracking().SingleOrDefaultAsync(row => row.MessageId == job.MessageId &&
            row.RecipientUserId == job.RecipientUserId && row.LeaseId == lease, ct);
        if (leased is null) return;
        job = leased;
        var messages = db.Messages.AsNoTracking().Where(message => db.Conversations.Any(conversation =>
            conversation.Id == message.ConversationId && conversation.Participants.Any(participant =>
                participant.UserId == job.RecipientUserId && participant.RemovedAt == null)));
        // Check the lease on the entity query before projecting Route. This
        // lets PostgreSQL re-evaluate membership, reads and ownership together.
        var routes = MessagePushOutbox.RoutesFor(messages.Where(message => db.MessagePushOutbox.Any(row =>
            row.MessageId == message.Id && row.RecipientUserId == job.RecipientUserId &&
            row.LeaseId == lease && row.CompletedAt == null)), job);
        var message = await routes.SingleOrDefaultAsync(ct);
        var pushes = scope.ServiceProvider.GetRequiredService<PushNotificationService>();
        var owned = db.MessagePushOutbox.Where(row => row.MessageId == job.MessageId &&
            row.RecipientUserId == job.RecipientUserId && row.LeaseId == lease);
        using var progress = new PushDeliveryProgress(job.CompletedPushTokenIdsJson, json =>
            owned.Where(row => row.CompletedAt == null)
                .ExecuteUpdateAsync(update => update.SetProperty(row => row.CompletedPushTokenIdsJson, json), ct));
        var result = message is not null
            ? await MessagePushOutbox.DispatchAsync(message, job, clock.GetUtcNow(), token =>
                pushes.DispatchMessageAsync(job.RecipientUserId, message.ConversationId, message.MessageId, message.SenderUserId, token,
                    progress.Completed, id => progress.RecordAsync(id, ct), (job.Attempts - 1) * PushNotificationService.ParallelBatchSize,
                    message.ExpiresAt is { } ttl && ttl < job.ExpiresAt ? ttl : job.ExpiresAt, job.CreatedAt,
                    next => routes.AnyAsync(next)), ct)
            : MessagePushDelivery.Discard;
        var now = clock.GetUtcNow();
        if (result != MessagePushDelivery.Retry || now >= job.ExpiresAt)
            await owned.ExecuteUpdateAsync(update => update.SetProperty(row => row.CompletedAt, now)
                .SetProperty(row => row.LeaseUntil, (DateTimeOffset?)null).SetProperty(row => row.LeaseId, (string?)null), ct);
        else
            await owned.ExecuteUpdateAsync(update => update.SetProperty(row => row.NextAttemptAt, now + MessagePushOutbox.RetryDelay(job.Attempts))
                .SetProperty(row => row.LeaseUntil, (DateTimeOffset?)null).SetProperty(row => row.LeaseId, (string?)null), ct);
    }
}
