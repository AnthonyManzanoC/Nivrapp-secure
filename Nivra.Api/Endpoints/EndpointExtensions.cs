using System.Text.RegularExpressions;
using System.Security.Cryptography;
using FirebaseAdmin.Auth;
using Microsoft.EntityFrameworkCore;
using Microsoft.AspNetCore.SignalR;
using Nivra.Api.Contracts;
using Nivra.Api.Domain;
using Nivra.Api.Infrastructure;
using Nivra.Api.Realtime;
using Nivra.Api.Security;
using Nivra.Api.Services;

namespace Nivra.Api.Endpoints;

public static partial class EndpointExtensions
{
    private static readonly Regex AliasPattern = new("^[a-zA-Z0-9_.-]{3,32}$", RegexOptions.Compiled);
    private const long MaxPlainUploadBytes = 256L * 1024 * 1024;
    private const long MaxEncryptedUploadBytes = MaxPlainUploadBytes + 4096;
    private const string MaxUploadLabel = "256 MB";
    private const string ForceWipeCode = "FORCE_WIPE";
    private const string DefaultFirebaseWebApiKey = "AIzaSyC4TZyBBy6Hj_2vgAngbuN8QD6ND48GEyg";
    private const string DefaultFirebaseWebAuthDomain = "nivra-af67e.firebaseapp.com";
    private const string DefaultFirebaseWebProjectId = "nivra-af67e";
    private const string DefaultFirebaseWebStorageBucket = "nivra-af67e.firebasestorage.app";
    private const string DefaultFirebaseWebMessagingSenderId = "1052459577646";
    private const string DefaultFirebaseWebAppId = "1:1052459577646:web:104a77188d9e03b0b10abf";
    private const string DefaultFirebaseWebVapidKey = "BI-QXrOQJ14bj9GWZ5_ZniwQ63HxBW1E2n0qOLCe-fHME72yyuXQz2nRdEjSqstpw7IQNOE9U8fx8l9tGrbYHBY";
    private const string DefaultFirebaseSdkVersion = "12.14.0";
    private const string StoryTargetContacts = "contacts";
    private const string StoryTargetGroup = "group";

    public static void MapNivraApi(this WebApplication app)
    {
        static object ApiInfo() => new
        {
            name = "Nivra API",
            mode = "privacy-first messaging backend",
            version = "0.2.0-postgres",
            realtime = "/hubs/realtime",
            health = "/health",
            docs = "See README.md and Nivra.Api/Nivra.Api.http"
        };

        app.MapGet("/api", () => Results.Ok(ApiInfo()));
        app.MapGet("/api/info", () => Results.Ok(ApiInfo()));
        app.MapGet("/favicon.ico", static (IWebHostEnvironment environment) =>
        {
            var legacyMark = Path.Combine(environment.ContentRootPath, "wwwroot_legacy", "assets", "nivra-mark.svg");
            return File.Exists(legacyMark)
                ? Results.File(legacyMark, "image/svg+xml")
                : Results.NoContent();
        });

        app.MapGet("/health", () => Results.Ok(new
        {
            status = "ok",
            service = "nivra-api",
            checkedAt = DateTimeOffset.UtcNow
        }));

        app.MapAuthEndpoints();
        app.MapDeviceIdentityRecoveryEndpoints();
        app.MapRecoveryEndpoints();
        app.MapProfileEndpoints();
        app.MapDeviceAndKeyEndpoints();
        app.MapDeviceContinuityEndpoints();
        app.MapDeviceAuthorityEndpoints();
        app.MapRatchetPreKeyPilotEndpoints();
        app.MapRatchetClientEndpoints();
        app.MapRatchetHybridEndpoints();
        MapHistoryArchiveEndpoints(app);
        app.MapHistoryKeyTransferEndpoints();
        app.MapContactEndpoints();
        app.MapContactBlockEndpoints();
        app.MapDirectoryAndFriendEndpoints();
        app.MapConversationAndMessageEndpoints();
        app.MapCommunityEndpoints();
        app.MapMessageHistoryRecoveryEndpoints();
        app.MapStoryEndpoints();
        app.MapFileEndpoints();
        app.MapVaultEndpoints();
        app.MapVaultRoomEndpoints();
        app.MapCallEndpoints();
        app.MapPrivacyEndpoints();
        app.MapAccountAppLockEndpoints();
        app.MapAccountMetadataEndpoints();
        app.MapNotificationEndpoints();
        app.MapMonetizationEndpoints();
        app.MapDeletionAndSyncEndpoints();
    }

    private static void MapAuthEndpoints(this WebApplication app)
    {
        var group = app.MapGroup("/auth").RequireRateLimiting("auth");

        group.MapPost("/credential", async Task<IResult> (CredentialParametersRequest request, INivraStore store,
            TokenService tokens, HttpContext http, CancellationToken cancellationToken) =>
        {
            http.Response.Headers.CacheControl = "no-store";
            string? salt = null;
            if (request.Purpose == "login")
            {
                var alias = request.Alias?.Trim();
                if (string.IsNullOrEmpty(alias) || alias.Length > 40) return Results.BadRequest();
                var user = await store.FindUserByAliasAsync(alias, cancellationToken);
                salt = user is null || user.DisabledAt is not null
                    ? tokens.CredentialDecoy(NivraNumbers.Normalize(alias) ?? "@" + NivraNumbers.NormalizeAlias(alias))
                    : LoginCredential.Salt(user.PasswordHash);
            }
            else if (request.Purpose == "current")
            {
                var current = http.GetCurrentUser();
                if (current is null) return Results.Unauthorized();
                var user = await store.GetUserAsync(current.UserId, cancellationToken);
                if (user is null || user.DisabledAt is not null) return Results.Unauthorized();
                salt = LoginCredential.Salt(user.PasswordHash);
            }
            else if (request.Purpose != "new") return Results.BadRequest();
            return Results.Ok(new { protocol = LoginCredential.Protocol, salt });
        });

        group.MapPost("/register-private", async Task<IResult> (PrivateRegisterRequest request, INivraStore store, NivraDbContext db, PasswordHasher hasher, TokenService tokenService, TimeProvider timeProvider, HttpContext http, CancellationToken cancellationToken) =>
        {
            var internalAlias = PrivateAccountAliases.Generate();
            var validation = ValidateRegister(new RegisterRequest(internalAlias, request.Password, request.DeviceName, request.KeyBundle, null, null, null, request.HardwareId, request.AuthKey, request.AuthSalt));
            if (validation is not null) return validation;
            var now = timeProvider.GetUtcNow();
            var user = new UserAccount
            {
                Id = NivraIds.NewId("usr"), Alias = internalAlias, PasswordHash = LoginCredential.Store(hasher, request.Password, request.AuthKey, request.AuthSalt),
                IsDiscoverable = false, IsPrivateAccount = true, CreatedAt = now, UpdatedAt = now
            };
            var created = false;
            for (var attempt = 0; attempt < 4 && !created; attempt++)
            {
                var candidate = await PrivateAccountAliases.GenerateAvailableAsync(
                    (alias, token) => db.Users.AnyAsync(other => other.Alias == alias, token), cancellationToken);
                if (candidate is null) break;
                user.Alias = candidate;
                created = await store.TryAddUserAsync(user, cancellationToken);
            }
            if (!created) return Error("private_registration_unavailable", "No pudimos crear la cuenta privada. Inténtalo de nuevo.", StatusCodes.Status503ServiceUnavailable);
            var device = await UpsertDeviceAsync(db, user.Id, request.DeviceName, request.HardwareId, request.KeyBundle, now, trusted: true, cancellationToken);
            var tokens = await tokenService.CreateSessionAsync(store, user, device, ClientIp(http), http.Request.Headers.UserAgent.ToString(), cancellationToken);
            await store.AddAuditAsync(user.Id, "auth.register_private", ClientIp(http), "Private account created without phone or email.", now, cancellationToken);
            return Results.Created("/me", new AuthResponse(ToUserResponse(user), ToDeviceResponse(device), tokens));
        });

        group.MapPost("/register", async Task<IResult> (RegisterRequest request, INivraStore store, NivraDbContext db, PasswordHasher hasher, TokenService tokenService, PushNotificationService pushNotifications, TimeProvider timeProvider, HttpContext http, CancellationToken cancellationToken) =>
        {
            var validation = ValidateRegister(request);
            if (validation is not null)
            {
                return validation;
            }

            var now = timeProvider.GetUtcNow();
            var phone = NormalizePhone(request.Phone);
            var requestedAlias = PgSqlNivraStore.NormalizeAlias(request.Alias);
            if (await db.Users.AnyAsync(candidate => candidate.NivraNumber == requestedAlias, cancellationToken))
            {
                return Error("alias_taken", "Ese alias ya está reservado como ID Nivra. Elige otro.", StatusCodes.Status409Conflict);
            }
            if (!string.IsNullOrWhiteSpace(request.Phone) && phone is null)
            {
                return Error("invalid_phone", "Envia un numero de telefono valido.");
            }

            if (phone is not null &&
                await db.Users.AnyAsync(candidate => candidate.Phone == phone && candidate.DisabledAt == null, cancellationToken))
            {
                return Error("phone_taken", "Ese telefono ya esta asociado a otra cuenta Nivra.", StatusCodes.Status409Conflict);
            }

            var user = new UserAccount
            {
                Id = NivraIds.NewId("usr"),
                Alias = PgSqlNivraStore.NormalizeAlias(request.Alias),
                DisplayName = NormalizeOptional(request.DisplayName) ?? requestedAlias,
                Email = NormalizeOptional(request.Email),
                Phone = phone,
                PhoneHash = phone is null ? null : PrivacyHashes.PhoneContactHash(phone),
                PasswordHash = LoginCredential.Store(hasher, request.Password, request.AuthKey, request.AuthSalt),
                CreatedAt = now,
                UpdatedAt = now
            };

            if (!await store.TryAddUserAsync(user, cancellationToken))
            {
                return Error("alias_taken", "Ese alias ya esta ocupado.", StatusCodes.Status409Conflict);
            }

            var device = await UpsertDeviceAsync(db, user.Id, request.DeviceName, request.HardwareId, request.KeyBundle, now, trusted: true, cancellationToken);
            var tokens = await tokenService.CreateSessionAsync(store, user, device, ClientIp(http), http.Request.Headers.UserAgent.ToString(), cancellationToken);
            await store.AddAuditAsync(user.Id, "auth.register", ClientIp(http), "Initial account and trusted device created.", now, cancellationToken);
            await NotifyContactJoinedWatchersAsync(db, pushNotifications, user.Id, user.PhoneHash, cancellationToken);

            return Results.Created("/me", new AuthResponse(ToUserResponse(user), ToDeviceResponse(device), tokens));
        });

        group.MapPost("/login", async Task<IResult> (LoginRequest request, INivraStore store, NivraDbContext db, PasswordHasher hasher, TokenService tokenService, TimeProvider timeProvider, HttpContext http, CancellationToken cancellationToken) =>
        {
            var alias = request.Alias?.Trim() ?? string.Empty;
            if (string.IsNullOrWhiteSpace(alias) || (string.IsNullOrWhiteSpace(request.Password) && request.AuthKey is null))
            {
                return Error("invalid_login", "Alias y password son obligatorios.");
            }

            var user = await store.FindUserByAliasAsync(alias, cancellationToken);
            if (user is null || user.DisabledAt is not null || !LoginCredential.Verify(hasher, user.PasswordHash, request.Password, request.AuthKey, request.AuthSalt))
            {
                await store.AddAuditAsync(null, "auth.login_failed", ClientIp(http), $"Alias={alias}", timeProvider.GetUtcNow(), cancellationToken);
                return Error("invalid_login", "Credenciales invalidas.", StatusCodes.Status401Unauthorized);
            }

            if (request.ResolveOnly)
            {
                // Upgrade only after the old secret was checked. The compare-and-swap
                // prevents a delayed login from overwriting a concurrent password reset.
                var authSalt = LoginCredential.Salt(user.PasswordHash);
                if (request.UpgradeCredential && authSalt is null)
                {
                    authSalt = Convert.ToBase64String(System.Security.Cryptography.RandomNumberGenerator.GetBytes(16));
                    var upgraded = LoginCredential.Store(hasher, null,
                        LoginCredential.DeriveForLegacyClient(request.Password, authSalt), authSalt);
                    var prior = user.PasswordHash;
                    var changed = await db.Database.ExecuteSqlInterpolatedAsync($"""
                        UPDATE users SET password_algorithm = {upgraded.Algorithm}, password_hash = {upgraded.Hash},
                            password_iterations = {upgraded.Iterations}, password_salt = {upgraded.Salt}
                        WHERE "Id" = {user.Id} AND "DisabledAt" IS NULL AND password_hash = {prior.Hash}
                            AND password_algorithm = {prior.Algorithm} AND password_salt = {prior.Salt}
                        """, cancellationToken);
                    if (changed != 1)
                        return Error("credential_changed", "La cuenta cambió en otro equipo. Entra de nuevo.", StatusCodes.Status409Conflict);
                }
                // Resolve only after password verification so an ID login can reuse
                // device keys stored under the account's canonical alias.
                var hardwareId = NormalizeHardwareId(request.HardwareId);
                var existingDevice = hardwareId is null ? null : await db.Devices.AsNoTracking().FirstOrDefaultAsync(candidate => candidate.UserId == user.Id && candidate.HardwareId == hardwareId && candidate.RevokedAt == null && candidate.IsTrusted, cancellationToken);
                var ratchetRegistered=existingDevice is not null&&await db.Set<RatchetPilotDevice>().AnyAsync(row=>row.DeviceId==existingDevice.Id&&row.UserId==user.Id&&row.AddressMode==2,cancellationToken);
                return Results.Ok(new LoginIdentityResponse(user.Alias, user.Id, existingDevice?.Id, existingDevice?.KeyBundle.IdentityKey,ratchetRegistered,authSalt));
            }

            var now = timeProvider.GetUtcNow();
            var device = await UpsertDeviceAsync(db, user.Id, request.DeviceName, request.HardwareId, request.KeyBundle ?? new KeyBundleRequest(null, null, null, []), now, trusted: true, cancellationToken,request.RecoverRatchetDeviceId);
            var tokens = await tokenService.CreateSessionAsync(store, user, device, ClientIp(http), http.Request.Headers.UserAgent.ToString(), cancellationToken);
            await store.AddAuditAsync(user.Id, "auth.login", ClientIp(http), $"Device={device.Id}", now, cancellationToken);

            return Results.Ok(new AuthResponse(ToUserResponse(user), ToDeviceResponse(device), tokens));
        });

        // The legacy local OTP returns development hints; it must never be reachable
        // in Production, Staging or a misconfigured public deployment. Published clients
        // authenticate phone ownership through the verified Firebase-token route below.
        if (app.Environment.IsDevelopment())
        {
            group.MapPost("/phone/start", (PhoneOtpStartRequest request, PhoneOtpService otpService) =>
            {
                var phone = NormalizePhone(request.Phone);
                if (phone is null)
                {
                    return Error("invalid_phone", "Envia un numero de telefono valido.");
                }
    
                var challenge = otpService.Start(phone);
                return Results.Accepted(value: new PhoneOtpStartResponse(challenge.ExpiresAt, challenge.DeliveryHint));
            });
    
            group.MapPost("/phone/verify", async Task<IResult> (PhoneOtpVerifyRequest request, NivraDbContext db, PhoneOtpService otpService, PasswordHasher hasher, TokenService tokenService, PushNotificationService pushNotifications, TimeProvider timeProvider, HttpContext http, CancellationToken cancellationToken) =>
            {
                var phone = NormalizePhone(request.Phone);
                if (phone is null || string.IsNullOrWhiteSpace(request.Code) || string.IsNullOrWhiteSpace(request.DeviceName))
                {
                    return Error("invalid_phone_login", "Telefono, codigo y dispositivo son obligatorios.");
                }
    
                if (!otpService.TryVerify(phone, request.Code))
                {
                    return Error("invalid_otp", "Codigo invalido o vencido.", StatusCodes.Status401Unauthorized);
                }
    
                return await CompleteVerifiedPhoneLoginAsync(
                    phone,
                    request.DeviceName,
                    request.KeyBundle,
                    request.HardwareId,
                    "auth.phone_login",
                    "OTP verified",
                    db,
                    otpService,
                    hasher,
                    tokenService,
                    pushNotifications,
                    timeProvider,
                    http,
                    cancellationToken);
            });
    
        }

        async Task<IResult> VerifyFirebasePhone(FirebasePhoneVerifyRequest request, NivraDbContext db, PhoneOtpService otpService, PasswordHasher hasher, TokenService tokenService, TimeProvider timeProvider, PushNotificationService pushNotifications, HttpContext http, CancellationToken cancellationToken)
        {
            if (string.IsNullOrWhiteSpace(request.FirebaseToken) || string.IsNullOrWhiteSpace(request.DeviceName))
            {
                return Error("invalid_firebase_phone_login", "Token Firebase y dispositivo son obligatorios.");
            }

            if (!pushNotifications.TryEnsureFirebaseAdminApp())
            {
                return Error("firebase_not_configured", "Firebase Admin no esta configurado para validar telefonos.", StatusCodes.Status503ServiceUnavailable);
            }

            FirebaseToken decodedToken;
            try
            {
                decodedToken = await FirebaseAuth.DefaultInstance.VerifyIdTokenAsync(request.FirebaseToken.Trim());
            }
            catch (FirebaseAuthException)
            {
                return Error("invalid_firebase_token", "Firebase no pudo validar ese codigo telefonico.", StatusCodes.Status401Unauthorized);
            }
            catch (InvalidOperationException)
            {
                return Error("firebase_not_configured", "Firebase Admin no esta listo para validar telefonos.", StatusCodes.Status503ServiceUnavailable);
            }

            if (!decodedToken.Claims.TryGetValue("phone_number", out var phoneClaim) ||
                NormalizePhone(Convert.ToString(phoneClaim, System.Globalization.CultureInfo.InvariantCulture)) is not { } phone)
            {
                return Error("firebase_phone_missing", "El token de Firebase no trae un telefono verificado.", StatusCodes.Status401Unauthorized);
            }

            return await CompleteVerifiedPhoneLoginAsync(
                phone,
                request.DeviceName,
                request.KeyBundle,
                request.HardwareId,
                "auth.firebase_phone_login",
                $"FirebaseUid={decodedToken.Uid}",
                db,
                otpService,
                hasher,
                tokenService,
                pushNotifications,
                timeProvider,
                http,
                cancellationToken);
        }

        group.MapPost("/phone/verify-firebase", VerifyFirebasePhone);
        app.MapPost("/api/auth/phone/verify-firebase", VerifyFirebasePhone).RequireRateLimiting("auth");

        group.MapPost("/phone/complete-alias", async Task<IResult> (CompletePhoneAliasRequest request, NivraDbContext db, PhoneOtpService otpService, TokenService tokenService, PushNotificationService pushNotifications, TimeProvider timeProvider, HttpContext http, CancellationToken cancellationToken) => await CallCoordination.RunAsync<IResult>(db, async () =>
        {
            if (string.IsNullOrWhiteSpace(request.PhoneSetupToken) ||
                string.IsNullOrWhiteSpace(request.Alias) ||
                string.IsNullOrWhiteSpace(request.DeviceName))
            {
                return Error("invalid_phone_alias", "Token, alias y dispositivo son obligatorios.");
            }

            if (!AliasPattern.IsMatch(request.Alias.Trim()))
            {
                return Error("invalid_alias", "El alias debe tener 3 a 32 caracteres: letras, numeros, guion, punto o guion bajo.");
            }

            if (!otpService.TryGetAliasSetup(request.PhoneSetupToken, out var setup))
            {
                return Error("invalid_phone_setup", "La verificacion del telefono vencio. Pide otro codigo.", StatusCodes.Status401Unauthorized);
            }

            // Tokens may be read concurrently on different hosts. Read the account only after
            // a shared database lock, so completing its alias can issue exactly one session.
            await using var transaction = await CallCoordination.LockAsync(db, $"phone-alias:{setup.UserId}", cancellationToken);
            if (!otpService.TryGetAliasSetup(request.PhoneSetupToken, out var currentSetup) ||
                currentSetup.UserId != setup.UserId || currentSetup.Phone != setup.Phone)
                return Error("invalid_phone_setup", "La verificacion del telefono vencio. Pide otro codigo.", StatusCodes.Status401Unauthorized);

            var user = await db.Users.FirstOrDefaultAsync(candidate =>
                candidate.Id == setup.UserId &&
                candidate.Phone == setup.Phone &&
                candidate.DisabledAt == null,
                cancellationToken);
            if (user is null)
            {
                return Error("invalid_phone_setup", "No encontramos la cuenta temporal de este telefono.", StatusCodes.Status404NotFound);
            }

            if (!user.RequiresAlias)
            {
                return Error("alias_already_completed", "Ese telefono ya tiene una cuenta lista.", StatusCodes.Status409Conflict);
            }

            var normalizedAlias = PgSqlNivraStore.NormalizeAlias(request.Alias);
            var aliasTaken = await db.Users.AnyAsync(candidate =>
                candidate.Alias == normalizedAlias &&
                candidate.Id != user.Id &&
                candidate.DisabledAt == null,
                cancellationToken);
            if (aliasTaken)
            {
                return Error("alias_taken", "Ese alias ya esta ocupado.", StatusCodes.Status409Conflict);
            }

            var now = timeProvider.GetUtcNow();
            user.Alias = normalizedAlias;
            user.DisplayName = NormalizeOptional(request.DisplayName) ?? normalizedAlias;
            user.RequiresAlias = false;
            user.IsDiscoverable = true;
            user.PhoneHash = PrivacyHashes.PhoneContactHash(setup.Phone);
            user.UpdatedAt = now;

            var device = await UpsertDeviceAsync(db, user.Id, request.DeviceName, request.HardwareId, request.KeyBundle, now, trusted: true, cancellationToken);
            db.SecurityAuditEvents.Add(new SecurityAuditEvent
            {
                Id = NivraIds.NewId("aud"),
                UserId = user.Id,
                Action = "auth.phone_alias_completed",
                IpAddress = ClientIp(http),
                Details = $"Alias={normalizedAlias}; Device={device.Id}",
                CreatedAt = now
            });

            try
            {
                await db.SaveChangesAsync(cancellationToken);
            }
            catch (DbUpdateException)
            {
                db.ChangeTracker.Clear();
                return Error("alias_or_phone_taken", "Ese alias o telefono ya esta vinculado a otra cuenta.", StatusCodes.Status409Conflict);
            }

            var tokens = await tokenService.CreateSessionAsync(new PgSqlNivraStore(db), user, device, ClientIp(http), http.Request.Headers.UserAgent.ToString(), cancellationToken);
            await transaction.CommitAsync(cancellationToken);
            otpService.ConsumeAliasSetup(request.PhoneSetupToken);
            await NotifyContactJoinedWatchersAsync(db, pushNotifications, user.Id, user.PhoneHash, cancellationToken);
            return Results.Ok(new AuthResponse(ToUserResponse(user), ToDeviceResponse(device), tokens));
        }));

        group.MapPost("/qr/start", (QrLoginStartRequest request, QrLoginService qrLogin) =>
        {
            if (string.IsNullOrWhiteSpace(request.DeviceName))
            {
                return Error("invalid_device", "El nombre del dispositivo es obligatorio.");
            }

            if (request.KeyBundle is not null && !ValidHistoryPublicKey(request.KeyBundle.IdentityKey)) return Error("invalid_qr_identity", "La identidad del dispositivo QR no es válida.");
            var challenge = qrLogin.Start(request.DeviceName, request.KeyBundle, request.PublicKey, request.HardwareId,request.IncludeHistory);
            var syncToken = $"{challenge.Id}.{challenge.Code}";
            return Results.Ok(new QrLoginStartResponse(
                challenge.Id,
                challenge.Code,
                syncToken,
                $"nivra://login/qr?qrId={Uri.EscapeDataString(challenge.Id)}&code={Uri.EscapeDataString(challenge.Code)}&syncToken={Uri.EscapeDataString(syncToken)}",
                challenge.ExpiresAt));
        });

        group.MapGet("/qr/status/{qrId}", (string qrId, string code, QrLoginService qrLogin) =>
        {
            var challenge = qrLogin.Get(qrId, code);
            if (challenge is null)
            {
                return Results.NotFound();
            }

            return Results.Ok(new QrLoginStatusResponse(
                challenge.Authorization is null ? "pending" : "authorized",
                challenge.Authorization?.Auth,
                challenge.Authorization?.EncryptedPayload));
        });

        async Task<IResult> AuthorizeQrLogin(QrLoginAuthorizeRequest request, HttpContext http, NivraDbContext db, TokenService tokenService, TimeProvider timeProvider, QrLoginService qrLogin, IHubContext<NivraHub> hub, CancellationToken cancellationToken)
        {
            var current = http.GetCurrentUser();
            if (current is null)
            {
                return Results.Unauthorized();
            }

            var challenge = qrLogin.GetPending(request.QrId, request.Code);
            if (challenge is null)
            {
                return Error("invalid_qr", "QR invalido o vencido.", StatusCodes.Status410Gone);
            }

            if (string.IsNullOrWhiteSpace(request.EncryptedPayload))
            {
                return Error("invalid_qr_payload", "El payload cifrado de llaves es obligatorio.");
            }
            if(challenge.IncludeHistory==false&&(request.HistoryIncluded!=false||request.DeviceContinuity==null))
                return Error("qr_live_update_required","Actualiza Nivra en el equipo habitual para autorizar mensajes sin copiar el historial.",409);

            var user = await db.Users.FirstOrDefaultAsync(candidate => candidate.Id == current.UserId && candidate.DisabledAt == null, cancellationToken);
            if (user is null)
            {
                return Results.Unauthorized();
            }

            var sourceDevice = await db.Devices.FirstOrDefaultAsync(candidate =>
                candidate.Id == current.DeviceId &&
                candidate.UserId == user.Id &&
                candidate.IsTrusted &&
                candidate.RevokedAt == null,
                cancellationToken);
            if (sourceDevice is null)
            {
                return Results.Unauthorized();
            }

            using var authorizationLease = await qrLogin.AcquireAuthorizationAsync(request.QrId, request.Code, cancellationToken);
            if (authorizationLease is null)
            {
                return Error("invalid_qr", "QR invalido, vencido o ya utilizado.", StatusCodes.Status410Gone);
            }

            var now = timeProvider.GetUtcNow();
            var linkedKeyBundle = QrTargetKeyBundle(challenge, sourceDevice);
            if(request.DeviceContinuity!=null&&(!DeviceContinuityPolicy.Valid(request.DeviceContinuity,linkedKeyBundle.IdentityKey)||
                challenge.HardwareId!=null&&challenge.HardwareId==sourceDevice.HardwareId))return Error("invalid_device_authorization","El QR no corresponde a la llave del equipo nuevo.",400);
            var device = await UpsertDeviceAsync(db, user.Id, challenge.DeviceName, challenge.HardwareId, linkedKeyBundle, now, trusted: true, cancellationToken);
            if(request.DeviceContinuity!=null&&!DeviceContinuityPolicy.Apply(sourceDevice,device,request.DeviceContinuity))return Error("invalid_device_authorization","No se pudo autorizar este equipo.",400);
            db.SecurityAuditEvents.Add(new SecurityAuditEvent
            {
                Id = NivraIds.NewId("aud"),
                UserId = user.Id,
                Action = "auth.qr_device_link",
                IpAddress = ClientIp(http),
                Details = $"SourceDevice={sourceDevice.Id}; TargetDevice={device.Id}; Qr={challenge.Id}",
                CreatedAt = now
            });
            await db.SaveChangesAsync(cancellationToken);

            var tokens = await tokenService.CreateSessionAsync(new PgSqlNivraStore(db), user, device, ClientIp(http), http.Request.Headers.UserAgent.ToString(), cancellationToken);
            var auth = new AuthResponse(ToUserResponse(user), ToDeviceResponse(device), tokens);
            var authorization = new QrLoginAuthorizedResponse(auth, request.EncryptedPayload.Trim());
            if (!qrLogin.TryAuthorize(request.QrId, request.Code, authorization))
            {
                return Error("invalid_qr", "QR invalido o vencido.", StatusCodes.Status410Gone);
            }

            await hub.Clients.Group(GroupsFor.QrLogin(request.QrId)).SendAsync("QrAuthorized", authorization, cancellationToken);
            await hub.Clients.Group(GroupsFor.QrLogin(request.QrId)).SendAsync("auth.qrAuthorized", authorization, cancellationToken);
            if (!string.IsNullOrWhiteSpace(challenge.ConnectionId))
            {
                await hub.Clients.Client(challenge.ConnectionId).SendAsync("QrAuthorized", authorization, cancellationToken);
                await hub.Clients.Client(challenge.ConnectionId).SendAsync("auth.qrAuthorized", authorization, cancellationToken);
            }
            return Results.Accepted(value: authorization);
        }

        group.MapPost("/qr/authorize", AuthorizeQrLogin);
        app.MapPost("/api/auth/qr-login", AuthorizeQrLogin).RequireRateLimiting("auth");

        async Task<IResult> AuthorizeQrLink(QrLinkAuthorizeRequest request, HttpContext http, IHubContext<NivraHub> hub, CancellationToken cancellationToken)
        {
            var current = http.GetCurrentUser();
            if (current is null)
            {
                return Results.Unauthorized();
            }

            if (string.IsNullOrWhiteSpace(request.TargetConnectionId) || string.IsNullOrWhiteSpace(request.EncryptedPayload))
            {
                return Error("invalid_qr_authorization", "ConnectionId y payload cifrado son obligatorios.");
            }

            await hub.Clients.Client(request.TargetConnectionId.Trim()).SendAsync("qr-login-success", request.EncryptedPayload, cancellationToken);
            return Results.Accepted();
        }

        group.MapPost("/authorize-qr", AuthorizeQrLink);
        app.MapPost("/api/auth/authorize-qr", AuthorizeQrLink).RequireRateLimiting("auth");

        group.MapPost("/refresh", async Task<IResult> (RefreshTokenRequest request, INivraStore store, NivraDbContext db, TokenService tokenService, CancellationToken cancellationToken) => await CallCoordination.RunAsync<IResult>(db, async () =>
        {
            if (string.IsNullOrWhiteSpace(request.RefreshToken) || request.RefreshToken.Length > 4096)
                return Error("invalid_refresh_token", "Refresh token invalido o vencido.", StatusCodes.Status401Unauthorized);
            await using var transaction = await CallCoordination.LockAsync(db, $"session-refresh:{tokenService.HashOpaqueToken(request.RefreshToken)}", cancellationToken);
            var tokens = await tokenService.RefreshSessionAsync(store, request.RefreshToken, cancellationToken);
            var result = tokens is null
                ? Error("invalid_refresh_token", "Refresh token invalido o vencido.", StatusCodes.Status401Unauthorized)
                : Results.Ok(tokens);
            await transaction.CommitAsync(cancellationToken);
            return result;
        }));

        group.MapPost("/logout", async Task<IResult> (HttpContext http, INivraStore store, TokenService tokenService, TimeProvider timeProvider, CancellationToken cancellationToken) =>
        {
            var current = http.GetCurrentUser();
            if (current is null)
            {
                return Results.Unauthorized();
            }

            await tokenService.RevokeSessionAsync(store, current.SessionId, cancellationToken);
            // Logging out this account/device must not remove another retained
            // account that shares the same FCM token or Web Push endpoint.
            foreach (var push in await store.ActivePushTokensForUserAsync(current.UserId, cancellationToken))
                if (push.DeviceId == current.DeviceId) push.RevokedAt = timeProvider.GetUtcNow();
            await store.SaveChangesAsync(cancellationToken);
            await store.AddAuditAsync(current.UserId, "auth.logout", ClientIp(http), null, timeProvider.GetUtcNow(), cancellationToken);
            return Results.NoContent();
        });
    }

    private static void MapProfileEndpoints(this WebApplication app)
    {
        app.MapGet("/users/check-alias", async Task<IResult> (string alias, HttpContext http, NivraDbContext db, CancellationToken cancellationToken) =>
        {
            var normalizedAlias = NormalizeAliasCandidate(alias);
            if (normalizedAlias is null)
            {
                return Results.Ok(false);
            }

            var current = http.GetCurrentUser();
            // The unique indexes still reserve aliases and IDs of disabled accounts.
            var currentUserId = current?.UserId;
            var occupied = await db.Users.AsNoTracking().AnyAsync(candidate =>
                (candidate.Alias == normalizedAlias || candidate.NivraNumber == normalizedAlias) &&
                candidate.Id != currentUserId,
                cancellationToken);

            return Results.Ok(!occupied);
        });

        app.MapGet("/me", async Task<IResult> (HttpContext http, INivraStore store, CancellationToken cancellationToken) =>
        {
            var current = http.GetCurrentUser();
            if (current is null)
            {
                return Results.Unauthorized();
            }

            var user = await store.GetUserAsync(current.UserId, cancellationToken);
            return user is null ? Results.Unauthorized() : Results.Ok(ToUserResponse(user));
        });

        app.MapPatch("/me", async Task<IResult> (PatchProfileRequest request, HttpContext http, INivraStore store, NivraDbContext db, PushNotificationService pushNotifications, IHubContext<NivraHub> hub, TimeProvider timeProvider, CancellationToken cancellationToken) =>
        {
            var current = http.GetCurrentUser();
            if (current is null)
            {
                return Results.Unauthorized();
            }

            if (request.Bio is not null && request.Bio.Trim().Length > 500)
                return Error("invalid_bio", "La descripción puede tener hasta 500 caracteres.");

            var user = await store.GetUserAsync(current.UserId, cancellationToken);
            if (user is null)
            {
                return Results.Unauthorized();
            }

            if (!ProfileDisplayNames.TryResolve(user, request.DisplayName, out var displayName))
                return Error("invalid_display_name", "El nombre debe tener entre 1 y 160 caracteres.");

            string? normalizedAlias = null;
            if (request.Alias is not null)
            {
                normalizedAlias = NormalizeAliasCandidate(request.Alias);
                if (normalizedAlias is null)
                {
                    return Error("invalid_alias", "El alias debe tener 3 a 32 caracteres: letras, numeros, guion, punto o guion bajo.");
                }

                if (!string.Equals(normalizedAlias, user.Alias, StringComparison.Ordinal) &&
                    await db.Users.AnyAsync(candidate =>
                        candidate.Id != user.Id &&
                        (candidate.Alias == normalizedAlias || candidate.NivraNumber == normalizedAlias),
                        cancellationToken))
                {
                    return Error("alias_taken", "Ese alias ya esta ocupado.", StatusCodes.Status409Conflict);
                }
            }

            string? normalizedPhone = null;
            if (request.Phone is not null)
            {
                normalizedPhone = NormalizePhone(request.Phone);
                if (!string.IsNullOrWhiteSpace(request.Phone) && normalizedPhone is null)
                {
                    return Error("invalid_phone", "Envia un numero de telefono valido.");
                }

                if (normalizedPhone is not null &&
                    normalizedPhone != user.Phone &&
                    await db.Users.AnyAsync(candidate => candidate.Id != user.Id && candidate.Phone == normalizedPhone && candidate.DisabledAt == null, cancellationToken))
                {
                    return Error("phone_taken", "Ese telefono ya esta asociado a otra cuenta Nivra.", StatusCodes.Status409Conflict);
                }
            }

            var previousPhoneHash = user.PhoneHash;
            var wasDiscoverable = user.IsDiscoverable;
            user.Alias = normalizedAlias ?? user.Alias;
            user.DisplayName = displayName;
            user.Email = NormalizeOptional(request.Email) ?? user.Email;
            user.Phone = request.Phone is null ? user.Phone : normalizedPhone;
            user.PhoneHash = request.Phone is null
                ? user.PhoneHash
                : normalizedPhone is null ? null : PrivacyHashes.PhoneContactHash(normalizedPhone);
            user.Bio = request.Bio is null ? user.Bio : NormalizeOptional(request.Bio);
            user.ProfilePhotoDataUrl = request.ProfilePhotoDataUrl is null ? user.ProfilePhotoDataUrl : NormalizeProfilePhoto(request.ProfilePhotoDataUrl);
            user.IsDiscoverable = request.IsDiscoverable ?? user.IsDiscoverable;
            user.AllowStoryReposts = request.AllowStoryReposts ?? user.AllowStoryReposts;
            user.UpdatedAt = timeProvider.GetUtcNow();
            try
            {
                await store.SaveChangesAsync(cancellationToken);
            }
            catch (DbUpdateException)
            {
                db.ChangeTracker.Clear();
                return Error("profile_conflict", "Ese alias o telefono ya esta asociado a otra cuenta Nivra.", StatusCodes.Status409Conflict);
            }
            if (user.PhoneHash is not null &&
                user.IsDiscoverable &&
                (!string.Equals(previousPhoneHash, user.PhoneHash, StringComparison.Ordinal) || !wasDiscoverable))
            {
                await NotifyContactJoinedWatchersAsync(db, pushNotifications, user.Id, user.PhoneHash, cancellationToken);
            }
            await NotifyProfileUpdatedAsync(db, hub, user.Id, cancellationToken);
            return Results.Ok(ToUserResponse(user));
        });
    }

    private static void MapDeviceAndKeyEndpoints(this WebApplication app)
    {
        var devices = app.MapGroup("/devices");

        devices.MapGet("/", async Task<IResult> (HttpContext http, INivraStore store, CancellationToken cancellationToken) =>
        {
            var current = http.GetCurrentUser();
            return current is null
                ? Results.Unauthorized()
                : Results.Ok((await store.ActiveDevicesForUserAsync(current.UserId, cancellationToken)).Select(ToDeviceResponse).ToList());
        });

        devices.MapPost("/link", async Task<IResult> (LinkDeviceRequest request, HttpContext http, INivraStore store, NivraDbContext db, TimeProvider timeProvider, CancellationToken cancellationToken) =>
        {
            var current = http.GetCurrentUser();
            if (current is null)
            {
                return Results.Unauthorized();
            }

            if (string.IsNullOrWhiteSpace(request.DeviceName))
            {
                return Error("invalid_device", "El nombre del dispositivo es obligatorio.");
            }

            var now = timeProvider.GetUtcNow();
            var device = await UpsertDeviceAsync(db, current.UserId, request.DeviceName, request.HardwareId, request.KeyBundle, now, trusted: true, cancellationToken);
            await store.SaveChangesAsync(cancellationToken);
            await store.AddAuditAsync(current.UserId, "device.link", ClientIp(http), $"Device={device.Id}", now, cancellationToken);
            return Results.Created($"/devices/{device.Id}", ToDeviceResponse(device));
        });

        async Task<IResult> RevokeDevice(string deviceKey, HttpContext http, INivraStore store, NivraDbContext db, TimeProvider timeProvider, IHubContext<NivraHub> hub, PushNotificationService pushNotifications, ILoggerFactory logs, CancellationToken cancellationToken)
        {
            var current = http.GetCurrentUser();
            if (current is null)
            {
                return Results.Unauthorized();
            }

            var normalizedDeviceKey = NormalizeHardwareId(deviceKey);
            var device = await db.Devices.FirstOrDefaultAsync(candidate =>
                candidate.UserId == current.UserId &&
                (candidate.Id == deviceKey ||
                 (normalizedDeviceKey != null && candidate.HardwareId == normalizedDeviceKey)),
                cancellationToken);
            if (device is null)
            {
                return Results.NotFound();
            }

            var wasActive = device.RevokedAt is null && device.IsTrusted;
            var revokedAt = timeProvider.GetUtcNow();
            await store.RevokeDeviceAsync(current.UserId, device.Id, revokedAt, cancellationToken);
            await store.AddAuditAsync(current.UserId, "device.revoke", ClientIp(http), $"Device={device.Id}; Hardware={device.HardwareId}", revokedAt, cancellationToken);
            var payload = new
            {
                code = ForceWipeCode,
                deviceId = device.Id,
                device.HardwareId,
                revokedAt
            };
            try
            {
                await hub.Clients.Group(GroupsFor.Device(device.Id)).SendAsync(ForceWipeCode, payload, cancellationToken);
                await hub.Clients.Group(GroupsFor.Device(device.Id)).SendAsync("device.revoked", payload, cancellationToken);
                await pushNotifications.SendForceWipeAsync(current.UserId, device.Id, device.HardwareId, revokedAt, cancellationToken);
                await hub.Clients.Group(GroupsFor.User(current.UserId)).SendAsync("device.listChanged", new
                {
                    deviceId = device.Id,
                    device.HardwareId,
                    revokedAt
                }, cancellationToken);
            }
            finally
            {
                if (wasActive) await NotifyDeviceDirectoryAsync(db, hub, logs, current.UserId, device.Id, revokedAt);
            }
            return Results.NoContent();
        }

        devices.MapPost("/{deviceKey}/revoke", RevokeDevice);
        devices.MapDelete("/{deviceKey}", RevokeDevice);

        var keys = app.MapGroup("/keys");

        keys.MapGet("/{alias}", async Task<IResult> (string alias, INivraStore store, NivraDbContext db, CancellationToken cancellationToken) =>
        {
            var user = await store.FindUserByAliasAsync(alias, cancellationToken);
            if (user is null || user.DisabledAt is not null)
            {
                return Results.NotFound();
            }

            var publicDevices = (await store.ActiveDevicesForUserAsync(user.Id, cancellationToken))
                .Where(device => device.IsTrusted)
                .Select(device => new PublicDeviceKeyResponse(device.Id, device.Name, device.KeyBundle, device.KeyBundle.LastRotatedAt,DeviceContinuityPolicy.Read(device),AccountIdentityPolicy.Certificate(device)))
                .ToList();

            var root=AccountIdentityPolicy.Read(await db.AccountIdentities.AsNoTracking().SingleOrDefaultAsync(x=>x.UserId==user.Id,cancellationToken));
            return Results.Ok(new PublicKeyDirectoryResponse(user.Id, user.Alias, publicDevices,root));
        });

        keys.MapPost("/batch", async Task<IResult> (PublicKeyBatchRequest request, HttpContext http, NivraDbContext db, CancellationToken cancellationToken) =>
        {
            var current = http.GetCurrentUser();
            if (current is null)
            {
                return Results.Unauthorized();
            }

            var userIds = (request.UserIds ?? [])
                .Where(id => !string.IsNullOrWhiteSpace(id))
                .Distinct(StringComparer.Ordinal)
                .Take(128)
                .ToList();
            var aliases = (request.Aliases ?? [])
                .Where(alias => !string.IsNullOrWhiteSpace(alias))
                .Select(PgSqlNivraStore.NormalizeAlias)
                .Distinct(StringComparer.Ordinal)
                .Take(128)
                .ToList();

            if (userIds.Count == 0 && aliases.Count == 0)
            {
                return Results.Ok(Array.Empty<PublicKeyDirectoryResponse>());
            }

            var users = await db.Users
                .AsNoTracking()
                .Where(user => user.DisabledAt == null && (userIds.Contains(user.Id) || aliases.Contains(user.Alias)))
                .OrderBy(user => user.Alias)
                .Take(128)
                .ToListAsync(cancellationToken);

            var ids = users.Select(user => user.Id).ToList();
            var devices = await db.Devices
                .AsNoTracking()
                .Where(device => ids.Contains(device.UserId) && device.RevokedAt == null && device.IsTrusted)
                .OrderBy(device => device.CreatedAt)
                .ToListAsync(cancellationToken);
            var devicesByUser = devices
                .GroupBy(device => device.UserId)
                .ToDictionary(group => group.Key, group => group.Select(device =>
                    new PublicDeviceKeyResponse(device.Id, device.Name, device.KeyBundle, device.KeyBundle.LastRotatedAt,DeviceContinuityPolicy.Read(device),AccountIdentityPolicy.Certificate(device))).ToList());

            var accountIdentities=(await db.AccountIdentities.AsNoTracking().Where(x=>ids.Contains(x.UserId)).ToListAsync(cancellationToken)).ToDictionary(x=>x.UserId,AccountIdentityPolicy.Read);

            var response = users
                .Select(user => new PublicKeyDirectoryResponse(
                    user.Id,
                    user.Alias,
                    devicesByUser.TryGetValue(user.Id, out var publicDevices) ? publicDevices : [], accountIdentities.GetValueOrDefault(user.Id)))
                .ToList();
            return Results.Ok(response);
        });

        keys.MapPost("/prekeys", async Task<IResult> (KeyBundleRequest request, HttpContext http, INivraStore store, TimeProvider timeProvider, CancellationToken cancellationToken) =>
        {
            var current = http.GetCurrentUser();
            if (current is null)
            {
                return Results.Unauthorized();
            }

            var device = await store.GetDeviceAsync(current.DeviceId, cancellationToken);
            if (device is null)
            {
                return Results.Unauthorized();
            }

            DeviceContinuityPolicy.ClearIfKeyChanges(device,request.IdentityKey);
            device.KeyBundle = ToKeyBundle(request, timeProvider.GetUtcNow());
            await store.SaveChangesAsync(cancellationToken);
            return Results.Ok(ToDeviceResponse(device));
        });
    }

    private static void MapContactEndpoints(this WebApplication app)
    {
        var group = app.MapGroup("/contacts");

        group.MapGet("/", async Task<IResult> (HttpContext http, INivraStore store, CancellationToken cancellationToken) =>
        {
            var current = http.GetCurrentUser();
            if (current is null)
            {
                return Results.Unauthorized();
            }

            http.Response.Headers.CacheControl = "no-store";
            var responses = new List<ContactResponse>();
            foreach (var contact in await store.ContactsForUserAsync(current.UserId, cancellationToken))
            {
                responses.Add(await ToContactResponseAsync(contact, store, cancellationToken));
            }

            return Results.Ok(responses);
        });

        group.MapPost("/", async Task<IResult> (CreateContactRequest request, HttpContext http, INivraStore store, NivraDbContext db, TimeProvider timeProvider, IHubContext<NivraHub> hub, CancellationToken cancellationToken) =>
        {
            var current = http.GetCurrentUser();
            if (current is null)
            {
                return Results.Unauthorized();
            }

            var contactUser = await store.FindUserByAliasAsync(request.Alias, cancellationToken);
            if (contactUser is null || contactUser.DisabledAt is not null)
            {
                return Results.NotFound();
            }

            if (contactUser.Id == current.UserId)
            {
                return Error("invalid_contact", "No puedes agregarte como contacto.");
            }

            return await CallCoordination.RunAsync(db, async Task<IResult> () =>
            {
                await using var transaction = await LockRelationshipAsync(db, current.UserId, contactUser.Id, cancellationToken);
                var contact = new ContactRecord
                {
                    Id = $"{current.UserId}:{contactUser.Id}",
                    OwnerUserId = current.UserId,
                    ContactUserId = contactUser.Id,
                    NicknameCiphertext = request.NicknameCiphertext,
                    CreatedAt = timeProvider.GetUtcNow()
                };

                await store.AddOrUpdateContactAsync(contact, cancellationToken);
                await transaction.CommitAsync(cancellationToken);
                await NotifyRelationshipChangedAsync(db, hub, current.UserId, contactUser.Id, cancellationToken);
                http.Response.Headers.CacheControl = "no-store";
                return Results.Created($"/contacts/{contactUser.Id}", await ToContactResponseAsync(contact, store, cancellationToken));
            });
        });

        group.MapDelete("/{contactUserId}", async Task<IResult> (string contactUserId, HttpContext http, INivraStore store, NivraDbContext db, IHubContext<NivraHub> hub, CancellationToken cancellationToken) =>
        {
            var current = http.GetCurrentUser();
            if (current is null)
            {
                return Results.Unauthorized();
            }

            return await CallCoordination.RunAsync(db, async Task<IResult> () =>
            {
                await using var transaction = await LockRelationshipAsync(db, current.UserId, contactUserId, cancellationToken);
                await store.DeleteContactAsync(current.UserId, contactUserId, cancellationToken);
                await transaction.CommitAsync(cancellationToken);
                await NotifyRelationshipChangedAsync(db, hub, current.UserId, contactUserId, cancellationToken);
                return Results.NoContent();
            });
        });

        group.MapPatch("/{contactUserId}", async Task<IResult> (string contactUserId, PatchContactRequest request, HttpContext http, NivraDbContext db, IHubContext<NivraHub> hub, CancellationToken cancellationToken) =>
        {
            var current = http.GetCurrentUser();
            if (current is null)
            {
                return Results.Unauthorized();
            }

            return await CallCoordination.RunAsync(db, async Task<IResult> () =>
            {
                await using var transaction = await LockRelationshipAsync(db, current.UserId, contactUserId, cancellationToken);
                var contact = await db.Contacts.FirstOrDefaultAsync(candidate =>
                    candidate.OwnerUserId == current.UserId &&
                    candidate.ContactUserId == contactUserId,
                    cancellationToken);
                if (contact is null)
                {
                    return Results.NotFound();
                }

                contact.IsFavorite = request.IsFavorite ?? contact.IsFavorite;
                contact.NicknameCiphertext = request.NicknameCiphertext ?? contact.NicknameCiphertext;
                await db.SaveChangesAsync(cancellationToken);
                await transaction.CommitAsync(cancellationToken);
                await NotifyUsers(hub, [current.UserId], "contacts.updated", new { });
                http.Response.Headers.CacheControl = "no-store";
                return Results.Ok(await ToContactResponseAsync(contact, new PgSqlNivraStore(db), cancellationToken));
            });
        });

        group.MapPost("/radar/scan", async Task<IResult> (ContactRadarScanRequest request, HttpContext http, NivraDbContext db, CancellationToken cancellationToken) =>
        {
            var current = http.GetCurrentUser();
            if (current is null)
            {
                return Results.Unauthorized();
            }

            var hashes = (request.PhoneHashes ?? [])
                .Where(hash => !string.IsNullOrWhiteSpace(hash))
                .Select(hash => hash.Trim().ToLowerInvariant())
                .Where(PrivacyHashes.IsSha256Hex)
                .Distinct(StringComparer.Ordinal)
                .Take(512)
                .ToList();
            if (hashes.Count == 0)
            {
                var currentUser = await db.Users.FirstOrDefaultAsync(user => user.Id == current.UserId, cancellationToken);
                return Results.Ok(new ContactRadarScanResponse(0, 0, currentUser?.PhoneHash is not null && currentUser.IsDiscoverable, []));
            }

            var candidates = await db.Users
                .Where(user =>
                    user.DisabledAt == null &&
                    user.Id != current.UserId &&
                    user.PhoneHash != null &&
                    user.IsDiscoverable &&
                    hashes.Contains(user.PhoneHash))
                .OrderBy(user => user.Alias)
                .Take(80)
                .ToListAsync(cancellationToken);

            var people = new List<UserSummaryResponse>();
            foreach (var user in candidates)
            {
                people.Add(await ToUserSummaryAsync(user, current.UserId, db, cancellationToken));
            }

            var self = await db.Users.AsNoTracking().FirstOrDefaultAsync(user => user.Id == current.UserId, cancellationToken);
            return Results.Ok(new ContactRadarScanResponse(
                hashes.Count,
                people.Count,
                self?.PhoneHash is not null && self.IsDiscoverable,
                people));
        });
    }

    private static void MapDirectoryAndFriendEndpoints(this WebApplication app)
    {
        var directory = app.MapGroup("/directory");

        directory.MapGet("/search", async Task<IResult> (string? q, HttpContext http, NivraDbContext db, CancellationToken cancellationToken) =>
        {
            var current = http.GetCurrentUser();
            if (current is null)
            {
                return Results.Unauthorized();
            }

            var query = NormalizeOptional(q) ?? string.Empty;
            var candidates = await DirectoryCandidates(db.Users, current.UserId, query)
                .OrderByDescending(user => user.UpdatedAt)
                .Take(240)
                .ToListAsync(cancellationToken);

            var people = new List<(UserAccount User, int Score)>();
            foreach (var user in candidates)
            {
                var score = ScoreUserSearch(user, query);
                if (query.Length == 0 || score > 0 || user.Id == query)
                {
                    people.Add((user, score));
                }
            }

            var result = new List<UserSummaryResponse>();
            foreach (var user in people
                .OrderByDescending(item => item.Score)
                .ThenBy(item => item.User.Alias, StringComparer.Ordinal)
                .Take(40)
                .Select(item => item.User))
            {
                result.Add(await ToUserSummaryAsync(user, current.UserId, db, cancellationToken));
            }

            http.Response.Headers.CacheControl = "no-store";
            return Results.Ok(new DirectorySearchResponse(query, result));
        });

        directory.MapGet("/users/{userId}", async Task<IResult> (string userId, HttpContext http, NivraDbContext db, CancellationToken cancellationToken) =>
        {
            var current = http.GetCurrentUser();
            if (current is null)
            {
                return Results.Unauthorized();
            }

            var user = await db.Users.FirstOrDefaultAsync(candidate => candidate.Id == userId && candidate.DisabledAt == null, cancellationToken);
            if (user is null)
            {
                return Results.NotFound();
            }

            // This route is an exact stable identifier, including a shared QR.
            // Ghost mode removes discovery, not a deliberately shared address.
            http.Response.Headers.CacheControl = "no-store";
            return Results.Ok(await ToUserSummaryAsync(user, current.UserId, db, cancellationToken));
        });

        var friends = app.MapGroup("/friends");

        friends.MapGet("/requests", async Task<IResult> (HttpContext http, NivraDbContext db, CancellationToken cancellationToken) =>
        {
            var current = http.GetCurrentUser();
            if (current is null)
            {
                return Results.Unauthorized();
            }

            var ownRequests = db.FriendRequests.AsNoTracking()
                .Where(request => request.FromUserId == current.UserId || request.ToUserId == current.UserId);
            var requests = await PendingFriendRequestsForViewer(ownRequests, current.UserId)
                .Where(request => !db.Contacts.Any(contact => contact.OwnerUserId == request.FromUserId && contact.ContactUserId == request.ToUserId)
                    || !db.Contacts.Any(contact => contact.OwnerUserId == request.ToUserId && contact.ContactUserId == request.FromUserId))
                .Take(100).ToListAsync(cancellationToken);
            var pendingPeers = requests.Select(request => request.FromUserId == current.UserId ? request.ToUserId : request.FromUserId).ToList();
            if (requests.Count < 100)
                requests.AddRange(await ownRequests.Where(request => request.Status != FriendRequestStatus.Pending &&
                    !pendingPeers.Contains(request.FromUserId == current.UserId ? request.ToUserId : request.FromUserId))
                    .OrderByDescending(request => request.UpdatedAt).ThenByDescending(request => request.Id)
                    .Take(100 - requests.Count).ToListAsync(cancellationToken));

            var result = new List<FriendRequestResponse>();
            foreach (var request in requests)
            {
                result.Add(await ToFriendRequestResponseAsync(request, current.UserId, db, cancellationToken));
            }

            http.Response.Headers.CacheControl = "no-store";
            return Results.Ok(result);
        });

        friends.MapPost("/requests", async Task<IResult> (CreateFriendRequestRequest request, HttpContext http, NivraDbContext db, TimeProvider timeProvider, IHubContext<NivraHub> hub, PushNotificationService pushNotifications, CancellationToken cancellationToken) =>
        {
            var current = http.GetCurrentUser();
            if (current is null)
            {
                return Results.Unauthorized();
            }

            var target = !string.IsNullOrWhiteSpace(request.UserId)
                ? await db.Users.FirstOrDefaultAsync(user => user.Id == request.UserId && user.DisabledAt == null, cancellationToken)
                : !string.IsNullOrWhiteSpace(request.Alias)
                    ? await db.Users.FirstOrDefaultAsync(user => user.Alias == PgSqlNivraStore.NormalizeAlias(request.Alias) && user.DisabledAt == null, cancellationToken)
                    : null;

            if (target is null)
            {
                return Results.NotFound();
            }

            if (target.Id == current.UserId)
            {
                return Error("invalid_friend_request", "No puedes enviarte solicitud a ti mismo.");
            }
            if (await ContactBlockPolicy.BetweenAsync(db, current.UserId, target.Id, cancellationToken))
                return Error("communication_unavailable", "No se puede enviar esta solicitud.", StatusCodes.Status403Forbidden);

            return await CallCoordination.RunAsync(db, async Task<IResult> () =>
            {
                await using var transaction = await LockRelationshipAsync(db, current.UserId, target.Id, cancellationToken);

                if (await AreContactsAsync(db, current.UserId, target.Id, cancellationToken) &&
                    await AreContactsAsync(db, target.Id, current.UserId, cancellationToken))
                {
                    return Error("already_friends", "Ya estan agregados mutuamente.", StatusCodes.Status409Conflict);
                }

                var existing = await db.FriendRequests.Where(candidate =>
                    candidate.Status == FriendRequestStatus.Pending &&
                    ((candidate.FromUserId == current.UserId && candidate.ToUserId == target.Id) ||
                     (candidate.FromUserId == target.Id && candidate.ToUserId == current.UserId)))
                    .OrderBy(candidate => candidate.CreatedAt).ThenBy(candidate => candidate.Id).FirstOrDefaultAsync(cancellationToken);
                if (existing is not null)
                {
                    await CloseDuplicateFriendRequestsAsync(db, existing, timeProvider.GetUtcNow(), cancellationToken);
                    await db.SaveChangesAsync(cancellationToken);
                    await transaction.CommitAsync(cancellationToken);
                    await NotifyFriendRequestChangedAsync(db, hub, existing, "friend.updated", cancellationToken);
                    http.Response.Headers.CacheControl = "no-store";
                    return Results.Ok(await ToFriendRequestResponseAsync(existing, current.UserId, db, cancellationToken));
                }

                var now = timeProvider.GetUtcNow();
                var friendRequest = new FriendRequestRecord
                {
                    Id = NivraIds.NewId("frq"),
                    FromUserId = current.UserId,
                    ToUserId = target.Id,
                    Status = FriendRequestStatus.Pending,
                    Message = NormalizeOptional(request.Message) is { } message ? message[..Math.Min(message.Length, 500)] : null,
                    CreatedAt = now,
                    UpdatedAt = now
                };

                db.FriendRequests.Add(friendRequest);
                await db.SaveChangesAsync(cancellationToken);
                await transaction.CommitAsync(cancellationToken);
                var response = await ToFriendRequestResponseAsync(friendRequest, current.UserId, db, cancellationToken);
                await NotifyFriendRequestChangedAsync(db, hub, friendRequest, "friend.requested", cancellationToken);
                await pushNotifications.SendEventAsync(target.Id, "Nivra", "Nueva solicitud de amistad", "friend_request", $"nivra-friend-request-{friendRequest.Id}", new Dictionary<string, string>
                {
                    ["requestId"] = friendRequest.Id,
                    ["senderUserId"] = current.UserId
                }, cancellationToken);
                http.Response.Headers.CacheControl = "no-store";
                return Results.Created($"/friends/requests/{friendRequest.Id}", response);
            });
        });

        friends.MapPost("/requests/{requestId}/accept", async Task<IResult> (string requestId, HttpContext http, NivraDbContext db, TimeProvider timeProvider, IHubContext<NivraHub> hub, CancellationToken cancellationToken) =>
        {
            return await RespondToFriendRequestAsync(requestId, FriendRequestStatus.Accepted, http, db, timeProvider, hub, cancellationToken);
        });

        friends.MapPost("/requests/{requestId}/reject", async Task<IResult> (string requestId, HttpContext http, NivraDbContext db, TimeProvider timeProvider, IHubContext<NivraHub> hub, CancellationToken cancellationToken) =>
        {
            return await RespondToFriendRequestAsync(requestId, FriendRequestStatus.Rejected, http, db, timeProvider, hub, cancellationToken);
        });

        friends.MapPost("/requests/{requestId}/cancel", async Task<IResult> (string requestId, HttpContext http, NivraDbContext db, TimeProvider timeProvider, IHubContext<NivraHub> hub, CancellationToken cancellationToken) =>
        {
            return await RespondToFriendRequestAsync(requestId, FriendRequestStatus.Cancelled, http, db, timeProvider, hub, cancellationToken);
        });
    }

    private static void MapConversationAndMessageEndpoints(this WebApplication app)
    {
        var conversations = app.MapGroup("/conversations");
        conversations.MapConversationInboxEndpoint();

        conversations.MapGet("/", async Task<IResult> (HttpContext http, INivraStore store, CancellationToken cancellationToken) =>
        {
            var current = http.GetCurrentUser();
            if (current is null)
            {
                return Results.Unauthorized();
            }

            var result = await ToConversationResponsesAsync(
                await store.ConversationsForUserAsync(current.UserId, cancellationToken),
                store,
                cancellationToken, current.UserId);
            return Results.Ok(result);
        });

        conversations.MapPost("/", async Task<IResult> (CreateConversationRequest request, HttpContext http, INivraStore store, NivraDbContext db, TimeProvider timeProvider, IHubContext<NivraHub> hub, PushNotificationService pushNotifications, CancellationToken cancellationToken) =>
        {
            var current = http.GetCurrentUser();
            if (current is null)
            {
                return Results.Unauthorized();
            }

            var participantIds = request.ParticipantUserIds
                .Append(current.UserId)
                .Where(id => !string.IsNullOrWhiteSpace(id))
                .Distinct(StringComparer.Ordinal)
                .ToList();

            if (request.Type == ConversationType.Direct && participantIds.Count is < 1 or > 2)
            {
                return Error("invalid_conversation", "Un chat directo necesita exactamente dos participantes.");
            }
            if (request.Type == ConversationType.Group && participantIds.Count > CommunityPolicy.MaxMembers)
                return Error("group_full", "El grupo admite hasta 512 miembros.", StatusCodes.Status409Conflict);

            if (!await store.UsersExistAsync(participantIds, cancellationToken))
            {
                return Error("invalid_participants", "Uno o mas participantes no existen.");
            }

            if (request.Type == ConversationType.Direct && participantIds.Count == 1)
            {
                var self = await SelfConversationStore.GetOrCreateAsync(db, store, current.UserId, timeProvider.GetUtcNow(), cancellationToken);
                var selfResponse = await ToConversationResponseAsync(self, store, cancellationToken);
                await NotifyUsers(hub, [current.UserId], "conversation.created", selfResponse);
                return Results.Ok(selfResponse);
            }

            if (request.Type == ConversationType.Direct)
                return await OpenDirectAsync(current.UserId, participantIds.Single(id => id != current.UserId),
                    request, http, store, db, timeProvider, hub, cancellationToken);

            var groupName = request.Type == ConversationType.Group
                ? NormalizeOptional(request.GroupName) ?? await DefaultGroupNameAsync(store, participantIds.Where(id => id != current.UserId), cancellationToken)
                : null;
            var groupAvatar = request.Type == ConversationType.Group
                ? NormalizeOptional(request.GroupAvatar)
                : null;
            HashSet<string> groupAdmins = request.Type == ConversationType.Group
                ? (request.Admins ?? [])
                    .Append(current.UserId)
                    .Where(id => participantIds.Contains(id, StringComparer.Ordinal))
                    .Distinct(StringComparer.Ordinal)
                    .ToHashSet(StringComparer.Ordinal)
                : [];
            var now = timeProvider.GetUtcNow();
            var conversation = new ConversationRecord
            {
                Id = NivraIds.NewId("con"),
                Type = request.Type,
                TitleCiphertext = request.TitleCiphertext,
                GroupName = groupName,
                GroupAvatar = groupAvatar,
                CreatedByUserId = current.UserId,
                PrivacySettings = request.PrivacySettings ?? PrivacySettings.Default(),
                Settings = request.Type == ConversationType.Group ? NormalizeGroupSettings(request.Settings) : GroupSettings.Default(),
                CreatedAt = now,
                UpdatedAt = now
            };

            foreach (var participantId in participantIds)
            {
                var isOwner = participantId == current.UserId;
                var isAdmin = isOwner || groupAdmins.Contains(participantId);
                conversation.Participants.Add(new ConversationParticipant
                {
                    UserId = participantId,
                    Role = isOwner ? ParticipantRole.Owner : isAdmin ? ParticipantRole.Admin : ParticipantRole.Member,
                    CanInvite = isAdmin,
                    CanChangePrivacy = isAdmin,
                    JoinedAt = now
                });
            }

            if (conversation.Type == ConversationType.Group) ApplyGroupInvitePolicy(conversation);
            await store.AddConversationAsync(conversation, cancellationToken);
            var response = await ToConversationResponseAsync(conversation, store, cancellationToken);
            await NotifyUsers(hub, participantIds, "conversation.created", response);
            foreach (var userId in participantIds.Where(userId => userId != current.UserId).Distinct(StringComparer.Ordinal))
            {
                await pushNotifications.SendEventAsync(userId, "Nivra", "Nuevo chat disponible", "conversation", $"nivra-conversation-{conversation.Id}", new Dictionary<string, string>
                {
                    ["conversationId"] = conversation.Id,
                    ["senderUserId"] = current.UserId
                }, cancellationToken);
            }
            return Results.Created($"/conversations/{conversation.Id}", response);
        });

        conversations.MapGet("/{conversationId}", async Task<IResult> (string conversationId, HttpContext http, INivraStore store, CancellationToken cancellationToken) =>
        {
            var current = http.GetCurrentUser();
            if (current is null)
            {
                return Results.Unauthorized();
            }

            var conversation = await store.GetConversationAsync(conversationId, cancellationToken);
            if (conversation is null || !conversation.Participants.Any(participant => participant.UserId == current.UserId
                && participant.RemovedAt is null && !participant.AwaitingFirstContact))
            {
                return Results.NotFound();
            }

            return Results.Ok(await ToConversationResponseAsync(conversation, store, cancellationToken));
        });

        conversations.MapGet("/{conversationId}/messages", async Task<IResult> (string conversationId, int? take, DateTimeOffset? before, string? beforeId, HttpContext http, NivraDbContext db, TimeProvider timeProvider, CancellationToken cancellationToken) =>
        {
            var current = http.GetCurrentUser();
            if (current is null)
            {
                return Results.Unauthorized();
            }

            var isParticipant = await db.Conversations.AnyAsync(conversation =>
                conversation.Id == conversationId &&
                conversation.Participants.Any(participant => participant.UserId == current.UserId && participant.RemovedAt == null),
                cancellationToken);
            if (!isParticipant)
            {
                return Results.NotFound();
            }

            var now = timeProvider.GetUtcNow();
            var limit = Math.Clamp(take ?? 30, 1, 100);
            var query = db.Messages.AsNoTracking().AsSplitQuery()
                .Include(message => message.Recipients.Where(recipient => recipient.UserId == current.UserId))
                .Where(message => message.ConversationId == conversationId)
                .Where(message => db.Conversations.Any(conversation => conversation.Id == message.ConversationId &&
                    conversation.Participants.Any(participant => participant.UserId == current.UserId && participant.RemovedAt == null)))
                .Where(message => message.ExpiresAt == null || message.ExpiresAt > now)
                .Where(message => message.Recipients.Any(recipient => recipient.UserId == current.UserId))
                .Where(message => !message.Receipts.Any(receipt =>
                    receipt.UserId == current.UserId &&
                    receipt.DeletedAt != null));

            var messages = await MessageHistoryPage(query, before, beforeId, limit).ToListAsync(cancellationToken);
            messages.Reverse();
            return Results.Ok(messages.Where(message => message.Recipients.Count > 0)
                .Select(message => ToMessageResponseForUser(message, current.UserId, current.DeviceId)).ToList());
        });

        conversations.MapPatch("/{conversationId}", async Task<IResult> (string conversationId, PatchConversationRequest request, HttpContext http, INivraStore store, NivraDbContext db, TimeProvider timeProvider, IHubContext<NivraHub> hub, CancellationToken cancellationToken) => await CallCoordination.RunAsync<IResult>(db, async () =>
        {
            var current = http.GetCurrentUser();
            if (current is null)
            {
                return Results.Unauthorized();
            }

            await using var transaction = await GroupConversationPolicy.BeginMutationAsync(db, conversationId, cancellationToken);
            var conversation = await store.GetConversationAsync(conversationId, cancellationToken);
            if (conversation is null)
            {
                return Results.NotFound();
            }

            var participant = conversation.Participants.FirstOrDefault(candidate => candidate.UserId == current.UserId && candidate.RemovedAt is null);
            if (participant is null)
            {
                return Results.NotFound();
            }

            if (request.PrivacySettings is not null &&
                !(conversation.Type == ConversationType.Group ? GroupConversationPolicy.IsAdmin(participant) : participant.CanChangePrivacy))
            {
                return Error("forbidden", "No tienes permiso para cambiar la privacidad del chat.", StatusCodes.Status403Forbidden);
            }
            var updatesGroupInfo = request.TitleCiphertext is not null ||
                request.GroupName is not null ||
                request.GroupAvatar is not null;
            var communityAnnouncements = conversation.Type == ConversationType.Group &&
                await db.Communities.AnyAsync(community => community.Id == conversationId, cancellationToken);
            if (conversation.Type == ConversationType.Group &&
                updatesGroupInfo &&
                (communityAnnouncements || NormalizeGroupSettings(conversation.Settings).EditInfo != "all") &&
                !GroupConversationPolicy.IsAdmin(participant))
            {
                return Error("forbidden", "No tienes permiso para editar la informacion del grupo.", StatusCodes.Status403Forbidden);
            }
            if (request.Settings is not null)
            {
                if (conversation.Type != ConversationType.Group || !GroupConversationPolicy.IsAdmin(participant))
                {
                    return Error("forbidden", "Solo los admins pueden cambiar la configuracion del grupo.", StatusCodes.Status403Forbidden);
                }

                var requestedSettings = NormalizeGroupSettings(request.Settings);
                if (communityAnnouncements && (requestedSettings.SendMessages != "admins" || requestedSettings.EditInfo != "admins" || requestedSettings.AddMembers != "admins"))
                    return Error("community_announcements", "Solo los administradores pueden gestionar y publicar en Avisos.", StatusCodes.Status400BadRequest);
                conversation.Settings = requestedSettings;
                ApplyGroupInvitePolicy(conversation);
            }

            conversation.TitleCiphertext = request.TitleCiphertext ?? conversation.TitleCiphertext;
            if (conversation.Type == ConversationType.Group)
            {
                conversation.GroupName = NormalizeOptional(request.GroupName) ?? conversation.GroupName;
                conversation.GroupAvatar = request.GroupAvatar is not null
                    ? NormalizeOptional(request.GroupAvatar)
                    : conversation.GroupAvatar;
            }
            conversation.PrivacySettings = request.PrivacySettings ?? conversation.PrivacySettings;
            conversation.UpdatedAt = timeProvider.GetUtcNow();
            await store.SaveChangesAsync(cancellationToken);
            var response = await ToConversationResponseAsync(conversation, store, cancellationToken);
            if (transaction is not null) await transaction.CommitAsync(cancellationToken);
            await NotifyCommittedGroupAsync(http, token => NotifyGroupMembersAsync(hub, conversation, "conversation.updated", response, token));
            return Results.Ok(response);
        }));

        conversations.MapPost("/{conversationId}/participants", async Task<IResult> (string conversationId, AddConversationParticipantsRequest request, HttpContext http, NivraDbContext db, INivraStore store, TimeProvider timeProvider, IHubContext<NivraHub> hub, PushNotificationService pushNotifications, CancellationToken cancellationToken) => await CallCoordination.RunAsync<IResult>(db, async () =>
        {
            var current = http.GetCurrentUser();
            if (current is null)
            {
                return Results.Unauthorized();
            }

            await using var transaction = await GroupConversationPolicy.BeginMutationAsync(db, conversationId, cancellationToken);
            var conversation = await store.GetConversationAsync(conversationId, cancellationToken);
            if (conversation is null || conversation.Type != ConversationType.Group)
            {
                return Results.NotFound();
            }

            var actor = conversation.Participants.FirstOrDefault(participant => participant.UserId == current.UserId && participant.RemovedAt is null);
            if (actor is null)
            {
                return Results.NotFound();
            }

            var membersCanInvite = NormalizeGroupSettings(conversation.Settings).AddMembers == "all"
                && !await db.Communities.AnyAsync(community => community.Id == conversationId, cancellationToken);
            if (!membersCanInvite && !GroupConversationPolicy.IsAdmin(actor))
            {
                return Error("forbidden", "No tienes permiso para agregar participantes.", StatusCodes.Status403Forbidden);
            }

            var requestedIds = (request.ParticipantUserIds ?? [])
                .Where(id => !string.IsNullOrWhiteSpace(id))
                .Select(id => id.Trim())
                .Where(id => id != current.UserId)
                .Distinct(StringComparer.Ordinal)
                .Take(101)
                .ToList();
            if (requestedIds.Count == 0)
            {
                return Error("invalid_participants", "Selecciona al menos un participante.");
            }

            if (requestedIds.Count > 100)
                return Error("invalid_participants", "Agrega hasta 100 participantes por operación.");

            var participantsById = conversation.Participants.ToDictionary(p => p.UserId, StringComparer.Ordinal);
            var requestedNewIds = requestedIds
                .Where(id => !participantsById.TryGetValue(id, out var member) || member.RemovedAt is not null)
                .ToList();
            if (requestedNewIds.Count == 0)
                return Results.Ok(await ToConversationResponseAsync(conversation, store, cancellationToken));

            if (!await store.UsersExistAsync(requestedNewIds, cancellationToken))
            {
                return Error("invalid_participants", "Uno o mas participantes no existen.");
            }

            var clock = timeProvider.GetUtcNow();
            var now = clock.AddTicks(-(clock.Ticks % 10));
            if (conversation.Participants.Count(p => p.RemovedAt is null) + requestedNewIds.Count > CommunityPolicy.MaxMembers)
                return Error("group_full", "El grupo admite hasta 512 miembros.", StatusCodes.Status409Conflict);
            if (!GroupConversationPolicy.IsAdmin(actor) && requestedNewIds.Any(participantsById.ContainsKey))
                return Error("forbidden", "Solo los administradores pueden reincorporar miembros.", StatusCodes.Status403Forbidden);

            foreach (var userId in requestedNewIds)
            {
                if (!participantsById.TryGetValue(userId, out var existing))
                {
                    conversation.Participants.Add(new ConversationParticipant
                    {
                        UserId = userId,
                        Role = ParticipantRole.Member,
                        CanInvite = membersCanInvite,
                        CanChangePrivacy = false,
                        JoinedAt = now
                    });
                    continue;
                }
                existing.RemovedAt = null;
                existing.Role = ParticipantRole.Member;
                existing.CanInvite = membersCanInvite;
                existing.CanChangePrivacy = false;
                existing.JoinedAt = now;
            }

            conversation.UpdatedAt = now;
            await store.SaveChangesAsync(cancellationToken);
            var response = await ToConversationResponseAsync(conversation, store, cancellationToken);
            if (transaction is not null) await transaction.CommitAsync(cancellationToken);
            await NotifyCommittedGroupAsync(http, token => Task.WhenAll(
                NotifyGroupMembersAsync(hub, conversation, "conversation.updated", response, token),
                NotifyGroupUsersAsync(hub, requestedNewIds, "conversation.created", response, token),
                Parallel.ForEachAsync(requestedNewIds, new ParallelOptions { MaxDegreeOfParallelism = 4, CancellationToken = token }, async (userId, sendToken) =>
                {
                    await pushNotifications.SendEventAsync(userId, "Nivra", "Te agregaron a un grupo", "conversation", $"nivra-conversation-{conversation.Id}", new Dictionary<string, string>
                    {
                        ["conversationId"] = conversation.Id,
                        ["senderUserId"] = current.UserId
                    }, sendToken);
                })));

            return Results.Ok(response);
        }));

        var updateGroupRoles = async Task<IResult> (string conversationId, UpdateConversationRolesRequest request, HttpContext http, INivraStore store, NivraDbContext db, TimeProvider timeProvider, IHubContext<NivraHub> hub, CancellationToken cancellationToken) => await CallCoordination.RunAsync<IResult>(db, async () =>
        {
            var current = http.GetCurrentUser();
            if (current is null)
            {
                return Results.Unauthorized();
            }

            await using var transaction = await GroupConversationPolicy.BeginMutationAsync(db, conversationId, cancellationToken);
            var conversation = await store.GetConversationAsync(conversationId, cancellationToken);
            if (conversation is null || conversation.Type != ConversationType.Group)
            {
                return Results.NotFound();
            }

            var actor = conversation.Participants.FirstOrDefault(participant => participant.UserId == current.UserId && participant.RemovedAt is null);
            if (actor is null)
            {
                return Results.NotFound();
            }

            if (!GroupConversationPolicy.IsAdmin(actor))
            {
                return Error("forbidden", "Solo los admins pueden cambiar roles.", StatusCodes.Status403Forbidden);
            }

            var activeParticipants = conversation.Participants
                .Where(participant => participant.RemovedAt is null)
                .ToList();
            var activeIds = activeParticipants
                .Select(participant => participant.UserId)
                .ToHashSet(StringComparer.Ordinal);
            var singleChange = http.Request.Path.Value?.EndsWith("/roles/participant", StringComparison.OrdinalIgnoreCase) == true;
            HashSet<string> requestedAdmins;
            if (singleChange)
            {
                var target = activeParticipants.FirstOrDefault(participant => participant.UserId == request.ParticipantUserId);
                if (request.AdminUserIds is not null || request.Admin is not bool admin || target is null)
                    return Error("invalid_participant", "Selecciona un participante activo.");
                if (target.Role == ParticipantRole.Owner || target.UserId == actor.UserId)
                    return Error("forbidden", "Solo se puede cambiar el rol de otro participante que no sea el propietario.", StatusCodes.Status403Forbidden);
                requestedAdmins = activeParticipants.Where(GroupConversationPolicy.IsAdmin).Select(participant => participant.UserId).ToHashSet(StringComparer.Ordinal);
                if (admin) requestedAdmins.Add(target.UserId);
                else requestedAdmins.Remove(target.UserId);
            }
            else
            {
                if (request.AdminUserIds is null || request.ParticipantUserId is not null || request.Admin is not null)
                    return Error("invalid_participants", "Indica la lista de administradores del grupo.");
                requestedAdmins = request.AdminUserIds.Where(id => !string.IsNullOrWhiteSpace(id))
                    .Select(id => id.Trim()).Where(activeIds.Contains).ToHashSet(StringComparer.Ordinal);
            }
            requestedAdmins.Add(current.UserId);

            foreach (var participant in activeParticipants)
            {
                if (participant.Role == ParticipantRole.Owner)
                {
                    participant.CanInvite = true;
                    participant.CanChangePrivacy = true;
                    requestedAdmins.Add(participant.UserId);
                    continue;
                }

                var isAdmin = requestedAdmins.Contains(participant.UserId);
                participant.Role = isAdmin ? ParticipantRole.Admin : ParticipantRole.Member;
            }
            ApplyGroupInvitePolicy(conversation);

            conversation.UpdatedAt = timeProvider.GetUtcNow();
            await store.SaveChangesAsync(cancellationToken);
            var response = await ToConversationResponseAsync(conversation, store, cancellationToken);
            if (transaction is not null) await transaction.CommitAsync(cancellationToken);
            await NotifyCommittedGroupAsync(http, token => NotifyGroupUsersAsync(hub, activeIds, "conversation.updated", response, token));
            return Results.Ok(response);
        });
        conversations.MapPut("/{conversationId}/roles", updateGroupRoles);
        conversations.MapPut("/{conversationId}/roles/participant", updateGroupRoles);

        conversations.MapPost("/{conversationId}/leave", async Task<IResult> (string conversationId, HttpContext http, NivraDbContext db, INivraStore store, TimeProvider timeProvider, IHubContext<NivraHub> hub, CancellationToken cancellationToken) => await CallCoordination.RunAsync<IResult>(db, async () =>
        {
            var current = http.GetCurrentUser();
            if (current is null) return Results.Unauthorized();
            if (await db.Communities.AnyAsync(c => c.Id == conversationId, cancellationToken))
                return await LeaveCommunityAsync(conversationId, current.UserId, db, store, timeProvider, hub, http, cancellationToken);

            await using var transaction = await GroupConversationPolicy.BeginMutationAsync(db, conversationId, cancellationToken);
            var conversation = await store.GetConversationAsync(conversationId, cancellationToken);
            if (conversation is null) return Results.NotFound();
            if (conversation.Type != ConversationType.Group)
                return Error("invalid_conversation", "Solo puedes salir de chats grupales.", StatusCodes.Status400BadRequest);
            var participant = conversation.Participants.FirstOrDefault(candidate => candidate.UserId == current.UserId);
            if (participant is null) return Results.NotFound();
            if (participant.RemovedAt is not null) return Results.NoContent();

            GroupConversationPolicy.RemoveParticipant(conversation, participant, timeProvider.GetUtcNow());
            await store.SaveChangesAsync(cancellationToken);
            var response = await ToConversationResponseAsync(conversation, store, cancellationToken);
            if (transaction is not null) await transaction.CommitAsync(cancellationToken);
            await NotifyCommittedGroupAsync(http, token => Task.WhenAll(
                NotifyGroupMembersAsync(hub, conversation, "conversation.updated", response, token),
                NotifyGroupUsersAsync(hub, [current.UserId], "conversation.removed", new { conversationId, removedAt = participant.RemovedAt }, token)));
            return Results.Ok(response);
        }));

        conversations.MapDelete("/{conversationId}/participants/{participantUserId}", async Task<IResult> (string conversationId, string participantUserId, HttpContext http, NivraDbContext db, INivraStore store, TimeProvider timeProvider, IHubContext<NivraHub> hub, CancellationToken cancellationToken) => await CallCoordination.RunAsync<IResult>(db, async () =>
        {
            var current = http.GetCurrentUser();
            if (current is null) return Results.Unauthorized();
            await using var transaction = await GroupConversationPolicy.BeginMutationAsync(db, conversationId, cancellationToken);
            var conversation = await store.GetConversationAsync(conversationId, cancellationToken);
            if (conversation is null || conversation.Type != ConversationType.Group) return Results.NotFound();
            var actor = conversation.Participants.FirstOrDefault(member => member.UserId == current.UserId && member.RemovedAt is null);
            if (actor is null) return Results.NotFound();
            if (!GroupConversationPolicy.IsAdmin(actor))
                return Error("forbidden", "Solo los administradores pueden quitar miembros.", StatusCodes.Status403Forbidden);
            if (await db.Communities.AnyAsync(community => community.Id == conversationId, cancellationToken))
                return Error("community_chat", "Administra los miembros desde su comunidad.", StatusCodes.Status409Conflict);
            var target = conversation.Participants.FirstOrDefault(member => member.UserId == participantUserId);
            if (target is null) return Results.NotFound();
            if (target.UserId == actor.UserId || target.Role == ParticipantRole.Owner ||
                target.Role == ParticipantRole.Admin && actor.Role != ParticipantRole.Owner)
                return Error("forbidden", "No tienes permiso para quitar a este participante.", StatusCodes.Status403Forbidden);
            if (target.RemovedAt is not null) return Results.Ok(await ToConversationResponseAsync(conversation, store, cancellationToken));
            GroupConversationPolicy.RemoveParticipant(conversation, target, timeProvider.GetUtcNow());
            await store.SaveChangesAsync(cancellationToken);
            var response = await ToConversationResponseAsync(conversation, store, cancellationToken);
            if (transaction is not null) await transaction.CommitAsync(cancellationToken);
            await NotifyCommittedGroupAsync(http, token => Task.WhenAll(
                NotifyGroupMembersAsync(hub, conversation, "conversation.updated", response, token),
                NotifyGroupUsersAsync(hub, [participantUserId], "conversation.removed", new { conversationId, removedAt = target.RemovedAt }, token)));
            return Results.Ok(response);
        }));

        var sendMessage = async Task<IResult> (string conversationId, SendMessageRequest request, HttpContext http, INivraStore store, NivraDbContext db, TimeProvider timeProvider, IHubContext<NivraHub> hub, RealtimePresence presence, PushNotificationService pushNotifications, ILoggerFactory loggerFactory, CancellationToken cancellationToken) => await CallCoordination.RunAsync<IResult>(db, async () =>
        {
            var current = http.GetCurrentUser();
            if (current is null)
            {
                return Results.Unauthorized();
            }

            var conversation = await store.GetConversationAsync(conversationId, cancellationToken);
            var senderParticipant = conversation?.Participants.FirstOrDefault(participant => participant.UserId == current.UserId && participant.RemovedAt is null);
            if (conversation is null || senderParticipant is null)
            {
                return Error("not_found", "El chat no está disponible para esta cuenta.", StatusCodes.Status404NotFound);
            }
            if (await ContactBlockPolicy.BlocksConversationAsync(db, conversation, current.UserId, cancellationToken))
                return Error("communication_unavailable", "No se puede enviar a este chat. Revisa tus contactos bloqueados.", StatusCodes.Status403Forbidden);
            if (string.IsNullOrWhiteSpace(request.ClientMessageId) || request.Recipients is not { Count: > 0 })
            {
                return Error("invalid_message", "ClientMessageId y recipients son obligatorios.");
            }
            if (request.ClientMessageId.Length > 128 || request.Recipients.Count > 512)
            {
                return Error("invalid_message", "El identificador o la cantidad de destinatarios excede el limite permitido.");
            }

            var history = request.GroupHistory;
            var historyRoute = http.Request.Path.Value!.EndsWith(GroupHistorySharing.RouteSuffix, StringComparison.OrdinalIgnoreCase);
            if (historyRoute != (history is not null)
                || historyRoute != request.ClientMessageId.StartsWith(GroupHistorySharing.Prefix, StringComparison.Ordinal)
                || (historyRoute && !GroupHistorySharing.ValidRequest(request)))
                return Error("invalid_group_history", "La solicitud de historial compartido no es válida.");
            if (history is not null && (conversation.Type != ConversationType.Group || !GroupConversationPolicy.IsAdmin(senderParticipant)))
                return Error("forbidden", "Solo un administrador puede compartir un resumen del grupo.", StatusCodes.Status403Forbidden);

            var directPeer = conversation.Type == ConversationType.Direct ? conversation.Participants.FirstOrDefault(person => person.UserId != current.UserId && person.RemovedAt is null)?.UserId : null;
            await using var directBlockTransaction = directPeer is not null ? await CallCoordination.LockAsync(db, ContactBlockPolicy.LockKey(current.UserId, directPeer), cancellationToken) : null;
            if (directPeer is not null && await ContactBlockPolicy.BetweenAsync(db, current.UserId, directPeer, cancellationToken))
                return Error("communication_unavailable", "No se puede enviar a este chat.", StatusCodes.Status403Forbidden);

            var callSummary = request.ClientMessageId.StartsWith(CallSummaryPolicy.Prefix, StringComparison.Ordinal);
            if (callSummary)
            {
                if (request.Kind != MessageKind.System) return Error("invalid_call_summary", "El resumen debe usar el tipo de sistema.");
                if (!CallSummaryPolicy.TryParse(request.ClientMessageId, out var summaryCallId, out var summaryEvent))
                    return Error("invalid_call_summary", "El resumen de llamada no es válido.");
                var summaryCall = await store.GetCallAsync(summaryCallId, cancellationToken);
                if (summaryCall is null || !CallSummaryPolicy.CanPublish(summaryCall, conversationId, current.UserId, summaryEvent))
                    return Error("invalid_call_summary", "La llamada no autoriza este resumen.", StatusCodes.Status403Forbidden);
            }
            else if (conversation.Type == ConversationType.Group &&
                NormalizeGroupSettings(conversation.Settings).SendMessages == "admins" &&
                !GroupConversationPolicy.IsAdmin(senderParticipant))
            {
                return Error("forbidden", "Solo los admins pueden enviar mensajes en este grupo.", StatusCodes.Status403Forbidden);
            }

            // Every participant may observe the room ending, including after
            // its initiator left. One persisted encrypted summary wins globally.
            await using var summaryTransaction = callSummary && directBlockTransaction is null
                ? await CallCoordination.LockAsync(db, $"call-summary:{conversationId}:{request.ClientMessageId}", cancellationToken)
                : null;

            var existingMessage = history is null ? await db.Messages
                .AsNoTracking()
                .FirstOrDefaultAsync(message =>
                    (callSummary ? message.ConversationId == conversationId : message.SenderUserId == current.UserId) &&
                    message.ClientMessageId == request.ClientMessageId,
                    cancellationToken) : null;
            if (existingMessage is not null)
            {
                return existingMessage.ConversationId == conversation.Id
                    ? Results.Ok(ToMessageResponse(existingMessage))
                    : Error("client_message_conflict", "Ese identificador ya fue usado en otro chat.", StatusCodes.Status409Conflict);
            }

            var activeParticipantIds = conversation.Participants
                .Where(participant => participant.RemovedAt is null)
                .Select(participant => participant.UserId)
                .ToHashSet(StringComparer.Ordinal);
            var recipientPairs = request.Recipients
                .Select(recipient => $"{recipient.UserId}\u001f{recipient.DeviceId}")
                .ToList();
            if (recipientPairs.Distinct(StringComparer.Ordinal).Count() != recipientPairs.Count)
            {
                return Error("invalid_recipients", "No se permiten destinatarios duplicados.");
            }
            var recipientUserIds = request.Recipients
                .Select(recipient => recipient.UserId)
                .ToHashSet(StringComparer.Ordinal);
            if (history is not null
                ? history.RecipientUserId == current.UserId || !recipientUserIds.SetEquals([current.UserId, history.RecipientUserId!])
                : !recipientUserIds.SetEquals(activeParticipantIds))
            {
                return Error("incomplete_recipients", "El sobre cifrado debe incluir a cada participante activo.");
            }

            var recipientDeviceIds = request.Recipients
                .Select(recipient => recipient.DeviceId)
                .Where(id => !string.IsNullOrWhiteSpace(id))
                .Distinct(StringComparer.Ordinal)
                .ToList();
            var devicesById = await db.Devices
                .AsNoTracking()
                .Where(device => recipientDeviceIds.Contains(device.Id))
                .ToDictionaryAsync(device => device.Id, cancellationToken);

            foreach (var recipient in request.Recipients)
            {
                devicesById.TryGetValue(recipient.DeviceId, out var device);
                if (!activeParticipantIds.Contains(recipient.UserId) ||
                    device is null ||
                    device.UserId != recipient.UserId ||
                    device.RevokedAt is not null ||
                    !device.IsTrusted ||
                    string.IsNullOrWhiteSpace(recipient.Ciphertext) ||
                    recipient.Ciphertext.Length > 4_000_000 ||
                    (recipient.Header?.Length ?? 0) > 4_000_000)
                {
                    return Error("invalid_recipients", "Cada destinatario debe ser participante activo y tener dispositivo vigente.");
                }
            }

            var requireHybrid = historyRoute || app.Configuration.GetValue<bool>("Ratchet:RequireHybrid") || http.Request.Path.Value!.EndsWith("/messages/ratchet", StringComparison.OrdinalIgnoreCase);
            if (requireHybrid && !await db.Set<RatchetPilotDevice>().AnyAsync(device => device.DeviceId == current.DeviceId && device.UserId == current.UserId && device.AddressMode == 2, cancellationToken))
                return Error("client_update_required", "Actualiza Nivra para enviar con el nuevo cifrado. Tu historial sigue disponible.", StatusCodes.Status426UpgradeRequired);
            if (!await RatchetMessagePolicy.ValidAsync(db, current.UserId, current.DeviceId, conversationId, request.ClientMessageId, request.Recipients, cancellationToken, requireHybrid, request.SharedPayloadIv, request.SharedPayloadCiphertext))
                return Error("invalid_ratchet_message", "El sobre cifrado no corresponde a los dispositivos y al mensaje.");

            // Validate the expensive encrypted envelope before taking the row lock. Re-read
            // membership under the same lock as removals before persisting the envelope.
            await using var groupTransaction = conversation.Type == ConversationType.Group && summaryTransaction is null
                ? await GroupConversationPolicy.BeginMutationAsync(db, conversationId, cancellationToken) : null;
            var now = timeProvider.GetUtcNow();
            if (conversation.Type == ConversationType.Group)
            {
                if (summaryTransaction is not null)
                    await GroupConversationPolicy.LockRowAsync(db, conversationId, cancellationToken);
                var latest = await db.Conversations.AsNoTracking().FirstAsync(candidate => candidate.Id == conversationId, cancellationToken);
                var active = latest.Participants.Where(member => member.RemovedAt is null).ToDictionary(member => member.UserId, StringComparer.Ordinal);
                if (!active.TryGetValue(current.UserId, out var latestSender)) return Results.NotFound();
                if (history is not null)
                {
                    if (!GroupConversationPolicy.IsAdmin(latestSender))
                        return Error("forbidden", "Solo un administrador puede compartir un resumen del grupo.", StatusCodes.Status403Forbidden);
                    if (!active.TryGetValue(history.RecipientUserId!, out var member)
                        || !GroupHistorySharing.RecentAdmission(latest, member, now)
                        || request.ClientMessageId != GroupHistorySharing.MessageKey(conversationId, member))
                        return Error("group_history_admission_changed", "La incorporación ya no permite compartir el resumen.", StatusCodes.Status409Conflict);
                    if (groupTransaction is not null)
                    {
                        var blockKey = ContactBlockPolicy.LockKey(current.UserId, member.UserId);
                        await db.Database.ExecuteSqlInterpolatedAsync($"SELECT pg_advisory_xact_lock(hashtextextended({blockKey}, 0))", cancellationToken);
                    }
                    if (await ContactBlockPolicy.BetweenAsync(db, current.UserId, member.UserId, cancellationToken)) return Results.NotFound();
                    var retry = await db.Messages.AsNoTracking().FirstOrDefaultAsync(message => message.SenderUserId == current.UserId
                        && message.ClientMessageId == request.ClientMessageId && message.ConversationId == conversationId, cancellationToken);
                    if (retry is not null) return Results.Ok(ToMessageResponse(retry));
                    if (!await GroupHistorySharing.SourcesEligibleAsync(db, conversationId, current.UserId, member, history.SourceMessageIds!, cancellationToken))
                        return Error("group_history_sources_changed", "Algunos mensajes dejaron de estar disponibles para compartir.", StatusCodes.Status409Conflict);
                }
                else if (!recipientUserIds.SetEquals(active.Keys))
                    return Error("incomplete_recipients", "Los participantes cambiaron. Actualiza el grupo y vuelve a enviar.", StatusCodes.Status409Conflict);
                if (!callSummary && NormalizeGroupSettings(latest.Settings).SendMessages == "admins" && !GroupConversationPolicy.IsAdmin(latestSender))
                    return Error("forbidden", "Solo los admins pueden enviar mensajes en este grupo.", StatusCodes.Status403Forbidden);
            }
            var message = new MessageEnvelope
            {
                Id = NivraIds.NewId("msg"),
                ConversationId = conversation.Id,
                ClientMessageId = request.ClientMessageId,
                SenderUserId = current.UserId,
                SenderDeviceId = current.DeviceId,
                Kind = request.Kind,
                Recipients = request.Recipients.Select(ToRecipientCiphertext).ToList(),
                EncryptedPolicy = request.EncryptedPolicy,
                SharedPayloadIv = request.SharedPayloadIv,
                SharedPayloadCiphertext = request.SharedPayloadCiphertext,
                ExpiresAt = request.ExpiresAt,
                DeleteAfterRead = request.DeleteAfterRead,
                ServerReceivedAt = now
            };

            message.Receipts = message.Recipients.Select(recipient => new DeliveryReceipt
            {
                UserId = recipient.UserId,
                DeviceId = recipient.DeviceId
            }).ToList();

            var firstContact = RevealDirect(conversation);
            conversation.LastMessageAt = now;
            conversation.UpdatedAt = now;
            try
            {
                await store.AddMessageAsync(message, cancellationToken);
            }
            catch (DbUpdateException)
            {
                db.ChangeTracker.Clear();
                var duplicate = await db.Messages
                    .AsNoTracking()
                    .FirstOrDefaultAsync(candidate =>
                        candidate.SenderUserId == current.UserId &&
                        candidate.ClientMessageId == request.ClientMessageId,
                        cancellationToken);
                if (duplicate is not null && duplicate.ConversationId == conversation.Id)
                {
                    return Results.Ok(ToMessageResponse(duplicate));
                }
                throw;
            }

            if (summaryTransaction is not null) { await summaryTransaction.CommitAsync(cancellationToken); await summaryTransaction.DisposeAsync(); }
            if (directBlockTransaction is not null) { await directBlockTransaction.CommitAsync(cancellationToken); await directBlockTransaction.DisposeAsync(); }
            if (groupTransaction is not null) { await groupTransaction.CommitAsync(cancellationToken); await groupTransaction.DisposeAsync(); }

            await MessageDeliveryDispatch.NotifyCommittedRealtimeAsync(message,
                (recipient, token) => hub.Clients.Group(GroupsFor.Device(recipient.DeviceId)).SendAsync(
                    "message.received",
                    ToMessageResponseForDevice(message, recipient.UserId, recipient.DeviceId),
                    token),
                loggerFactory.CreateLogger(typeof(MessageDeliveryDispatch).FullName!),
                notifyAccounts: (accounts, token) => hub.Clients.Groups(accounts.Select(GroupsFor.User).ToList())
                    .SendAsync("message.available", new { messageId = message.Id, message.ConversationId }, token));

            if (firstContact is not null)
                await NotifyFirstContactAsync(firstContact, conversation, store, hub.Clients, loggerFactory.CreateLogger("DirectConversations"));
            return Results.Created($"/messages/{message.Id}", ToMessageResponse(message));
        });
        conversations.MapPost("/{conversationId}/messages", sendMessage);
        conversations.MapPost("/{conversationId}/messages/ratchet", sendMessage);
        conversations.MapPost("/{conversationId}" + GroupHistorySharing.RouteSuffix, sendMessage);

        conversations.MapPost("/{conversationId}/delete-request", async Task<IResult> (string conversationId, DeleteConversationRequest request, HttpContext http, INivraStore store, TimeProvider timeProvider, IHubContext<NivraHub> hub, CancellationToken cancellationToken) =>
        {
            var current = http.GetCurrentUser();
            if (current is null)
            {
                return Results.Unauthorized();
            }

            var conversation = await store.GetConversationAsync(conversationId, cancellationToken);
            if (conversation is null)
            {
                return Results.NotFound();
            }

            var participant = conversation.Participants.FirstOrDefault(candidate => candidate.UserId == current.UserId && candidate.RemovedAt is null);
            if (participant is null)
            {
                return Results.NotFound();
            }
            if (conversation.Type == ConversationType.Group)
                return Error("group_leave_required", "Usa la opción Salir del grupo para abandonar esta conversación.", StatusCodes.Status409Conflict);

            var now = timeProvider.GetUtcNow();
            if (request.RequestRemoteDelete)
            {
                await hub.Clients.Group(GroupsFor.Conversation(conversationId)).SendAsync("conversation.deleteRequested", new
                {
                    conversationId,
                    requestedByUserId = current.UserId,
                    requestedAt = now,
                    reasonCiphertext = request.ReasonCiphertext
                }, cancellationToken);
            }

            participant.RemovedAt = now;
            conversation.UpdatedAt = now;
            await store.SaveChangesAsync(cancellationToken);
            return Results.NoContent();
        });

        var chats = app.MapGroup("/api/chats");

        chats.MapDelete("/{conversationId}", async Task<IResult> (string conversationId, string? scope, HttpContext http, NivraDbContext db, INivraStore store, TimeProvider timeProvider, IHubContext<NivraHub> hub, CancellationToken cancellationToken) => await CallCoordination.RunAsync<IResult>(db, async () =>
        {
            var current = http.GetCurrentUser();
            if (current is null) return Results.Unauthorized();

            await using var transaction = await GroupConversationPolicy.BeginMutationAsync(db, conversationId, cancellationToken);
            var conversation = await db.Conversations.FirstOrDefaultAsync(candidate => candidate.Id == conversationId, cancellationToken);
            var participant = conversation?.Participants.FirstOrDefault(candidate => candidate.UserId == current.UserId && candidate.RemovedAt == null);
            if (conversation is null || participant is null) return Results.NotFound();

            var deleteForEveryone = string.Equals(scope, "everyone", StringComparison.OrdinalIgnoreCase);
            if (conversation.Type == ConversationType.Group)
            {
                if (deleteForEveryone && participant.Role != ParticipantRole.Owner)
                    return Error("forbidden", "Solo el propietario puede eliminar el grupo para todos.", StatusCodes.Status403Forbidden);
                if (await db.Communities.AnyAsync(row => row.Id == conversationId, cancellationToken) ||
                    deleteForEveryone && await db.CommunityGroups.AnyAsync(row => row.ConversationId == conversationId, cancellationToken))
                    return Error("community_chat", "Administra este grupo desde su comunidad.", StatusCodes.Status409Conflict);
            }

            var now = timeProvider.GetUtcNow();
            var activeIds = conversation.Participants.Where(item => item.RemovedAt is null && !item.AwaitingFirstContact).Select(item => item.UserId).ToArray();
            if (deleteForEveryone)
            {
                foreach (var member in conversation.Participants)
                    member.RemovedAt ??= now;
                conversation.UpdatedAt = now;
            }
            else
            {
                GroupConversationPolicy.RemoveParticipant(conversation, participant, now);
            }

            await ChatReceiptCleanup.MarkDeletedAsync(db, conversationId, deleteForEveryone ? null : current.UserId, now, cancellationToken);
            await db.SaveChangesAsync(cancellationToken);
            var response = !deleteForEveryone && conversation.Type == ConversationType.Group
                ? await ToConversationResponseAsync(conversation, store, cancellationToken) : null;
            if (transaction is not null) await transaction.CommitAsync(cancellationToken);

            var payload = new { conversationId, scope = deleteForEveryone ? "everyone" : "me", mode = "deleted", requestedByUserId = current.UserId, deviceId = current.DeviceId, at = now };
            await NotifyCommittedGroupAsync(http, token => Task.WhenAll(
                NotifyGroupUsersAsync(hub, deleteForEveryone ? activeIds : [current.UserId], "ChatCleared", payload, token),
                response is null ? Task.CompletedTask : NotifyGroupMembersAsync(hub, conversation, "conversation.updated", response, token)));
            return Results.NoContent();
        }));

        chats.MapPost("/{conversationId}/clear", async Task<IResult> (string conversationId, ChatScopeRequest request, HttpContext http, NivraDbContext db, TimeProvider timeProvider, IHubContext<NivraHub> hub, CancellationToken cancellationToken) => await CallCoordination.RunAsync<IResult>(db, async () =>
        {
            var current = http.GetCurrentUser();
            if (current is null) return Results.Unauthorized();

            await using var transaction = await GroupConversationPolicy.BeginMutationAsync(db, conversationId, cancellationToken);
            var conversation = await db.Conversations.FirstOrDefaultAsync(candidate => candidate.Id == conversationId, cancellationToken);
            var participant = conversation?.Participants.FirstOrDefault(candidate => candidate.UserId == current.UserId && candidate.RemovedAt == null);
            if (conversation is null || participant is null) return Results.NotFound();
            var clearForEveryone = string.Equals(request.Scope, "everyone", StringComparison.OrdinalIgnoreCase);
            if (clearForEveryone && conversation.Type == ConversationType.Group && !GroupConversationPolicy.IsAdmin(participant))
                return Error("forbidden", "Solo los administradores pueden vaciar el grupo para todos.", StatusCodes.Status403Forbidden);

            var now = timeProvider.GetUtcNow();
            await ChatReceiptCleanup.MarkDeletedAsync(db, conversationId, clearForEveryone ? null : current.UserId, now, cancellationToken);
            conversation.UpdatedAt = now;
            await db.SaveChangesAsync(cancellationToken);
            if (transaction is not null) await transaction.CommitAsync(cancellationToken);
            var payload = new { conversationId, scope = clearForEveryone ? "everyone" : "me", mode = "cleared", requestedByUserId = current.UserId, deviceId = current.DeviceId, at = now };
            await NotifyCommittedGroupAsync(http, token => clearForEveryone
                ? NotifyGroupMembersAsync(hub, conversation, "ChatCleared", payload, token)
                : NotifyGroupUsersAsync(hub, [current.UserId], "ChatCleared", payload, token));
            return Results.Ok(new { conversationId, clearedForEveryone = clearForEveryone, at = now });
        }));

        var messages = app.MapGroup("/messages");

        var apiMessages = app.MapGroup("/api/messages");

        apiMessages.MapDelete("/{messageId}", async Task<IResult> (string messageId, bool? forEveryone, string? scope, HttpContext http, NivraDbContext db, TimeProvider timeProvider, IHubContext<NivraHub> hub, CancellationToken cancellationToken) =>
        {
            var current = http.GetCurrentUser();
            if (current is null)
            {
                return Results.Unauthorized();
            }

            var message = await db.Messages.FirstOrDefaultAsync(candidate => candidate.Id == messageId, cancellationToken);
            if (message is null)
            {
                return Results.NotFound();
            }

            var conversation = await db.Conversations.FirstOrDefaultAsync(candidate => candidate.Id == message.ConversationId, cancellationToken);
            if (conversation is null ||
                !conversation.Participants.Any(participant => participant.UserId == current.UserId && participant.RemovedAt == null))
            {
                return Results.NotFound();
            }
            var privateHistory = message.ClientMessageId.StartsWith(GroupHistorySharing.Prefix, StringComparison.Ordinal);
            if (privateHistory && !message.Recipients.Any(recipient => recipient.UserId == current.UserId))
                return Results.NotFound();

            var now = timeProvider.GetUtcNow();
            var deleteForEveryone = forEveryone == true || string.Equals(scope, "everyone", StringComparison.OrdinalIgnoreCase);
            if (deleteForEveryone)
            {
                if (message.SenderUserId != current.UserId)
                {
                    return Error("forbidden", "Solo quien envio el mensaje puede eliminarlo para todos.", StatusCodes.Status403Forbidden);
                }

                foreach (var receipt in message.Receipts)
                {
                    receipt.DeletedAt ??= now;
                }

                await db.SaveChangesAsync(cancellationToken);
                var notified = privateHistory ? message.Recipients.Select(recipient => recipient.UserId)
                    : conversation.Participants.Select(participant => participant.UserId);
                await NotifyUsers(hub, notified, "MessageDeleted", new
                {
                    messageId,
                    conversationId = message.ConversationId,
                    scope = "everyone",
                    deletedByUserId = current.UserId,
                    at = now
                });
                return Results.NoContent();
            }

            var ownReceipts = message.Receipts
                .Where(receipt => receipt.UserId == current.UserId)
                .ToList();
            if (ownReceipts.Count == 0)
            {
                return Results.NotFound();
            }

            foreach (var receipt in ownReceipts)
            {
                receipt.DeletedAt ??= now;
            }

            await db.SaveChangesAsync(cancellationToken);
            await hub.Clients.Group(GroupsFor.User(current.UserId)).SendAsync("MessageDeleted", new
            {
                messageId,
                conversationId = message.ConversationId,
                scope = "me",
                deletedByUserId = current.UserId,
                deviceId = current.DeviceId,
                at = now
            }, cancellationToken);
            return Results.NoContent();
        });

        messages.MapGet("/pending", async Task<IResult> (int? take, HttpContext http, INivraStore store, TimeProvider timeProvider, CancellationToken cancellationToken) =>
        {
            var current = http.GetCurrentUser();
            if (current is null)
            {
                return Results.Unauthorized();
            }

            var pending = (await store.PendingMessagesForDeviceAsync(current.UserId, current.DeviceId, timeProvider.GetUtcNow(), take ?? 100, cancellationToken))
                .Where(message => message.Recipients.Count > 0)
                .Select(message => ToMessageResponseForDevice(message, current.UserId, current.DeviceId))
                .ToList();
            return Results.Ok(pending);
        });

        messages.MapGet("/sync", async Task<IResult> (int? take, DateTimeOffset? since, string? sinceId, int? cursorVersion, HttpContext http, NivraDbContext db, TimeProvider timeProvider, CancellationToken cancellationToken) =>
        {
            var current = http.GetCurrentUser();
            if (current is null)
            {
                return Results.Unauthorized();
            }

            var now = timeProvider.GetUtcNow();
            var limit = Math.Clamp(take ?? 30, 1, 100);
            var activeConversations = db.Conversations
                .Where(conversation => conversation.Participants.Any(participant => participant.UserId == current.UserId && participant.RemovedAt == null))
                .Select(conversation => conversation.Id);
            // Avoid multiplying ciphertext rows when messages have multiple
            // recipients and receipts; retain the existing sync cursor semantics.
            var query = db.Messages.AsNoTracking().AsSplitQuery()
                .Include(message => message.Recipients.Where(recipient => recipient.UserId == current.UserId))
                .Where(message => activeConversations.Contains(message.ConversationId))
                .Where(message => message.Recipients.Any(recipient => recipient.UserId == current.UserId))
                .Where(message => message.ExpiresAt == null || message.ExpiresAt > now)
                .Where(message => !message.Receipts.Any(receipt => receipt.UserId == current.UserId && receipt.DeletedAt != null));

            var composite = cursorVersion == 2;
            var page = await MessageSyncPage(query, since, sinceId, since is null ? limit : limit + 1, composite)
                .ToListAsync(cancellationToken);
            if (since is null) page.Reverse();

            var hasMore = since is not null && page.Count > limit;
            page = page.Take(limit).ToList();

            var pending = page
                .Where(message => message.Recipients.Count > 0)
                .Select(message => ToMessageResponseForUser(message, current.UserId, current.DeviceId))
                .ToList();
            // Advance to the last row scanned, allowing another page to proceed
            // even if membership changed during the split reads for this batch.
            var syncedAt = page.Count > 0 ? page[^1].ServerReceivedAt : since ?? now;
            var cursorId = page.Count > 0 ? page[^1].Id : sinceId;
            return Results.Ok(new MessageSyncResponse(pending, syncedAt, composite ? cursorId : null, composite ? hasMore : null));
        });

        messages.MapPost("/sync/read", async Task<IResult> (AccountMessageReadRequest request, HttpContext http, NivraDbContext db, TimeProvider timeProvider, IHubContext<NivraHub> hub, CancellationToken cancellationToken) =>
        {
            var current = http.GetCurrentUser();
            if (current is null) return Results.Unauthorized();
            if (string.IsNullOrWhiteSpace(request.ConversationId)) return Results.BadRequest();

            var now = timeProvider.GetUtcNow();
            var ids = await AccountMessageReads.RecordAsync(db, request.ConversationId, AccountReadMessageIds(request.MessageIds), current.UserId, now, cancellationToken);
            if (ids.Count > 0)
            {
                await AccountMessageReads.NotifyCommittedAsync(token =>
                    hub.Clients.Group(GroupsFor.User(current.UserId)).SendAsync("sync_read_receipts", new
                    {
                        conversationId = request.ConversationId,
                        messageIds = ids,
                        userId = current.UserId,
                        sourceDeviceId = current.DeviceId,
                        at = now
                    }, token), http.RequestServices.GetRequiredService<ILogger<NivraHub>>());
            }
            return Results.Ok(new MessageSyncAckResponse(ids.Count, now));
        });

        messages.MapPost("/sync/read-state", async Task<IResult> (MessageSyncAckRequest request, HttpContext http, NivraDbContext db, TimeProvider timeProvider, CancellationToken cancellationToken) =>
        {
            var current = http.GetCurrentUser();
            if (current is null) return Results.Unauthorized();

            http.Response.Headers.CacheControl = "no-store";
            var ids = AccountReadMessageIds(request.MessageIds);
            if (ids.Count == 0) return Results.Ok(Array.Empty<AccountMessageReadState>());
            var read = await AccountMessageReads.EligibleMessages(db, ids, current.UserId, timeProvider.GetUtcNow()).AsNoTracking()
                .Select(message => new
                {
                    MessageId = message.Id,
                    message.ConversationId,
                    ReadAt = message.Receipts
                        .Where(receipt => receipt.UserId == current.UserId)
                        .Min(receipt => receipt.AccountReadAt ?? receipt.ReadAt)
                })
                .Where(state => state.ReadAt != null)
                .Select(state => new AccountMessageReadState(state.MessageId, state.ConversationId, state.ReadAt!.Value))
                .ToListAsync(cancellationToken);
            return Results.Ok(read);
        });

        messages.MapPost("/sync/ack", async Task<IResult> (MessageSyncAckRequest request, HttpContext http, NivraDbContext db, TimeProvider timeProvider, IHubContext<NivraHub> hub, CancellationToken cancellationToken) =>
        {
            var current = http.GetCurrentUser();
            if (current is null)
            {
                return Results.Unauthorized();
            }

            var now = timeProvider.GetUtcNow();
            var ids = (request.MessageIds ?? [])
                .Where(id => !string.IsNullOrWhiteSpace(id))
                .Distinct(StringComparer.Ordinal)
                .Take(500)
                .ToList();
            if (ids.Count == 0)
            {
                return Results.Ok(new MessageSyncAckResponse(0, now));
            }

            var messagesToAck = await db.Messages
                .Where(message => ids.Contains(message.Id))
                .Where(message => message.Receipts.Any(receipt =>
                    receipt.UserId == current.UserId &&
                    receipt.DeviceId == current.DeviceId &&
                    receipt.DeletedAt == null))
                .ToListAsync(cancellationToken);

            var acknowledged = 0;
            var receiptEvents = new List<(string SenderUserId, string MessageId)>();
            foreach (var message in messagesToAck)
            {
                var receipt = message.Receipts.FirstOrDefault(candidate =>
                    candidate.UserId == current.UserId &&
                    candidate.DeviceId == current.DeviceId);
                if (receipt is null || receipt.DeletedAt is not null || receipt.DeliveredAt is not null)
                {
                    continue;
                }

                receipt.DeliveredAt = now;
                acknowledged++;
                receiptEvents.Add((message.SenderUserId, message.Id));
            }

            if (acknowledged > 0)
            {
                await db.SaveChangesAsync(cancellationToken);
                foreach (var receiptEvent in receiptEvents)
                {
                    await hub.Clients.Group(GroupsFor.User(receiptEvent.SenderUserId)).SendAsync("message.receipt", new
                    {
                        messageId = receiptEvent.MessageId,
                        userId = current.UserId,
                        deviceId = current.DeviceId,
                        kind = ReceiptKind.Delivered,
                        at = now
                    }, cancellationToken);
                }
            }

            return Results.Ok(new MessageSyncAckResponse(acknowledged, now));
        });

        messages.MapPost("/{messageId}/receipt", async Task<IResult> (string messageId, ReceiptRequest request, HttpContext http, INivraStore store, NivraDbContext db, TimeProvider timeProvider, IHubContext<NivraHub> hub, CancellationToken cancellationToken) =>
        {
            var current = http.GetCurrentUser();
            if (current is null)
            {
                return Results.Unauthorized();
            }

            var message = await store.GetMessageAsync(messageId, cancellationToken);
            if (message is null)
            {
                return Results.NotFound();
            }

            var receipt = message.Receipts.FirstOrDefault(candidate => candidate.UserId == current.UserId && candidate.DeviceId == current.DeviceId);
            if (receipt is null) return Results.NotFound();
            // An offline client can submit a stale public Read after the owner
            // disabled receipts elsewhere. Fetch the live preference together
            // with the membership check, without loading account details.
            var shareReads = await db.Users.AsNoTracking()
                .Where(user => user.Id == current.UserId && db.Conversations.Any(conversation =>
                    conversation.Id == message.ConversationId && (conversation.Type != ConversationType.Group ||
                    conversation.Participants.Any(member => member.UserId == user.Id && member.RemovedAt == null))))
                .Select(user => (bool?)user.PrivacySettings.ReadReceipts)
                .SingleOrDefaultAsync(cancellationToken);
            if (shareReads is null)
            {
                return Results.NotFound();
            }

            var now = timeProvider.GetUtcNow();
            var deletedForUser = false;
            var deleteReason = "deleted";
            var openedViewOnce = request.Kind == ReceiptKind.Read && message.DeleteAfterRead && request.Opened == true;
            var privateRead = request.Kind == ReceiptKind.Read && !openedViewOnce && !shareReads.Value;
            switch (request.Kind)
            {
                case ReceiptKind.Delivered:
                    receipt.DeliveredAt ??= now;
                    break;
                case ReceiptKind.Read:
                    // Reading belongs to the account. Delivery belongs to the
                    // installation that actually opened this envelope. Marking
                    // siblings delivered here removed their pending downloads.
                    receipt.DeliveredAt ??= now;
                    foreach (var userReceipt in message.Receipts.Where(candidate => candidate.UserId == current.UserId))
                    {
                        if (privateRead) userReceipt.AccountReadAt ??= userReceipt.ReadAt ?? now;
                        else userReceipt.ReadAt ??= now;
                    }
                    if (openedViewOnce)
                    {
                        deleteReason = "view_once";
                        foreach (var userReceipt in message.Receipts.Where(candidate => candidate.UserId == current.UserId))
                        {
                            userReceipt.DeletedAt ??= now;
                        }

                        deletedForUser = true;
                    }
                    break;
                case ReceiptKind.Deleted:
                    foreach (var userReceipt in message.Receipts.Where(candidate => candidate.UserId == current.UserId))
                    {
                        userReceipt.DeletedAt ??= now;
                    }

                    deletedForUser = true;
                    break;
            }

            await store.SaveChangesAsync(cancellationToken);
            if (request.Kind == ReceiptKind.Read)
            {
                await AccountMessageReads.NotifyCommittedAsync(token =>
                    hub.Clients.Group(GroupsFor.User(current.UserId)).SendAsync("sync_read_receipts", new
                    {
                        conversationId = message.ConversationId,
                        messageIds = new[] { messageId },
                        openedMessageIds = openedViewOnce ? new[] { messageId } : Array.Empty<string>(),
                        userId = current.UserId,
                        sourceDeviceId = current.DeviceId,
                        at = now
                    }, token), http.RequestServices.GetRequiredService<ILogger<NivraHub>>());
            }
            if (!privateRead)
            {
                await hub.Clients.Group(GroupsFor.User(message.SenderUserId)).SendAsync("message.receipt", new
                {
                    messageId,
                    userId = current.UserId,
                    deviceId = current.DeviceId,
                    kind = request.Kind,
                    opened = openedViewOnce,
                    at = now
                }, cancellationToken);
            }
            if (deletedForUser)
            {
                await hub.Clients.Group(GroupsFor.User(current.UserId)).SendAsync("MessageDeleted", new
                {
                    messageId,
                    conversationId = message.ConversationId,
                    scope = "me",
                    reason = deleteReason,
                    deletedByUserId = current.UserId,
                    deviceId = current.DeviceId,
                    at = now
                }, cancellationToken);
            }

            return Results.Ok(ToMessageResponse(message) with
            {
                Receipts = AccountMessageReads.ForViewer(message.Receipts, current.UserId),
                Recipients = [], EncryptedPolicy = null, SharedPayloadIv = null, SharedPayloadCiphertext = null
            });
        });
    }

    private static void MapStoryEndpoints(this WebApplication app)
    {
        var group = app.MapGroup("/stories");

        group.MapGet("/capabilities", (HttpContext http) =>
        {
            http.Response.Headers.CacheControl = "no-store";
            return http.GetCurrentUser() is null ? Results.Unauthorized() : Results.Ok(new { musicFragments = 1, maxMusicSeconds = 15 });
        });

        group.MapGet("/world", async Task<IResult> (HttpContext http, NivraDbContext db, TimeProvider timeProvider, CancellationToken cancellationToken) =>
        {
            var current = http.GetCurrentUser();
            if (current is null)
            {
                return Results.Unauthorized();
            }

            var now = timeProvider.GetUtcNow();
            var scope = await StoryVisibilityQuery.ReadScopeAsync(db, current.UserId, cancellationToken);
            var stories = await StoryVisibilityQuery.Visible(db, scope, now)
                .Where(story => story.Visibility == StoryVisibility.PublicWorld && story.TargetId == null && story.TargetType != StoryTargetGroup)
                .OrderByDescending(story => story.CreatedAt)
                .ThenByDescending(story => story.Id)
                .Take(80)
                .ToListAsync(cancellationToken);

            return Results.Ok(await ToStoryResponsesAsync(stories, current.UserId, db, cancellationToken));
        });

        group.MapGet("/feed", async Task<IResult> (HttpContext http, NivraDbContext db, TimeProvider timeProvider, CancellationToken cancellationToken) =>
        {
            var current = http.GetCurrentUser();
            if (current is null)
            {
                return Results.Unauthorized();
            }

            var now = timeProvider.GetUtcNow();
            var scope = await StoryVisibilityQuery.ReadScopeAsync(db, current.UserId, cancellationToken);
            var stories = await StoryVisibilityQuery.Visible(db, scope, now)
                .Where(story => story.Visibility != StoryVisibility.PublicWorld || story.OwnerUserId == current.UserId)
                .OrderByDescending(story => story.CreatedAt)
                .ThenByDescending(story => story.Id)
                .Take(160)
                .ToListAsync(cancellationToken);

            return Results.Ok(await ToStoryResponsesAsync(stories, current.UserId, db, cancellationToken));
        });

        group.MapGet("/group/{conversationId}", async Task<IResult> (string conversationId, HttpContext http, NivraDbContext db, TimeProvider timeProvider, CancellationToken cancellationToken) =>
        {
            var current = http.GetCurrentUser();
            if (current is null)
            {
                return Results.Unauthorized();
            }

            if (!await IsActiveConversationParticipantAsync(db, conversationId, current.UserId, cancellationToken))
            {
                return Results.NotFound();
            }

            var now = timeProvider.GetUtcNow();
            var scope = await StoryVisibilityQuery.ReadScopeAsync(db, current.UserId, cancellationToken);
            var stories = await StoryVisibilityQuery.Visible(db, scope, now)
                .Where(story => story.TargetId == conversationId)
                .OrderByDescending(story => story.CreatedAt)
                .ThenByDescending(story => story.Id)
                .Take(120)
                .ToListAsync(cancellationToken);

            return Results.Ok(await ToStoryResponsesAsync(stories, current.UserId, db, cancellationToken));
        });

        group.MapPost("/", async Task<IResult> (CreateStoryRequest request, HttpContext http, NivraDbContext db, TimeProvider timeProvider, IHubContext<NivraHub> hub, PushNotificationService pushNotifications, CancellationToken cancellationToken) =>
        {
            var current = http.GetCurrentUser();
            if (current is null)
            {
                return Results.Unauthorized();
            }

            if (!StoryMediaPolicy.ValidPayload(request.EncryptedPayload, request.Caption))
            {
                return Error("invalid_story", "La historia necesita un payload valido y un texto de hasta 500 caracteres.");
            }

            var durationSeconds = Math.Clamp(request.DurationSeconds ?? 24 * 60 * 60, 30, 7 * 24 * 60 * 60);
            var targetType = NormalizeStoryTargetType(request.TargetType, request.TargetId);
            var targetId = targetType == StoryTargetGroup ? NormalizeOptional(request.TargetId) : null;
            var visibility = targetType == StoryTargetGroup ? StoryVisibility.SelectedUsers : request.Visibility;
            var allowed = (request.AllowedUserIds ?? [])
                .Where(id => !string.IsNullOrWhiteSpace(id))
                .Distinct(StringComparer.Ordinal)
                .ToHashSet(StringComparer.Ordinal);

            if (targetType == StoryTargetGroup)
            {
                if (targetId is null)
                {
                    return Error("invalid_story_group", "La historia grupal necesita un grupo valido.");
                }

                var groupMemberIds = await ActiveConversationParticipantIdsAsync(db, targetId, cancellationToken);
                if (groupMemberIds.Count == 0 || !groupMemberIds.Contains(current.UserId))
                {
                    return Error("invalid_story_group", "Solo miembros activos del grupo pueden publicar historias ahi.", StatusCodes.Status403Forbidden);
                }

                if (allowed.Count == 0)
                {
                    allowed = groupMemberIds;
                }
                else if (!allowed.IsSubsetOf(groupMemberIds))
                {
                    return Error("invalid_story_acl", "La audiencia cifrada debe pertenecer al grupo.");
                }

                allowed.Add(current.UserId);
            }

            if (visibility == StoryVisibility.CloseFriends && allowed.Count == 0)
            {
                allowed = (await db.Contacts
                    .Where(contact => contact.OwnerUserId == current.UserId && contact.IsFavorite)
                    .Select(contact => contact.ContactUserId)
                    .ToListAsync(cancellationToken))
                    .ToHashSet(StringComparer.Ordinal);
            }

            if (((visibility is StoryVisibility.SelectedUsers or StoryVisibility.CloseFriends) && allowed.Count == 0) ||
                (allowed.Count > 0 &&
                 await db.Users.CountAsync(user => allowed.Contains(user.Id) && user.DisabledAt == null, cancellationToken) != allowed.Count))
            {
                return Error("invalid_story_acl", "Los usuarios permitidos deben existir.");
            }

            DateTimeOffset? mediaExpiresAt = null;
            DateTimeOffset? musicExpiresAt = null;
            if (request.MediaFileObjectId is not null)
            {
                var file = await db.Files.FirstOrDefaultAsync(candidate => candidate.Id == request.MediaFileObjectId, cancellationToken);
                if (!StoryMediaPolicy.CanAttach(file, current.UserId, timeProvider.GetUtcNow()))
                {
                    return Error("invalid_story_media", "La historia necesita un archivo subido, vigente y perteneciente al usuario.");
                }
                mediaExpiresAt = file!.ExpiresAt;
            }
            if (request.MusicFileObjectId is not null)
            {
                var music = await db.Files.FirstOrDefaultAsync(candidate => candidate.Id == request.MusicFileObjectId, cancellationToken);
                if (request.MediaFileObjectId is null || request.MusicFileObjectId == request.MediaFileObjectId ||
                    !StoryMediaPolicy.CanAttachMusic(music, current.UserId, timeProvider.GetUtcNow()))
                    return Error("invalid_story_music", "La música necesita un fragmento cifrado subido, vigente y perteneciente al usuario junto a su foto.");
                musicExpiresAt = music!.ExpiresAt;
            }

            var now = timeProvider.GetUtcNow();
            var story = new StoryRecord
            {
                Id = NivraIds.NewId("sty"),
                OwnerUserId = current.UserId,
                Visibility = visibility,
                TargetType = targetType,
                TargetId = targetId,
                EncryptedPayload = request.EncryptedPayload,
                Caption = NormalizeOptional(request.Caption),
                MediaFileObjectId = request.MediaFileObjectId,
                MusicFileObjectId = request.MusicFileObjectId,
                AllowedUserIds = allowed,
                ViewedByUserIds = [],
                ViewEvents = [],
                Reactions = [],
                Comments = [],
                ViewOnce = request.ViewOnce,
                AllowReposts = request.AllowReposts ?? true,
                CreatedAt = now,
                ExpiresAt = StoryMediaPolicy.Deadline(now.AddSeconds(durationSeconds), mediaExpiresAt, musicExpiresAt)
            };

            var response = await ToStoryResponseAsync(story, current.UserId, db, cancellationToken);
            var realtimeResponse = await ToStoryResponseAsync(story, string.Empty, db, cancellationToken);
            var audience = story.Visibility == StoryVisibility.PublicWorld
                ? [] : await StoryAudienceAsync(db, story, cancellationToken);
            return await SaveStoryPublicationAsync(story, db, response, http, async notificationToken =>
            {
                if (story.Visibility == StoryVisibility.PublicWorld)
                {
                    await hub.Clients.All.SendAsync("story.worldCreated", realtimeResponse, notificationToken);
                    return;
                }
                await NotifyUsers(hub, audience, "story.created", realtimeResponse);
                foreach (var userId in audience.Where(userId => userId != current.UserId).Distinct(StringComparer.Ordinal))
                {
                    await pushNotifications.SendEventAsync(userId, "Nivra", "Nueva historia disponible", "story", $"nivra-story-{story.Id}", new Dictionary<string, string>
                    {
                        ["storyId"] = story.Id,
                        ["ownerUserId"] = current.UserId
                    }, notificationToken);
                }
            }, cancellationToken);
        });

        group.MapPost("/{storyId}/view", async Task<IResult> (string storyId, HttpContext http, NivraDbContext db, TimeProvider timeProvider, IHubContext<NivraHub> hub, CancellationToken cancellationToken) => await CallCoordination.RunAsync<IResult>(db, async () =>
        {
            var current = http.GetCurrentUser();
            if (current is null)
            {
                return Results.Unauthorized();
            }

            await using var transaction = await CallCoordination.LockAsync(db, $"story:{storyId}", cancellationToken);
            var story = await db.Stories.FirstOrDefaultAsync(candidate => candidate.Id == storyId, cancellationToken);
            if (story is null ||
                story.DeletedAt is not null ||
                story.ExpiresAt <= timeProvider.GetUtcNow() ||
                !await CanViewStoryAsync(db, story, current.UserId, cancellationToken))
            {
                return Results.NotFound();
            }

            var now = timeProvider.GetUtcNow();
            var changed = false;
            if (story.OwnerUserId != current.UserId)
            {
                var added = story.ViewedByUserIds.Add(current.UserId);
                if (!story.ViewEvents.Any(view => view.UserId == current.UserId))
                {
                    story.ViewEvents.Add(new StoryViewEvent
                    {
                        UserId = current.UserId,
                        ViewedAt = now
                    });
                    added = true;
                }

                if (added)
                {
                    await db.SaveChangesAsync(cancellationToken);
                    changed = true;
                }
            }

            await transaction.CommitAsync(cancellationToken);
            if (changed)
                await hub.Clients.Group(GroupsFor.User(story.OwnerUserId)).SendAsync("story.viewed",
                    await ToStoryResponseAsync(story, story.OwnerUserId, db, cancellationToken), cancellationToken);
            return Results.Ok(await ToStoryResponseAsync(story, current.UserId, db, cancellationToken));
        }));

        group.MapPost("/{storyId}/react", async Task<IResult> (string storyId, StoryReactRequest request, HttpContext http, NivraDbContext db, TimeProvider timeProvider, IHubContext<NivraHub> hub, CancellationToken cancellationToken) => await CallCoordination.RunAsync<IResult>(db, async () =>
        {
            var current = http.GetCurrentUser();
            if (current is null)
            {
                return Results.Unauthorized();
            }

            var emoji = NormalizeStoryEmoji(request.Emoji);
            if (emoji is null)
            {
                return Error("invalid_story_reaction", "Selecciona una reaccion valida.");
            }

            await using var transaction = await CallCoordination.LockAsync(db, $"story:{storyId}", cancellationToken);
            var story = await db.Stories.FirstOrDefaultAsync(candidate => candidate.Id == storyId, cancellationToken);
            if (story is null ||
                story.DeletedAt is not null ||
                story.ExpiresAt <= timeProvider.GetUtcNow() ||
                !await CanViewStoryAsync(db, story, current.UserId, cancellationToken))
            {
                return Results.NotFound();
            }

            if (story.OwnerUserId == current.UserId)
            {
                return Error("invalid_story_reaction", "No puedes reaccionar a tu propia historia.");
            }

            var now = timeProvider.GetUtcNow();
            story.ViewedByUserIds.Add(current.UserId);
            if (!story.ViewEvents.Any(view => view.UserId == current.UserId))
            {
                story.ViewEvents.Add(new StoryViewEvent
                {
                    UserId = current.UserId,
                    ViewedAt = now
                });
            }

            var existingReaction = story.Reactions.FirstOrDefault(reaction => reaction.UserId == current.UserId);
            var removeCurrentReaction = existingReaction is not null && string.Equals(existingReaction.Emoji, emoji, StringComparison.Ordinal);
            story.Reactions.RemoveAll(reaction => reaction.UserId == current.UserId);
            if (!removeCurrentReaction)
            {
                story.Reactions.Add(new StoryReactionRecord
                {
                    Id = NivraIds.NewId("sre"),
                    UserId = current.UserId,
                    Emoji = emoji,
                    ReactedAt = now
                });
            }

            await db.SaveChangesAsync(cancellationToken);
            await transaction.CommitAsync(cancellationToken);
            var ownerResponse = await ToStoryResponseAsync(story, story.OwnerUserId, db, cancellationToken);
            await hub.Clients.Group(GroupsFor.User(story.OwnerUserId)).SendAsync("story.reacted", ownerResponse, cancellationToken);
            return Results.Ok(await ToStoryResponseAsync(story, current.UserId, db, cancellationToken));
        }));

        group.MapPost("/{storyId}/comment", async Task<IResult> (string storyId, StoryCommentRequest request, HttpContext http, NivraDbContext db, TimeProvider timeProvider, IHubContext<NivraHub> hub, CancellationToken cancellationToken) => await CallCoordination.RunAsync<IResult>(db, async () =>
        {
            var current = http.GetCurrentUser();
            if (current is null)
            {
                return Results.Unauthorized();
            }

            await using var transaction = await CallCoordination.LockAsync(db, $"story:{storyId}", cancellationToken);
            var story = await db.Stories.FirstOrDefaultAsync(candidate => candidate.Id == storyId, cancellationToken);
            if (story is null ||
                story.DeletedAt is not null ||
                story.ExpiresAt <= timeProvider.GetUtcNow() ||
                !await CanViewStoryAsync(db, story, current.UserId, cancellationToken))
            {
                return Results.NotFound();
            }

            if (story.OwnerUserId == current.UserId)
            {
                return Error("invalid_story_comment", "No puedes responder tu propia historia.");
            }

            var now = timeProvider.GetUtcNow();
            story.ViewedByUserIds.Add(current.UserId);
            if (!story.ViewEvents.Any(view => view.UserId == current.UserId))
            {
                story.ViewEvents.Add(new StoryViewEvent
                {
                    UserId = current.UserId,
                    ViewedAt = now
                });
            }
            story.Comments.Add(new StoryCommentRecord
            {
                Id = NivraIds.NewId("scm"),
                UserId = current.UserId,
                MessageId = NormalizeOptional(request.MessageId),
                CommentedAt = now
            });

            await db.SaveChangesAsync(cancellationToken);
            var ownerResponse = await ToStoryResponseAsync(story, story.OwnerUserId, db, cancellationToken);
            await transaction.CommitAsync(cancellationToken);
            await hub.Clients.Group(GroupsFor.User(story.OwnerUserId)).SendAsync("story.commented", ownerResponse, cancellationToken);
            return Results.Ok(await ToStoryResponseAsync(story, current.UserId, db, cancellationToken));
        }));

        group.MapPost("/{storyId}/repost", async Task<IResult> (string storyId, StoryRepostRequest request, HttpContext http, NivraDbContext db, TimeProvider timeProvider, IHubContext<NivraHub> hub, PushNotificationService pushNotifications, CancellationToken cancellationToken) =>
        {
            var current = http.GetCurrentUser();
            if (current is null)
            {
                return Results.Unauthorized();
            }

            var original = await db.Stories.FirstOrDefaultAsync(candidate => candidate.Id == storyId, cancellationToken);
            if (original is null ||
                original.DeletedAt is not null ||
                original.ExpiresAt <= timeProvider.GetUtcNow() ||
                !await CanViewStoryAsync(db, original, current.UserId, cancellationToken))
            {
                return Results.NotFound();
            }

            if (original.OwnerUserId == current.UserId)
            {
                return Error("invalid_story_repost", "No necesitas repostear tu propia historia.");
            }

            var originalOwner = await db.Users.AsNoTracking().FirstOrDefaultAsync(user => user.Id == original.OwnerUserId, cancellationToken);
            if (originalOwner is null || originalOwner.DisabledAt is not null)
            {
                return Results.NotFound();
            }

            if (!StoryMediaPolicy.CanRepost(original, originalOwner.AllowStoryReposts))
            {
                return Error("story_reposts_disabled", "El autor no permite repostear esta historia.", StatusCodes.Status403Forbidden);
            }

            var now = timeProvider.GetUtcNow();
            var repostPayload = NormalizeOptional(request.EncryptedPayload) ?? original.EncryptedPayload;
            if (!StoryMediaPolicy.ValidPayload(repostPayload))
                return Error("invalid_story", "El payload cifrado de la historia supera el limite permitido.");
            var durationSeconds = Math.Clamp(request.DurationSeconds ?? 24 * 60 * 60, 30, 7 * 24 * 60 * 60);
            var visibility = request.Visibility is StoryVisibility.PublicWorld or StoryVisibility.Contacts or StoryVisibility.MutualContacts
                ? request.Visibility.Value
                : StoryVisibility.Contacts;
            var allowed = visibility == StoryVisibility.PublicWorld || request.AllowedUserIds is not { Count: > 0 }
                ? new HashSet<string>(StringComparer.Ordinal)
                : request.AllowedUserIds
                    .Where(id => !string.IsNullOrWhiteSpace(id))
                    .Distinct(StringComparer.Ordinal)
                    .ToHashSet(StringComparer.Ordinal);
            if (allowed.Count > 0)
            {
                allowed.Add(current.UserId);
                if (await db.Users.CountAsync(user => allowed.Contains(user.Id) && user.DisabledAt == null, cancellationToken) != allowed.Count)
                {
                    return Error("invalid_story_acl", "Los usuarios permitidos deben existir.");
                }
            }
            var repost = new StoryRecord
            {
                Id = NivraIds.NewId("sty"),
                OwnerUserId = current.UserId,
                Visibility = visibility,
                TargetType = StoryTargetContacts,
                TargetId = null,
                EncryptedPayload = repostPayload,
                Caption = null,
                MediaFileObjectId = original.MediaFileObjectId,
                MusicFileObjectId = original.MusicFileObjectId,
                AllowedUserIds = allowed,
                ViewedByUserIds = [],
                ViewEvents = [],
                Reactions = [],
                Comments = [],
                OriginalStoryId = original.OriginalStoryId ?? original.Id,
                OriginalAuthorId = original.OriginalAuthorId ?? original.OwnerUserId,
                ViewOnce = false,
                AllowReposts = request.AllowReposts ?? original.AllowReposts,
                CreatedAt = now,
                ExpiresAt = StoryMediaPolicy.Deadline(now.AddSeconds(durationSeconds), original.ExpiresAt)
            };

            var response = await ToStoryResponseAsync(repost, current.UserId, db, cancellationToken);
            var realtimeResponse = await ToStoryResponseAsync(repost, string.Empty, db, cancellationToken);
            var audience = repost.Visibility == StoryVisibility.PublicWorld
                ? [] : await StoryAudienceAsync(db, repost, cancellationToken);
            return await SaveStoryPublicationAsync(repost, db, response, http, async notificationToken =>
            {
                if (repost.Visibility == StoryVisibility.PublicWorld)
                {
                    await hub.Clients.All.SendAsync("story.worldCreated", realtimeResponse, notificationToken);
                    return;
                }
                await NotifyUsers(hub, audience, "story.created", realtimeResponse);
                foreach (var userId in audience.Where(userId => userId != current.UserId).Distinct(StringComparer.Ordinal))
                {
                    await pushNotifications.SendEventAsync(userId, "Nivra", "Historia reposteada", "story", $"nivra-story-{repost.Id}", new Dictionary<string, string>
                    {
                        ["storyId"] = repost.Id,
                        ["ownerUserId"] = current.UserId
                    }, notificationToken);
                }
            }, cancellationToken);
        });

        group.MapGet("/{storyId}/media-access", async Task<IResult> (string storyId, string? track, HttpContext http, NivraDbContext db, TimeProvider timeProvider, EncryptedFileStorage storage, CancellationToken cancellationToken) =>
        {
            http.Response.Headers.CacheControl = "no-store";
            var current = http.GetCurrentUser();
            if (current is null) return Results.Unauthorized();
            var now = timeProvider.GetUtcNow();
            var story = await db.Stories.FirstOrDefaultAsync(candidate => candidate.Id == storyId, cancellationToken);
            if (story is null || story.DeletedAt is not null || story.ExpiresAt <= now || StoryMediaPolicy.FileId(story, track) is null ||
                !await CanViewStoryAsync(db, story, current.UserId, cancellationToken)) return Results.NotFound();
            var fileId = StoryMediaPolicy.FileId(story, track);
            var file = await db.Files.FirstOrDefaultAsync(candidate => candidate.Id == fileId, cancellationToken);
            if (file is null || file.State != FileState.Uploaded || file.ExpiresAt <= now) return Results.NotFound();
            // Read-once stories keep the revocable API path rather than a reusable capability URL.
            if (story.ViewOnce) return Results.NoContent();
            var access = storage.CreateDownloadAccess(file, now);
            return access is null ? Results.NoContent() : Results.Ok(access);
        });

        group.MapGet("/{storyId}/media", async Task<IResult> (string storyId, string? track, HttpContext http, NivraDbContext db, TimeProvider timeProvider, EncryptedFileStorage storage, CancellationToken cancellationToken) =>
        {
            var current = http.GetCurrentUser();
            if (current is null)
            {
                return Results.Unauthorized();
            }

            var story = await db.Stories.FirstOrDefaultAsync(candidate => candidate.Id == storyId, cancellationToken);
            if (story is null ||
                story.DeletedAt is not null ||
                story.ExpiresAt <= timeProvider.GetUtcNow() ||
                StoryMediaPolicy.FileId(story, track) is null ||
                !await CanViewStoryAsync(db, story, current.UserId, cancellationToken))
            {
                return Results.NotFound();
            }

            var fileId = StoryMediaPolicy.FileId(story, track);
            var file = await db.Files.FirstOrDefaultAsync(candidate => candidate.Id == fileId, cancellationToken);
            if (file is null ||
                file.State != FileState.Uploaded ||
                file.ExpiresAt <= timeProvider.GetUtcNow() ||
                !await storage.ExistsAsync(file, cancellationToken))
            {
                return Results.NotFound();
            }

            return Results.File(await storage.OpenReadAsync(file, cancellationToken), "application/octet-stream", $"{file.Id}.bin");
        });

        group.MapDelete("/{storyId}", async Task<IResult> (string storyId, HttpContext http, NivraDbContext db, TimeProvider timeProvider, IHubContext<NivraHub> hub, CancellationToken cancellationToken) =>
        {
            var current = http.GetCurrentUser();
            if (current is null)
            {
                return Results.Unauthorized();
            }

            var story = await db.Stories.FirstOrDefaultAsync(candidate => candidate.Id == storyId, cancellationToken);
            if (story is null || story.OwnerUserId != current.UserId)
            {
                return Results.NotFound();
            }

            var audience = story.Visibility == StoryVisibility.PublicWorld
                ? []
                : await StoryAudienceAsync(db, story, cancellationToken);
            story.DeletedAt = timeProvider.GetUtcNow();
            await db.SaveChangesAsync(cancellationToken);
            var deleted = new
            {
                storyId = story.Id,
                ownerUserId = story.OwnerUserId,
                targetType = NormalizeStoryTargetType(story.TargetType, story.TargetId),
                story.TargetId
            };
            if (story.Visibility == StoryVisibility.PublicWorld)
            {
                await hub.Clients.All.SendAsync("story.deleted", deleted, cancellationToken);
            }
            else
            {
                await NotifyUsers(hub, audience.Append(story.OwnerUserId), "story.deleted", deleted);
            }
            return Results.NoContent();
        });
    }

    private static void MapFileEndpoints(this WebApplication app)
    {
        var group = app.MapGroup("/files").RequireRateLimiting("uploads");

        group.MapPost("/", async Task<IResult> (CreateFileRequest request, HttpContext http, INivraStore store, NivraDbContext db, TimeProvider timeProvider, CancellationToken cancellationToken) =>
        {
            var current = http.GetCurrentUser();
            if (current is null)
            {
                return Results.Unauthorized();
            }

            if (request.EncryptedSize < 0)
            {
                return Error("invalid_file", "El tamano cifrado no puede ser negativo.");
            }
            if (request.ClientSha256 is { Length: > 0 } digest &&
                (digest.Length != 64 || !digest.All(char.IsAsciiHexDigit)))
                return Error("invalid_file", "La huella del archivo cifrado debe ser SHA-256 hexadecimal.");

            if (request.EncryptedSize > MaxEncryptedUploadBytes)
            {
                return Error("file_too_large", $"El archivo cifrado supera el limite de {MaxUploadLabel}.", StatusCodes.Status413PayloadTooLarge);
            }

            var allowed = (request.AllowedUserIds ?? [])
                .Append(current.UserId)
                .Distinct(StringComparer.Ordinal)
                .ToHashSet(StringComparer.Ordinal);

            if (!await store.UsersExistAsync(allowed, cancellationToken))
            {
                return Error("invalid_file_acl", "Todos los usuarios permitidos deben existir.");
            }

            var vaultRoomId = NormalizeOptional(request.VaultRoomId);
            if (vaultRoomId is not null)
            {
                var nowForRoom = timeProvider.GetUtcNow();
                var canAttachToRoom = await db.VaultRooms.AnyAsync(room =>
                    room.Id == vaultRoomId &&
                    room.ClosedAt == null &&
                    (room.ExpiresAt == null || room.ExpiresAt > nowForRoom) &&
                    db.VaultRoomMembers.Any(member =>
                        member.VaultRoomId == room.Id &&
                        member.UserId == current.UserId &&
                        member.Status == VaultMemberStatus.Active),
                    cancellationToken);
                if (!canAttachToRoom)
                {
                    return Error("invalid_vault_room_file", "No puedes adjuntar archivos a esa boveda.", StatusCodes.Status403Forbidden);
                }
            }

            var file = new FileObject
            {
                Id = NivraIds.NewId("fil"),
                OwnerUserId = current.UserId,
                StorageKey = $"users/{current.UserId}/{NivraIds.NewId("blob")}.enc",
                VaultRoomId = vaultRoomId,
                EncryptedSize = request.EncryptedSize,
                MimeTypeCiphertext = request.MimeTypeCiphertext,
                ClientSha256 = request.ClientSha256,
                State = FileState.Reserved,
                AllowedUserIds = allowed,
                CreatedAt = timeProvider.GetUtcNow(),
                ExpiresAt = request.ExpiresAt
            };

            await store.AddFileAsync(file, cancellationToken);
            return Results.Created($"/files/{file.Id}", ToFileResponse(file));
        });

        group.MapPut("/{fileId}/blob", UploadEncryptedFileAsync)
            .WithMetadata(new Microsoft.AspNetCore.Mvc.RequestSizeLimitAttribute(MaxEncryptedUploadBytes));

        group.MapGet("/{fileId}", async Task<IResult> (string fileId, HttpContext http, INivraStore store, NivraDbContext db, TimeProvider timeProvider, CancellationToken cancellationToken) =>
        {
            var current = http.GetCurrentUser();
            if (current is null)
            {
                return Results.Unauthorized();
            }

            var file = await store.GetFileAsync(fileId, cancellationToken);
            return file is null || !await UserCanAccessFileAsync(current.UserId, file, store, db, timeProvider.GetUtcNow(), cancellationToken)
                ? Results.NotFound()
                : Results.Ok(ToFileResponse(file));
        });

        group.MapGet("/{fileId}/download-access", async Task<IResult> (string fileId, HttpContext http, INivraStore store, NivraDbContext db, TimeProvider timeProvider, EncryptedFileStorage storage, CancellationToken cancellationToken) =>
        {
            http.Response.Headers.CacheControl = "no-store";
            var current = http.GetCurrentUser();
            if (current is null) return Results.Unauthorized();
            var file = await store.GetFileAsync(fileId, cancellationToken);
            var now = timeProvider.GetUtcNow();
            if (file is null || file.State != FileState.Uploaded || file.ExpiresAt <= now ||
                !await UserCanAccessFileAsync(current.UserId, file, store, db, now, cancellationToken)) return Results.NotFound();
            // Vault burn-on-exit, read-once stories and delete-after-read messages remain proxied.
            if (file.VaultRoomId is not null ||
                await db.Messages.AnyAsync(message => message.DeleteAfterRead && message.Recipients.Any(recipient => recipient.FileObjectId == file.Id), cancellationToken) ||
                await db.Stories.AnyAsync(story => (story.MediaFileObjectId == file.Id || story.MusicFileObjectId == file.Id) && story.ViewOnce, cancellationToken)) return Results.NoContent();
            var access = storage.CreateDownloadAccess(file, now);
            return access is null ? Results.NoContent() : Results.Ok(access);
        });

        group.MapGet("/{fileId}/blob", async Task<IResult> (string fileId, HttpContext http, INivraStore store, NivraDbContext db, TimeProvider timeProvider, EncryptedFileStorage storage, CancellationToken cancellationToken) =>
        {
            var current = http.GetCurrentUser();
            if (current is null)
            {
                return Results.Unauthorized();
            }

            var file = await store.GetFileAsync(fileId, cancellationToken);
            if (file is null ||
                !await UserCanAccessFileAsync(current.UserId, file, store, db, timeProvider.GetUtcNow(), cancellationToken) ||
                file.State != FileState.Uploaded ||
                !await storage.ExistsAsync(file, cancellationToken))
            {
                return Results.NotFound();
            }

            return Results.File(await storage.OpenReadAsync(file, cancellationToken), "application/octet-stream", $"{file.Id}.bin");
        });
    }

    private static void MapVaultEndpoints(this WebApplication app)
    {
        var group = app.MapGroup("/vault/items");

        group.MapGet("/", async Task<IResult> (HttpContext http, INivraStore store, CancellationToken cancellationToken) =>
        {
            var current = http.GetCurrentUser();
            if (current is null)
            {
                return Results.Unauthorized();
            }

            var items = (await store.VaultItemsForUserAsync(current.UserId, cancellationToken))
                .Select(ToVaultItemResponse)
                .ToList();
            return Results.Ok(items);
        });

        group.MapPost("/", async Task<IResult> (CreateVaultItemRequest request, HttpContext http, INivraStore store, TimeProvider timeProvider, CancellationToken cancellationToken) =>
        {
            var current = http.GetCurrentUser();
            if (current is null)
            {
                return Results.Unauthorized();
            }

            if (string.IsNullOrWhiteSpace(request.EncryptedMetadata))
            {
                return Error("invalid_vault_item", "encryptedMetadata es obligatorio.");
            }

            if (request.FileObjectId is not null)
            {
                var file = await store.GetFileAsync(request.FileObjectId, cancellationToken);
                if (file is null || file.OwnerUserId != current.UserId)
                {
                    return Error("invalid_vault_file", "El archivo no existe o no pertenece al usuario.");
                }
            }

            var now = timeProvider.GetUtcNow();
            var item = new VaultItem
            {
                Id = NivraIds.NewId("vlt"),
                UserId = current.UserId,
                ParentId = request.ParentId,
                FileObjectId = request.FileObjectId,
                Kind = request.Kind,
                EncryptedMetadata = request.EncryptedMetadata,
                CreatedAt = now,
                UpdatedAt = now
            };

            await store.AddVaultItemAsync(item, cancellationToken);
            return Results.Created($"/vault/items/{item.Id}", ToVaultItemResponse(item));
        });

        group.MapPatch("/{itemId}", async Task<IResult> (string itemId, PatchVaultItemRequest request, HttpContext http, INivraStore store, TimeProvider timeProvider, CancellationToken cancellationToken) =>
        {
            var current = http.GetCurrentUser();
            if (current is null)
            {
                return Results.Unauthorized();
            }

            var item = await store.GetVaultItemAsync(itemId, cancellationToken);
            if (item is null || item.UserId != current.UserId || item.DeletedAt is not null)
            {
                return Results.NotFound();
            }

            item.EncryptedMetadata = request.EncryptedMetadata ?? item.EncryptedMetadata;
            item.ParentId = request.ParentId ?? item.ParentId;
            item.UpdatedAt = timeProvider.GetUtcNow();
            await store.SaveChangesAsync(cancellationToken);
            return Results.Ok(ToVaultItemResponse(item));
        });

        group.MapDelete("/{itemId}", async Task<IResult> (string itemId, HttpContext http, INivraStore store, TimeProvider timeProvider, CancellationToken cancellationToken) =>
        {
            var current = http.GetCurrentUser();
            if (current is null)
            {
                return Results.Unauthorized();
            }

            var item = await store.GetVaultItemAsync(itemId, cancellationToken);
            if (item is null || item.UserId != current.UserId)
            {
                return Results.NotFound();
            }

            item.DeletedAt = timeProvider.GetUtcNow();
            item.UpdatedAt = item.DeletedAt.Value;
            await store.SaveChangesAsync(cancellationToken);
            return Results.NoContent();
        });
    }

    private static void MapVaultRoomEndpoints(this WebApplication app)
    {
        var group = app.MapGroup("/vault/rooms");

        group.MapGet("/", async Task<IResult> (HttpContext http, NivraDbContext db, CancellationToken cancellationToken) =>
        {
            var current = http.GetCurrentUser();
            if (current is null)
            {
                return Results.Unauthorized();
            }

            var memberRoomIds = await db.VaultRoomMembers
                .Where(member => member.UserId == current.UserId && member.Status != VaultMemberStatus.Left && member.Status != VaultMemberStatus.Rejected)
                .Select(member => member.VaultRoomId)
                .ToListAsync(cancellationToken);

            var rooms = await db.VaultRooms
                .Where(room => room.ClosedAt == null && (room.OwnerUserId == current.UserId || memberRoomIds.Contains(room.Id)))
                .OrderByDescending(room => room.UpdatedAt)
                .Take(80)
                .ToListAsync(cancellationToken);

            var result = new List<VaultRoomResponse>();
            foreach (var room in rooms)
            {
                result.Add(await ToVaultRoomResponseAsync(room, current.UserId, db, cancellationToken));
            }

            return Results.Ok(result);
        });

        group.MapPost("/", async Task<IResult> (CreateVaultRoomRequest request, HttpContext http, NivraDbContext db, PasswordHasher hasher, TimeProvider timeProvider, IHubContext<NivraHub> hub, PushNotificationService pushNotifications, CancellationToken cancellationToken) =>
        {
            var current = http.GetCurrentUser();
            if (current is null)
            {
                return Results.Unauthorized();
            }

            var name = NormalizeOptional(request.Name);
            if (name is null)
            {
                return Error("invalid_vault_room", "La boveda compartida necesita nombre.");
            }

            if ((request.AccessMode is VaultAccessMode.PinOnly or VaultAccessMode.WaitingRoom) &&
                string.IsNullOrWhiteSpace(request.Pin))
            {
                return Error("pin_required", "Ese modo necesita PIN.");
            }

            var invited = (request.InvitedUserIds ?? [])
                .Where(id => !string.IsNullOrWhiteSpace(id) && id != current.UserId)
                .Distinct(StringComparer.Ordinal)
                .ToList();
            if (invited.Count > 0 &&
                await db.Users.CountAsync(user => invited.Contains(user.Id) && user.DisabledAt == null, cancellationToken) != invited.Count)
            {
                return Error("invalid_invites", "Todos los invitados deben existir.");
            }

            var now = timeProvider.GetUtcNow();
            var room = new VaultRoom
            {
                Id = NivraIds.NewId("vrm"),
                OwnerUserId = current.UserId,
                Name = name,
                PinHash = string.IsNullOrWhiteSpace(request.Pin) ? null : hasher.Hash(request.Pin),
                AccessMode = request.AccessMode,
                RetentionMode = request.RetentionMode,
                EncryptedWelcome = NormalizeOptional(request.EncryptedWelcome),
                CreatedAt = now,
                UpdatedAt = now,
                ExpiresAt = request.RetentionMode == VaultRetentionMode.ExpiresAfterTtl
                    ? now.AddSeconds(Math.Clamp(request.TtlSeconds ?? 3600, 60, 7 * 24 * 60 * 60))
                    : null
            };

            db.VaultRooms.Add(room);
            db.VaultRoomMembers.Add(new VaultRoomMember
            {
                Id = $"{room.Id}:{current.UserId}",
                VaultRoomId = room.Id,
                UserId = current.UserId,
                Role = ParticipantRole.Owner,
                Status = VaultMemberStatus.Active,
                CreatedAt = now,
                JoinedAt = now,
                LastSeenAt = now
            });

            foreach (var userId in invited)
            {
                db.VaultRoomMembers.Add(new VaultRoomMember
                {
                    Id = $"{room.Id}:{userId}",
                    VaultRoomId = room.Id,
                    UserId = userId,
                    Role = ParticipantRole.Member,
                    Status = VaultMemberStatus.Invited,
                    CreatedAt = now
                });
            }

            await db.SaveChangesAsync(cancellationToken);
            var response = await ToVaultRoomResponseAsync(room, current.UserId, db, cancellationToken);
            await NotifyUsers(hub, invited, "vault.invited", response);
            foreach (var userId in invited)
            {
                await pushNotifications.SendEventAsync(userId, "Nivra", "Te invitaron a una boveda", "vault_invited", $"nivra-vault-{room.Id}", new Dictionary<string, string>
                {
                    ["roomId"] = room.Id,
                    ["ownerUserId"] = current.UserId
                }, cancellationToken);
            }
            return Results.Created($"/vault/rooms/{room.Id}", response);
        });

        group.MapPost("/{roomId}/invite", async Task<IResult> (string roomId, InviteVaultRoomRequest request, HttpContext http, NivraDbContext db, TimeProvider timeProvider, IHubContext<NivraHub> hub, PushNotificationService pushNotifications, CancellationToken cancellationToken) =>
        {
            var current = http.GetCurrentUser();
            if (current is null)
            {
                return Results.Unauthorized();
            }

            var room = await db.VaultRooms.FirstOrDefaultAsync(candidate => candidate.Id == roomId && candidate.ClosedAt == null, cancellationToken);
            if (room is null || room.OwnerUserId != current.UserId)
            {
                return Results.NotFound();
            }

            var invited = request.UserIds
                .Where(id => !string.IsNullOrWhiteSpace(id) && id != current.UserId)
                .Distinct(StringComparer.Ordinal)
                .ToList();
            if (invited.Count == 0)
            {
                return Error("invalid_invites", "Selecciona al menos un usuario.");
            }

            if (await db.Users.CountAsync(user => invited.Contains(user.Id) && user.DisabledAt == null, cancellationToken) != invited.Count)
            {
                return Error("invalid_invites", "Todos los invitados deben existir.");
            }

            var now = timeProvider.GetUtcNow();
            foreach (var userId in invited)
            {
                var memberId = $"{room.Id}:{userId}";
                var existing = await db.VaultRoomMembers.FirstOrDefaultAsync(member => member.Id == memberId, cancellationToken);
                if (existing is null)
                {
                    db.VaultRoomMembers.Add(new VaultRoomMember
                    {
                        Id = memberId,
                        VaultRoomId = room.Id,
                        UserId = userId,
                        Role = ParticipantRole.Member,
                        Status = VaultMemberStatus.Invited,
                        CreatedAt = now
                    });
                }
                else if (existing.Status is VaultMemberStatus.Left or VaultMemberStatus.Rejected)
                {
                    existing.Status = VaultMemberStatus.Invited;
                    existing.LeftAt = null;
                }
            }

            room.UpdatedAt = now;
            await db.SaveChangesAsync(cancellationToken);
            var response = await ToVaultRoomResponseAsync(room, current.UserId, db, cancellationToken);
            await NotifyUsers(hub, invited, "vault.invited", response);
            foreach (var userId in invited)
            {
                await pushNotifications.SendEventAsync(userId, "Nivra", "Te invitaron a una boveda", "vault_invited", $"nivra-vault-{room.Id}", new Dictionary<string, string>
                {
                    ["roomId"] = room.Id,
                    ["ownerUserId"] = current.UserId
                }, cancellationToken);
            }
            return Results.Ok(response);
        });

        group.MapPost("/{roomId}/invite-links", async Task<IResult> (string roomId, CreateVaultInviteLinkRequest request, HttpContext http, NivraDbContext db, TimeProvider timeProvider, CancellationToken cancellationToken) =>
        {
            var current = http.GetCurrentUser();
            if (current is null)
            {
                return Results.Unauthorized();
            }

            var room = await db.VaultRooms.FirstOrDefaultAsync(candidate =>
                candidate.Id == roomId &&
                candidate.ClosedAt == null &&
                (candidate.ExpiresAt == null || candidate.ExpiresAt > timeProvider.GetUtcNow()),
                cancellationToken);
            if (room is null || room.OwnerUserId != current.UserId)
            {
                return Results.NotFound();
            }

            var now = timeProvider.GetUtcNow();
            var code = CreateVaultInviteCode();
            var ttlSeconds = Math.Clamp(request.TtlSeconds ?? 24 * 60 * 60, 5 * 60, 7 * 24 * 60 * 60);
            var maxUses = Math.Clamp(request.MaxUses ?? 1, 1, 50);
            var invite = new VaultRoomInvite
            {
                Id = NivraIds.NewId("vin"),
                VaultRoomId = room.Id,
                CreatedByUserId = current.UserId,
                CodeHash = PrivacyHashes.OpaqueCodeHash(code),
                RequireApproval = request.RequireApproval ?? room.AccessMode == VaultAccessMode.WaitingRoom,
                MaxUses = maxUses,
                Uses = 0,
                CreatedAt = now,
                ExpiresAt = now.AddSeconds(ttlSeconds)
            };

            db.VaultRoomInvites.Add(invite);
            await db.SaveChangesAsync(cancellationToken);
            return Results.Created($"/vault/invites/{Uri.EscapeDataString(code)}", ToVaultInviteLinkResponse(invite, room, code, http));
        });

        app.MapPost("/vault/invites/{code}/accept", (string code, AcceptVaultInviteRequest request, HttpContext http, NivraDbContext db, PasswordHasher hasher, TimeProvider timeProvider, IHubContext<NivraHub> hub, PushNotificationService pushNotifications, CancellationToken cancellationToken) => CallCoordination.RunAsync<IResult>(db, async () =>
        {
            var current = http.GetCurrentUser();
            if (current is null)
            {
                return Results.Unauthorized();
            }

            var trimmedCode = NormalizeOptional(code);
            if (trimmedCode is null)
            {
                return Error("invalid_vault_invite", "Codigo de invitacion invalido.");
            }

            var codeHash = PrivacyHashes.OpaqueCodeHash(trimmedCode);
            var inviteRoomId = await db.VaultRoomInvites.AsNoTracking().Where(candidate => candidate.CodeHash == codeHash).Select(candidate => candidate.VaultRoomId).FirstOrDefaultAsync(cancellationToken);
            if (inviteRoomId is null) return Error("vault_invite_expired", "Esta invitación ya no está disponible.", StatusCodes.Status410Gone);
            await using var transaction = await CallCoordination.LockAsync(db, "vault-room:" + inviteRoomId, cancellationToken);
            var now = timeProvider.GetUtcNow();
            var invite = await db.VaultRoomInvites.FirstOrDefaultAsync(candidate => candidate.CodeHash == codeHash, cancellationToken);
            if (invite is null || invite.RevokedAt is not null || invite.ExpiresAt <= now || invite.Uses >= invite.MaxUses)
            {
                return Error("vault_invite_expired", "Esta invitacion ya no esta disponible.", StatusCodes.Status410Gone);
            }

            var room = await db.VaultRooms.FirstOrDefaultAsync(candidate =>
                candidate.Id == invite.VaultRoomId &&
                candidate.ClosedAt == null &&
                (candidate.ExpiresAt == null || candidate.ExpiresAt > now),
                cancellationToken);
            if (room is null)
            {
                return Results.NotFound();
            }

            if (room.PinHash is not null && !hasher.Verify(request.Pin ?? string.Empty, room.PinHash))
            {
                return Error("invalid_pin", "PIN inválido.", StatusCodes.Status403Forbidden);
            }

            var memberId = $"{room.Id}:{current.UserId}";
            var member = await db.VaultRoomMembers.FirstOrDefaultAsync(candidate => candidate.Id == memberId, cancellationToken);
            var wasUsableMember = member is { Status: VaultMemberStatus.Active or VaultMemberStatus.Invited or VaultMemberStatus.Waiting };
            var nextStatus = invite.RequireApproval || room.AccessMode == VaultAccessMode.WaitingRoom || member?.Status == VaultMemberStatus.Waiting
                ? VaultMemberStatus.Waiting
                : VaultMemberStatus.Active;

            if (room.OwnerUserId == current.UserId || member?.Status == VaultMemberStatus.Active)
            {
                nextStatus = VaultMemberStatus.Active;
            }

            if (member is null)
            {
                member = new VaultRoomMember
                {
                    Id = memberId,
                    VaultRoomId = room.Id,
                    UserId = current.UserId,
                    Role = room.OwnerUserId == current.UserId ? ParticipantRole.Owner : ParticipantRole.Member,
                    Status = nextStatus,
                    CreatedAt = now
                };
                db.VaultRoomMembers.Add(member);
            }

            member.Status = nextStatus;
            member.JoinedAt = nextStatus == VaultMemberStatus.Active ? now : member.JoinedAt;
            member.LastSeenAt = now;
            member.LeftAt = null;
            if (!wasUsableMember)
            {
                invite.Uses++;
            }
            room.UpdatedAt = now;

            await db.SaveChangesAsync(cancellationToken);
            await transaction.CommitAsync(cancellationToken);
            var response = await ToVaultRoomResponseAsync(room, current.UserId, db, cancellationToken);
            if (nextStatus == VaultMemberStatus.Waiting)
            {
                await hub.Clients.Group(GroupsFor.User(room.OwnerUserId)).SendAsync("vault.joinRequested", response, cancellationToken);
                await pushNotifications.SendEventAsync(room.OwnerUserId, "Nivra", "Solicitud de entrada a boveda", "vault_join_requested", $"nivra-vault-join-{room.Id}-{current.UserId}", new Dictionary<string, string>
                {
                    ["roomId"] = room.Id,
                    ["userId"] = current.UserId
                }, cancellationToken);
            }
            else
            {
                await NotifyUsers(hub, await VaultRoomAudienceAsync(db, room.Id, cancellationToken), "vault.approved", response);
            }

            return Results.Ok(response);
        })).RequireRateLimiting("auth");

        group.MapPost("/{roomId}/join", (string roomId, JoinVaultRoomRequest request, HttpContext http, NivraDbContext db, PasswordHasher hasher, TimeProvider timeProvider, IHubContext<NivraHub> hub, PushNotificationService pushNotifications, CancellationToken cancellationToken) => CallCoordination.RunAsync<IResult>(db, async () =>
        {
            var current = http.GetCurrentUser();
            if (current is null)
            {
                return Results.Unauthorized();
            }

            await using var transaction = await CallCoordination.LockAsync(db, "vault-room:" + roomId, cancellationToken);
            var now = timeProvider.GetUtcNow();
            var room = await db.VaultRooms.FirstOrDefaultAsync(candidate =>
                candidate.Id == roomId &&
                candidate.ClosedAt == null &&
                (candidate.ExpiresAt == null || candidate.ExpiresAt > now),
                cancellationToken);
            if (room is null)
            {
                return Results.NotFound();
            }

            var memberId = $"{room.Id}:{current.UserId}";
            var member = await db.VaultRoomMembers.FirstOrDefaultAsync(candidate => candidate.Id == memberId, cancellationToken);
            var isOwner = room.OwnerUserId == current.UserId;
            var isAuthorizedParticipant = member is { Status: VaultMemberStatus.Invited or VaultMemberStatus.Waiting or VaultMemberStatus.Active };

            if (!isOwner && !isAuthorizedParticipant)
            {
                return Error("invite_required", "No estas invitado a esta sala.", StatusCodes.Status403Forbidden);
            }

            if (room.PinHash is not null && !hasher.Verify(request.Pin ?? string.Empty, room.PinHash))
            {
                return Error("invalid_pin", "PIN inválido.", StatusCodes.Status403Forbidden);
            }

            var requiresApproval = !isOwner && (member?.Status == VaultMemberStatus.Waiting ||
                room.AccessMode == VaultAccessMode.WaitingRoom && member?.Status != VaultMemberStatus.Active);
            var sendRequest = requiresApproval && member?.Status != VaultMemberStatus.Waiting;
            var nextStatus = requiresApproval ? VaultMemberStatus.Waiting : VaultMemberStatus.Active;

            if (member is null)
            {
                member = new VaultRoomMember
                {
                    Id = memberId,
                    VaultRoomId = room.Id,
                    UserId = current.UserId,
                    Role = room.OwnerUserId == current.UserId ? ParticipantRole.Owner : ParticipantRole.Member,
                    Status = nextStatus,
                    CreatedAt = now
                };
                db.VaultRoomMembers.Add(member);
            }

            member.Status = nextStatus;
            member.JoinedAt = nextStatus == VaultMemberStatus.Active ? now : member.JoinedAt;
            member.LastSeenAt = now;
            member.LeftAt = null;
            room.UpdatedAt = now;
            await db.SaveChangesAsync(cancellationToken);
            await transaction.CommitAsync(cancellationToken);

            var response = await ToVaultRoomResponseAsync(room, current.UserId, db, cancellationToken);
            if (sendRequest)
            {
                await hub.Clients.Group(GroupsFor.User(room.OwnerUserId)).SendAsync("vault.joinRequested", response, cancellationToken);
                await pushNotifications.SendEventAsync(room.OwnerUserId, "Nivra", "Solicitud de entrada a boveda", "vault_join_requested", $"nivra-vault-join-{room.Id}-{current.UserId}", new Dictionary<string, string>
                {
                    ["roomId"] = room.Id, ["userId"] = current.UserId
                }, cancellationToken);
            }
            else if (nextStatus == VaultMemberStatus.Active)
            {
                await NotifyUsers(hub, await VaultRoomAudienceAsync(db, room.Id, cancellationToken), "vault.approved", response);
            }
            return Results.Ok(response);
        })).RequireRateLimiting("auth");

        group.MapPost("/{roomId}/members/{memberUserId}/approve", (string roomId, string memberUserId, HttpContext http, NivraDbContext db, TimeProvider timeProvider, IHubContext<NivraHub> hub, PushNotificationService pushNotifications, CancellationToken cancellationToken) => CallCoordination.RunAsync<IResult>(db, async () =>
        {
            var current = http.GetCurrentUser();
            if (current is null)
            {
                return Results.Unauthorized();
            }

            await using var transaction = await CallCoordination.LockAsync(db, "vault-room:" + roomId, cancellationToken);
            var now = timeProvider.GetUtcNow();
            var room = await db.VaultRooms.FirstOrDefaultAsync(candidate => candidate.Id == roomId && candidate.ClosedAt == null && (candidate.ExpiresAt == null || candidate.ExpiresAt > now), cancellationToken);
            if (room is null || room.OwnerUserId != current.UserId)
            {
                return Results.NotFound();
            }

            var member = await db.VaultRoomMembers.FirstOrDefaultAsync(candidate => candidate.VaultRoomId == roomId && candidate.UserId == memberUserId, cancellationToken);
            if (member is null || member.Status != VaultMemberStatus.Waiting)
            {
                return Results.NotFound();
            }

            member.Status = VaultMemberStatus.Active;
            member.JoinedAt = now;
            member.LastSeenAt = now;
            room.UpdatedAt = now;
            await db.SaveChangesAsync(cancellationToken);
            await transaction.CommitAsync(cancellationToken);

            var response = await ToVaultRoomResponseAsync(room, current.UserId, db, cancellationToken);
            await hub.Clients.Group(GroupsFor.User(memberUserId)).SendAsync("vault.approved", response, cancellationToken);
            await pushNotifications.SendEventAsync(memberUserId, "Nivra", "Entrada a boveda aprobada", "vault_approved", $"nivra-vault-{room.Id}", new Dictionary<string, string>
            {
                ["roomId"] = room.Id,
                ["ownerUserId"] = current.UserId
            }, cancellationToken);
            return Results.Ok(response);
        }));

        group.MapPost("/{roomId}/leave", (string roomId, HttpContext http, NivraDbContext db, TimeProvider timeProvider, IHubContext<NivraHub> hub, EncryptedFileStorage storage, CancellationToken cancellationToken) => CallCoordination.RunAsync<IResult>(db, async () =>
        {
            var current = http.GetCurrentUser();
            if (current is null)
            {
                return Results.Unauthorized();
            }

            await using var transaction = await CallCoordination.LockAsync(db, "vault-room:" + roomId, cancellationToken);
            var room = await db.VaultRooms.FirstOrDefaultAsync(candidate => candidate.Id == roomId, cancellationToken);
            var member = await db.VaultRoomMembers.FirstOrDefaultAsync(candidate => candidate.VaultRoomId == roomId && candidate.UserId == current.UserId, cancellationToken);
            if (room is null || member is null)
            {
                return Results.NotFound();
            }

            var now = timeProvider.GetUtcNow();
            var wasActive = member.Status == VaultMemberStatus.Active;
            member.Status = VaultMemberStatus.Left;
            member.LeftAt = now;
            if (room.ClosedAt == null && ((room.RetentionMode == VaultRetentionMode.BurnOnExit && wasActive) || room.OwnerUserId == current.UserId))
            {
                room.ClosedAt = now;
                await BurnVaultRoomFilesAsync(db, storage, room.Id, cancellationToken);
            }

            room.UpdatedAt = now;
            await db.SaveChangesAsync(cancellationToken);
            await transaction.CommitAsync(cancellationToken);
            await NotifyUsers(hub, await VaultRoomAudienceAsync(db, room.Id, cancellationToken), "vault.left", new { roomId, userId = current.UserId, closedAt = room.ClosedAt });
            return Results.NoContent();
        }));

        group.MapGet("/{roomId}/voice-token", async Task<IResult> (string roomId, HttpContext http, NivraDbContext db, LiveKitTokenService liveKit, TimeProvider timeProvider, CancellationToken cancellationToken) =>
        {
            var current = http.GetCurrentUser();
            if (current is null)
            {
                return Results.Unauthorized();
            }

            var now = timeProvider.GetUtcNow();
            var room = await db.VaultRooms.FirstOrDefaultAsync(candidate =>
                candidate.Id == roomId &&
                candidate.ClosedAt == null &&
                (candidate.ExpiresAt == null || candidate.ExpiresAt > now),
                cancellationToken);
            if (room is null)
            {
                return Results.NotFound();
            }

            var member = await db.VaultRoomMembers.FirstOrDefaultAsync(candidate =>
                candidate.VaultRoomId == room.Id &&
                candidate.UserId == current.UserId &&
                candidate.Status == VaultMemberStatus.Active,
                cancellationToken);
            if (member is null)
            {
                return Error("vault_voice_forbidden", "Debes entrar a la sala Vault antes de unirte al audio.", StatusCodes.Status403Forbidden);
            }

            if (!liveKit.IsConfigured)
            {
                return Error("livekit_not_configured", "LiveKit no esta configurado en el servidor.", StatusCodes.Status503ServiceUnavailable);
            }

            var user = await db.Users.FirstOrDefaultAsync(candidate => candidate.Id == current.UserId && candidate.DisabledAt == null, cancellationToken);
            if (user is null)
            {
                return Results.Unauthorized();
            }

            var token = liveKit.CreateRoomToken(LiveKitTokenService.VaultVoiceRoomName(room.Id), user);
            return Results.Ok(new LiveKitRoomTokenResponse(token.ServerUrl, token.Token));
        });
    }

    private static void MapCallEndpoints(this WebApplication app)
    {
        var group = app.MapGroup("/calls");

        group.MapGet("/ice-config", (HttpContext http, Microsoft.Extensions.Options.IOptions<WebRtcOptions> options, TimeProvider clock) =>
        {
            if (http.GetCurrentUser() is not { } current) return Results.Unauthorized();

            var config = options.Value.IceConfigurationFor(current.DeviceId, clock.GetUtcNow());
            if (config.RelayOnly && config.IceServers.Count == 0)
            {
                http.Response.Headers.RetryAfter = "30";
                return Results.Json(new { code = "call_relay_unavailable", message = "La conexión privada de llamadas todavía no está disponible. Intenta de nuevo en un momento." }, statusCode: 503);
            }
            return Results.Ok(config);
        });

        static async Task<IResult> RoomToken(string groupId, HttpContext http, INivraStore store, NivraDbContext db, LiveKitTokenService liveKit, CancellationToken cancellationToken)
        {
            var current = http.GetCurrentUser();
            if (current is null)
            {
                return Results.Unauthorized();
            }

            if (string.IsNullOrWhiteSpace(groupId))
            {
                return Error("invalid_group", "El grupo es obligatorio.");
            }

            var conversation = await store.GetConversationAsync(groupId, cancellationToken);
            if (conversation is null || conversation.Type != ConversationType.Group ||
                !conversation.Participants.Any(participant => participant.UserId == current.UserId && participant.RemovedAt is null))
            {
                return Results.NotFound();
            }

            var activeCall = await CallCoordination.FindActiveGroupCallAsync(db, groupId, cancellationToken);
            if (activeCall is null || !activeCall.ParticipantUserIds.Contains(current.UserId)) return Results.NotFound();
            if (activeCall.MediaEncryption != "livekit-e2ee-v1") return Results.NotFound();
            if (await ContactBlockPolicy.BlocksCallAsync(db, activeCall, cancellationToken))
                return Error("communication_unavailable", "Esta llamada ya no está disponible.", StatusCodes.Status403Forbidden);
            var clientSessionId = http.Request.Query["clientSessionId"].FirstOrDefault();
            if (!CallCoordination.IsOwner(activeCall, current.UserId, current.DeviceId, clientSessionId)) return CallOwnedElsewhere();

            if (!liveKit.IsConfigured)
            {
                return Error("livekit_not_configured", "LiveKit no esta configurado en el servidor.", StatusCodes.Status503ServiceUnavailable);
            }

            var user = await store.GetUserAsync(current.UserId, cancellationToken);
            if (user is null || user.DisabledAt is not null)
            {
                return Results.Unauthorized();
            }

            http.Response.Headers.CacheControl = "no-store";
            var token = liveKit.CreateRoomToken(LiveKitTokenService.CallRoomName(activeCall.Id), user);
            return Results.Ok(new LiveKitRoomTokenResponse(token.ServerUrl, token.Token));
        }

        group.MapGet("/room-token/{groupId}", RoomToken);
        app.MapGet("/api/calls/room-token/{groupId}", RoomToken);

        group.MapGet("/{callId}/room-token", async Task<IResult> (string callId, HttpContext http, INivraStore store, NivraDbContext db, LiveKitTokenService liveKit, CancellationToken cancellationToken) =>
        {
            var current = http.GetCurrentUser();
            if (current is null)
            {
                return Results.Unauthorized();
            }

            var call = await store.GetCallAsync(callId, cancellationToken);
            if (call is null ||
                !call.ParticipantUserIds.Contains(current.UserId) ||
                call.Status == CallStatus.Ended ||
                call.EndedAt is not null)
            {
                return Results.NotFound();
            }

            if (await ContactBlockPolicy.BlocksCallAsync(db, call, cancellationToken))
                return Error("communication_unavailable", "Esta llamada ya no está disponible.", StatusCodes.Status403Forbidden);
            var roomConversation = call.ConversationId is null ? null : await store.GetConversationAsync(call.ConversationId, cancellationToken);
            if (!CallCoordination.UsesLiveKit(call, roomConversation) || call.MediaEncryption != "livekit-e2ee-v1") return Results.NotFound();
            if (roomConversation?.Type == ConversationType.Group &&
                !roomConversation.Participants.Any(participant => participant.UserId == current.UserId && participant.RemovedAt is null)) return Results.NotFound();

            if (!liveKit.IsConfigured)
            {
                return Error("livekit_not_configured", "LiveKit no esta configurado en el servidor.", StatusCodes.Status503ServiceUnavailable);
            }

            var user = await store.GetUserAsync(current.UserId, cancellationToken);
            if (user is null || user.DisabledAt is not null)
            {
                return Results.Unauthorized();
            }

            if (!CallCoordination.IsOwner(call, current.UserId, current.DeviceId, http.Request.Query["clientSessionId"].FirstOrDefault())) return CallOwnedElsewhere();
            http.Response.Headers.CacheControl = "no-store";
            var token = liveKit.CreateRoomToken(LiveKitTokenService.CallRoomName(call.Id), user);
            return Results.Ok(new LiveKitRoomTokenResponse(token.ServerUrl, token.Token));
        });

        group.MapPost("/start", async Task<IResult> (StartCallRequest request, HttpContext http, INivraStore store, NivraDbContext db, TimeProvider timeProvider, IHubContext<NivraHub> hub, CallNotificationDispatch notifications, LiveKitTokenService liveKit, CancellationToken cancellationToken) => await CallCoordination.RunAsync<IResult>(db, async () =>
        {
            var current = http.GetCurrentUser();
            if (current is null)
            {
                return Results.Unauthorized();
            }

            if (request.ClientProtocol < 2) return Error("client_upgrade_required", "Actualiza Nivra para usar llamadas seguras.", StatusCodes.Status426UpgradeRequired);
            if (request.MediaEncryption is not null && request.MediaEncryption != "livekit-e2ee-v1") return Error("invalid_media_encryption", "El modo de cifrado de llamada no es válido.");
            if (!CallCoordination.IsValidSessionId(request.ClientSessionId) || !Enum.IsDefined(request.Type))
            {
                return Error("invalid_call", "La sesión o el tipo de llamada no es válido.");
            }
            var participants = (request.ParticipantUserIds ?? [])
                .Append(current.UserId)
                .Distinct(StringComparer.Ordinal)
                .ToHashSet(StringComparer.Ordinal);

            var isGroupConversation = false;
            ConversationRecord? conversation = null;
            if (request.ConversationId is not null)
            {
                conversation = await store.GetConversationAsync(request.ConversationId, cancellationToken);
                if (conversation is null || !conversation.Participants.Any(participant => participant.UserId == current.UserId && participant.RemovedAt is null))
                {
                    return Results.NotFound();
                }

                participants = conversation.Participants
                    .Where(participant => participant.RemovedAt is null)
                    .Select(participant => participant.UserId)
                    .ToHashSet(StringComparer.Ordinal);
                isGroupConversation = conversation.Type == ConversationType.Group;
            }

            if (participants.Count < 2 || !await store.UsersExistAsync(participants, cancellationToken))
            {
                return Error("invalid_call", "La llamada necesita al menos dos usuarios validos.");
            }
            if ((isGroupConversation || participants.Count > 2) && request.MediaEncryption != "livekit-e2ee-v1") return Error("media_encryption_required", "Las salas grupales requieren cifrado de extremo a extremo.", StatusCodes.Status409Conflict);
            if ((isGroupConversation || participants.Count > 2) && !liveKit.IsConfigured)
            {
                return Error("livekit_not_configured", "Las llamadas grupales requieren LiveKit configurado en el servidor.", StatusCodes.Status503ServiceUnavailable);
            }

            if (!isGroupConversation && participants.Count == 2 &&
                await ContactBlockPolicy.BetweenAsync(db, participants.First(), participants.Last(), cancellationToken))
                return Error("communication_unavailable", "No se puede iniciar esta llamada. Revisa tus contactos bloqueados.", StatusCodes.Status403Forbidden);

            // Both HTTP and SignalR creation use this database lock; concurrent starts reuse one group room.
            await using var transaction = await CallCoordination.LockAsync(db,
                isGroupConversation ? $"group-call:{request.ConversationId}" : $"call-start:{current.UserId}:{current.DeviceId}:{request.ClientSessionId}", cancellationToken);
            if (!isGroupConversation && participants.Count == 2)
            {
                await ContactBlockPolicy.LockWithinTransactionAsync(db, participants.First(), participants.Last(), cancellationToken);
                if (await ContactBlockPolicy.BetweenAsync(db, participants.First(), participants.Last(), cancellationToken))
                    return Error("communication_unavailable", "No se puede iniciar esta llamada.", StatusCodes.Status403Forbidden);
            }
            if (isGroupConversation)
            {
                var existing = await CallCoordination.FindActiveGroupCallAsync(db, request.ConversationId!, cancellationToken);
                if (existing is not null)
                {
                    await transaction.CommitAsync(cancellationToken);
                    return Results.Ok(ToCallResponse(existing));
                }
            }
            var call = new CallSession
            {
                Id = NivraIds.NewId("cal"),
                ConversationId = request.ConversationId,
                InitiatorUserId = current.UserId,
                InitiatorDeviceId = current.DeviceId,
                InitiatorSessionId = request.ClientSessionId,
                MediaEncryption = request.MediaEncryption,
                Type = request.Type,
                Status = CallStatus.Ringing,
                ParticipantUserIds = participants,
                StartedAt = timeProvider.GetUtcNow()
            };
            CallCoordination.TryClaim(call, current.UserId, current.DeviceId, request.ClientSessionId);
            if (!isGroupConversation && participants.Count == 2 && request.SupportsEncryptedRelay && liveKit.IsConfigured)
                call.ParticipantSessions[current.UserId] = call.ParticipantSessions[current.UserId] with { SupportsEncryptedRelay = true };

            CallPushOutbox.Enqueue(db, call);
            var firstContact = RevealDirect(conversation);
            await store.AddCallAsync(call, cancellationToken);
            await transaction.CommitAsync(cancellationToken);
            var response = ToCallResponse(call);
            await notifications.SendToUsersAsync(hub.Clients, participants, call.Id, "call.started", response, cancellationToken);

            if (firstContact is not null)
                await NotifyFirstContactAsync(firstContact, conversation, store, hub.Clients, http.RequestServices.GetRequiredService<ILoggerFactory>().CreateLogger("DirectConversations"));
            return Results.Created($"/calls/{call.Id}", response);
        }));

        static Task<IResult> ClaimOrResume(string callId, CallSessionRequest request, HttpContext http, INivraStore store, NivraDbContext db, IHubContext<NivraHub> hub, CallNotificationDispatch notifications, TimeProvider timeProvider, CancellationToken cancellationToken) => CallCoordination.RunAsync<IResult>(db, async () =>
        {
            var current = http.GetCurrentUser();
            if (current is null) return Results.Unauthorized();
            if (!CallCoordination.IsValidSessionId(request.ClientSessionId)) return Error("invalid_call_session", "La sesión de llamada no es válida.");
            await using var transaction = await CallCoordination.LockAsync(db, $"call:{callId}", cancellationToken);
            var call = await store.GetCallAsync(callId, cancellationToken);
            if (call is null) return Results.NotFound();
            var claimConversation = call.ConversationId is null ? null : await store.GetConversationAsync(call.ConversationId, cancellationToken);
            if (claimConversation?.Type == ConversationType.Group &&
                !claimConversation.Participants.Any(participant => participant.UserId == current.UserId && participant.RemovedAt is null)) return Results.NotFound();
            if (!call.ParticipantUserIds.Contains(current.UserId))
            {
                var conversation = call.ConversationId is null ? null : await store.GetConversationAsync(call.ConversationId, cancellationToken);
                if (conversation?.Type != ConversationType.Group || !conversation.Participants.Any(participant => participant.UserId == current.UserId && participant.RemovedAt is null)) return Results.NotFound();
                call.ParticipantUserIds.Add(current.UserId);
            }
            if (claimConversation?.Type != ConversationType.Group && call.ParticipantUserIds.Count == 2)
            {
                var directPair = call.ParticipantUserIds.ToArray();
                await ContactBlockPolicy.LockWithinTransactionAsync(db, directPair[0], directPair[1], cancellationToken);
            }
            if (await ContactBlockPolicy.BlocksCallAsync(db, call, cancellationToken))
                return Error("communication_unavailable", "Esta llamada ya no está disponible.", StatusCodes.Status403Forbidden);
            if (call.EndedAt is not null || call.Status == CallStatus.Ended ||
                CallPushOutbox.ShouldExpire(call, timeProvider.GetUtcNow(), CallCoordination.UsesLiveKit(call, claimConversation)))
                return Error("call_ended", "La llamada ya finalizó.", StatusCodes.Status409Conflict);
            var resume = http.Request.Path.Value?.EndsWith("/resume", StringComparison.Ordinal) == true;
            var usingRelay = CallCoordination.DirectRelayActive(call);
            if (usingRelay && resume && !request.SupportsEncryptedRelay)
                return Error("encrypted_relay_required", "Este equipo no admite la conexión cifrada de esta llamada.", StatusCodes.Status409Conflict);
            var claimed = resume
                ? CallCoordination.TryResume(call, current.UserId, current.DeviceId, request.ClientSessionId)
                : CallCoordination.TryClaim(call, current.UserId, current.DeviceId, request.ClientSessionId);
            if (!claimed) return CallOwnedElsewhere();
            if (request.SupportsEncryptedRelay && claimConversation?.Type != ConversationType.Group && call.ParticipantUserIds.Count == 2)
                call.ParticipantSessions[current.UserId] = call.ParticipantSessions[current.UserId] with {
                    SupportsEncryptedRelay = true, EncryptedRelayActive = usingRelay
                };
            if (current.UserId != call.InitiatorUserId || call.ParticipantSessions.Count > 1) call.Status = CallStatus.Active;
            await store.SaveChangesAsync(cancellationToken);
            await CallPushOutbox.AcknowledgeAsync(db, call.Id, current.UserId, current.DeviceId, timeProvider.GetUtcNow(), cancellationToken);
            await transaction.CommitAsync(cancellationToken);
            await notifications.SendToUsersAsync(hub.Clients, [current.UserId], callId, "call_answered_elsewhere", new
            {
                callId,
                answeredByUserId = current.UserId,
                answeredByDeviceId = current.DeviceId,
                answeredBySessionId = request.ClientSessionId,
                at = timeProvider.GetUtcNow()
            }, cancellationToken);
            var response = ToCallResponse(call);
            await notifications.SendToUsersAsync(hub.Clients, call.ParticipantUserIds, callId, "call.updated", response, cancellationToken);
            return Results.Ok(response);
        });
        group.MapPost("/{callId}/claim", ClaimOrResume);
        group.MapPost("/{callId}/resume", ClaimOrResume);

        group.MapPost("/{callId}/upgrade-to-livekit", async Task<IResult> (string callId, CallSessionRequest request,
            HttpContext http, INivraStore store, NivraDbContext db, IHubContext<NivraHub> hub,
            CallNotificationDispatch notifications, LiveKitTokenService liveKit, CancellationToken cancellationToken) =>
            await CallCoordination.RunAsync<IResult>(db, async () =>
        {
            var current = http.GetCurrentUser();
            if (current is null) return Results.Unauthorized();
            await using var transaction = await CallCoordination.LockAsync(db, $"call:{callId}", cancellationToken);
            var call = await store.GetCallAsync(callId, cancellationToken);
            if (call is null || current.UserId != call.InitiatorUserId || call.ParticipantUserIds.Count != 2 ||
                !call.ParticipantUserIds.Contains(current.UserId) ||
                await db.Conversations.AnyAsync(c => c.Id == call.ConversationId && c.Type == ConversationType.Group, cancellationToken))
                return Results.NotFound();
            if (!CallCoordination.IsOwner(call, current.UserId, current.DeviceId, request.ClientSessionId)) return CallOwnedElsewhere();
            if (!liveKit.IsConfigured)
                return Error("livekit_not_configured", "La ruta alternativa no está disponible.", StatusCodes.Status503ServiceUnavailable);
            var pair = call.ParticipantUserIds.ToArray();
            await ContactBlockPolicy.LockWithinTransactionAsync(db, pair[0], pair[1], cancellationToken);
            if (await ContactBlockPolicy.BetweenAsync(db, pair[0], pair[1], cancellationToken))
                return Error("communication_unavailable", "Esta llamada ya no está disponible.", StatusCodes.Status403Forbidden);
            var active = CallCoordination.DirectRelayActive(call);
            if (!CallCoordination.TryUpgradeDirect(call, current.UserId, current.DeviceId, request.ClientSessionId))
                return Error("relay_unavailable", "La llamada no admite el cambio de conexión.", StatusCodes.Status409Conflict);
            if (!active) await store.SaveChangesAsync(cancellationToken);
            await transaction.CommitAsync(cancellationToken);
            var response = ToCallResponse(call);
            if (!active) await notifications.SendToUsersAsync(hub.Clients, call.ParticipantUserIds, callId, "call.updated", response, cancellationToken);
            return Results.Ok(response);
        }));

        group.MapGet("/active/{conversationId}", async Task<IResult> (string conversationId, HttpContext http, INivraStore store, NivraDbContext db, CancellationToken cancellationToken) =>
        {
            var current = http.GetCurrentUser();
            if (current is null)
            {
                return Results.Unauthorized();
            }

            if (string.IsNullOrWhiteSpace(conversationId))
            {
                return Error("invalid_conversation", "La conversacion es obligatoria.");
            }

            var conversation = await store.GetConversationAsync(conversationId, cancellationToken);
            if (conversation is null ||
                conversation.Type != ConversationType.Group ||
                !conversation.Participants.Any(participant => participant.UserId == current.UserId && participant.RemovedAt is null))
            {
                return Results.NotFound();
            }

            var call = await db.Calls
                .AsNoTracking()
                .Where(item => item.ConversationId == conversationId && item.EndedAt == null && item.Status != CallStatus.Ended)
                .OrderByDescending(item => item.StartedAt)
                .FirstOrDefaultAsync(cancellationToken);

            return call is null
                ? Results.NoContent()
                : Results.Ok(ToCallResponse(call));
        });

        group.MapGet("/{callId}", async Task<IResult> (string callId, HttpContext http, INivraStore store, NivraDbContext db, CancellationToken cancellationToken) =>
        {
            var current = http.GetCurrentUser();
            if (current is null)
            {
                return Results.Unauthorized();
            }

            var call = await store.GetCallAsync(callId, cancellationToken);
            if (call is null || !call.ParticipantUserIds.Contains(current.UserId) ||
                await CallCoordination.HasRemovedGroupParticipantAsync(db, call.ConversationId, current.UserId, cancellationToken))
            {
                return Results.NotFound();
            }

            return Results.Ok(ToCallResponse(call));
        });

        group.MapGet("/{callId}/signals", async Task<IResult> (string callId, HttpContext http, INivraStore store, NivraDbContext db, TimeProvider timeProvider, CancellationToken cancellationToken) =>
        {
            var current = http.GetCurrentUser();
            if (current is null)
            {
                return Results.Unauthorized();
            }

            var call = await store.GetCallAsync(callId, cancellationToken);
            if (call is null || !call.ParticipantUserIds.Contains(current.UserId) ||
                await CallCoordination.HasRemovedGroupParticipantAsync(db, call.ConversationId, current.UserId, cancellationToken))
            {
                return Results.NotFound();
            }

            var clientSessionId = http.Request.Query["clientSessionId"].FirstOrDefault();
            if (call.ParticipantSessions.ContainsKey(current.UserId) && !CallCoordination.IsOwner(call, current.UserId, current.DeviceId, clientSessionId)) return CallOwnedElsewhere();
            http.Response.Headers.CacheControl = "no-store";
            var signalRecords = await CallSignalReplay.ReadAsync(db, callId, current.UserId, current.DeviceId,
                clientSessionId, timeProvider.GetUtcNow(), cancellationToken);
            var signals = signalRecords
                .OrderBy(signal => signal.CreatedAt)
                .ThenBy(signal => signal.Id)
                .Select(signal => new CallSignalResponse(
                    signal.Id,
                    signal.CallId,
                    signal.FromUserId,
                    signal.FromDeviceId,
                    signal.SignalType,
                    signal.PayloadCiphertext,
                    signal.CreatedAt,
                    signal.FromClientSessionId,
                    signal.TargetDeviceId,
                    signal.TargetClientSessionId))
                .ToList();
            return Results.Ok(signals);
        });

        group.MapPost("/{callId}/signal", async Task<IResult> (string callId, CallSignalRequest request, HttpContext http, INivraStore store, NivraDbContext db, TimeProvider timeProvider, IHubContext<NivraHub> hub, CallNotificationDispatch notifications, CancellationToken cancellationToken) => await CallCoordination.RunAsync<IResult>(db, async () =>
        {
            var current = http.GetCurrentUser();
            if (current is null)
            {
                return Results.Unauthorized();
            }

            if (!CallCoordination.IsValidSessionId(request.ClientSessionId)) return Error("invalid_call_session", "La sesión de llamada no es válida.");
            await using var transaction = await CallCoordination.LockAsync(db, $"call:{callId}", cancellationToken);
            var call = await store.GetCallAsync(callId, cancellationToken);
            if (call is null ||
                !call.ParticipantUserIds.Contains(current.UserId) ||
                !call.ParticipantUserIds.Contains(request.TargetUserId) ||
                await CallCoordination.HasRemovedGroupParticipantAsync(db, call.ConversationId, current.UserId, cancellationToken, request.TargetUserId))
            {
                return Results.NotFound();
            }

            if (call.Status == CallStatus.Ended || call.EndedAt is not null)
            {
                return Error("call_ended", "La llamada ya finalizo.", StatusCodes.Status409Conflict);
            }

            var signalType = request.SignalType?.Trim().ToLowerInvariant();
            var allowedSignalTypes = new HashSet<string>(StringComparer.Ordinal)
            {
                "accepted",
                "declined",
                "busy",
                "left",
                "offer",
                "answer",
                "ice",
                "ice-restart-request",
                "renegotiate-request",
                "muted",
                "camera",
                "screen",
                "media-mode",
                "media-key-request",
                "media-key",
                "media-key-ready"
            };
            if (string.IsNullOrWhiteSpace(signalType) ||
                !allowedSignalTypes.Contains(signalType) ||
                string.IsNullOrWhiteSpace(request.PayloadCiphertext) ||
                request.PayloadCiphertext.Length > 256_000)
            {
                return Error("invalid_call_signal", "La señal de llamada no es válida.");
            }

            var now = timeProvider.GetUtcNow();
            if (signalType is "accepted" or "answer" && CallPushOutbox.ShouldExpire(call, now) && call.ParticipantUserIds.Count == 2 &&
                !await db.Conversations.AnyAsync(conversation => conversation.Id == call.ConversationId && conversation.Type == ConversationType.Group, cancellationToken))
                return Error("call_ended", "La llamada ya finalizó.", StatusCodes.Status409Conflict);
            if (signalType is not ("declined" or "busy" or "left") && await ContactBlockPolicy.BlocksCallAsync(db, call, cancellationToken))
                return Error("communication_unavailable", "Esta llamada ya no está disponible.", StatusCodes.Status403Forbidden);
            // Even decline, ICE and timeout-related signals from a losing session must not reach the active peer.
            if (!CallCoordination.TryAuthorizeSignal(call, current.UserId, current.DeviceId, request.ClientSessionId, signalType)) return CallOwnedElsewhere();
            if (signalType is "accepted" or "answer")
            {
                call.Status = CallStatus.Active;
            }

            call.ParticipantSessions.TryGetValue(request.TargetUserId, out var targetSession);
            if (signalType.StartsWith("media-key", StringComparison.Ordinal) &&
                (call.MediaEncryption != "livekit-e2ee-v1" || targetSession is null))
            {
                return Error("media_key_target_inactive", "El destinatario debe unirse con una sesión de cifrado compatible.", StatusCodes.Status409Conflict);
            }
            var signal = new CallSignalRecord
            {
                Id = NivraIds.NewId("csg"),
                CallId = callId,
                FromUserId = current.UserId,
                FromDeviceId = current.DeviceId,
                FromClientSessionId = request.ClientSessionId,
                TargetUserId = request.TargetUserId,
                TargetDeviceId = targetSession?.DeviceId,
                TargetClientSessionId = targetSession?.ClientSessionId,
                SignalType = signalType,
                PayloadCiphertext = request.PayloadCiphertext,
                CreatedAt = now,
                ExpiresAt = now.AddMinutes(10)
            };
            db.CallSignals.Add(signal);
            await store.SaveChangesAsync(cancellationToken);
            if (signalType is "accepted" or "answer")
                await CallPushOutbox.AcknowledgeAsync(db, call.Id, current.UserId, current.DeviceId, now, cancellationToken);
            await transaction.CommitAsync(cancellationToken);
            var recipientGroup = targetSession is null ? GroupsFor.User(request.TargetUserId) : GroupsFor.Device(targetSession.DeviceId);
            await notifications.SendAsync(callId, "call.signal", token => hub.Clients.Group(recipientGroup).SendAsync("call.signal", new
            {
                signalId = signal.Id,
                callId,
                fromUserId = current.UserId,
                fromDeviceId = current.DeviceId,
                fromClientSessionId = request.ClientSessionId,
                targetDeviceId = signal.TargetDeviceId,
                targetClientSessionId = signal.TargetClientSessionId,
                signalType = signal.SignalType,
                payloadCiphertext = signal.PayloadCiphertext,
                createdAt = signal.CreatedAt
            }, token), cancellationToken);
            if (signalType == "accepted")
            {
                await notifications.SendToUsersAsync(hub.Clients, [current.UserId], callId, "call_answered_elsewhere", new
                {
                    callId,
                    answeredByUserId = current.UserId,
                    answeredByDeviceId = current.DeviceId,
                    answeredBySessionId = request.ClientSessionId,
                    at = now
                }, cancellationToken);
            }

            return Results.Accepted(value: new { signalId = signal.Id, createdAt = signal.CreatedAt });
        }));

        group.MapPatch("/{callId}/type", async Task<IResult> (string callId, UpdateCallTypeRequest request, HttpContext http, INivraStore store, NivraDbContext db, IHubContext<NivraHub> hub, CallNotificationDispatch notifications, CancellationToken cancellationToken) => await CallCoordination.RunAsync<IResult>(db, async () =>
        {
            var current = http.GetCurrentUser();
            if (current is null)
            {
                return Results.Unauthorized();
            }

            await using var transaction = await CallCoordination.LockAsync(db, $"call:{callId}", cancellationToken);
            var call = await store.GetCallAsync(callId, cancellationToken);
            if (call is null || !call.ParticipantUserIds.Contains(current.UserId) ||
                await CallCoordination.HasRemovedGroupParticipantAsync(db, call.ConversationId, current.UserId, cancellationToken))
            {
                return Results.NotFound();
            }

            if (call.Status == CallStatus.Ended || call.EndedAt is not null)
            {
                return Error("call_ended", "La llamada ya finalizo.", StatusCodes.Status409Conflict);
            }

            if (!CallCoordination.IsOwner(call, current.UserId, current.DeviceId, request.ClientSessionId)) return CallOwnedElsewhere();
            if (request.Type != CallType.Video)
            {
                return Error("invalid_call_type", "Una llamada activa solo puede ampliarse a video.");
            }

            if (call.Type != request.Type)
            {
                call.Type = request.Type;
                await store.SaveChangesAsync(cancellationToken);
            }

            await transaction.CommitAsync(cancellationToken);
            var response = ToCallResponse(call);
            await notifications.SendToUsersAsync(hub.Clients, call.ParticipantUserIds, callId, "call.updated", response, cancellationToken);
            return Results.Ok(response);
        }));

        group.MapPost("/{callId}/invite", async Task<IResult> (string callId, InviteCallParticipantRequest request, HttpContext http, INivraStore store, NivraDbContext db, IHubContext<NivraHub> hub, CallNotificationDispatch notifications, PushNotificationService pushNotifications, LiveKitTokenService liveKit, CancellationToken cancellationToken) => await CallCoordination.RunAsync<IResult>(db, async () =>
        {
            var current = http.GetCurrentUser();
            if (current is null)
            {
                return Results.Unauthorized();
            }

            var targetUserId = request.UserId?.Trim();
            if (string.IsNullOrWhiteSpace(targetUserId) || targetUserId == current.UserId)
            {
                return Error("invalid_participant", "Selecciona un contacto valido.");
            }

            await using var transaction = await CallCoordination.LockAsync(db, $"call:{callId}", cancellationToken);
            var call = await store.GetCallAsync(callId, cancellationToken);
            if (call is null || !call.ParticipantUserIds.Contains(current.UserId) ||
                await CallCoordination.HasRemovedGroupParticipantAsync(db, call.ConversationId, current.UserId, cancellationToken, targetUserId))
            {
                return Results.NotFound();
            }

            if (call.Status == CallStatus.Ended || call.EndedAt is not null)
            {
                return Error("call_ended", "La llamada ya finalizo.", StatusCodes.Status409Conflict);
            }

            if (!await store.UserExistsAsync(targetUserId, cancellationToken))
            {
                return Error("invalid_participant", "Ese usuario no existe.");
            }

            if (!CallCoordination.IsOwner(call, current.UserId, current.DeviceId, request.ClientSessionId)) return CallOwnedElsewhere();
            var isNewParticipant = !call.ParticipantUserIds.Contains(targetUserId, StringComparer.Ordinal);
            if (isNewParticipant && call.ParticipantUserIds.Count >= 2 && call.MediaEncryption != "livekit-e2ee-v1") return Error("media_encryption_required", "Inicia una llamada nueva con cifrado grupal antes de invitar a más participantes.", StatusCodes.Status409Conflict);
            if (isNewParticipant && call.ParticipantUserIds.Count >= 2 && !liveKit.IsConfigured)
            {
                return Error("livekit_not_configured", "Configura LiveKit antes de convertir la llamada en grupal.", StatusCodes.Status503ServiceUnavailable);
            }

            if (isNewParticipant)
            {
                call.ParticipantUserIds.Add(targetUserId);
            }
            if (call.Status == CallStatus.Ringing)
            {
                call.Status = CallStatus.Active;
            }
            await store.SaveChangesAsync(cancellationToken);

            await transaction.CommitAsync(cancellationToken);
            var response = ToCallResponse(call);
            await notifications.SendToUsersAsync(hub.Clients, [targetUserId], callId, "call.started", response, cancellationToken);
            await notifications.SendToUsersAsync(hub.Clients, [targetUserId], callId, "incomingCall", response, cancellationToken);
            await notifications.SendToUsersAsync(hub.Clients, call.ParticipantUserIds.Where(userId => userId != targetUserId), callId, "group.call.started", response, cancellationToken);
            await notifications.SendAsync(callId, "incoming_call push", async token =>
            {
                var callerName = await GetCallerNameAsync(store, current.UserId, token);
                await pushNotifications.SendIncomingCallAsync(targetUserId, call.ConversationId, callId, current.UserId, callerName, call.Type, token);
            }, cancellationToken);
            return Results.Ok(response);
        }));

        static Task<IResult> EndOrLeave(string callId, CallSessionRequest request, HttpContext http, INivraStore store, NivraDbContext db, TimeProvider timeProvider, IHubContext<NivraHub> hub, CallNotificationDispatch notifications, PushNotificationService pushNotifications, CancellationToken cancellationToken) => CallCoordination.RunAsync<IResult>(db, async () =>
        {
            var current = http.GetCurrentUser();
            if (current is null)
            {
                return Results.Unauthorized();
            }

            await using var transaction = await CallCoordination.LockAsync(db, $"call:{callId}", cancellationToken);
            var call = await store.GetCallAsync(callId, cancellationToken);
            if (call is null || !call.ParticipantUserIds.Contains(current.UserId))
            {
                return Results.NotFound();
            }

            if (call.Status == CallStatus.Ended || call.EndedAt is not null) return Results.Ok(ToCallResponse(call));
            if (request.Reason == "timeout")
            {
                if (!CallCoordination.IsOwner(call, current.UserId, current.DeviceId, request.ClientSessionId)) return CallOwnedElsewhere();
                // An answer and an unanswered timer can arrive together. The same call lock decides the winner.
                if (CallCoordination.ShouldIgnoreTimeout(call, current.UserId)) return Results.Ok(ToCallResponse(call));
            }
            var conversation = call.ConversationId is null ? null : await store.GetConversationAsync(call.ConversationId, cancellationToken);
            var isGroup = conversation?.Type == ConversationType.Group || call.ParticipantUserIds.Count > 2;
            if (request.Reason == "end-for-all")
            {
                if (conversation?.Type == ConversationType.Group &&
                    !conversation.Participants.Any(participant => participant.UserId == current.UserId && participant.RemovedAt is null)) return Results.NotFound();
                if (!isGroup || !CallCoordination.TryEndForAll(call, current.UserId, current.DeviceId, request.ClientSessionId, timeProvider.GetUtcNow()))
                    return Error("call_end_forbidden", "Solo quien inició la sala puede finalizarla para todos desde su sesión activa.", StatusCodes.Status403Forbidden);
            }
            else if (!CallCoordination.TryLeave(call, current.UserId, current.DeviceId, request.ClientSessionId, isGroup, timeProvider.GetUtcNow())) return CallOwnedElsewhere();
            var ended = call.Status == CallStatus.Ended;
            await store.SaveChangesAsync(cancellationToken);
            await transaction.CommitAsync(cancellationToken);
            var response = ToCallResponse(call);
            await notifications.SendToUsersAsync(hub.Clients, call.ParticipantUserIds, callId, ended ? "call.ended" : "call.updated", response, cancellationToken);
            foreach (var userId in ended ? call.ParticipantUserIds.Distinct(StringComparer.Ordinal) : Enumerable.Empty<string>())
            {
                await notifications.SendAsync(callId, "end_call push", token =>
                    pushNotifications.SendCallEndedAsync(userId, call.ConversationId, callId, current.UserId, call.Type, token), cancellationToken);
            }

            return Results.Ok(response);
        });
        group.MapPost("/{callId}/end", EndOrLeave);
        group.MapPost("/{callId}/leave", EndOrLeave);
    }

    private static void MapPrivacyEndpoints(this WebApplication app)
    {
        app.MapGet("/privacy", async Task<IResult> (HttpContext http, INivraStore store, CancellationToken cancellationToken) =>
        {
            var current = http.GetCurrentUser();
            if (current is null)
            {
                return Results.Unauthorized();
            }

            var user = await store.GetUserAsync(current.UserId, cancellationToken);
            return user is null ? Results.Unauthorized() : Results.Ok(user.PrivacySettings);
        });

        app.MapPatch("/privacy", async Task<IResult> (PatchPrivacyRequest request, HttpContext http, INivraStore store, NivraDbContext db, TimeProvider timeProvider, IHubContext<NivraHub> hub, CancellationToken cancellationToken) =>
        {
            var current = http.GetCurrentUser();
            if (current is null)
            {
                return Results.Unauthorized();
            }

            var user = await store.GetUserAsync(current.UserId, cancellationToken);
            if (user is null)
            {
                return Results.Unauthorized();
            }

            ApplyPrivacyPatch(user.PrivacySettings, request);
            user.UpdatedAt = timeProvider.GetUtcNow();
            await store.SaveChangesAsync(cancellationToken);
            var records = await store.ConversationsForUserAsync(current.UserId, cancellationToken);
            var conversations = await ToConversationResponsesAsync(records, store, cancellationToken);
            foreach (var (record, response) in records.Zip(conversations))
                await NotifyGroupMembersAsync(hub, record, "conversation.updated", response, cancellationToken);
            await NotifyProfileUpdatedAsync(db, hub, current.UserId, cancellationToken);
            return Results.Ok(user.PrivacySettings);
        });
    }

    private static void MapNotificationEndpoints(this WebApplication app)
    {
        var group = app.MapGroup("/push-tokens");

        group.MapGet("/web-config", (IConfiguration configuration, PushNotificationService pushNotifications) =>
        {
            return Results.Ok(FirebaseWebConfig(configuration, pushNotifications.StandardWebPushPublicKey));
        });

        group.MapPost("/", async Task<IResult> (RegisterPushTokenRequest request, HttpContext http, INivraStore store, TokenService tokenService, PushNotificationService pushNotifications, TimeProvider timeProvider, CancellationToken cancellationToken) =>
        {
            var current = http.GetCurrentUser();
            if (current is null)
            {
                return Results.Unauthorized();
            }

            if (string.IsNullOrWhiteSpace(request.Provider) || string.IsNullOrWhiteSpace(request.Token))
            {
                return Error("invalid_push_token", "provider y token son obligatorios.");
            }

            var push = new PushTokenRecord
            {
                Id = NivraIds.NewId("psh"),
                UserId = current.UserId,
                DeviceId = current.DeviceId,
                Provider = request.Provider.Trim(),
                TokenHash = tokenService.HashOpaqueToken(request.Token.Trim()),
                TokenCiphertext = pushNotifications.ProtectToken(request.Token.Trim()),
                CreatedAt = timeProvider.GetUtcNow()
            };

            await store.AddPushTokenAsync(push, cancellationToken);
            var stored = (await store.ActivePushTokensForUserAsync(current.UserId, cancellationToken))
                .FirstOrDefault(candidate => candidate.TokenHash == push.TokenHash && candidate.DeviceId == current.DeviceId) ?? push;
            return Results.Created($"/push-tokens/{stored.Id}", new PushTokenResponse(stored.Id, stored.Provider, stored.CreatedAt, stored.RevokedAt, pushNotifications.IsConfigured, pushNotifications.IsFcmConfigured, pushNotifications.IsWebPushConfigured));
        });

        // This narrowly scoped operation renews saved push memberships without account activation.
        // It never issues access tokens, rotates refresh credentials or extends a session.
        group.MapPost("/native-renew", async Task<IResult> (RenewNativePushTokenRequest request, INivraStore store, TokenService tokenService, PushNotificationService pushNotifications, TimeProvider timeProvider, CancellationToken cancellationToken) =>
        {
            var provider = string.IsNullOrWhiteSpace(request.Provider) ? "fcm" : request.Provider.Trim().ToLowerInvariant();
            if (string.IsNullOrWhiteSpace(request.RefreshToken) || request.RefreshToken.Length > 4096 ||
                string.IsNullOrWhiteSpace(request.UserId) || string.IsNullOrWhiteSpace(request.DeviceId) ||
                string.IsNullOrWhiteSpace(request.Token) || request.Token.Length > 32768 ||
                (provider != "fcm" && provider != "webpush"))
                return Results.Unauthorized();
            var push = new PushTokenRecord
            {
                Id = NivraIds.NewId("psh"), UserId = request.UserId, DeviceId = request.DeviceId,
                Provider = provider, TokenHash = tokenService.HashOpaqueToken(request.Token.Trim()),
                TokenCiphertext = pushNotifications.ProtectToken(request.Token.Trim()), CreatedAt = timeProvider.GetUtcNow()
            };
            if (!await store.TryRenewNativePushTokenAsync(push, tokenService.HashOpaqueToken(request.RefreshToken), cancellationToken)) return Results.Unauthorized();
            return Results.Ok(new { registered = true, fcmReady = pushNotifications.IsFcmConfigured });
        }).RequireRateLimiting("auth");

        group.MapPost("/sync-contacts", async Task<IResult> (List<string>? contactPhoneHashes, HttpContext http, NivraDbContext db, CancellationToken cancellationToken) =>
        {
            var current = http.GetCurrentUser();
            if (current is null)
            {
                return Results.Unauthorized();
            }

            var hashes = NormalizeContactHashes(contactPhoneHashes, 5000);
            await using var transaction = await db.Database.BeginTransactionAsync(cancellationToken);
            var existing = await db.UserContactHashes
                .Where(contactHash => contactHash.UserId == current.UserId)
                .ToListAsync(cancellationToken);
            var existingHashes = existing
                .Select(contactHash => contactHash.ContactPhoneHash)
                .ToHashSet(StringComparer.Ordinal);
            var requestedHashes = hashes.ToHashSet(StringComparer.Ordinal);

            db.UserContactHashes.RemoveRange(existing.Where(contactHash => !requestedHashes.Contains(contactHash.ContactPhoneHash)));
            foreach (var hash in hashes.Where(hash => !existingHashes.Contains(hash)))
            {
                db.UserContactHashes.Add(new UserContactHash
                {
                    UserId = current.UserId,
                    ContactPhoneHash = hash
                });
            }

            await db.SaveChangesAsync(cancellationToken);
            await transaction.CommitAsync(cancellationToken);
            return Results.Ok(new ContactHashSyncResponse(hashes.Count, hashes.Count));
        });

        group.MapGet("/status", async Task<IResult> (HttpContext http, PushNotificationService pushNotifications, INivraStore store, CancellationToken cancellationToken) =>
        {
            var current = http.GetCurrentUser();
            if (current is null) return Results.Unauthorized();
            var registrations = await store.ActivePushTokensForUserAsync(current.UserId, cancellationToken);
            return Results.Ok(new { serverReady = pushNotifications.IsConfigured, fcmReady = pushNotifications.IsFcmConfigured,
                webPushReady = pushNotifications.IsWebPushConfigured, provider = "Fcm",
                hasRegistration = registrations.Any(token => token.DeviceId == current.DeviceId && token.RevokedAt == null) });
        });

        group.MapDelete("/{pushTokenId}", async Task<IResult> (string pushTokenId, HttpContext http, INivraStore store, TimeProvider timeProvider, CancellationToken cancellationToken) =>
        {
            var current = http.GetCurrentUser();
            if (current is null)
            {
                return Results.Unauthorized();
            }

            var push = await store.GetPushTokenAsync(pushTokenId, cancellationToken);
            if (push is null || push.UserId != current.UserId || push.DeviceId != current.DeviceId)
            {
                return Results.NotFound();
            }

            push.RevokedAt = timeProvider.GetUtcNow();
            await store.SaveChangesAsync(cancellationToken);
            return Results.NoContent();
        });
    }

    private static FirebaseWebConfigResponse FirebaseWebConfig(IConfiguration configuration, string webPushPublicKey)
    {
        return new FirebaseWebConfigResponse(
            FirebaseConfigValue(configuration, "ApiKey", DefaultFirebaseWebApiKey),
            FirebaseConfigValue(configuration, "AuthDomain", DefaultFirebaseWebAuthDomain),
            FirebaseConfigValue(configuration, "ProjectId", DefaultFirebaseWebProjectId),
            FirebaseConfigValue(configuration, "StorageBucket", DefaultFirebaseWebStorageBucket),
            FirebaseConfigValue(configuration, "MessagingSenderId", DefaultFirebaseWebMessagingSenderId),
            FirebaseConfigValue(configuration, "AppId", DefaultFirebaseWebAppId),
            FirebaseConfigValue(configuration, "VapidKey", DefaultFirebaseWebVapidKey),
            FirebaseConfigValue(configuration, "SdkVersion", DefaultFirebaseSdkVersion),
            webPushPublicKey);
    }

    private static string FirebaseConfigValue(IConfiguration configuration, string key, string fallback)
    {
        return FirstNonBlank(
            configuration[$"Firebase:Web:{key}"],
            configuration[$"Firebase__Web__{key}"],
            configuration[$"Push:Fcm:Web:{key}"],
            configuration[$"Push__Fcm__Web__{key}"],
            configuration[$"NIVRA_FIREBASE_{key.ToUpperInvariant()}"],
            key == "VapidKey" ? configuration["NIVRA_FIREBASE_VAPID_KEY"] : null,
            fallback) ?? fallback;
    }

    private static void MapMonetizationEndpoints(this WebApplication app)
    {
        var group = app.MapGroup("/monetization");

        group.MapGet("/entitlements", async Task<IResult> (HttpContext http, INivraStore store, CancellationToken cancellationToken) =>
        {
            var current = http.GetCurrentUser();
            if (current is null)
            {
                return Results.Unauthorized();
            }

            var user = await store.GetUserAsync(current.UserId, cancellationToken);
            if (user is null)
            {
                return Results.Unauthorized();
            }

            var entitlements = store.EntitlementsFor(user);
            return Results.Ok(new EntitlementsResponse(
                entitlements.PlanCode,
                entitlements.VaultStorageBytes,
                entitlements.MaxLinkedDevices,
                entitlements.MaxGroupParticipants,
                entitlements.AdsEnabled,
                entitlements.EncryptedBackupsEnabled,
                entitlements.ProfessionalSpacesEnabled));
        });

        group.MapGet("/ad-catalog", async Task<IResult> (string? locale, string? region, HttpContext http, INivraStore store, TimeProvider timeProvider, CancellationToken cancellationToken) =>
        {
            var current = http.GetCurrentUser();
            if (current is null)
            {
                return Results.Unauthorized();
            }

            var user = await store.GetUserAsync(current.UserId, cancellationToken);
            if (user is null)
            {
                return Results.Unauthorized();
            }

            var entitlements = store.EntitlementsFor(user);
            if (!entitlements.AdsEnabled)
            {
                return Results.Ok(new AdCatalogResponse("premium_no_ads", []));
            }

            var ads = (await store.ActiveAdCampaignsAsync(locale, region, timeProvider.GetUtcNow(), cancellationToken))
                .Select(ad => new AdCreativeResponse(ad.Id, ad.Title, ad.Body, ad.Placement, ad.ClickUrl))
                .ToList();

            return Results.Ok(new AdCatalogResponse("zero_content_targeting_locale_region_only", ads));
        });

        group.MapPost("/ad-impressions", async Task<IResult> (RecordAdImpressionRequest request, HttpContext http, INivraStore store, TimeProvider timeProvider, CancellationToken cancellationToken) =>
        {
            var current = http.GetCurrentUser();
            if (current is null)
            {
                return Results.Unauthorized();
            }

            if (!await store.AdCampaignExistsAsync(request.CampaignId, cancellationToken) || string.IsNullOrWhiteSpace(request.Placement))
            {
                return Error("invalid_ad_impression", "La campana o el placement no son validos.");
            }

            var day = DateOnly.FromDateTime(timeProvider.GetUtcNow().UtcDateTime);
            var aggregate = await store.IncrementAdImpressionAsync(request.CampaignId, request.Placement, day, cancellationToken);
            return Results.Accepted(value: new AdImpressionResponse(aggregate.CampaignId, aggregate.Placement, aggregate.Day, aggregate.Count));
        });
    }

    private static void MapDeletionAndSyncEndpoints(this WebApplication app)
    {
        app.MapGet("/sync/bootstrap", async Task<IResult> (int? messageTake, HttpContext http, INivraStore store, NivraDbContext db, CancellationToken cancellationToken) =>
        {
            var current = http.GetCurrentUser();
            if (current is null)
            {
                return Results.Unauthorized();
            }

            var user = await store.GetUserAsync(current.UserId, cancellationToken);
            if (user is null)
            {
                return Results.Unauthorized();
            }

            var contacts = new List<ContactResponse>();
            foreach (var contact in await store.ContactsForUserAsync(current.UserId, cancellationToken))
            {
                contacts.Add(await ToContactResponseAsync(contact, store, cancellationToken));
            }

            var conversations = await ToConversationResponsesAsync(
                await store.ConversationsForUserAsync(current.UserId, cancellationToken),
                store,
                cancellationToken, current.UserId);
            var now = DateTimeOffset.UtcNow;
            var conversationIds = conversations.Select(conversation => conversation.Id).ToList();
            var messageLimit = Math.Clamp(messageTake ?? 30, 1, 100);
            List<MessageEnvelope> recentMessages = conversationIds.Count == 0
                ? []
                : await db.Messages.AsNoTracking().AsSplitQuery()
                    .Where(message => conversationIds.Contains(message.ConversationId))
                    .Where(message => message.ExpiresAt == null || message.ExpiresAt > now)
                    .Where(message => message.Recipients.Any(recipient => recipient.UserId == current.UserId))
                    .Where(message => !message.Receipts.Any(receipt =>
                        receipt.UserId == current.UserId &&
                        receipt.DeletedAt != null))
                    .Where(message => !message.DeleteAfterRead || !message.Receipts.Any(receipt =>
                        receipt.UserId == current.UserId &&
                        receipt.DeletedAt != null))
                    .OrderByDescending(message => message.ServerReceivedAt)
                    .ThenByDescending(message => message.Id)
                    .Take(messageLimit)
                    .ToListAsync(cancellationToken);
            recentMessages.Reverse();
            List<MessageDeletionResponse> deletedMessages = conversationIds.Count == 0
                ? []
                : await db.Messages
                    .Where(message => conversationIds.Contains(message.ConversationId))
                    .Where(message => message.Receipts.Any(receipt =>
                        receipt.UserId == current.UserId &&
                        receipt.DeletedAt != null))
                    .OrderByDescending(message => message.ServerReceivedAt)
                    .Take(500)
                    .Select(message => new MessageDeletionResponse(
                    message.Id,
                    message.ConversationId,
                    "me",
                    message.Receipts
                        .Where(receipt => receipt.UserId == current.UserId && receipt.DeletedAt != null)
                        .Select(receipt => receipt.DeletedAt)
                        .Max() ?? message.ServerReceivedAt))
                    .ToListAsync(cancellationToken);

            var vault = (await store.VaultItemsForUserAsync(current.UserId, cancellationToken))
                .Select(ToVaultItemResponse)
                .ToList();
            var friendRequests = new List<FriendRequestResponse>();
            foreach (var friendRequest in await db.FriendRequests
                .Where(request => request.FromUserId == current.UserId || request.ToUserId == current.UserId)
                .OrderByDescending(request => request.UpdatedAt)
                .Take(80)
                .ToListAsync(cancellationToken))
            {
                friendRequests.Add(await ToFriendRequestResponseAsync(friendRequest, current.UserId, db, cancellationToken));
            }

            var storyScope = await StoryVisibilityQuery.ReadScopeAsync(db, current.UserId, cancellationToken);
            var visibleStoryRows = await StoryVisibilityQuery.Visible(db, storyScope, now)
                .OrderByDescending(story => story.CreatedAt)
                .ThenByDescending(story => story.Id)
                .Take(80).ToListAsync(cancellationToken);
            var visibleStories = await ToStoryResponsesAsync(visibleStoryRows, current.UserId, db, cancellationToken);

            var memberRoomIds = await db.VaultRoomMembers
                .Where(member => member.UserId == current.UserId && member.Status != VaultMemberStatus.Left && member.Status != VaultMemberStatus.Rejected)
                .Select(member => member.VaultRoomId)
                .ToListAsync(cancellationToken);
            var vaultRooms = new List<VaultRoomResponse>();
            foreach (var room in await db.VaultRooms
                .Where(room => room.ClosedAt == null && (room.OwnerUserId == current.UserId || memberRoomIds.Contains(room.Id)))
                .OrderByDescending(room => room.UpdatedAt)
                .Take(80)
                .ToListAsync(cancellationToken))
            {
                vaultRooms.Add(await ToVaultRoomResponseAsync(room, current.UserId, db, cancellationToken));
            }

            return Results.Ok(new SyncBootstrapResponse(
                ToUserResponse(user),
                (await store.ActiveDevicesForUserAsync(current.UserId, cancellationToken)).Select(ToDeviceResponse).ToList(),
                contacts,
                conversations,
                recentMessages.Select(message => ToMessageResponseForUser(message, current.UserId, current.DeviceId)).ToList(),
                deletedMessages,
                vault,
                friendRequests,
                visibleStories.Take(80).ToList(),
                vaultRooms,
                user.PrivacySettings));
        });

        app.MapPost("/data/delete-request", async Task<IResult> (DeleteAccountRequest request, HttpContext http, INivraStore store, NivraDbContext db, EncryptedFileStorage storage, TimeProvider timeProvider, CancellationToken cancellationToken) =>
        {
            var current = http.GetCurrentUser();
            if (current is null)
            {
                return Results.Unauthorized();
            }

            if (!string.Equals(request.Confirmation, "DELETE", StringComparison.Ordinal))
            {
                return Error("confirmation_required", "Envia confirmation=DELETE para confirmar.");
            }

            var now = timeProvider.GetUtcNow();
            var user = await store.GetUserAsync(current.UserId, cancellationToken);
            if (user is null)
            {
                return Results.Unauthorized();
            }

            user.DisabledAt = now;
            user.PhoneHash = null;
            user.UpdatedAt = now;

            await store.RevokeDevicesForUserAsync(current.UserId, now, cancellationToken);
            await store.RevokeSessionsForUserAsync(current.UserId, now, cancellationToken);
            await store.DeleteContactsTouchingUserAsync(current.UserId, cancellationToken);
            var uploadedContactHashes = await db.UserContactHashes
                .Where(contactHash => contactHash.UserId == current.UserId)
                .ToListAsync(cancellationToken);
            db.UserContactHashes.RemoveRange(uploadedContactHashes);

            foreach (var item in await store.VaultItemsForUserAsync(current.UserId, cancellationToken))
            {
                item.DeletedAt = now;
                item.UpdatedAt = now;
            }

            foreach (var file in await store.FilesOwnedByUserAsync(current.UserId, cancellationToken))
            {
                file.State = FileState.Deleted;
                await storage.DeleteIfExistsAsync(file, cancellationToken);
            }

            await store.SaveChangesAsync(cancellationToken);
            await store.AddAuditAsync(current.UserId, "data.delete_request.completed", ClientIp(http), "Account data minimized in PostgreSQL store.", now, cancellationToken);
            return Results.NoContent();
        });
    }

    private static async Task<IResult> CompleteVerifiedPhoneLoginAsync(
        string phone,
        string deviceName,
        KeyBundleRequest? keyBundle,
        string? hardwareId,
        string auditAction,
        string auditDetails,
        NivraDbContext db,
        PhoneOtpService otpService,
        PasswordHasher hasher,
        TokenService tokenService,
        PushNotificationService pushNotifications,
        TimeProvider timeProvider,
        HttpContext http,
        CancellationToken cancellationToken)
    {
        var user = await db.Users.FirstOrDefaultAsync(candidate => candidate.Phone == phone && candidate.DisabledAt == null, cancellationToken);
        if (user is null)
        {
            user = await CreatePendingPhoneUserAsync(db, hasher, phone, timeProvider.GetUtcNow(), cancellationToken);
        }

        if (user.RequiresAlias)
        {
            var setup = otpService.CreateAliasSetup(user.Id, phone);
            db.SecurityAuditEvents.Add(new SecurityAuditEvent
            {
                Id = NivraIds.NewId("aud"),
                UserId = user.Id,
                Action = "auth.phone_alias_required",
                IpAddress = ClientIp(http),
                Details = auditDetails,
                CreatedAt = timeProvider.GetUtcNow()
            });
            await db.SaveChangesAsync(cancellationToken);
            return Results.Ok(new PhoneOtpVerifyResponse(true, null, setup.Token, setup.ExpiresAt, phone));
        }

        var now = timeProvider.GetUtcNow();
        var shouldNotifyJoined = false;
        if (user.PhoneHash is null)
        {
            user.PhoneHash = PrivacyHashes.PhoneContactHash(phone);
            user.UpdatedAt = now;
            shouldNotifyJoined = user.IsDiscoverable;
        }

        var device = await UpsertDeviceAsync(
            db,
            user.Id,
            deviceName,
            hardwareId,
            keyBundle ?? new KeyBundleRequest(null, null, null, []),
            now,
            trusted: true,
            cancellationToken);
        await db.SaveChangesAsync(cancellationToken);
        if (shouldNotifyJoined)
        {
            await NotifyContactJoinedWatchersAsync(db, pushNotifications, user.Id, user.PhoneHash, cancellationToken);
        }

        var tokens = await tokenService.CreateSessionAsync(new PgSqlNivraStore(db), user, device, ClientIp(http), http.Request.Headers.UserAgent.ToString(), cancellationToken);
        db.SecurityAuditEvents.Add(new SecurityAuditEvent
        {
            Id = NivraIds.NewId("aud"),
            UserId = user.Id,
            Action = auditAction,
            IpAddress = ClientIp(http),
            Details = $"{auditDetails}; Device={device.Id}",
            CreatedAt = now
        });
        await db.SaveChangesAsync(cancellationToken);

        var auth = new AuthResponse(ToUserResponse(user), ToDeviceResponse(device), tokens);
        return Results.Ok(new PhoneOtpVerifyResponse(false, auth, null, null, phone));
    }

    private static async Task<UserAccount> CreatePendingPhoneUserAsync(NivraDbContext db, PasswordHasher hasher, string phone, DateTimeOffset now, CancellationToken cancellationToken)
    {
        for (var attempt = 0; attempt < 5; attempt++)
        {
            var user = new UserAccount
            {
                Id = NivraIds.NewId("usr"),
                Alias = GeneratePendingPhoneAlias(),
                DisplayName = null,
                Email = null,
                Phone = phone,
                PhoneHash = PrivacyHashes.PhoneContactHash(phone),
                RequiresAlias = true,
                IsDiscoverable = false,
                PasswordHash = hasher.Hash(CreateOpaquePassword()),
                CreatedAt = now,
                UpdatedAt = now
            };

            db.Users.Add(user);
            try
            {
                await db.SaveChangesAsync(cancellationToken);
                return user;
            }
            catch (DbUpdateException)
            {
                db.ChangeTracker.Clear();
                var existing = await db.Users.FirstOrDefaultAsync(candidate => candidate.Phone == phone && candidate.DisabledAt == null, cancellationToken);
                if (existing is not null)
                {
                    return existing;
                }
            }
        }

        throw new InvalidOperationException("Could not reserve a phone account.");
    }

    private static string GeneratePendingPhoneAlias()
    {
        return $"phone_{Convert.ToHexString(RandomNumberGenerator.GetBytes(8)).ToLowerInvariant()}";
    }

    private static string CreateOpaquePassword()
    {
        return Convert.ToBase64String(RandomNumberGenerator.GetBytes(32));
    }

    private static IResult ValidateRegister(RegisterRequest request)
    {
        if (request.DisplayName?.Trim().Length > 160)
            return Error("invalid_display_name", "El nombre puede tener hasta 160 caracteres.");

        if (string.IsNullOrWhiteSpace(request.Alias) || !AliasPattern.IsMatch(request.Alias.Trim()))
        {
            return Error("invalid_alias", "El alias debe tener 3 a 32 caracteres: letras, numeros, guion, punto o guion bajo.");
        }

        if (!LoginCredential.Valid(request.Password, request.AuthKey, request.AuthSalt))
        {
            return Error("weak_password", "La password debe tener al menos 10 caracteres.");
        }

        if (string.IsNullOrWhiteSpace(request.DeviceName))
        {
            return Error("invalid_device", "El nombre del dispositivo es obligatorio.");
        }

        return null!;
    }

    private static async Task<DeviceRecord> UpsertDeviceAsync(
        NivraDbContext db,
        string userId,
        string deviceName,
        string? hardwareId,
        KeyBundleRequest keyBundle,
        DateTimeOffset now,
        bool trusted,
        CancellationToken cancellationToken,
        string? recoverRatchetDeviceId=null)
    {
        return await CallCoordination.RunAsync(db, async () =>
        {
            await using var transaction = await CallCoordination.LockAsync(db, "device-enrollment:" + userId, cancellationToken);
            var normalizedHardwareId = NormalizeHardwareId(hardwareId);
            var device = normalizedHardwareId is null ? null : await db.Devices.FirstOrDefaultAsync(candidate =>
                candidate.UserId == userId && candidate.HardwareId == normalizedHardwareId, cancellationToken);
            var lostRatchetState=device is not null&&device.Id==recoverRatchetDeviceId&&await db.Set<RatchetPilotDevice>().AnyAsync(row=>row.DeviceId==device.Id&&row.UserId==userId&&row.AddressMode==2,cancellationToken);
            if (device is not null && (lostRatchetState || device.RevokedAt is not null ||
                DeviceContinuityPolicy.Coordinates(device.KeyBundle.IdentityKey) != DeviceContinuityPolicy.Coordinates(keyBundle.IdentityKey)))
            {
                // Retired addresses keep their original keys and revoked sessions.
                // A delayed push or old ratchet state cannot target the fresh login.
                device.HardwareId = null;
                device.RevokedAt ??= now;
                var sessions = await db.Sessions.Where(session => session.DeviceId == device.Id && session.RevokedAt == null).ToListAsync(cancellationToken);
                foreach (var session in sessions) session.RevokedAt = now;
                await db.SaveChangesAsync(cancellationToken);
                device = null;
            }
            if (device is null)
            {
                device = NewDevice(userId, deviceName, normalizedHardwareId, keyBundle, now, trusted);
                db.Devices.Add(device);
            }
            else
            {
                device.Name = NormalizeDeviceName(deviceName);
                device.KeyBundle = ToKeyBundle(keyBundle, now);
                device.IsTrusted = device.IsTrusted || trusted;
                device.LastSeenAt = now;
            }
            await db.SaveChangesAsync(cancellationToken);
            await transaction.CommitAsync(cancellationToken);
            return device;
        });
    }

    private static DeviceRecord NewDevice(string userId, string deviceName, string? hardwareId, KeyBundleRequest keyBundle, DateTimeOffset now, bool trusted)
    {
        return new DeviceRecord
        {
            Id = NivraIds.NewId("dev"),
            UserId = userId,
            Name = NormalizeDeviceName(deviceName),
            HardwareId = hardwareId,
            KeyBundle = ToKeyBundle(keyBundle, now),
            IsTrusted = trusted,
            CreatedAt = now,
            LastSeenAt = now
        };
    }

    private static string NormalizeDeviceName(string deviceName)
    {
        var normalized = NormalizeOptional(deviceName) ?? "Nivra";
        return normalized.Length <= 160 ? normalized : normalized[..160];
    }

    private static string? NormalizeHardwareId(string? hardwareId)
    {
        var normalized = NormalizeOptional(hardwareId);
        return normalized is null
            ? null
            : normalized.Length <= 128 ? normalized : normalized[..128];
    }

    private static KeyBundle ToKeyBundle(KeyBundleRequest request, DateTimeOffset now)
    {
        return new KeyBundle
        {
            IdentityKey = NormalizeOptional(request.IdentityKey),
            SignedPreKey = NormalizeOptional(request.SignedPreKey),
            PreKeySignature = NormalizeOptional(request.PreKeySignature),
            OneTimePreKeys = request.OneTimePreKeys?.Where(key => !string.IsNullOrWhiteSpace(key)).Distinct().ToList() ?? [],
            LastRotatedAt = now
        };
    }

    internal static KeyBundleRequest QrTargetKeyBundle(QrLoginChallenge challenge, DeviceRecord sourceDevice) => challenge.KeyBundle ?? KeyBundleToRequest(sourceDevice.KeyBundle);

    private static KeyBundleRequest KeyBundleToRequest(KeyBundle keyBundle)
    {
        return new KeyBundleRequest(
            keyBundle.IdentityKey,
            keyBundle.SignedPreKey,
            keyBundle.PreKeySignature,
            keyBundle.OneTimePreKeys.ToList());
    }

    private static RecipientCiphertext ToRecipientCiphertext(RecipientCipherRequest request)
    {
        return new RecipientCiphertext
        {
            UserId = request.UserId,
            DeviceId = request.DeviceId,
            Ciphertext = request.Ciphertext,
            Header = request.Header,
            FileObjectId = request.FileObjectId
        };
    }

    private static UserResponse ToUserResponse(UserAccount user)
    {
        return new UserResponse(
            user.Id,
            user.Alias,
            user.DisplayName,
            user.Email,
            user.Phone,
            user.Bio,
            user.ProfilePhotoDataUrl,
            user.IsDiscoverable,
            user.AllowStoryReposts,
            user.PlanCode,
            user.PrivacySettings,
            user.CreatedAt,
            user.NivraNumber,
            user.IsPrivateAccount);
    }

    private static DeviceResponse ToDeviceResponse(DeviceRecord device)
    {
        return new DeviceResponse(device.Id, device.UserId, device.Name, device.IsTrusted, device.CreatedAt, device.LastSeenAt, device.RevokedAt, device.HardwareId);
    }

    private static async Task<ContactResponse> ToContactResponseAsync(ContactRecord contact, INivraStore store, CancellationToken cancellationToken)
    {
        var user = await store.GetUserAsync(contact.ContactUserId, cancellationToken);
        var reverseContacts = await store.ContactsForUserAsync(contact.ContactUserId, cancellationToken);
        var ownerIsInContacts = reverseContacts.Any(reverse => reverse.ContactUserId == contact.OwnerUserId);
        return new ContactResponse(
            contact.ContactUserId,
            user?.Alias ?? "unknown",
            user?.DisplayName,
            VisibleContactPhone(user, contact.OwnerUserId, ownerIsInContacts),
            VisibleProfilePhoto(user, contact.OwnerUserId, ownerIsInContacts),
            contact.NicknameCiphertext,
            contact.IsFavorite,
            ownerIsInContacts,
            contact.CreatedAt,
            user?.NivraNumber,
            user?.IsPrivateAccount ?? false);
    }

    private static async Task<List<ConversationResponse>> ToConversationResponsesAsync(IEnumerable<ConversationRecord> conversations, INivraStore store, CancellationToken cancellationToken, string? viewerId = null)
    {
        var items = conversations.ToList();
        var userIds = items
            .SelectMany(conversation => conversation.Participants.Select(participant => participant.UserId))
            .Distinct(StringComparer.Ordinal)
            .ToList();
        var users = (await store.GetUsersAsync(userIds, cancellationToken))
            .ToDictionary(user => user.Id, StringComparer.Ordinal);
        return items.Select(conversation => ToConversationResponse(conversation, users, viewerId)).ToList();
    }

    private static async Task<ConversationResponse> ToConversationResponseAsync(ConversationRecord conversation, INivraStore store, CancellationToken cancellationToken)
    {
        var users = (await store.GetUsersAsync(conversation.Participants.Select(participant => participant.UserId), cancellationToken))
            .ToDictionary(user => user.Id, StringComparer.Ordinal);
        return ToConversationResponse(conversation, users);
    }

    private static ConversationResponse ToConversationResponse(ConversationRecord conversation, IReadOnlyDictionary<string, UserAccount>? users = null, string? viewerId = null)
    {
        var viewer = viewerId is null ? null : conversation.Participants.Find(participant => participant.UserId == viewerId && participant.RemovedAt == null);
        return new ConversationResponse(
            conversation.Id,
            conversation.Type,
            conversation.TitleCiphertext,
            conversation.GroupName,
            conversation.GroupAvatar,
            conversation.PrivacySettings,
            NormalizeGroupSettings(conversation.Settings),
            conversation.Participants.Select(participant => new ParticipantResponse(
                participant.UserId,
                participant.Role,
                participant.CanInvite,
                participant.CanChangePrivacy,
                participant.JoinedAt,
                participant.RemovedAt,
                users is not null && users.TryGetValue(participant.UserId, out var user)
                    ? ToParticipantPrivacyPolicyResponse(user.PrivacySettings)
                    : null,
                users is not null && users.TryGetValue(participant.UserId, out var identityUser) && identityUser.IsPrivateAccount)).ToList(),
            conversation.CreatedAt,
            conversation.UpdatedAt,
            conversation.LastMessageAt,
            conversation.Type == ConversationType.Group ? 1 : 0,
            viewer is null ? null : new ConversationInboxState(viewer.InboxMarkedUnread, viewer.InboxRevision));
    }

    private static async Task<string> DefaultGroupNameAsync(INivraStore store, IEnumerable<string> participantUserIds, CancellationToken cancellationToken)
    {
        var users = await store.GetUsersAsync(participantUserIds, cancellationToken);
        var names = users
            .Select(user => NormalizeOptional(user.DisplayName) ?? NormalizeOptional(user.Alias))
            .Where(name => !string.IsNullOrWhiteSpace(name))
            .Take(3)
            .ToList();
        return names.Count > 0 ? string.Join(", ", names) : "Grupo Nivra";
    }

    private static GroupSettings NormalizeGroupSettings(GroupSettings? settings)
    {
        return new GroupSettings
        {
            EditInfo = string.Equals(settings?.EditInfo, "all", StringComparison.OrdinalIgnoreCase) ? "all" : "admins",
            SendMessages = string.Equals(settings?.SendMessages, "admins", StringComparison.OrdinalIgnoreCase) ? "admins" : "all",
            AddMembers = string.Equals(settings?.AddMembers, "all", StringComparison.OrdinalIgnoreCase) ? "all" : "admins"
        };
    }

    private static void ApplyGroupInvitePolicy(ConversationRecord conversation)
    {
        var membersCanInvite = NormalizeGroupSettings(conversation.Settings).AddMembers == "all";
        foreach (var participant in conversation.Participants.Where(participant => participant.RemovedAt is null))
        {
            var isAdmin = participant.Role is ParticipantRole.Owner or ParticipantRole.Admin;
            participant.CanInvite = isAdmin || membersCanInvite;
            participant.CanChangePrivacy = isAdmin;
        }
    }

    private static ParticipantPrivacyPolicyResponse ToParticipantPrivacyPolicyResponse(PrivacySettings privacy)
    {
        return new ParticipantPrivacyPolicyResponse(
            privacy.AllowForwarding,
            privacy.AllowScreenshots);
    }

    private static List<string> AccountReadMessageIds(List<string>? ids) => (ids ?? [])
        .Where(id => !string.IsNullOrWhiteSpace(id) && id.Length <= 64)
        .Distinct(StringComparer.Ordinal)
        .Take(500)
        .ToList();

    private static MessageResponse ToMessageResponse(MessageEnvelope message)
    {
        return new MessageResponse(
            message.Id,
            message.ConversationId,
            message.ClientMessageId,
            message.SenderUserId,
            message.SenderDeviceId,
            message.Kind,
            message.Recipients,
            message.EncryptedPolicy,
            message.ServerReceivedAt,
            message.ExpiresAt,
            message.DeleteAfterRead,
            message.Receipts,
            message.SharedPayloadIv,
            message.SharedPayloadCiphertext);
    }

    private static MessageResponse ToMessageResponseForDevice(MessageEnvelope message, string userId, string deviceId)
    {
        return new MessageResponse(
            message.Id,
            message.ConversationId,
            message.ClientMessageId,
            message.SenderUserId,
            message.SenderDeviceId,
            message.Kind,
            message.Recipients
                .Where(recipient => recipient.UserId == userId && recipient.DeviceId == deviceId)
                .ToList(),
            message.EncryptedPolicy,
            message.ServerReceivedAt,
            message.ExpiresAt,
            message.DeleteAfterRead,
            AccountMessageReads.ForViewer(message.Receipts, userId),
            message.SharedPayloadIv,
            message.SharedPayloadCiphertext);
    }

    private static MessageResponse ToMessageResponseForUser(MessageEnvelope message, string userId, string preferredDeviceId)
    {
        var recipients = message.Recipients
            .Where(recipient => recipient.UserId == userId)
            .OrderByDescending(recipient => recipient.DeviceId == preferredDeviceId)
            .ToList();

        return new MessageResponse(
            message.Id,
            message.ConversationId,
            message.ClientMessageId,
            message.SenderUserId,
            message.SenderDeviceId,
            message.Kind,
            recipients,
            message.EncryptedPolicy,
            message.ServerReceivedAt,
            message.ExpiresAt,
            message.DeleteAfterRead,
            AccountMessageReads.ForViewer(message.Receipts, userId),
            message.SharedPayloadIv,
            message.SharedPayloadCiphertext);
    }

    private static FileResponse ToFileResponse(FileObject file)
    {
        return new FileResponse(
            file.Id,
            file.OwnerUserId,
            file.EncryptedSize,
            file.MimeTypeCiphertext,
            file.ClientSha256,
            file.State,
            file.AllowedUserIds.ToList(),
            file.CreatedAt,
            file.UploadedAt,
            file.ExpiresAt,
            $"/files/{file.Id}/blob",
            $"/files/{file.Id}/blob");
    }

    private static VaultItemResponse ToVaultItemResponse(VaultItem item)
    {
        return new VaultItemResponse(item.Id, item.ParentId, item.FileObjectId, item.Kind, item.EncryptedMetadata, item.CreatedAt, item.UpdatedAt);
    }

    private static IResult CallOwnedElsewhere() => Error("call_owned_elsewhere", "Esta llamada está abierta en otra sesión. Continúa desde ese dispositivo o pestaña.", StatusCodes.Status409Conflict);

    private static CallResponse ToCallResponse(CallSession call)
    {
        return new CallResponse(call.Id, call.ConversationId, call.InitiatorUserId, call.Type, call.Status, call.ParticipantUserIds.ToList(), call.StartedAt, call.EndedAt, call.InitiatorDeviceId, call.InitiatorSessionId, new(call.ParticipantSessions, StringComparer.Ordinal), call.MediaEncryption);
    }

    private static VaultInviteLinkResponse ToVaultInviteLinkResponse(VaultRoomInvite invite, VaultRoom room, string code, HttpContext http)
    {
        var acceptUrl = BuildVaultInviteUrl(http, code);
        return new VaultInviteLinkResponse(
            code,
            room.Id,
            room.Name,
            acceptUrl,
            $"nivra://vault/invite?code={Uri.EscapeDataString(code)}",
            invite.RequireApproval,
            invite.MaxUses,
            invite.Uses,
            invite.ExpiresAt);
    }

    private static string CreateVaultInviteCode()
    {
        return Convert.ToBase64String(RandomNumberGenerator.GetBytes(24))
            .TrimEnd('=')
            .Replace('+', '-')
            .Replace('/', '_');
    }

    private static string BuildVaultInviteUrl(HttpContext http, string code)
    {
        var origin = http.Request.Headers.Origin.FirstOrDefault();
        if (string.IsNullOrWhiteSpace(origin))
        {
            origin = $"{http.Request.Scheme}://{http.Request.Host}";
        }

        return $"{origin.TrimEnd('/')}/vault/invite?code={Uri.EscapeDataString(code)}";
    }

    private static async Task<string> GetCallerNameAsync(INivraStore store, string callerUserId, CancellationToken cancellationToken)
    {
        var caller = await store.GetUserAsync(callerUserId, cancellationToken);
        return string.IsNullOrWhiteSpace(caller?.DisplayName)
            ? caller?.Alias ?? "un contacto"
            : caller.DisplayName;
    }

    private static async Task<UserSummaryResponse> ToUserSummaryAsync(UserAccount user, string currentUserId, NivraDbContext db, CancellationToken cancellationToken)
    {
        var outgoing = await db.Contacts.FirstOrDefaultAsync(contact => contact.OwnerUserId == currentUserId && contact.ContactUserId == user.Id, cancellationToken);
        var incoming = await db.Contacts.AnyAsync(contact => contact.OwnerUserId == user.Id && contact.ContactUserId == currentUserId, cancellationToken);
        var pending = await db.FriendRequests
            .Where(request =>
                request.Status == FriendRequestStatus.Pending &&
                ((request.FromUserId == currentUserId && request.ToUserId == user.Id) ||
                 (request.FromUserId == user.Id && request.ToUserId == currentUserId)))
            .OrderByDescending(request => request.CreatedAt)
            .FirstOrDefaultAsync(cancellationToken);

        var friendshipState = outgoing is not null && incoming
            ? "friends"
            : pending is null
                ? "none"
                : pending.FromUserId == currentUserId ? "requested" : "incoming";

        return new UserSummaryResponse(
            user.Id,
            user.Alias,
            user.DisplayName,
            VisibleContactPhone(user, currentUserId, outgoing is not null && incoming),
            user.Bio,
            VisibleProfilePhoto(user, currentUserId, incoming),
            user.IsDiscoverable,
            user.AllowStoryReposts,
            outgoing is not null,
            outgoing is not null && incoming,
            outgoing?.IsFavorite ?? false,
            friendshipState,
            user.NivraNumber,
            user.IsPrivateAccount);
    }

    private static async Task<FriendRequestResponse> ToFriendRequestResponseAsync(FriendRequestRecord request, string currentUserId, NivraDbContext db, CancellationToken cancellationToken)
    {
        var from = await db.Users.FirstAsync(user => user.Id == request.FromUserId, cancellationToken);
        var to = await db.Users.FirstAsync(user => user.Id == request.ToUserId, cancellationToken);
        return new FriendRequestResponse(
            request.Id,
            await ToUserSummaryAsync(from, currentUserId, db, cancellationToken),
            await ToUserSummaryAsync(to, currentUserId, db, cancellationToken),
            request.Status,
            request.Message,
            request.CreatedAt,
            request.UpdatedAt,
            request.RespondedAt);
    }

    private static async Task<StoryResponse> ToStoryResponseAsync(StoryRecord story, string currentUserId, NivraDbContext db, CancellationToken cancellationToken)
    {
        var owner = await db.Users.FirstAsync(user => user.Id == story.OwnerUserId, cancellationToken);
        var includeStats = story.OwnerUserId == currentUserId;
        var originalAuthor = story.OriginalAuthorId is null
            ? null
            : await db.Users
                .Where(user => user.Id == story.OriginalAuthorId && user.DisabledAt == null)
                .FirstOrDefaultAsync(cancellationToken);
        var viewCount = story.ViewedByUserIds
            .Concat(story.ViewEvents.Select(view => view.UserId))
            .Where(id => !string.IsNullOrWhiteSpace(id))
            .Distinct(StringComparer.Ordinal)
            .Count();
        return new StoryResponse(
            story.Id,
            await ToUserSummaryAsync(owner, currentUserId, db, cancellationToken),
            story.Visibility,
            NormalizeStoryTargetType(story.TargetType, story.TargetId),
            story.TargetId,
            story.EncryptedPayload,
            story.Caption,
            story.MediaFileObjectId,
            story.AllowedUserIds.ToList(),
            story.ViewOnce,
            story.AllowReposts,
            story.ViewedByUserIds.Contains(currentUserId),
            viewCount,
            story.Reactions
                .OrderByDescending(reaction => reaction.ReactedAt)
                .FirstOrDefault(reaction => reaction.UserId == currentUserId)
                ?.Emoji,
            story.OriginalStoryId,
            originalAuthor is null ? null : await ToUserSummaryAsync(originalAuthor, currentUserId, db, cancellationToken),
            includeStats ? await ToStoryViewResponsesAsync(story, currentUserId, db, cancellationToken) : [],
            includeStats ? await ToStoryReactionResponsesAsync(story, currentUserId, db, cancellationToken) : [],
            includeStats ? await ToStoryCommentResponsesAsync(story, currentUserId, db, cancellationToken) : [],
            story.CreatedAt,
            story.ExpiresAt,
            story.MusicFileObjectId);
    }

    private static async Task<List<StoryViewResponse>> ToStoryViewResponsesAsync(StoryRecord story, string currentUserId, NivraDbContext db, CancellationToken cancellationToken)
    {
        var events = story.ViewEvents
            .GroupBy(view => view.UserId, StringComparer.Ordinal)
            .Select(group => group.OrderBy(view => view.ViewedAt).First())
            .Concat(story.ViewedByUserIds
                .Where(userId => story.ViewEvents.All(view => view.UserId != userId))
                .Select(userId => new StoryViewEvent
                {
                    UserId = userId,
                    ViewedAt = story.CreatedAt
                }))
            .OrderByDescending(view => view.ViewedAt)
            .ToList();
        var users = await UsersByIdAsync(db, events.Select(view => view.UserId), cancellationToken);
        var responses = new List<StoryViewResponse>();
        foreach (var view in events)
        {
            if (users.TryGetValue(view.UserId, out var user))
            {
                responses.Add(new StoryViewResponse(
                    await ToUserSummaryAsync(user, currentUserId, db, cancellationToken),
                    view.ViewedAt));
            }
        }

        return responses;
    }

    private static async Task<List<StoryReactionResponse>> ToStoryReactionResponsesAsync(StoryRecord story, string currentUserId, NivraDbContext db, CancellationToken cancellationToken)
    {
        var reactions = story.Reactions
            .OrderByDescending(reaction => reaction.ReactedAt)
            .ToList();
        var users = await UsersByIdAsync(db, reactions.Select(reaction => reaction.UserId), cancellationToken);
        var responses = new List<StoryReactionResponse>();
        foreach (var reaction in reactions)
        {
            if (users.TryGetValue(reaction.UserId, out var user))
            {
                responses.Add(new StoryReactionResponse(
                    reaction.Id,
                    await ToUserSummaryAsync(user, currentUserId, db, cancellationToken),
                    reaction.Emoji,
                    reaction.ReactedAt));
            }
        }

        return responses;
    }

    private static async Task<List<StoryCommentResponse>> ToStoryCommentResponsesAsync(StoryRecord story, string currentUserId, NivraDbContext db, CancellationToken cancellationToken)
    {
        var comments = story.Comments
            .OrderByDescending(comment => comment.CommentedAt)
            .ToList();
        var users = await UsersByIdAsync(db, comments.Select(comment => comment.UserId), cancellationToken);
        var responses = new List<StoryCommentResponse>();
        foreach (var comment in comments)
        {
            if (users.TryGetValue(comment.UserId, out var user))
            {
                responses.Add(new StoryCommentResponse(
                    comment.Id,
                    await ToUserSummaryAsync(user, currentUserId, db, cancellationToken),
                    comment.MessageId,
                    comment.CommentedAt));
            }
        }

        return responses;
    }

    private static Task<Dictionary<string, UserAccount>> UsersByIdAsync(NivraDbContext db, IEnumerable<string> userIds, CancellationToken cancellationToken)
    {
        var ids = userIds
            .Where(id => !string.IsNullOrWhiteSpace(id))
            .Distinct(StringComparer.Ordinal)
            .ToList();
        return ids.Count == 0
            ? Task.FromResult(new Dictionary<string, UserAccount>(StringComparer.Ordinal))
            : db.Users
                .Where(user => ids.Contains(user.Id) && user.DisabledAt == null)
                .ToDictionaryAsync(user => user.Id, StringComparer.Ordinal, cancellationToken);
    }

    private static async Task<VaultRoomResponse> ToVaultRoomResponseAsync(VaultRoom room, string currentUserId, NivraDbContext db, CancellationToken cancellationToken)
    {
        var owner = await db.Users.FirstAsync(user => user.Id == room.OwnerUserId, cancellationToken);
        var members = await db.VaultRoomMembers
            .Where(member => member.VaultRoomId == room.Id)
            .OrderBy(member => member.Role)
            .ThenBy(member => member.CreatedAt)
            .ToListAsync(cancellationToken);
        var memberIds = members.Select(member => member.UserId).Distinct(StringComparer.Ordinal).ToList();
        var users = await db.Users
            .Where(user => memberIds.Contains(user.Id))
            .ToDictionaryAsync(user => user.Id, cancellationToken);
        var ownersWhoSavedViewer = (await db.Contacts
            .AsNoTracking()
            .Where(contact =>
                contact.ContactUserId == currentUserId &&
                memberIds.Contains(contact.OwnerUserId))
            .Select(contact => contact.OwnerUserId)
            .ToListAsync(cancellationToken))
            .ToHashSet(StringComparer.Ordinal);

        return new VaultRoomResponse(
            room.Id,
            await ToUserSummaryAsync(owner, currentUserId, db, cancellationToken),
            room.Name,
            room.AccessMode,
            room.RetentionMode,
            room.EncryptedWelcome,
            members
                .Where(member => member.Status is not VaultMemberStatus.Left and not VaultMemberStatus.Rejected)
                .Select(member => member.UserId)
                .Distinct(StringComparer.Ordinal)
                .ToList(),
            members.Select(member =>
            {
                users.TryGetValue(member.UserId, out var user);
                return new VaultRoomMemberResponse(
                    member.UserId,
                    user?.Alias ?? "unknown",
                    user?.DisplayName,
                    VisibleProfilePhoto(user, currentUserId, ownersWhoSavedViewer.Contains(member.UserId)),
                    member.Role,
                    member.Status,
                    member.CreatedAt,
                    member.JoinedAt,
                    member.LastSeenAt,
                    member.LeftAt);
            }).ToList(),
            room.CreatedAt,
            room.UpdatedAt,
            room.ExpiresAt,
            room.ClosedAt,
            room.PinHash is not null);
    }

    private static async Task<HashSet<string>> ContactIdsFor(NivraDbContext db, string userId, CancellationToken cancellationToken)
    {
        return (await db.Contacts
            .Where(contact => contact.OwnerUserId == userId)
            .Select(contact => contact.ContactUserId)
            .ToListAsync(cancellationToken))
            .ToHashSet(StringComparer.Ordinal);
    }

    private static Task<bool> AreContactsAsync(NivraDbContext db, string ownerUserId, string contactUserId, CancellationToken cancellationToken)
    {
        return db.Contacts.AnyAsync(contact => contact.OwnerUserId == ownerUserId && contact.ContactUserId == contactUserId, cancellationToken);
    }

    private static async Task<bool> AreMutualContactsAsync(NivraDbContext db, string userA, string userB, CancellationToken cancellationToken)
    {
        return await AreContactsAsync(db, userA, userB, cancellationToken) &&
            await AreContactsAsync(db, userB, userA, cancellationToken);
    }

    private static async Task UpsertContactAsync(NivraDbContext db, string ownerUserId, string contactUserId, DateTimeOffset now, CancellationToken cancellationToken)
    {
        var id = $"{ownerUserId}:{contactUserId}";
        if (await db.Contacts.AnyAsync(contact => contact.Id == id, cancellationToken))
        {
            return;
        }

        db.Contacts.Add(new ContactRecord
        {
            Id = id,
            OwnerUserId = ownerUserId,
            ContactUserId = contactUserId,
            CreatedAt = now
        });
    }

    private static int ScoreUserSearch(UserAccount user, string query)
    {
        if (user.Id == query) return 120;
        var normalized = NivraNumbers.NormalizeAlias(query);
        if (NivraNumbers.Normalize(query) is { } number && number == user.NivraNumber) return 110;
        if (normalized.Length == 0)
        {
            return 1;
        }

        var alias = user.Alias.ToLowerInvariant();
        var display = user.DisplayName?.ToLowerInvariant() ?? string.Empty;
        var phone = user.Phone?.ToLowerInvariant() ?? string.Empty;
        var email = user.Email?.ToLowerInvariant() ?? string.Empty;

        if (alias == normalized) return 100;
        if (alias.StartsWith(normalized, StringComparison.Ordinal)) return 90;
        if (display.StartsWith(normalized, StringComparison.Ordinal)) return 82;
        if (alias.Contains(normalized, StringComparison.Ordinal)) return 72;
        if (display.Contains(normalized, StringComparison.Ordinal)) return 68;
        if (phone.Contains(normalized, StringComparison.Ordinal) || email.Contains(normalized, StringComparison.Ordinal)) return 60;

        var aliasDistance = EditDistance(alias, normalized);
        if (aliasDistance <= 2) return 52 - aliasDistance;

        return 0;
    }

    private static int EditDistance(string left, string right)
    {
        if (left.Length == 0) return right.Length;
        if (right.Length == 0) return left.Length;

        var previous = Enumerable.Range(0, right.Length + 1).ToArray();
        var current = new int[right.Length + 1];

        for (var i = 1; i <= left.Length; i++)
        {
            current[0] = i;
            for (var j = 1; j <= right.Length; j++)
            {
                var cost = left[i - 1] == right[j - 1] ? 0 : 1;
                current[j] = Math.Min(
                    Math.Min(current[j - 1] + 1, previous[j] + 1),
                    previous[j - 1] + cost);
            }

            (previous, current) = (current, previous);
        }

        return previous[right.Length];
    }

    private static async Task<bool> CanViewStoryAsync(NivraDbContext db, StoryRecord story, string viewerUserId, CancellationToken cancellationToken)
    {
        if (story.OwnerUserId == viewerUserId)
        {
            return true;
        }

        if (story.ViewOnce && story.ViewedByUserIds.Contains(viewerUserId))
        {
            return false;
        }

        if (NormalizeStoryTargetType(story.TargetType, story.TargetId) == StoryTargetGroup)
        {
            return story.TargetId is not null &&
                await IsActiveConversationParticipantAsync(db, story.TargetId, viewerUserId, cancellationToken) &&
                (story.AllowedUserIds.Count == 0 || story.AllowedUserIds.Contains(viewerUserId));
        }

        return story.Visibility switch
        {
            StoryVisibility.PublicWorld => true,
            StoryVisibility.Contacts =>
                (story.AllowedUserIds.Count == 0 || story.AllowedUserIds.Contains(viewerUserId)) &&
                await AreContactsAsync(db, story.OwnerUserId, viewerUserId, cancellationToken),
            StoryVisibility.MutualContacts =>
                (story.AllowedUserIds.Count == 0 || story.AllowedUserIds.Contains(viewerUserId)) &&
                await AreMutualContactsAsync(db, story.OwnerUserId, viewerUserId, cancellationToken),
            StoryVisibility.CloseFriends or StoryVisibility.SelectedUsers => story.AllowedUserIds.Contains(viewerUserId),
            _ => false
        };
    }

    private static async Task<List<string>> StoryAudienceAsync(NivraDbContext db, StoryRecord story, CancellationToken cancellationToken)
    {
        if (NormalizeStoryTargetType(story.TargetType, story.TargetId) == StoryTargetGroup && story.TargetId is not null)
        {
            var groupAudience = (await ActiveConversationParticipantIdsAsync(db, story.TargetId, cancellationToken)).ToList();
            return FilterStoryAudience(groupAudience, story.AllowedUserIds);
        }

        if (story.Visibility == StoryVisibility.MutualContacts)
        {
            var mutualAudience = await db.Contacts
                .Where(contact =>
                    contact.OwnerUserId == story.OwnerUserId &&
                    db.Contacts.Any(reverse =>
                        reverse.OwnerUserId == contact.ContactUserId &&
                        reverse.ContactUserId == story.OwnerUserId))
                .Select(contact => contact.ContactUserId)
                .ToListAsync(cancellationToken);
            return FilterStoryAudience(mutualAudience, story.AllowedUserIds);
        }

        return story.Visibility switch
        {
            StoryVisibility.SelectedUsers or StoryVisibility.CloseFriends => story.AllowedUserIds.ToList(),
            StoryVisibility.Contacts => FilterStoryAudience(
                await db.Contacts
                    .Where(contact => contact.OwnerUserId == story.OwnerUserId)
                    .Select(contact => contact.ContactUserId)
                    .ToListAsync(cancellationToken),
                story.AllowedUserIds),
            _ => []
        };
    }

    private static List<string> FilterStoryAudience(List<string> audience, HashSet<string> allowedUserIds)
    {
        return allowedUserIds.Count == 0
            ? audience
            : audience.Where(allowedUserIds.Contains).ToList();
    }

    private static async Task<bool> UserCanAccessFileAsync(
        string userId,
        FileObject file,
        INivraStore store,
        NivraDbContext db,
        DateTimeOffset now,
        CancellationToken cancellationToken)
    {
        if (file.State == FileState.Deleted || file.ExpiresAt <= now) return false;
        if (file.OwnerUserId == userId) return true;

        // A file ACL describes encryption recipients; a linked story still owns revocation,
        // one-time access and current group membership. Include inactive stories so their
        // old ACL cannot regain access after deletion or expiry.
        var linkedStories = await db.Stories
            .Where(story => story.MediaFileObjectId == file.Id || story.MusicFileObjectId == file.Id)
            .ToListAsync(cancellationToken);
        foreach (var story in linkedStories)
        {
            if (story.DeletedAt is null && story.ExpiresAt > now &&
                await CanViewStoryAsync(db, story, userId, cancellationToken))
            {
                return true;
            }
        }

        return linkedStories.Count == 0 && store.UserCanAccessFile(userId, file);
    }

    private static string NormalizeStoryTargetType(string? targetType, string? targetId)
    {
        var normalized = NormalizeOptional(targetType)?.ToLowerInvariant();
        return normalized == StoryTargetGroup || NormalizeOptional(targetId) is not null
            ? StoryTargetGroup
            : StoryTargetContacts;
    }

    private static Task<bool> IsActiveConversationParticipantAsync(NivraDbContext db, string conversationId, string userId, CancellationToken cancellationToken)
    {
        return db.Conversations.AnyAsync(conversation =>
            conversation.Id == conversationId &&
            conversation.Type == ConversationType.Group &&
            conversation.Participants.Any(participant => participant.UserId == userId && participant.RemovedAt == null),
            cancellationToken);
    }

    private static async Task<HashSet<string>> ActiveConversationParticipantIdsAsync(NivraDbContext db, string conversationId, CancellationToken cancellationToken)
    {
        var conversation = await db.Conversations.FirstOrDefaultAsync(candidate => candidate.Id == conversationId && candidate.Type == ConversationType.Group, cancellationToken);
        return conversation?.Participants
            .Where(participant => participant.RemovedAt is null)
            .Select(participant => participant.UserId)
            .Where(id => !string.IsNullOrWhiteSpace(id))
            .ToHashSet(StringComparer.Ordinal) ?? [];
    }

    private static string? NormalizeStoryEmoji(string? emoji)
    {
        var value = NormalizeOptional(emoji);
        if (value is null || value.Length > 16)
        {
            return null;
        }

        return value;
    }

    private static Task<List<string>> VaultRoomAudienceAsync(NivraDbContext db, string roomId, CancellationToken cancellationToken)
    {
        return db.VaultRoomMembers
            .Where(member => member.VaultRoomId == roomId && member.Status != VaultMemberStatus.Left && member.Status != VaultMemberStatus.Rejected)
            .Select(member => member.UserId)
            .ToListAsync(cancellationToken);
    }

    private static async Task BurnVaultRoomFilesAsync(NivraDbContext db, EncryptedFileStorage storage, string roomId, CancellationToken cancellationToken)
    {
        var files = await db.Files
            .Where(file => file.VaultRoomId == roomId && file.State != FileState.Deleted)
            .ToListAsync(cancellationToken);
        foreach (var file in files)
        {
            file.State = FileState.Deleted;
            await storage.DeleteIfExistsAsync(file, cancellationToken);
        }
    }

    private static void ApplyPrivacyPatch(PrivacySettings target, PatchPrivacyRequest request)
    {
        target.HideNotificationContent = request.HideNotificationContent ?? target.HideNotificationContent;
        target.AllowForwarding = request.AllowForwarding ?? target.AllowForwarding;
        target.AllowScreenshots = request.AllowScreenshots ?? target.AllowScreenshots;
        target.ReadReceipts = request.ReadReceipts ?? target.ReadReceipts;
        if (request.DefaultMessageTtlSeconds.HasValue)
        {
            target.DefaultMessageTtlSeconds = request.DefaultMessageTtlSeconds.Value <= 0
                ? null
                : request.DefaultMessageTtlSeconds.Value;
        }
        target.PrivacyPreset = NormalizeOptional(request.PrivacyPreset) ?? target.PrivacyPreset;
        if (request.ProfilePhotoVisibility is not null)
        {
            target.ProfilePhotoVisibility = NormalizeVisibility(request.ProfilePhotoVisibility, target.ProfilePhotoVisibility);
        }
    }

    private static string NormalizeVisibility(string? value, string fallback = "contacts")
    {
        static string? NormalizeKnownValue(string? candidate)
        {
            return NormalizeOptional(candidate)?.ToLowerInvariant() switch
            {
                "everyone" or "todos" => "everyone",
                "contacts" or "contactos" or "mis contactos" => "contacts",
                "nobody" or "nadie" => "nobody",
                _ => null
            };
        }

        return NormalizeKnownValue(value)
            ?? NormalizeKnownValue(fallback)
            ?? "contacts";
    }

    private static string? VisibleProfilePhoto(UserAccount? user, string viewerUserId, bool ownerHasViewerAsContact)
    {
        if (user is null || string.IsNullOrWhiteSpace(user.ProfilePhotoDataUrl))
        {
            return null;
        }
        if (user.Id == viewerUserId)
        {
            return user.ProfilePhotoDataUrl;
        }

        return NormalizeVisibility(user.PrivacySettings.ProfilePhotoVisibility) switch
        {
            "everyone" => user.ProfilePhotoDataUrl,
            "contacts" when ownerHasViewerAsContact => user.ProfilePhotoDataUrl,
            _ => null
        };
    }

    private static async Task NotifyProfileUpdatedAsync(
        NivraDbContext db,
        IHubContext<NivraHub> hub,
        string userId,
        CancellationToken cancellationToken,
        IEnumerable<string>? additionalViewerIds = null)
    {
        var owner = await db.Users.AsNoTracking().FirstOrDefaultAsync(user => user.Id == userId, cancellationToken);
        if (owner is null) return;
        var relationships = await db.Contacts
            .AsNoTracking()
            .Where(contact => contact.OwnerUserId == userId || contact.ContactUserId == userId)
            .ToListAsync(cancellationToken);
        var ownerSaved = relationships.Where(contact => contact.OwnerUserId == userId).Select(contact => contact.ContactUserId).ToHashSet(StringComparer.Ordinal);
        var savedOwner = relationships.Where(contact => contact.ContactUserId == userId).Select(contact => contact.OwnerUserId).ToHashSet(StringComparer.Ordinal);
        var requestViewers = await db.FriendRequests.AsNoTracking()
            .Where(request => request.FromUserId == userId || request.ToUserId == userId)
            .Select(request => request.FromUserId == userId ? request.ToUserId : request.FromUserId)
            .Distinct().ToListAsync(cancellationToken);
        var relatedConversations = await db.Conversations
            .AsNoTracking()
            .Where(conversation => conversation.Participants.Any(participant =>
                participant.UserId == userId &&
                participant.RemovedAt == null))
            .ToListAsync(cancellationToken);
        var conversationUserIds = relatedConversations
            .SelectMany(conversation => conversation.Participants)
            .Where(participant => participant.RemovedAt is null && !participant.AwaitingFirstContact)
            .Select(participant => participant.UserId)
            .Distinct(StringComparer.Ordinal);

        foreach (var viewerId in ownerSaved.Concat(savedOwner).Concat(conversationUserIds).Concat(requestViewers).Concat(additionalViewerIds ?? []).Append(userId).Distinct(StringComparer.Ordinal))
            await hub.Clients.Group(GroupsFor.User(viewerId)).SendAsync("profile.updated",
                ProfileVisibilityFor(owner, viewerId, ownerSaved.Contains(viewerId), savedOwner.Contains(viewerId)), cancellationToken);
    }

    private static async Task NotifyUsers(IHubContext<NivraHub> hub, IEnumerable<string> userIds, string method, object payload)
    {
        foreach (var userId in userIds.Distinct(StringComparer.Ordinal))
        {
            await hub.Clients.Group(GroupsFor.User(userId)).SendAsync(method, payload);
        }
    }

    private static string? NormalizeOptional(string? value)
    {
        var trimmed = value?.Trim();
        return string.IsNullOrWhiteSpace(trimmed) ? null : trimmed;
    }

    private static string? NormalizeAliasCandidate(string? value)
    {
        var alias = NormalizeOptional(value)?.TrimStart('@');
        return alias is not null && AliasPattern.IsMatch(alias)
            ? PgSqlNivraStore.NormalizeAlias(alias)
            : null;
    }

    private static string? FirstNonBlank(params string?[] values)
    {
        foreach (var value in values)
        {
            var normalized = NormalizeOptional(value);
            if (normalized is not null)
            {
                return normalized;
            }
        }

        return null;
    }

    private static List<string> NormalizeContactHashes(IEnumerable<string>? values, int maxCount)
    {
        var limit = Math.Clamp(maxCount, 1, 10_000);
        return (values ?? Enumerable.Empty<string>())
            .Where(hash => !string.IsNullOrWhiteSpace(hash))
            .Select(hash => hash.Trim().ToLowerInvariant())
            .Where(PrivacyHashes.IsSha256Hex)
            .Distinct(StringComparer.Ordinal)
            .Take(limit)
            .ToList();
    }

    private static async Task NotifyContactJoinedWatchersAsync(
        NivraDbContext db,
        PushNotificationService pushNotifications,
        string joinedUserId,
        string? phoneHash,
        CancellationToken cancellationToken)
    {
        if (string.IsNullOrWhiteSpace(phoneHash))
        {
            return;
        }

        var canBeDiscovered = await db.Users.AsNoTracking().AnyAsync(user =>
            user.Id == joinedUserId &&
            user.DisabledAt == null &&
            user.IsDiscoverable &&
            user.PhoneHash == phoneHash,
            cancellationToken);
        if (!canBeDiscovered)
        {
            return;
        }

        var watcherIds = await db.UserContactHashes.AsNoTracking()
            .Where(contactHash =>
                contactHash.ContactPhoneHash == phoneHash &&
                contactHash.UserId != joinedUserId)
            .Join(
                db.Users.AsNoTracking().Where(user => user.DisabledAt == null),
                contactHash => contactHash.UserId,
                user => user.Id,
                (contactHash, _) => contactHash.UserId)
            .Distinct()
            .Take(10_000)
            .ToListAsync(cancellationToken);

        foreach (var watcherId in watcherIds)
        {
            await pushNotifications.SendContactJoinedAsync(watcherId, cancellationToken);
        }
    }

    private static string? NormalizePhone(string? value)
    {
        var trimmed = NormalizeOptional(value);
        if (trimmed is null)
        {
            return null;
        }

        var hasPlus = trimmed.StartsWith('+');
        var digits = new string(trimmed.Where(char.IsDigit).ToArray());
        if (digits.Length < 7 || digits.Length > 15)
        {
            return null;
        }

        return hasPlus ? $"+{digits}" : digits;
    }

    private static string? NormalizeProfilePhoto(string? value)
    {
        var trimmed = NormalizeOptional(value);
        if (trimmed is null)
        {
            return null;
        }

        if (!trimmed.StartsWith("data:image/", StringComparison.OrdinalIgnoreCase) || trimmed.Length > 350_000)
        {
            return null;
        }

        return trimmed;
    }

    private static string? ClientIp(HttpContext http) => http.Connection.RemoteIpAddress?.ToString();

    private static IResult Error(string code, string message, int statusCode = StatusCodes.Status400BadRequest)
    {
        return Results.Json(new ApiError(code, message), statusCode: statusCode);
    }
}
