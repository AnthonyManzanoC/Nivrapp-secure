using Nivra.Api.Domain;
using Nivra.Api.Security;

namespace Nivra.Api.Contracts;

public sealed record ApiError(string Code, string Message);

public sealed record RegisterRequest(
    string Alias,
    string Password,
    string DeviceName,
    KeyBundleRequest KeyBundle,
    string? DisplayName,
    string? Email,
    string? Phone,
    string? HardwareId,
    string? AuthKey = null, string? AuthSalt = null);

public sealed record CredentialParametersRequest(string Purpose, string? Alias = null);

public sealed record LoginRequest(
    string Alias,
    string Password,
    string DeviceName,
    KeyBundleRequest? KeyBundle,
    string? HardwareId,
    bool ResolveOnly = false,
    string? RecoverRatchetDeviceId = null,
    string? AuthKey = null, string? AuthSalt = null, bool UpgradeCredential = false);

public sealed record PrivateRegisterRequest(string Password, string DeviceName, KeyBundleRequest KeyBundle, string? HardwareId,
    string? AuthKey = null, string? AuthSalt = null);
public sealed record LoginIdentityResponse(string Alias, string UserId, string? DeviceId, string? IdentityKey, bool RatchetRegistered=false, string? AuthSalt=null);

public sealed record RefreshTokenRequest(string RefreshToken);

public sealed record AuthResponse(
    UserResponse User,
    DeviceResponse Device,
    TokenPair Tokens);

public sealed record UserResponse(
    string Id,
    string Alias,
    string? DisplayName,
    string? Email,
    string? Phone,
    string? Bio,
    string? ProfilePhotoDataUrl,
    bool IsDiscoverable,
    bool AllowStoryReposts,
    string PlanCode,
    PrivacySettings PrivacySettings,
    DateTimeOffset CreatedAt,
    string? NivraNumber = null,
    bool IsPrivateAccount = false);

public sealed record PatchProfileRequest(
    string? Alias,
    string? DisplayName,
    string? Email,
    string? Phone,
    string? Bio,
    string? ProfilePhotoDataUrl,
    bool? IsDiscoverable,
    bool? AllowStoryReposts);

public sealed record PhoneOtpStartRequest(string Phone);

public sealed record PhoneOtpStartResponse(DateTimeOffset ExpiresAt, string DeliveryHint);

public sealed record PhoneOtpVerifyRequest(
    string Phone,
    string Code,
    string DeviceName,
    KeyBundleRequest KeyBundle,
    string? HardwareId);

public sealed record FirebasePhoneVerifyRequest(
    string FirebaseToken,
    string DeviceName,
    KeyBundleRequest KeyBundle,
    string? HardwareId);

public sealed record PhoneOtpVerifyResponse(
    bool RequiresAlias,
    AuthResponse? Auth,
    string? PhoneSetupToken,
    DateTimeOffset? PhoneSetupExpiresAt,
    string? Phone);

public sealed record CompletePhoneAliasRequest(
    string PhoneSetupToken,
    string Alias,
    string? DisplayName,
    string DeviceName,
    KeyBundleRequest KeyBundle,
    string? HardwareId);

public sealed record QrLoginStartRequest(string DeviceName, KeyBundleRequest? KeyBundle, string? PublicKey, string? HardwareId,bool? IncludeHistory=null);

public sealed record QrLoginStartResponse(string QrId, string Code, string SyncToken, string DeepLink, DateTimeOffset ExpiresAt);

public sealed record DeviceContinuityRequest(string TargetIdentity,string Signature);
public sealed record DeviceContinuityResponse(string SourceDeviceId,string Signature);
public sealed record QrLoginAuthorizeRequest(string QrId, string Code, string? EncryptedPayload,DeviceContinuityRequest? DeviceContinuity=null,bool? HistoryIncluded=null);

public sealed record QrLoginAuthorizedResponse(AuthResponse Auth, string EncryptedPayload);

public sealed record QrLoginStatusResponse(string Status, AuthResponse? Auth, string? EncryptedPayload);

public sealed record QrLinkAuthorizeRequest(string TargetConnectionId, string EncryptedPayload);

public sealed record KeyBundleRequest(
    string? IdentityKey,
    string? SignedPreKey,
    string? PreKeySignature,
    List<string>? OneTimePreKeys);

public sealed record DeviceResponse(
    string Id,
    string UserId,
    string Name,
    bool IsTrusted,
    DateTimeOffset CreatedAt,
    DateTimeOffset? LastSeenAt,
    DateTimeOffset? RevokedAt,
    string? HardwareId);

public sealed record LinkDeviceRequest(string DeviceName, KeyBundleRequest KeyBundle, string? HardwareId);

public sealed record PublicDeviceKeyResponse(
    string DeviceId,
    string DeviceName,
    KeyBundle KeyBundle,
    DateTimeOffset LastRotatedAt,DeviceContinuityResponse? Continuity=null, AccountDeviceCertificate? AccountCertificate=null);

public sealed record PublicKeyDirectoryResponse(string UserId, string Alias, List<PublicDeviceKeyResponse> Devices, AccountRootPublic? AccountIdentity=null);

public sealed record PublicKeyBatchRequest(List<string>? UserIds, List<string>? Aliases);

public sealed record CreateContactRequest(string Alias, string? NicknameCiphertext);

public sealed record ContactResponse(
    string UserId,
    string Alias,
    string? DisplayName,
    string? Phone,
    string? ProfilePhotoDataUrl,
    string? NicknameCiphertext,
    bool IsFavorite,
    bool IsMutualContact,
    DateTimeOffset CreatedAt,
    string? NivraNumber = null,
    bool IsPrivateAccount = false);

public sealed record PatchContactRequest(bool? IsFavorite, string? NicknameCiphertext);

public sealed record ContactRadarScanRequest(List<string>? PhoneHashes);

public sealed record ContactRadarScanResponse(
    int Submitted,
    int Matched,
    bool CurrentUserInRadar,
    List<UserSummaryResponse> People);

public sealed record UserSummaryResponse(
    string Id,
    string Alias,
    string? DisplayName,
    string? Phone,
    string? Bio,
    string? ProfilePhotoDataUrl,
    bool IsDiscoverable,
    bool AllowStoryReposts,
    bool IsContact,
    bool IsMutualContact,
    bool IsFavorite,
    string FriendshipState,
    string? NivraNumber = null,
    bool IsPrivateAccount = false);

public sealed record DirectorySearchResponse(string Query, List<UserSummaryResponse> People);

public sealed record CreateFriendRequestRequest(string? Alias, string? UserId, string? Message);

public sealed record FriendRequestResponse(
    string Id,
    UserSummaryResponse From,
    UserSummaryResponse To,
    FriendRequestStatus Status,
    string? Message,
    DateTimeOffset CreatedAt,
    DateTimeOffset UpdatedAt,
    DateTimeOffset? RespondedAt);

public sealed record CreateConversationRequest(
    ConversationType Type,
    List<string> ParticipantUserIds,
    string? TitleCiphertext,
    PrivacySettings? PrivacySettings,
    string? GroupName,
    string? GroupAvatar,
    GroupSettings? Settings,
    List<string>? Admins);

public sealed record PatchConversationRequest(
    string? TitleCiphertext,
    PrivacySettings? PrivacySettings,
    GroupSettings? Settings,
    string? GroupName,
    string? GroupAvatar);

public sealed record AddConversationParticipantsRequest(List<string>? ParticipantUserIds);

public sealed record UpdateConversationRolesRequest(List<string>? AdminUserIds, string? ParticipantUserId = null, bool? Admin = null);

public sealed record ConversationResponse(
    string Id,
    ConversationType Type,
    string? TitleCiphertext,
    string? GroupName,
    string? GroupAvatar,
    PrivacySettings PrivacySettings,
    GroupSettings Settings,
    List<ParticipantResponse> Participants,
    DateTimeOffset CreatedAt,
    DateTimeOffset UpdatedAt,
    DateTimeOffset? LastMessageAt,
    int GroupManagementVersion = 0,
    ConversationInboxState? InboxState = null);

public sealed record ConversationInboxState(bool MarkedUnread, long Revision);

public sealed record ChangeConversationInboxRequest(string? Action, long ExpectedRevision);

public sealed record ParticipantResponse(
    string UserId,
    ParticipantRole Role,
    bool CanInvite,
    bool CanChangePrivacy,
    DateTimeOffset JoinedAt,
    DateTimeOffset? RemovedAt,
    ParticipantPrivacyPolicyResponse? PrivacyPolicy,
    bool IsPrivateAccount = false);

public sealed record ParticipantPrivacyPolicyResponse(
    bool AllowForwarding,
    bool AllowScreenshots);

public sealed record SendMessageRequest(
    string ClientMessageId,
    MessageKind Kind,
    List<RecipientCipherRequest> Recipients,
    string? EncryptedPolicy,
    DateTimeOffset? ExpiresAt,
    bool DeleteAfterRead,
    string? SharedPayloadIv = null,
    string? SharedPayloadCiphertext = null,
    GroupHistoryShareRequest? GroupHistory = null);

public sealed record GroupHistoryShareRequest(string? RecipientUserId, List<string>? SourceMessageIds);

public sealed record RecipientCipherRequest(
    string UserId,
    string DeviceId,
    string Ciphertext,
    string? Header,
    string? FileObjectId);

public sealed record MessageResponse(
    string Id,
    string ConversationId,
    string ClientMessageId,
    string SenderUserId,
    string SenderDeviceId,
    MessageKind Kind,
    List<RecipientCiphertext> Recipients,
    string? EncryptedPolicy,
    DateTimeOffset ServerReceivedAt,
    DateTimeOffset? ExpiresAt,
    bool DeleteAfterRead,
    List<DeliveryReceipt> Receipts,
    string? SharedPayloadIv = null,
    string? SharedPayloadCiphertext = null);

public sealed record ReceiptRequest(ReceiptKind Kind, bool? Opened);

public sealed record MessageSyncResponse(List<MessageResponse> Messages, DateTimeOffset SyncedAt, string? CursorId = null, bool? HasMore = null);

public sealed record MessageSyncAckRequest(List<string> MessageIds);

public sealed record AccountMessageReadRequest(string ConversationId, List<string> MessageIds);

public sealed record AccountMessageReadState(string MessageId, string ConversationId, DateTimeOffset ReadAt);

public sealed record MessageSyncAckResponse(int Acknowledged, DateTimeOffset AcknowledgedAt);

public sealed record MessageDeletionResponse(
    string MessageId,
    string ConversationId,
    string Scope,
    DateTimeOffset DeletedAt);

public sealed record CreateFileRequest(
    long EncryptedSize,
    string? MimeTypeCiphertext,
    string? ClientSha256,
    List<string>? AllowedUserIds,
    DateTimeOffset? ExpiresAt,
    string? VaultRoomId);

public sealed record FileResponse(
    string Id,
    string OwnerUserId,
    long EncryptedSize,
    string? MimeTypeCiphertext,
    string? ClientSha256,
    FileState State,
    List<string> AllowedUserIds,
    DateTimeOffset CreatedAt,
    DateTimeOffset? UploadedAt,
    DateTimeOffset? ExpiresAt,
    string UploadUrl,
    string DownloadUrl);

public sealed record CreateVaultItemRequest(
    VaultItemKind Kind,
    string EncryptedMetadata,
    string? ParentId,
    string? FileObjectId);

public sealed record PatchVaultItemRequest(string? EncryptedMetadata, string? ParentId);

public sealed record VaultItemResponse(
    string Id,
    string? ParentId,
    string? FileObjectId,
    VaultItemKind Kind,
    string EncryptedMetadata,
    DateTimeOffset CreatedAt,
    DateTimeOffset UpdatedAt);

public sealed record CreateStoryRequest(
    StoryVisibility Visibility,
    string? TargetType,
    string? TargetId,
    string EncryptedPayload,
    string? Caption,
    string? MediaFileObjectId,
    List<string>? AllowedUserIds,
    bool ViewOnce,
    bool? AllowReposts,
    int? DurationSeconds,
    string? MusicFileObjectId = null);

public sealed record StoryReactRequest(string Emoji);

public sealed record StoryCommentRequest(string? MessageId);

public sealed record StoryRepostRequest(
    StoryVisibility? Visibility,
    int? DurationSeconds,
    string? EncryptedPayload,
    bool? AllowReposts,
    List<string>? AllowedUserIds);

public sealed record StoryViewResponse(
    UserSummaryResponse User,
    DateTimeOffset ViewedAt);

public sealed record StoryReactionResponse(
    string Id,
    UserSummaryResponse User,
    string Emoji,
    DateTimeOffset ReactedAt);

public sealed record StoryCommentResponse(
    string Id,
    UserSummaryResponse User,
    string? MessageId,
    DateTimeOffset CommentedAt);

public sealed record StoryResponse(
    string Id,
    UserSummaryResponse Owner,
    StoryVisibility Visibility,
    string TargetType,
    string? TargetId,
    string EncryptedPayload,
    string? Caption,
    string? MediaFileObjectId,
    List<string> AllowedUserIds,
    bool ViewOnce,
    bool AllowReposts,
    bool ViewedByMe,
    int ViewCount,
    string? MyReaction,
    string? OriginalStoryId,
    UserSummaryResponse? OriginalAuthor,
    List<StoryViewResponse> Views,
    List<StoryReactionResponse> Reactions,
    List<StoryCommentResponse> Comments,
    DateTimeOffset CreatedAt,
    DateTimeOffset ExpiresAt,
    string? MusicFileObjectId = null);

public sealed record CreateVaultRoomRequest(
    string Name,
    string? Pin,
    VaultAccessMode AccessMode,
    VaultRetentionMode RetentionMode,
    string? EncryptedWelcome,
    List<string>? InvitedUserIds,
    int? TtlSeconds);

public sealed record VaultRoomResponse(
    string Id,
    UserSummaryResponse Owner,
    string Name,
    VaultAccessMode AccessMode,
    VaultRetentionMode RetentionMode,
    string? EncryptedWelcome,
    List<string> ParticipantIds,
    List<VaultRoomMemberResponse> Members,
    DateTimeOffset CreatedAt,
    DateTimeOffset UpdatedAt,
    DateTimeOffset? ExpiresAt,
    DateTimeOffset? ClosedAt,
    bool RequiresPin = false);

public sealed record VaultRoomMemberResponse(
    string UserId,
    string Alias,
    string? DisplayName,
    string? ProfilePhotoDataUrl,
    ParticipantRole Role,
    VaultMemberStatus Status,
    DateTimeOffset CreatedAt,
    DateTimeOffset? JoinedAt,
    DateTimeOffset? LastSeenAt,
    DateTimeOffset? LeftAt);

public sealed record InviteVaultRoomRequest(List<string> UserIds);

public sealed record JoinVaultRoomRequest(string? Pin);

public sealed record CreateVaultInviteLinkRequest(
    int? TtlSeconds,
    int? MaxUses,
    bool? RequireApproval);

public sealed record VaultInviteLinkResponse(
    string Code,
    string RoomId,
    string RoomName,
    string AcceptUrl,
    string DeepLink,
    bool RequireApproval,
    int MaxUses,
    int Uses,
    DateTimeOffset ExpiresAt);

public sealed record AcceptVaultInviteRequest(string? Pin);

public sealed record StartCallRequest(CallType Type, string? ConversationId, List<string>? ParticipantUserIds, string? ClientSessionId = null, string? MediaEncryption = null, int ClientProtocol = 0, bool SupportsEncryptedRelay = false);

public sealed record CallSignalRequest(string TargetUserId, string SignalType, string PayloadCiphertext, string? ClientSessionId = null);

public sealed record CallSessionRequest(string? ClientSessionId = null, string? Reason = null, bool SupportsEncryptedRelay = false);

public sealed record CallSignalResponse(
    string Id,
    string CallId,
    string FromUserId,
    string? FromDeviceId,
    string SignalType,
    string PayloadCiphertext,
    DateTimeOffset CreatedAt,
    string? FromClientSessionId = null,
    string? TargetDeviceId = null,
    string? TargetClientSessionId = null);

public sealed record InviteCallParticipantRequest(string UserId, string? ClientSessionId = null);

public sealed record UpdateCallTypeRequest(CallType Type, string? ClientSessionId = null);

public sealed record LiveKitRoomTokenResponse(string ServerUrl, string Token);

public sealed record CallResponse(
    string Id,
    string? ConversationId,
    string InitiatorUserId,
    CallType Type,
    CallStatus Status,
    List<string> ParticipantUserIds,
    DateTimeOffset StartedAt,
    DateTimeOffset? EndedAt,
    string? InitiatorDeviceId = null,
    string? InitiatorSessionId = null,
    Dictionary<string, CallParticipantSession>? ParticipantSessions = null,
    string? MediaEncryption = null);

public sealed record PatchPrivacyRequest(
    bool? HideNotificationContent,
    bool? AllowForwarding,
    bool? AllowScreenshots,
    bool? ReadReceipts,
    int? DefaultMessageTtlSeconds,
    string? PrivacyPreset,
    string? ProfilePhotoVisibility);

public sealed record RegisterPushTokenRequest(string Provider, string Token);
public sealed record RenewNativePushTokenRequest(string RefreshToken, string UserId, string DeviceId, string Token, string? Provider = null);

public sealed record PushTokenResponse(string Id, string Provider, DateTimeOffset CreatedAt, DateTimeOffset? RevokedAt, bool ServerReady, bool FcmReady = false, bool WebPushReady = false);

public sealed record ContactHashSyncResponse(int Submitted, int Stored);

public sealed record FirebaseWebConfigResponse(
    string ApiKey,
    string AuthDomain,
    string ProjectId,
    string StorageBucket,
    string MessagingSenderId,
    string AppId,
    string VapidKey,
    string SdkVersion,
    string WebPushPublicKey);

public sealed record EntitlementsResponse(
    string PlanCode,
    long VaultStorageBytes,
    int MaxLinkedDevices,
    int MaxGroupParticipants,
    bool AdsEnabled,
    bool EncryptedBackupsEnabled,
    bool ProfessionalSpacesEnabled);

public sealed record AdCatalogResponse(string PrivacyModel, List<AdCreativeResponse> Ads);

public sealed record AdCreativeResponse(
    string Id,
    string Title,
    string Body,
    string Placement,
    string ClickUrl);

public sealed record RecordAdImpressionRequest(string CampaignId, string Placement);

public sealed record AdImpressionResponse(string CampaignId, string Placement, DateOnly Day, long Count);

public sealed record DeleteAccountRequest(string Confirmation);

public sealed record DeleteConversationRequest(bool RequestRemoteDelete, string? ReasonCiphertext);

public sealed record ChatScopeRequest(string? Scope);

public sealed record SyncBootstrapResponse(
    UserResponse User,
    List<DeviceResponse> Devices,
    List<ContactResponse> Contacts,
    List<ConversationResponse> Conversations,
    List<MessageResponse> Messages,
    List<MessageDeletionResponse> DeletedMessages,
    List<VaultItemResponse> VaultItems,
    List<FriendRequestResponse> FriendRequests,
    List<StoryResponse> Stories,
    List<VaultRoomResponse> VaultRooms,
    PrivacySettings PrivacySettings);
