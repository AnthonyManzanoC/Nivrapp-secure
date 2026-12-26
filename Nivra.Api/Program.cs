using System.Text.Json.Serialization;
using System.Threading.RateLimiting;
using Microsoft.AspNetCore.DataProtection;
using Microsoft.AspNetCore.Diagnostics;
using Microsoft.AspNetCore.RateLimiting;
using Microsoft.EntityFrameworkCore;
using Nivra.Api.Endpoints;
using Nivra.Api.Infrastructure;
using Nivra.Api.Realtime;
using Nivra.Api.Security;
using Nivra.Api.Services;
using StackExchange.Redis;

var builder = WebApplication.CreateBuilder(args);

builder.Logging.ClearProviders();
builder.Logging.AddConsole();
builder.Logging.AddDebug();
// SignalR can carry session tokens and QR secrets in its request query.
builder.Logging.AddFilter("Microsoft.AspNetCore.Hosting.Diagnostics", LogLevel.Warning);
builder.WebHost.ConfigureKestrel(options =>
{
    options.AddServerHeader = false;
    // Binary uploads and account-history batches opt into their own size limits.
    options.Limits.MaxRequestBodySize = 8L * 1024 * 1024;
});

builder.Services.ConfigureHttpJsonOptions(options =>
{
    options.SerializerOptions.Converters.Add(new JsonStringEnumConverter());
});

builder.Services.AddProblemDetails();
builder.Services.Configure<NivraSecurityOptions>(builder.Configuration.GetSection("Security"));
var configuredTokenSigningKey = builder.Configuration["Security:TokenSigningKey"];
if (!builder.Environment.IsDevelopment() && string.IsNullOrWhiteSpace(configuredTokenSigningKey))
{
    throw new InvalidOperationException(
        "Security:TokenSigningKey must be supplied as a production secret. Refusing to start with an ephemeral signing key.");
}
builder.Services.Configure<NivraStorageOptions>(builder.Configuration.GetSection("Storage"));
builder.Services.Configure<NivraPushOptions>(builder.Configuration.GetSection("Push"));
builder.Services.Configure<LiveKitOptions>(builder.Configuration.GetSection("LiveKit"));
builder.Services.Configure<WebRtcOptions>(builder.Configuration.GetSection("WebRtc"));
var dataProtectionBuilder = builder.Services
    .AddDataProtection()
    .SetApplicationName("Nivra.Api");
var dataProtectionKeyRingPath = FirstNonBlank(
    builder.Configuration["DataProtection:KeyRingPath"],
    builder.Configuration["DataProtection__KeyRingPath"]);
if (!string.IsNullOrWhiteSpace(dataProtectionKeyRingPath))
{
    Directory.CreateDirectory(dataProtectionKeyRingPath);
    dataProtectionBuilder.PersistKeysToFileSystem(new DirectoryInfo(dataProtectionKeyRingPath));
}
builder.Services.AddHttpClient();
builder.Services.Configure<BrevoEmailOptions>(builder.Configuration.GetSection("Brevo"));
builder.Services.AddSingleton<BrevoEmailService>();
builder.Services.AddHttpClient("brevo", client => client.Timeout = TimeSpan.FromSeconds(15));
builder.Services.AddSingleton(TimeProvider.System);
builder.Services.AddDbContext<NivraDbContext>(options =>
{
    var rawConnectionString = builder.Configuration.GetConnectionString("Supabase")
        ?? throw new InvalidOperationException("ConnectionStrings:Supabase is required.");
    options.UseNpgsql(
        PostgresConnection.ToNpgsqlConnectionString(rawConnectionString),
        npgsql =>
        {
            npgsql.UseQuerySplittingBehavior(QuerySplittingBehavior.SplitQuery);
            npgsql.EnableRetryOnFailure(3, TimeSpan.FromSeconds(2), null);
        });
});
builder.Services.AddScoped<INivraStore, PgSqlNivraStore>();
builder.Services.AddScoped<RatchetPreKeyStore>();
builder.Services.AddScoped<RatchetDirectoryService>();
builder.Services.AddSingleton<PasswordHasher>();
builder.Services.AddSingleton<TokenService>();
builder.Services.AddSingleton<EncryptedFileStorage>();
builder.Services.AddSingleton<PhoneOtpService>();
builder.Services.AddSingleton<QrLoginService>();
builder.Services.AddSingleton<RealtimePresence>();
var infrastructure = new InfrastructureReadiness(builder.Configuration);
infrastructure.ValidateStartup(builder.Environment.IsDevelopment());
builder.Services.AddSingleton(infrastructure);
if (infrastructure.Enabled)
{
    var redisOptions = ConfigurationOptions.Parse(builder.Configuration.GetConnectionString("RealtimeRedis")!);
    redisOptions.AbortOnConnectFail = false;
    redisOptions.ConnectTimeout = 3000;
    redisOptions.SyncTimeout = 3000;
    redisOptions.AsyncTimeout = 3000;
    var redisPrefix = $"nivra:{infrastructure.ClusterFingerprint}";
    redisOptions.ChannelPrefix = RedisChannel.Literal(redisPrefix);
    builder.Services.AddSingleton<IConnectionMultiplexer>(_ => ConnectionMultiplexer.Connect(redisOptions));
    builder.Services.AddSingleton(new SharedStateCipher(configuredTokenSigningKey!));
    builder.Services.AddSingleton<ISharedEphemeralState, RedisEphemeralState>();
    builder.Services.AddSingleton<SharedAuthRateLimiter>();
    builder.Services.AddHostedService<DistributedPresenceHeartbeat>();
    builder.Services.AddSignalR().AddStackExchangeRedis(options =>
    {
        options.Configuration = redisOptions;
    });
}
builder.Services.AddSingleton<PushNotificationService>();
builder.Services.AddSingleton<LiveKitTokenService>();
builder.Services.AddHostedService<SessionCleanupService>();
builder.Services.AddHostedService<CallPushOutboxWorker>();
builder.Services.AddSingleton(provider => new CallNotificationDispatch(provider.GetRequiredService<ILogger<CallNotificationDispatch>>()));
builder.Services.AddHostedService<MessagePushOutboxWorker>();
builder.Services.AddSignalR(options =>
{
    options.MaximumReceiveMessageSize = 512 * 1024;
    options.ClientTimeoutInterval = TimeSpan.FromSeconds(45);
    options.KeepAliveInterval = TimeSpan.FromSeconds(15);
}).AddJsonProtocol(options =>
{
    options.PayloadSerializerOptions.Converters.Add(new JsonStringEnumConverter());
});

builder.Services.AddCors(options =>
{
    options.AddPolicy("NivraClients", policy =>
    {
        var allowedOrigins = builder.Configuration.GetSection("Cors:AllowedOrigins").Get<string[]>()
            ?? [
                "http://localhost:5055",
                "https://localhost:5055",
                "http://localhost:4200",
                "http://localhost:5173",
                "http://localhost:8100",
                "https://nivra-af67e.firebaseapp.com",
                "capacitor://localhost",
                "ionic://localhost"
            ];

        policy
            .WithOrigins(allowedOrigins)
            .AllowAnyHeader()
            .AllowAnyMethod()
            .AllowCredentials()
            .WithExposedHeaders("WWW-Authenticate", "X-Nivra-Action", "Retry-After")
            .SetPreflightMaxAge(TimeSpan.FromHours(1));
    });
});

builder.Services.AddRateLimiter(options =>
{
    options.RejectionStatusCode = StatusCodes.Status429TooManyRequests;
    options.OnRejected = async (context, cancellationToken) =>
    {
        if (context.Lease.TryGetMetadata(MetadataName.RetryAfter, out var retryAfter))
            context.HttpContext.Response.Headers.RetryAfter = Math.Max(1, (int)Math.Ceiling(retryAfter.TotalSeconds))
                .ToString(System.Globalization.CultureInfo.InvariantCulture);

        await context.HttpContext.Response.WriteAsJsonAsync(
            new { code = "too_many_requests", message = "Espera antes de volver a intentarlo." },
            cancellationToken);
    };
    options.GlobalLimiter = PartitionedRateLimiter.Create<HttpContext, string>(context =>
    {
        var current = context.GetCurrentUser();
        var key = current is not null
            ? $"user:{current.UserId}"
            : $"ip:{context.Connection.RemoteIpAddress?.ToString() ?? "unknown"}";
        var permitLimit = current is not null ? 1200 : 240;
        return RateLimitPartition.GetFixedWindowLimiter(key, _ => new FixedWindowRateLimiterOptions
        {
            PermitLimit = permitLimit,
            Window = TimeSpan.FromMinutes(1),
            QueueLimit = 0,
            AutoReplenishment = true
        });
    });

    HistorySyncRateLimit.AddTo(options);
    options.AddPolicy("auth", context =>
    {
        var current = context.GetCurrentUser();
        var key = current is not null
            ? $"user:{current.UserId}"
            : $"ip:{context.Connection.RemoteIpAddress?.ToString() ?? "unknown"}";
        return RateLimitPartition.GetFixedWindowLimiter(key, _ => new FixedWindowRateLimiterOptions
        {
            PermitLimit = 20,
            Window = TimeSpan.FromMinutes(1),
            QueueLimit = 0,
            AutoReplenishment = true
        });
    });

    options.AddPolicy("uploads", context =>
    {
        var current = context.GetCurrentUser();
        var key = current is not null ? $"user:{current.UserId}" : $"ip:{context.Connection.RemoteIpAddress}";
        return RateLimitPartition.GetFixedWindowLimiter(key, _ => new FixedWindowRateLimiterOptions
        {
            PermitLimit = 30,
            Window = TimeSpan.FromMinutes(1),
            QueueLimit = 0,
            AutoReplenishment = true
        });
    });
});

var app = builder.Build();
var trustedProxyOptions = TrustedProxyConfiguration.Read(builder.Configuration);
if (trustedProxyOptions is not null) app.UseForwardedHeaders(trustedProxyOptions);

if (!app.Environment.IsDevelopment())
{
    app.UseHsts();
}

await using (var scope = app.Services.CreateAsyncScope())
{
    var dbContext = scope.ServiceProvider.GetRequiredService<NivraDbContext>();
    await dbContext.Database.MigrateAsync();
    await BackfillPhoneHashesAsync(dbContext);
}

app.UseNivraSecurityHeaders();
app.UseExceptionHandler(exceptionApp =>
{
    exceptionApp.Run(async context =>
    {
        var exception = context.Features.Get<IExceptionHandlerFeature>()?.Error;
        var isBadRequest = exception is BadHttpRequestException;
        var storeUnavailable = PostgresAvailability.IsUnavailable(exception);
        context.Response.StatusCode = storeUnavailable ? StatusCodes.Status503ServiceUnavailable : exception is BadHttpRequestException badRequest
            ? badRequest.StatusCode
            : StatusCodes.Status500InternalServerError;
        if (storeUnavailable) context.Response.Headers.RetryAfter = "3";
        context.Response.ContentType = "application/json";
        await context.Response.WriteAsJsonAsync(new
        {
            code = storeUnavailable ? "store_unavailable" : isBadRequest ? "invalid_request" : "server_error",
            message = storeUnavailable ? "Nivra is reconnecting to its data store. Try again in a moment." :
                isBadRequest ? "Nivra could not read that request." : "Nivra could not complete the request.",
            traceId = context.TraceIdentifier
        });
    });
});

app.UseCors("NivraClients");
app.Use(async (context, next) =>
{
    var limit = context.GetEndpoint()?.Metadata.GetMetadata<Microsoft.AspNetCore.Http.Metadata.IRequestSizeLimitMetadata>()?.MaxRequestBodySize
        ?? context.Features.Get<Microsoft.AspNetCore.Http.Features.IHttpMaxRequestBodySizeFeature>()?.MaxRequestBodySize;
    if (context.Request.ContentLength > limit)
    {
        context.Response.StatusCode = StatusCodes.Status413PayloadTooLarge;
        await context.Response.WriteAsJsonAsync(new { code = "request_too_large" }, context.RequestAborted);
        return;
    }
    await next();
});
app.UseNivraAuth();
if (infrastructure.Enabled)
{
    app.Use(async (context, next) =>
    {
        var policy = context.GetEndpoint()?.Metadata.GetMetadata<EnableRateLimitingAttribute>()?.PolicyName;
        if (policy != "auth") { await next(); return; }
        var current = context.GetCurrentUser();
        try
        {
            var retryAfter = await context.RequestServices.GetRequiredService<SharedAuthRateLimiter>()
                .RetryAfterAsync(current?.UserId, context.Connection.RemoteIpAddress?.ToString(), context.RequestAborted);
            if (retryAfter > 0)
            {
                context.Response.StatusCode = StatusCodes.Status429TooManyRequests;
                context.Response.Headers.RetryAfter = retryAfter.ToString(System.Globalization.CultureInfo.InvariantCulture);
                context.Response.Headers.CacheControl = "no-store";
                await context.Response.WriteAsJsonAsync(new { code = "too_many_requests", message = "Espera antes de volver a intentarlo." }, context.RequestAborted);
                return;
            }
        }
        catch (RedisException)
        {
            // Another instance must never become a way to bypass the authentication limit.
            context.Response.StatusCode = StatusCodes.Status503ServiceUnavailable;
            context.Response.Headers.CacheControl = "no-store";
            await context.Response.WriteAsJsonAsync(new { code = "authentication_temporarily_unavailable", message = "La verificación no está disponible. Intenta de nuevo en un momento." }, context.RequestAborted);
            return;
        }
        await next();
    });
}
app.UseRateLimiter();
app.UseCallCompatibility();

app.MapNivraApi();
app.MapGroupInviteEndpoints();
app.MapAccountIdentityEndpoints();
app.MapAccountHistorySyncEndpoints();
app.MapGet("/client/compatibility", () => Results.Ok(ClientCompatibility.Description()));
app.MapGet("/client/android-release", (HttpContext context) =>
{
    context.Response.Headers.CacheControl = "no-store";
    var release = AndroidReleaseService.Read(app.Environment.ContentRootPath);
    return release is null ? Results.StatusCode(503) : Results.Ok(release);
});
app.MapGet("/health/ready", async (NivraDbContext db, PushNotificationService push, EncryptedFileStorage storage, Microsoft.Extensions.Options.IOptions<WebRtcOptions> webRtc, LiveKitTokenService liveKit, HttpContext context, CancellationToken cancellationToken) =>
{
    context.Response.Headers.CacheControl = "no-store";
    var ready = await db.Database.CanConnectAsync(cancellationToken);
    var redis = context.RequestServices.GetService<IConnectionMultiplexer>();
    var redisHealthy = false;
    if (redis?.IsConnected == true)
    {
        try { await redis.GetDatabase().PingAsync().WaitAsync(TimeSpan.FromSeconds(3), cancellationToken); redisHealthy = true; }
        catch (Exception exception) when (exception is RedisException or TimeoutException) { }
    }
    var apiFailoverReady = infrastructure.IsApiFailoverReady(ready, redisHealthy, storage.UsesSharedStorage);
    var fcmReady = push.IsFcmConfigured;
    var webPushReady = push.IsWebPushConfigured;
    var multiReady = infrastructure.IsMultiInstanceReady(apiFailoverReady, fcmReady, webPushReady);
    return Results.Json(new { status = ready ? "ok" : "unavailable", version = ClientCompatibility.Version, callProtocol = ClientCompatibility.CallProtocol,
        minimumCallProtocol = ClientCompatibility.CallProtocol, failoverProtocol = 1,
        ratchet = new { enabled = RatchetClientEndpoints.Enabled(app.Configuration), protocol = 5, requireHybrid = app.Configuration.GetValue<bool>("Ratchet:RequireHybrid"), suite = "NIVRA-PQXDH-MLKEM768-A256GCM-1" },
        apiFailoverReady, multiInstanceReady = multiReady, clusterFingerprint = infrastructure.ClusterFingerprint,
        sharedStorageReady = storage.UsesSharedStorage, realtimeSharedReady = redisHealthy,
        durableSigningKeyReady = infrastructure.DurableSigningKey,
        pushProjectConfigured = infrastructure.PushProjectConfigured,
        push = new { fcm = fcmReady, webPush = webPushReady },
        pushFcmReady = fcmReady, pushWebReady = webPushReady, webrtcRelayConfigured = webRtc.Value.HasConfiguredRelay,
        groupCallsConfigured = liveKit.IsConfigured },
        statusCode: ready ? StatusCodes.Status200OK : StatusCodes.Status503ServiceUnavailable);
});
app.MapHub<NivraHub>("/hubs/realtime");
app.MapGet("/ping", () => Results.Ok("Nivra Server Despierto"));
app.Run();

static string FirstNonBlank(params string?[] values)
{
    foreach (var value in values)
    {
        if (!string.IsNullOrWhiteSpace(value))
        {
            return value;
        }
    }
    return "";
}

static async Task BackfillPhoneHashesAsync(NivraDbContext dbContext)
{
    var users = await dbContext.Users
        .Where(user => user.Phone != null && user.PhoneHash == null && user.DisabledAt == null)
        .ToListAsync();
    if (users.Count == 0)
    {
        return;
    }

    foreach (var user in users)
    {
        user.PhoneHash = PrivacyHashes.PhoneContactHash(user.Phone!);
    }

    await dbContext.SaveChangesAsync();
}
