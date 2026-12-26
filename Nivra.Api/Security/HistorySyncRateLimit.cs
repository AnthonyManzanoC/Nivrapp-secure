using System.Threading.RateLimiting;
using Microsoft.AspNetCore.RateLimiting;

namespace Nivra.Api.Security;

public static class HistorySyncRateLimit
{
    public const string Name = "account-history-sync";

    public static void AddTo(RateLimiterOptions options)
    {
        options.AddPolicy(Name, context =>
        {
            // Only use the authenticated device, never an ID supplied in a query or a header.
            // The global per-account limiter still bounds the sum of all devices.
            var actor = context.GetCurrentUser();
            if (actor is null)
                return RateLimitPartition.GetFixedWindowLimiter($"anonymous:{context.Connection.RemoteIpAddress}", _ =>
                    new FixedWindowRateLimiterOptions { PermitLimit = 20, Window = TimeSpan.FromMinutes(1), QueueLimit = 0 });

            return RateLimitPartition.GetTokenBucketLimiter($"history:{actor.UserId}:{actor.DeviceId}", _ =>
                new TokenBucketRateLimiterOptions
                {
                    TokenLimit = 36,
                    TokensPerPeriod = 12,
                    ReplenishmentPeriod = TimeSpan.FromSeconds(5),
                    AutoReplenishment = true,
                    QueueLimit = 0
                });
        });
    }
}
