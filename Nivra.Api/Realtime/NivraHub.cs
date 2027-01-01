using System.Collections.Concurrent;
using Microsoft.AspNetCore.SignalR;
using Microsoft.EntityFrameworkCore;
using Nivra.Api.Contracts;
using Nivra.Api.Domain;
using Nivra.Api.Infrastructure;
using Nivra.Api.Security;
using Nivra.Api.Services;
using StackExchange.Redis;

namespace Nivra.Api.Realtime;

public sealed class NivraHub(
    TokenService tokenService,
    INivraStore store,
    NivraDbContext db,
    QrLoginService qrLogin,
    RealtimePresence presence,
    EncryptedFileStorage storage,
    PushNotificationService pushNotifications,
    LiveKitTokenService liveKit,
    ILogger<NivraHub> logger,
    TimeProvider timeProvider,
    IConfiguration? configuration = null) : Hub
{
    private const string ForceWipeCode = "FORCE_WIPE";

    public override async Task OnConnectedAsync()
    {
        var http = Context.GetHttpContext();
        var token = http?.Request.Query["access_token"].FirstOrDefault();
        var authorization = http?.Request.Headers.Authorization.ToString();
        var qrId = http?.Request.Query["qr_login_id"].FirstOrDefault();
        var qrCode = http?.Request.Query["qr_code"].FirstOrDefault();
        var qrLink = http?.Request.Query["qr_link"].FirstOrDefault();

        if (string.IsNullOrWhiteSpace(token) && authorization?.StartsWith("Bearer ", StringComparison.OrdinalIgnoreCase) == true)
        {
            token = authorization["Bearer ".Length..].Trim();
        }

        if (string.IsNullOrWhiteSpace(token) &&
            !string.IsNullOrWhiteSpace(qrId) &&
            !string.IsNullOrWhiteSpace(qrCode) &&
            qrLogin.IsValid(qrId, qrCode))
        {
            await Groups.AddToGroupAsync(Context.ConnectionId, GroupsFor.QrLogin(qrId));
            qrLogin.AttachConnection(qrId, qrCode, Context.ConnectionId);
            await base.OnConnectedAsync();
            return;
        }

        if (string.IsNullOrWhiteSpace(token) &&
            string.Equals(qrLink, "1", StringComparison.Ordinal))
        {
            Context.Items["qr_link"] = true;
            await Clients.Caller.SendAsync("qr.connection-ready", new { connectionId = Context.ConnectionId }, Context.ConnectionAborted);
            await base.OnConnectedAsync();
            return;
        }

        var currentUser = string.IsNullOrWhiteSpace(token)
            ? null
            : await tokenService.ValidateAccessTokenAsync(token, store, Context.ConnectionAborted);
        if (currentUser is null)
        {
            Context.Abort();
            return;
        }

        Context.Items["current_user"] = currentUser;
        var now = timeProvider.GetUtcNow();
        var device = await store.GetDeviceAsync(currentUser.DeviceId, Context.ConnectionAborted);
        if (device is null || device.RevokedAt is not null)
        {
            await Clients.Caller.SendAsync(ForceWipeCode, new
            {
                code = ForceWipeCode,
                deviceId = currentUser.DeviceId,
                revokedAt = device?.RevokedAt
            }, Context.ConnectionAborted);
            Context.Abort();
            return;
        }

        if (device is not null)
        {
            device.LastSeenAt = now;
            await store.SaveChangesAsync(Context.ConnectionAborted);
        }
        await Groups.AddToGroupAsync(Context.ConnectionId, GroupsFor.User(currentUser.UserId));
        await Groups.AddToGroupAsync(Context.ConnectionId, GroupsFor.Device(currentUser.DeviceId));
        presence.Connect(currentUser.UserId, Context.ConnectionId);
        await BroadcastPresenceAsync(currentUser.UserId, true, now, Context.ConnectionAborted);
        await base.OnConnectedAsync();
    }

    public override async Task OnDisconnectedAsync(Exception? exception)
    {
        if (TryGetCurrentUser(out var currentUser))
        {
            presence.Disconnect(currentUser.UserId, Context.ConnectionId);
            var now = timeProvider.GetUtcNow();
            var device = await store.GetDeviceAsync(currentUser.DeviceId, CancellationToken.None);
            if (device is not null && device.RevokedAt is null)
            {
                device.LastSeenAt = now;
                await store.SaveChangesAsync(CancellationToken.None);
            }
            await BroadcastPresenceAsync(currentUser.UserId, presence.IsConnected(currentUser.UserId), now, CancellationToken.None);

            if (Context.Items.TryGetValue("vault_rooms", out var value) &&
                value is HashSet<string> roomIds)
            {
                try
                {
                    foreach (var roomId in roomIds)
                    {
                        var room = await db.VaultRooms.FirstOrDefaultAsync(candidate => candidate.Id == roomId && candidate.ClosedAt == null, CancellationToken.None);
                        var member = await db.VaultRoomMembers.FirstOrDefaultAsync(candidate => candidate.VaultRoomId == roomId && candidate.UserId == currentUser.UserId, CancellationToken.None);
                        if (room is null || member is null)
                        {
                            continue;
                        }

                        member.LastSeenAt = now;
                        if (room.RetentionMode == VaultRetentionMode.BurnOnExit)
                        {
                            member.Status = VaultMemberStatus.Left;
                            member.LeftAt = now;
                            room.ClosedAt = now;
                            room.UpdatedAt = now;
                            await BurnVaultRoomFilesAsync(roomId, CancellationToken.None);
                            await Clients.Group(GroupsFor.VaultRoom(roomId)).SendAsync("vault.closed", new
                            {
                                roomId,
                                userId = currentUser.UserId,
                                closedAt = now
                            }, CancellationToken.None);
                        }
                    }

                    await db.SaveChangesAsync(CancellationToken.None);
                }
                catch (Exception cleanupException) when (cleanupException is DbUpdateException or InvalidOperationException)
                {
                    logger.LogWarning(cleanupException, "Vault disconnect cleanup could not complete for user {UserId}.", currentUser.UserId);
                }
            }
        }

        await base.OnDisconnectedAsync(exception);
    }

    private async Task BroadcastPresenceAsync(string userId, bool online, DateTimeOffset at, CancellationToken cancellationToken)
    {
        try
        {
            var audience = new HashSet<string>(StringComparer.Ordinal) { userId };
            var conversations = await db.Conversations
                .AsNoTracking()
                .Where(conversation => conversation.Participants.Any(participant => participant.UserId == userId && participant.RemovedAt == null))
                .OrderByDescending(conversation => conversation.LastMessageAt ?? conversation.UpdatedAt)
                .Take(300)
                .ToListAsync(cancellationToken);

            foreach (var participant in conversations.SelectMany(conversation => conversation.Participants))
            {
                if (participant.RemovedAt is null && !participant.AwaitingFirstContact && !string.IsNullOrWhiteSpace(participant.UserId))
                {
                    audience.Add(participant.UserId);
                }
            }

            var contacts = await db.Contacts
                .AsNoTracking()
                .Where(contact => contact.OwnerUserId == userId || contact.ContactUserId == userId)
                .Select(contact => new { contact.OwnerUserId, contact.ContactUserId })
                .Take(1000)
                .ToListAsync(cancellationToken);

            foreach (var contact in contacts)
            {
                audience.Add(contact.OwnerUserId == userId ? contact.ContactUserId : contact.OwnerUserId);
            }

            var response = new PresenceResponse(userId, online, at);
            foreach (var targetUserId in audience)
            {
                await Clients.Group(GroupsFor.User(targetUserId)).SendAsync("presence.changed", response, cancellationToken);
            }
        }
        catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
        {
        }
        catch (Exception broadcastException)
        {
            logger.LogWarning(broadcastException, "Presence broadcast could not complete for user {UserId}.", userId);
        }
    }

    public string GetConnectionId() => Context.ConnectionId;

    public async Task<List<PresenceResponse>> Presence(List<string> userIds)
    {
        if (!TryGetCurrentUser(out _))
        {
            return [];
        }

        var ids = (userIds ?? [])
            .Where(id => !string.IsNullOrWhiteSpace(id))
            .Distinct(StringComparer.Ordinal)
            .Take(80)
            .ToList();
        if (ids.Count == 0)
        {
            return [];
        }

        var lastSeen = await db.Devices
            .AsNoTracking()
            .Where(device => ids.Contains(device.UserId) && device.RevokedAt == null)
            .GroupBy(device => device.UserId)
            .Select(group => new { UserId = group.Key, LastSeenAt = group.Max(device => device.LastSeenAt) })
            .ToDictionaryAsync(item => item.UserId, item => item.LastSeenAt, Context.ConnectionAborted);

        return ids.Select(id =>
            new PresenceResponse(id, presence.IsConnected(id), lastSeen.TryGetValue(id, out var seen) ? seen : null))
            .ToList();
    }

    public async Task SyncReadReceipts(string conversationId, List<string> messageIds, List<string>? openedMessageIds = null)
    {
        if (!TryGetCurrentUser(out var currentUser) ||
            string.IsNullOrWhiteSpace(conversationId) ||
            !await store.IsActiveParticipantAsync(conversationId, currentUser.UserId, Context.ConnectionAborted))
        {
            return;
        }

        var ids = (messageIds ?? [])
            .Where(id => !string.IsNullOrWhiteSpace(id) && id.Length <= 64)
            .Distinct(StringComparer.Ordinal)
            .Take(500)
            .ToList();
        if (ids.Count == 0)
        {
            return;
        }
        var openedIds = (openedMessageIds ?? [])
            .Where(id => !string.IsNullOrWhiteSpace(id))
            .Distinct(StringComparer.Ordinal)
            .Where(ids.Contains)
            .Take(500)
            .ToList();
        var now = timeProvider.GetUtcNow();
        ids = await AccountMessageReads.RecordAsync(db, conversationId, ids.Except(openedIds, StringComparer.Ordinal).ToList(),
            currentUser.UserId, now, Context.ConnectionAborted);

        if (openedIds.Count > 0)
        {
            var openedMessages = await db.Messages
                .Include(message => message.Receipts)
                .Where(message =>
                    message.ConversationId == conversationId &&
                    openedIds.Contains(message.Id) &&
                    message.DeleteAfterRead)
                .ToListAsync(Context.ConnectionAborted);
            var persistedOpenedIds = new List<string>();

            foreach (var message in openedMessages)
            {
                var ownReceipts = message.Receipts
                    .Where(receipt => receipt.UserId == currentUser.UserId)
                    .ToList();
                if (ownReceipts.Count == 0)
                {
                    continue;
                }

                foreach (var receipt in ownReceipts)
                {
                    // Opening consumes the card account-wide, but proves delivery only here.
                    if (receipt.DeviceId == currentUser.DeviceId) receipt.DeliveredAt ??= now;
                    receipt.ReadAt ??= now;
                    receipt.DeletedAt ??= now;
                }
                persistedOpenedIds.Add(message.Id);
            }

            openedIds = persistedOpenedIds;
            if (openedIds.Count > 0)
            {
                await db.SaveChangesAsync(Context.ConnectionAborted);
                ids = ids
                    .Concat(openedIds)
                    .Distinct(StringComparer.Ordinal)
                    .Take(500)
                    .ToList();

                foreach (var message in openedMessages.Where(message => openedIds.Contains(message.Id)))
                {
                    await Clients.Group(GroupsFor.User(message.SenderUserId)).SendAsync("message.receipt", new
                    {
                        messageId = message.Id,
                        userId = currentUser.UserId,
                        deviceId = currentUser.DeviceId,
                        kind = ReceiptKind.Read,
                        opened = true,
                        at = now
                    }, Context.ConnectionAborted);
                }
            }
        }

        if (ids.Count == 0) return;
        await AccountMessageReads.NotifyCommittedAsync(token =>
            Clients.Group(GroupsFor.User(currentUser.UserId)).SendAsync("sync_read_receipts", new
            {
                conversationId,
                messageIds = ids,
                openedMessageIds = openedIds,
                userId = currentUser.UserId,
                sourceDeviceId = currentUser.DeviceId,
                at = now
            }, token), logger);
    }

    public async Task CallAnsweredElsewhere(string callId)
    {
        if (!TryGetCurrentUser(out var currentUser) || string.IsNullOrWhiteSpace(callId) ||
            !await store.IsSessionActiveAsync(currentUser.SessionId, currentUser.UserId, currentUser.DeviceId, timeProvider.GetUtcNow(), Context.ConnectionAborted))
        {
            return;
        }

        var call = await store.GetCallAsync(callId, Context.ConnectionAborted);
        if (call is null || !call.ParticipantSessions.TryGetValue(currentUser.UserId, out var owner) || owner.DeviceId != currentUser.DeviceId)
        {
            return;
        }

        await Clients.Group(GroupsFor.User(currentUser.UserId)).SendAsync("call_answered_elsewhere", new
        {
            callId,
            answeredByUserId = currentUser.UserId,
            answeredByDeviceId = currentUser.DeviceId,
            answeredBySessionId = owner.ClientSessionId,
            at = timeProvider.GetUtcNow()
        }, Context.ConnectionAborted);
    }

    public Task<CallResponse> CallUser(StartCallRequest request) => CallCoordination.RunAsync<CallResponse>(db, async () =>
    {
        if (!TryGetCurrentUser(out var currentUser) ||
            !await store.IsSessionActiveAsync(currentUser.SessionId, currentUser.UserId, currentUser.DeviceId, timeProvider.GetUtcNow(), Context.ConnectionAborted))
        {
            throw new HubException("No autenticado.");
        }

        if (request.ClientProtocol < 2) throw new HubException("CLIENT_UPGRADE_REQUIRED: Actualiza Nivra para usar llamadas seguras.");
        if (request.MediaEncryption is not null && request.MediaEncryption != "livekit-e2ee-v1") throw new HubException("El modo de cifrado de llamada no es válido.");
        if (!CallCoordination.IsValidSessionId(request.ClientSessionId) || !Enum.IsDefined(request.Type))
        {
            throw new HubException("La sesión o el tipo de llamada no es válido.");
        }
        var participants = (request.ParticipantUserIds ?? [])
            .Append(currentUser.UserId)
            .Where(id => !string.IsNullOrWhiteSpace(id))
            .Distinct(StringComparer.Ordinal)
            .ToHashSet(StringComparer.Ordinal);

        ConversationRecord? conversation = null;
        if (request.ConversationId is not null)
        {
            conversation = await store.GetConversationAsync(request.ConversationId, Context.ConnectionAborted);
            if (conversation is null || !conversation.Participants.Any(participant => participant.UserId == currentUser.UserId && participant.RemovedAt is null))
            {
                throw new HubException("Chat no encontrado.");
            }

            participants = conversation.Participants
                .Where(participant => participant.RemovedAt is null)
                .Select(participant => participant.UserId)
                .ToHashSet(StringComparer.Ordinal);
        }

        if (participants.Count < 2 || !await store.UsersExistAsync(participants, Context.ConnectionAborted))
        {
            throw new HubException("La llamada necesita al menos dos usuarios validos.");
        }

        var isGroup = conversation?.Type == ConversationType.Group;
        if ((isGroup || participants.Count > 2) && request.MediaEncryption != "livekit-e2ee-v1") throw new HubException("Las salas grupales requieren cifrado de extremo a extremo.");
        if ((isGroup || participants.Count > 2) && !liveKit.IsConfigured)
        {
            throw new HubException("Las llamadas grupales requieren LiveKit configurado en el servidor.");
        }
        if (!isGroup && participants.Count == 2 &&
            await ContactBlockPolicy.BetweenAsync(db, participants.First(), participants.Last(), Context.ConnectionAborted))
            throw new HubException("No se puede iniciar esta llamada.");
        await using var transaction = await CallCoordination.LockAsync(db,
            isGroup ? $"group-call:{request.ConversationId}" : $"call-start:{currentUser.UserId}:{currentUser.DeviceId}:{request.ClientSessionId}", Context.ConnectionAborted);
        if (!isGroup && participants.Count == 2)
        {
            await ContactBlockPolicy.LockWithinTransactionAsync(db, participants.First(), participants.Last(), Context.ConnectionAborted);
            if (await ContactBlockPolicy.BetweenAsync(db, participants.First(), participants.Last(), Context.ConnectionAborted)) throw new HubException("No se puede iniciar esta llamada.");
        }
        if (isGroup)
        {
            var existing = await CallCoordination.FindActiveGroupCallAsync(db, request.ConversationId!, Context.ConnectionAborted);
            if (existing is not null)
            {
                await transaction.CommitAsync(Context.ConnectionAborted);
                return ToCallResponse(existing);
            }
        }
        var call = new CallSession
        {
            Id = NivraIds.NewId("cal"),
            ConversationId = request.ConversationId,
            InitiatorUserId = currentUser.UserId,
            InitiatorDeviceId = currentUser.DeviceId,
            InitiatorSessionId = request.ClientSessionId,
            MediaEncryption = request.MediaEncryption,
            Type = request.Type,
            Status = CallStatus.Ringing,
            ParticipantUserIds = participants,
            StartedAt = timeProvider.GetUtcNow()
        };
        CallCoordination.TryClaim(call, currentUser.UserId, currentUser.DeviceId, request.ClientSessionId);

        CallPushOutbox.Enqueue(db, call);
        var firstContact = Endpoints.EndpointExtensions.RevealDirect(conversation);
        await store.AddCallAsync(call, Context.ConnectionAborted);
        await transaction.CommitAsync(Context.ConnectionAborted);
        var response = ToCallResponse(call);
        await new CallNotificationDispatch(logger).SendToUsersAsync(Clients, participants, call.Id, "call.started", response, Context.ConnectionAborted);
        await Endpoints.EndpointExtensions.NotifyFirstContactAsync(firstContact, conversation, store, Clients, logger);
        return response;
    });

    public async Task Typing(string conversationId, string encryptedState)
    {
        if (!TryGetCurrentUser(out var currentUser) || string.IsNullOrWhiteSpace(encryptedState) || encryptedState.Length > 262_144)
        {
            return;
        }

        var participants = await db.Conversations.Where(conversation => conversation.Id == conversationId)
            .SelectMany(conversation => conversation.Participants.Where(member => member.RemovedAt == null && !member.AwaitingFirstContact).Select(member => member.UserId))
            .ToListAsync(Context.ConnectionAborted);
        if (!participants.Contains(currentUser.UserId, StringComparer.Ordinal)) return;
        await Clients.Groups(participants.Where(userId => userId != currentUser.UserId).Select(GroupsFor.User).ToArray()).SendAsync("conversation.typing", new
        {
            conversationId,
            senderUserId = currentUser.UserId,
            senderDeviceId = currentUser.DeviceId,
            encryptedState
        }, Context.ConnectionAborted);
    }

    public async Task JoinConversation(string conversationId)
    {
        if (TryGetCurrentUser(out var currentUser) && await store.IsActiveParticipantAsync(conversationId, currentUser.UserId, Context.ConnectionAborted))
        {
            await Groups.AddToGroupAsync(Context.ConnectionId, GroupsFor.Conversation(conversationId));
        }
    }

    public async Task JoinVaultRoom(string roomId)
    {
        if (!TryGetCurrentUser(out var currentUser) ||
            !await store.IsSessionActiveAsync(currentUser.SessionId, currentUser.UserId, currentUser.DeviceId, timeProvider.GetUtcNow(), Context.ConnectionAborted))
        {
            throw new HubException("La sesión ya no está autorizada.");
        }

        var now = timeProvider.GetUtcNow();
        var canEnter = await db.VaultRooms.AnyAsync(room =>
            room.Id == roomId &&
            room.ClosedAt == null &&
            (room.ExpiresAt == null || room.ExpiresAt > now) &&
            db.VaultRoomMembers.Any(member =>
                member.VaultRoomId == room.Id &&
                member.UserId == currentUser.UserId &&
                member.Status == VaultMemberStatus.Active),
            Context.ConnectionAborted);
        if (!canEnter)
        {
            throw new HubException("La sala terminó o ya no tienes acceso. Vuelve al chat para iniciar otra conversación.");
        }

        await Groups.AddToGroupAsync(Context.ConnectionId, GroupsFor.VaultRoom(roomId));
        TrackVaultRoom(roomId);

        var memberRecord = await db.VaultRoomMembers.FirstOrDefaultAsync(member => member.VaultRoomId == roomId && member.UserId == currentUser.UserId, Context.ConnectionAborted);
        if (memberRecord is not null)
        {
            memberRecord.LastSeenAt = now;
            await db.SaveChangesAsync(Context.ConnectionAborted);
        }
    }

    // Detach this connection without taking the destructive membership/owner-close path.
    public async Task CloseVaultRoomView(string roomId)
    {
        if (!TryGetCurrentUser(out var current) ||
            !await store.IsSessionActiveAsync(current.SessionId, current.UserId, current.DeviceId, timeProvider.GetUtcNow(), Context.ConnectionAborted))
            throw new HubException("La sesión ya no está autorizada.");
        var now = timeProvider.GetUtcNow();
        var canCloseView = await db.VaultRooms.AsNoTracking().AnyAsync(room => room.Id == roomId && room.ClosedAt == null &&
            room.RetentionMode != VaultRetentionMode.BurnOnExit && (room.ExpiresAt == null || room.ExpiresAt > now) &&
            db.VaultRoomMembers.Any(member => member.VaultRoomId == room.Id && member.UserId == current.UserId && member.Status == VaultMemberStatus.Active), Context.ConnectionAborted);
        if (!canCloseView) throw new HubException("La vista no está disponible. Las salas temporales deben salir y limpiarse.");
        await Groups.RemoveFromGroupAsync(Context.ConnectionId, GroupsFor.VaultRoom(roomId), Context.ConnectionAborted);
        if (Context.Items.TryGetValue("vault_rooms", out var tracked) && tracked is HashSet<string> rooms) rooms.Remove(roomId);
    }

    public Task LeaveVaultRoom(string roomId) => CallCoordination.RunAsync(db, async () =>
    {
        if (!TryGetCurrentUser(out var current) ||
            !await store.IsSessionActiveAsync(current.SessionId, current.UserId, current.DeviceId, timeProvider.GetUtcNow(), Context.ConnectionAborted))
            throw new HubException("La sesión ya no está autorizada.");
        await using var transaction = await CallCoordination.LockAsync(db, "vault-room:" + roomId, Context.ConnectionAborted);
        var room = await db.VaultRooms.FirstOrDefaultAsync(item => item.Id == roomId, Context.ConnectionAborted);
        var member = await db.VaultRoomMembers.FirstOrDefaultAsync(item => item.VaultRoomId == roomId && item.UserId == current.UserId, Context.ConnectionAborted);
        if (room == null || member == null) throw new HubException("La sala no está disponible.");
        var now = timeProvider.GetUtcNow();
        var wasActive = member.Status == VaultMemberStatus.Active;
        member.Status = VaultMemberStatus.Left;
        member.LeftAt = now;
        if (room.ClosedAt == null && ((room.RetentionMode == VaultRetentionMode.BurnOnExit && wasActive) || room.OwnerUserId == current.UserId))
        {
            room.ClosedAt = now;
            await BurnVaultRoomFilesAsync(roomId, Context.ConnectionAborted);
        }
        room.UpdatedAt = now;
        await db.SaveChangesAsync(Context.ConnectionAborted);
        await transaction.CommitAsync(Context.ConnectionAborted);
        var audience = await db.VaultRoomMembers.Where(item => item.VaultRoomId == roomId).Select(item => item.UserId).ToListAsync(Context.ConnectionAborted);
        await NotifyUsersAsync(audience, "vault.left", new {roomId, userId=current.UserId, closedAt=room.ClosedAt});
        await Groups.RemoveFromGroupAsync(Context.ConnectionId, GroupsFor.VaultRoom(roomId));
        return true;
    });

    public Task SendVaultRoomMessage(string roomId, VaultRealtimeMessageRequest request) => SendVaultCore(roomId, request, configuration?.GetValue<bool>("Ratchet:RequireHybrid") == true);
    public Task SendVaultRoomRatchetMessage(string roomId, VaultRealtimeMessageRequest request) => SendVaultCore(roomId, request, true);
    private async Task SendVaultCore(string roomId, VaultRealtimeMessageRequest request, bool requireHybrid)
    {
        if (!TryGetCurrentUser(out var currentUser) ||
            request.Recipients is null ||
            request.Recipients.Count == 0 ||
            !await IsActiveVaultMemberAsync(roomId, currentUser.UserId))
        {
            throw new HubException("La sala ya no está disponible para este dispositivo.");
        }

        var now = timeProvider.GetUtcNow();
        if (request.Recipients.Count > 1024 || string.IsNullOrWhiteSpace(request.ClientMessageId) || request.ClientMessageId.Length > 128) throw new HubException("Mensaje de sala inválido.");
        if (!await store.IsSessionActiveAsync(currentUser.SessionId, currentUser.UserId, currentUser.DeviceId, now, Context.ConnectionAborted)) throw new HubException("La sesión de este dispositivo dejó de estar autorizada.");
        var activeUsers = await db.VaultRoomMembers.Where(member => member.VaultRoomId == roomId && member.Status == VaultMemberStatus.Active).Select(member => member.UserId).ToListAsync(Context.ConnectionAborted);
        if (activeUsers.Count < 2 && await db.VaultRooms.AnyAsync(room => room.Id == roomId && room.RetentionMode == VaultRetentionMode.BurnOnExit, Context.ConnectionAborted))
            throw new HubException("Espera a que tu contacto entre al chat incógnito antes de enviar.");
        var deviceIds = request.Recipients.Select(recipient => recipient.DeviceId).Distinct().ToArray();
        var devices = await db.Devices.AsNoTracking().Where(device => deviceIds.Contains(device.Id) && device.RevokedAt == null && device.IsTrusted && db.Users.Any(user => user.Id == device.UserId && user.DisabledAt == null)).ToDictionaryAsync(device => device.Id, Context.ConnectionAborted);
        if (!request.Recipients.Select(recipient => recipient.UserId).ToHashSet(StringComparer.Ordinal).SetEquals(activeUsers) ||
            request.Recipients.Select(recipient => (recipient.UserId, recipient.DeviceId)).Distinct().Count() != request.Recipients.Count ||
            request.Recipients.Any(recipient => !devices.TryGetValue(recipient.DeviceId, out var device) || device.UserId != recipient.UserId || string.IsNullOrWhiteSpace(recipient.Ciphertext)) ||
            !await RatchetMessagePolicy.ValidAsync(db, currentUser.UserId, currentUser.DeviceId, roomId, request.ClientMessageId, request.Recipients, Context.ConnectionAborted,
                requireHybrid, request.SharedPayloadIv, request.SharedPayloadCiphertext)) throw new HubException("Actualiza los dispositivos de la sala y comprueba su cifrado antes de enviar.");
        var response = new VaultRealtimeMessageResponse(
            NivraIds.NewId("vmsg"),
            roomId,
            string.IsNullOrWhiteSpace(request.ClientMessageId) ? $"hub-{Guid.NewGuid():N}" : request.ClientMessageId,
            currentUser.UserId,
            currentUser.DeviceId,
            request.Kind,
            request.Recipients,
            request.FileObjectId,
            now,
            request.SharedPayloadIv,
            request.SharedPayloadCiphertext);

        await Clients.Group(GroupsFor.VaultRoom(roomId)).SendAsync("vault.message", response, Context.ConnectionAborted);
    }

    private Task<bool> IsActiveVaultMemberAsync(string roomId, string userId)
    {
        var now = timeProvider.GetUtcNow();
        return db.VaultRooms.AnyAsync(room =>
            room.Id == roomId &&
            room.ClosedAt == null &&
            (room.ExpiresAt == null || room.ExpiresAt > now) &&
            db.VaultRoomMembers.Any(member =>
                member.VaultRoomId == room.Id &&
                member.UserId == userId &&
                member.Status == VaultMemberStatus.Active),
            Context.ConnectionAborted);
    }

    private void TrackVaultRoom(string roomId)
    {
        if (!Context.Items.TryGetValue("vault_rooms", out var value) || value is not HashSet<string> rooms)
        {
            rooms = new HashSet<string>(StringComparer.Ordinal);
            Context.Items["vault_rooms"] = rooms;
        }

        rooms.Add(roomId);
    }

    private async Task BurnVaultRoomFilesAsync(string roomId, CancellationToken cancellationToken)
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

    private async Task NotifyUsersAsync(IEnumerable<string> userIds, string method, object payload)
    {
        foreach (var userId in userIds.Distinct(StringComparer.Ordinal))
        {
            await Clients.Group(GroupsFor.User(userId)).SendAsync(method, payload, Context.ConnectionAborted);
        }
    }

    private async Task SendIncomingCallPushesAsync(CallSession call, string callerUserId, IEnumerable<string> participantUserIds)
    {
        var callerName = await GetCallerNameAsync(callerUserId, Context.ConnectionAborted);
        var callees = participantUserIds
            .Where(userId => userId != callerUserId)
            .Distinct(StringComparer.Ordinal)
            .ToList();

        foreach (var userId in callees)
        {
            await pushNotifications.SendIncomingCallAsync(userId, call.ConversationId, call.Id, callerUserId, callerName, call.Type, Context.ConnectionAborted);
        }
    }

    private async Task<string> GetCallerNameAsync(string callerUserId, CancellationToken cancellationToken)
    {
        var caller = await db.Users
            .AsNoTracking()
            .Where(user => user.Id == callerUserId)
            .Select(user => new { user.Alias, user.DisplayName })
            .FirstOrDefaultAsync(cancellationToken);

        return string.IsNullOrWhiteSpace(caller?.DisplayName)
            ? caller?.Alias ?? "un contacto"
            : caller.DisplayName;
    }

    private static CallResponse ToCallResponse(CallSession call)
    {
        return new CallResponse(call.Id, call.ConversationId, call.InitiatorUserId, call.Type, call.Status, call.ParticipantUserIds.ToList(), call.StartedAt, call.EndedAt, call.InitiatorDeviceId, call.InitiatorSessionId, new(call.ParticipantSessions, StringComparer.Ordinal), call.MediaEncryption);
    }

    private bool TryGetCurrentUser(out CurrentUser currentUser)
    {
        if (Context.Items.TryGetValue("current_user", out var value) && value is CurrentUser user)
        {
            currentUser = user;
            return true;
        }

        currentUser = default!;
        return false;
    }
}

public static class GroupsFor
{
    public static string User(string userId) => $"user:{userId}";
    public static string Device(string deviceId) => $"device:{deviceId}";
    public static string Conversation(string conversationId) => $"conversation:{conversationId}";
    public static string VaultRoom(string roomId) => $"vault-room:{roomId}";
    public static string QrLogin(string qrId) => $"qr-login:{qrId}";
}

public sealed class RealtimePresence(IConnectionMultiplexer? redis = null, InfrastructureReadiness? infrastructure = null, TimeProvider? clock = null)
{
    private readonly ConcurrentDictionary<string, ConcurrentDictionary<string, byte>> connectionsByUser = new(StringComparer.Ordinal);
    private readonly TimeProvider time = clock ?? TimeProvider.System;
    private string Key(string userId) => $"nivra:{infrastructure?.ClusterFingerprint}:presence:{userId}";
    private const int LifetimeSeconds = 90;

    public void Connect(string userId, string connectionId)
    {
        var connections = connectionsByUser.GetOrAdd(userId, _ => new ConcurrentDictionary<string, byte>(StringComparer.Ordinal));
        connections[connectionId] = 1;
        if (redis is not null) WriteConnection(userId, connectionId);
    }

    public void Disconnect(string userId, string connectionId)
    {
        if (!connectionsByUser.TryGetValue(userId, out var connections))
        {
            return;
        }

        connections.TryRemove(connectionId, out _);
        if (redis is not null)
        {
            try { redis.GetDatabase().SortedSetRemove(Key(userId), connectionId); }
            catch (RedisException) { /* The heartbeat lease expires if this node cannot clean up. */ }
        }
        if (connections.IsEmpty)
        {
            connectionsByUser.TryRemove(userId, out _);
        }
    }

    public bool IsConnected(string userId)
    {
        if (redis is not null)
        {
            try
            {
                return (long)redis.GetDatabase().ScriptEvaluate("redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', ARGV[1]); return redis.call('ZCARD', KEYS[1])", [Key(userId)], [time.GetUtcNow().ToUnixTimeSeconds()]) > 0;
            }
            catch (RedisException) { return false; }
        }
        return connectionsByUser.TryGetValue(userId, out var connections) && !connections.IsEmpty;
    }

    public void RenewLocalConnections()
    {
        if (redis is null) return;
        foreach (var user in connectionsByUser)
            foreach (var connection in user.Value.Keys) WriteConnection(user.Key, connection);
    }

    private void WriteConnection(string userId, string connectionId)
    {
        redis!.GetDatabase().ScriptEvaluate("redis.call('ZADD', KEYS[1], ARGV[1], ARGV[2]); redis.call('EXPIRE', KEYS[1], ARGV[3]); return 1",
            [Key(userId)], [time.GetUtcNow().ToUnixTimeSeconds() + LifetimeSeconds, connectionId, LifetimeSeconds * 2]);
    }
}

public sealed record VaultRealtimeMessageRequest(
    string? ClientMessageId,
    MessageKind Kind,
    List<RecipientCipherRequest> Recipients,
    string? FileObjectId,
    string? SharedPayloadIv = null,
    string? SharedPayloadCiphertext = null);

public sealed record PresenceResponse(string UserId, bool Online, DateTimeOffset? LastSeenAt);

public sealed record VaultRealtimeMessageResponse(
    string Id,
    string VaultRoomId,
    string ClientMessageId,
    string SenderUserId,
    string SenderDeviceId,
    MessageKind Kind,
    List<RecipientCipherRequest> Recipients,
    string? FileObjectId,
    DateTimeOffset SentAt,
    string? SharedPayloadIv = null,
    string? SharedPayloadCiphertext = null);
