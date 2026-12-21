using System.Net;
using System.Net.Http.Headers;
using System.Net.WebSockets;
using System.Text.Json;
using Nivra.Api.Domain;
using Nivra.Api.Infrastructure;
using static ConversationInboxChecks;

internal static class DeviceRevocationChecks
{
    public static async Task Run(WebApplication app, IReadOnlyDictionary<string, string> tokens)
    {
        const string alice = "usr-lab-alice", carol = "usr-lab-carol", stranger = "usr-lab-stranger";
        var host = new Uri(app.Urls.Single());
        using var owner = await Connect(host, tokens["alice-hybrid"]);
        using var contact = await Connect(host, tokens["bob-hybrid"]);
        using var blocked = await Connect(host, tokens["carol"]);
        using var former = await Connect(host, tokens["stranger"]);
        using var client = new HttpClient { BaseAddress = host };
        client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", tokens["alice-hybrid"]);
        await using var scope = app.Services.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<NivraDbContext>();

        static Task<List<JsonElement>> Events(ClientWebSocket socket) => DrainThroughBarrier(socket, target =>
        {
            if (target is "FORCE_WIPE" or "device.revoked")
                throw new InvalidOperationException("Private wipe event sent outside the revoked device group");
            return target == "device.listChanged";
        });

        // Alice and Bob already share several conversations. Carol shares two groups.
        // Neither side of an ended membership should qualify as an active contact.
        foreach (var reverse in new[] { false, true })
        {
            var now = DateTimeOffset.UtcNow;
            var device = new DeviceRecord { Id = $"dev-revoke-{reverse}", UserId = alice, Name = "Synthetic",
                IsTrusted = true, CreatedAt = now, HardwareId = $"private-hardware-{reverse}" };
            var block = new ContactBlockRecord { OwnerUserId = reverse ? carol : alice,
                ContactUserId = reverse ? alice : carol, CreatedAt = now };
            var chat = new ConversationRecord { Id = $"chat-revoke-{reverse}", Type = ConversationType.Group,
                CreatedByUserId = alice, CreatedAt = now, UpdatedAt = now };
            chat.Participants.Add(new ConversationParticipant { UserId = alice, JoinedAt = now, RemovedAt = reverse ? now : null });
            chat.Participants.Add(new ConversationParticipant { UserId = stranger, JoinedAt = now, RemovedAt = reverse ? null : now });
            db.AddRange(device, block, chat);
            await db.SaveChangesAsync();

            using var response = await client.DeleteAsync($"/devices/{device.Id}");
            if (response.StatusCode != HttpStatusCode.NoContent) throw new InvalidOperationException("Device revocation failed");
            var ownerEvent = (await Events(owner)).Single();
            var hint = (await Events(contact)).Single();
            if (ownerEvent.GetProperty("hardwareId").GetString() != device.HardwareId ||
                !hint.EnumerateObject().Select(field => field.Name).Order().SequenceEqual(["deviceId", "revokedAt", "userId"]) ||
                hint.GetProperty("userId").GetString() != alice || hint.GetProperty("deviceId").GetString() != device.Id ||
                hint.GetProperty("revokedAt").GetDateTimeOffset() != ownerEvent.GetProperty("revokedAt").GetDateTimeOffset())
                throw new InvalidOperationException("Unexpected device revocation data on owner or contact channel");
            if ((await Events(blocked)).Count != 0 || (await Events(former)).Count != 0)
                throw new InvalidOperationException("Blocked or removed contact received a device change");

            db.RemoveRange(device, block, chat);
            await db.SaveChangesAsync();
        }
        Console.WriteLine("PASS private device revocation and deduplicated SignalR hints exclude both block and removal directions");
    }
}
