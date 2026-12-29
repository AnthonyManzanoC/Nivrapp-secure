using System.Text.Json;

namespace Nivra.Api.Services;

// Each provider can acknowledge a different destination concurrently. Serialize
// updates on the worker's DbContext and publish an ID only after its lease check.
internal sealed class PushDeliveryProgress(string json, Func<string, Task<int>> persist) : IDisposable
{
    private readonly SemaphoreSlim gate = new(1, 1);
    private readonly HashSet<string> completed = Read(json);
    public IReadOnlySet<string> Completed => completed;

    internal static HashSet<string> Read(string json)
    {
        try { return (JsonSerializer.Deserialize<string[]>(json) ?? [])
            .Where(id => !string.IsNullOrWhiteSpace(id) && id.Length <= 64).ToHashSet(StringComparer.Ordinal); }
        catch (JsonException) { return new(StringComparer.Ordinal); }
    }

    public async Task RecordAsync(string tokenId, CancellationToken workerLifetime)
    {
        // A provider can accept delivery just as the send deadline expires.
        await gate.WaitAsync(workerLifetime);
        try
        {
            if (completed.Contains(tokenId)) return;
            if (await persist(JsonSerializer.Serialize(completed.Append(tokenId))) != 1)
                throw new InvalidOperationException("The notification lease is no longer owned.");
            completed.Add(tokenId);
        }
        finally { gate.Release(); }
    }

    public void Dispose() => gate.Dispose();
}
