using System.Collections.Concurrent;
using System.Net;
using System.Reflection;
using System.Security.Cryptography;
using System.Text.Json;
using Microsoft.AspNetCore.DataProtection;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;
using Nivra.Api.Services;

internal static class FcmRecoveryChecks
{
    internal static async Task RunAsync(Action<bool, string> check)
    {
        const BindingFlags nested = BindingFlags.NonPublic;
        var type = typeof(PushNotificationService);
        using var key = RSA.Create(2048);
        var account = Activator.CreateInstance(type.GetNestedType("FcmServiceAccount", nested)!,
            "fixture", "sender@fixture.invalid", key.ExportPkcs8PrivateKeyPem())!;
        var config = Activator.CreateInstance(type.GetNestedType("FcmRuntimeConfig", nested)!,
            "fixture", new FcmPushOptions { TokenUri = "https://fixture.invalid/token" }, account)!;
        var dispatch = type.GetMethod("SendFcmAsync", BindingFlags.Instance | BindingFlags.NonPublic)!;
        using var transport = new Provider();
        var service = new PushNotificationService(null!, transport, new EphemeralDataProtectionProvider(),
            new ConfigurationBuilder().Build(), null!, NullLogger<PushNotificationService>.Instance);
        async Task<(bool Sent, bool Revoked)> Send(string token, string kind = "message")
        {
            var data = new Dictionary<string, string> { ["type"] = kind, ["tag"] = "fixture" };
            var task = (Task)dispatch.Invoke(service, [config, token, "private", "private", data, false, true, CancellationToken.None])!;
            await task.WaitAsync(TimeSpan.FromSeconds(5));
            var result = task.GetType().GetProperty("Result")!.GetValue(task)!;
            bool Flag(string property) => (bool)result.GetType().GetProperty(property)!.GetValue(result)!;
            return (Flag("Sent"), Flag("InvalidToken"));
        }

        var pending = Send("inactive-phone");
        var call = Send("incoming", "incoming_call");
        var delivered = await Task.WhenAll(pending, call);
        check(delivered.All(value => value == (true, false)) && transport.Exchanges == 2 &&
              transport.Attempts["inactive-phone"] == 2 && transport.Attempts["incoming"] == 2,
            "two simultaneous 401 responses share one new FCM credential and retry both notifications");
        check(await Send("healthy") == (true, false) && transport.Exchanges == 2 && transport.Attempts["healthy"] == 1,
            "a late failure for the old FCM bearer cannot invalidate the replacement");
        check(await Send("unavailable") == (false, false) && transport.Attempts["unavailable"] == 1 &&
              transport.Exchanges == 2, "a 503 stays with the durable outbox without blind immediate duplicate sends");
        check(await Send("rejected") == (false, false) && transport.Attempts["rejected"] == 1 && transport.Exchanges == 2,
            "persistent provider authentication failures respect cooldown and preserve device memberships");
    }

    private sealed class Provider : HttpMessageHandler, IHttpClientFactory
    {
        public int Exchanges;
        private int rejected;
        private readonly TaskCompletionSource bothRejected = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public readonly ConcurrentDictionary<string, int> Attempts = new();
        public HttpClient CreateClient(string name) => new(this, disposeHandler: false);

        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken token)
        {
            if (request.RequestUri?.Host == "fixture.invalid")
                return new(HttpStatusCode.OK) { Content = new StringContent(JsonSerializer.Serialize(new {
                    access_token = "fixture-" + Interlocked.Increment(ref Exchanges), expires_in = 3600 })) };
            if (request.RequestUri?.Host != "fcm.googleapis.com") throw new InvalidOperationException("Unexpected push endpoint");
            using var payload = JsonDocument.Parse(await request.Content!.ReadAsStringAsync(token));
            var target = payload.RootElement.GetProperty("message").GetProperty("token").GetString()!;
            Attempts.AddOrUpdate(target, 1, (_, count) => count + 1);
            if (request.Headers.Authorization?.Parameter == "fixture-1")
            {
                if (Interlocked.Increment(ref rejected) == 2) bothRejected.TrySetResult();
                await bothRejected.Task.WaitAsync(TimeSpan.FromSeconds(3), token);
                return new(HttpStatusCode.Unauthorized);
            }
            if (request.Headers.Authorization?.Parameter != "fixture-2") throw new InvalidOperationException("Unexpected token");
            return new(target switch {
                "unavailable" => HttpStatusCode.ServiceUnavailable, "rejected" => HttpStatusCode.Unauthorized,
                _ => HttpStatusCode.OK });
        }
    }
}
