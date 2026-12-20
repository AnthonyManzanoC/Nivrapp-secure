using Microsoft.EntityFrameworkCore;
using Nivra.Api.Domain;
using Nivra.Api.Infrastructure;

namespace Nivra.Api.Services;

public static class CallSignalReplay
{
    private const int Limit = 200;

    public static Task<List<CallSignalRecord>> ReadAsync(NivraDbContext db, string callId, string userId, string deviceId,
        string? clientSessionId, DateTimeOffset now, CancellationToken ct) =>
        db.CallSignals.FromSqlInterpolated($"""
            SELECT s.*
            FROM public.call_signals s
            JOIN public.calls c ON c."Id" = s."CallId"
            LEFT JOIN public.conversations conversation ON conversation."Id" = c."ConversationId"
            WHERE s."CallId" = {callId} AND s."TargetUserId" = {userId} AND s."ExpiresAt" > {now}
              AND c."Status" <> 'Ended' AND c."EndedAt" IS NULL
              AND c.participant_user_ids ? s."TargetUserId"
              AND c.participant_user_ids ? s."FromUserId"
              AND (s."TargetDeviceId" IS NULL OR s."TargetDeviceId" = {deviceId})
              AND (s."TargetClientSessionId" IS NULL OR s."TargetClientSessionId" = {clientSessionId})
              AND (
                  NOT (c."ParticipantSessions" ? s."TargetUserId") OR (
                      c."ParticipantSessions" -> s."TargetUserId" ->> 'deviceId' = {deviceId}
                      AND c."ParticipantSessions" -> s."TargetUserId" ->> 'clientSessionId' IS NOT DISTINCT FROM {clientSessionId}
                  )
              )
              AND (
                  (c."ParticipantSessions" -> s."FromUserId" ->> 'deviceId' = s."FromDeviceId"
                      AND c."ParticipantSessions" -> s."FromUserId" ->> 'clientSessionId' IS NOT DISTINCT FROM s."FromClientSessionId")
                  OR (NOT (c."ParticipantSessions" ? s."FromUserId") AND s."SignalType" IN ('left', 'declined', 'busy'))
              )
              AND (conversation."Type" IS DISTINCT FROM 'Group' OR (
                  EXISTS (SELECT 1 FROM public.conversation_participants membership
                      WHERE membership.conversation_id = c."ConversationId" AND membership.user_id = s."TargetUserId" AND membership.removed_at IS NULL)
                  AND EXISTS (SELECT 1 FROM public.conversation_participants membership
                      WHERE membership.conversation_id = c."ConversationId" AND membership.user_id = s."FromUserId" AND membership.removed_at IS NULL)
              ))
            ORDER BY s."CreatedAt" DESC, s."Id" DESC
            LIMIT {Limit}
            """).AsNoTracking().ToListAsync(ct);
}
