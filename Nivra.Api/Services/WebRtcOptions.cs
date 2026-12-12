using System.Globalization;
using System.Security.Cryptography;
using System.Text;

namespace Nivra.Api.Services;

public sealed class WebRtcOptions
{
    public bool RelayOnly { get; set; }
    public List<WebRtcIceServerOptions> IceServers { get; set; } = [];
    public WebRtcTurnOptions Turn { get; set; } = new();

    public bool HasConfiguredRelay => Turn.IsConfigured || ConfiguredIceServers().Any(HasRelay);

    public WebRtcIceConfigResponse IceConfigurationFor(string deviceId, DateTimeOffset now)
    {
        var servers = ConfiguredIceServers();
        if (Turn.IsConfigured)
        {
            var urls = NormalizeUrls(Turn.Urls, turnOnly: true);
            var expiration = now.AddMinutes(Math.Clamp(Turn.CredentialMinutes, 15, 180))
                .ToUnixTimeSeconds().ToString(CultureInfo.InvariantCulture);
            var secret = Encoding.UTF8.GetBytes(Turn.SharedSecret!);
            var device = Convert.ToHexStringLower(HMACSHA256.HashData(secret, Encoding.UTF8.GetBytes(deviceId)))[..24];
            var username = $"{expiration}:{device}";
            // coturn's TURN REST authentication specifies HMAC-SHA1 for this
            // short-lived browser password. The shared secret stays on the server.
            var password = Convert.ToBase64String(HMACSHA1.HashData(secret, Encoding.UTF8.GetBytes(username)));

            // Prefer the ephemeral credentials if an older static entry uses the same relay.
            servers = servers.Select(server => server with
                { Urls = server.Urls.Except(urls, StringComparer.OrdinalIgnoreCase).ToList() })
                .Where(server => server.Urls.Count > 0).ToList();
            servers.Insert(0, new(urls, username, password));
        }

        if (RelayOnly)
            servers = servers.Where(HasRelay)
                .Select(server => server with { Urls = server.Urls.Where(IsTurn).ToList() }).ToList();
        if (servers.Count == 0 && !RelayOnly)
            servers.Add(new(["stun:stun.l.google.com:19302", "stun:global.stun.twilio.com:3478"], null, null));

        return new(servers.Take(8).ToList(), RelayOnly);
    }

    private List<WebRtcIceServerResponse> ConfiguredIceServers() => (IceServers ?? [])
        .Where(server => server is not null)
        .Select(server =>
        {
            var urls = NormalizeUrls(server.Urls);
            var username = string.IsNullOrWhiteSpace(server.Username) ? null : server.Username.Trim();
            var credential = string.IsNullOrWhiteSpace(server.Credential) ? null : server.Credential.Trim();
            if (username is null || credential is null)
                urls.RemoveAll(IsTurn);
            if (!urls.Any(IsTurn))
                (username, credential) = (null, null);
            return new WebRtcIceServerResponse(urls, username, credential);
        })
        .Where(server => server.Urls.Count > 0).Take(8).ToList();

    internal static List<string> NormalizeUrls(List<string>? urls, bool turnOnly = false) =>
        (urls ?? []).Select(url => url?.Trim() ?? "").Where(url =>
        {
            var colon = url.IndexOf(':');
            if (colon < 0) return false;
            var scheme = url[..colon].ToLowerInvariant();
            var isTurn = scheme is "turn" or "turns";
            if (!isTurn && (turnOnly || scheme is not ("stun" or "stuns"))) return false;

            var address = url[(colon + 1)..];
            if (address.Length == 0 || address.IndexOfAny(['/', '\\', '@', '#', ' ']) >= 0 ||
                !Uri.TryCreate($"https://{address}", UriKind.Absolute, out var uri) ||
                uri.HostNameType is UriHostNameType.Unknown or UriHostNameType.Basic ||
                !uri.IsWellFormedOriginalString() || uri.Port == 0)
                return false;

            return uri.Query.Length == 0 || isTurn &&
                (uri.Query.Equals("?transport=udp", StringComparison.OrdinalIgnoreCase) ||
                 uri.Query.Equals("?transport=tcp", StringComparison.OrdinalIgnoreCase));
        }).Distinct(StringComparer.OrdinalIgnoreCase).Take(8).ToList();

    private static bool IsTurn(string url) =>
        url.StartsWith("turn:", StringComparison.OrdinalIgnoreCase) || url.StartsWith("turns:", StringComparison.OrdinalIgnoreCase);

    private static bool HasRelay(WebRtcIceServerResponse server) =>
        server.Username is not null && server.Credential is not null && server.Urls.Any(IsTurn);
}

public sealed class WebRtcTurnOptions
{
    public List<string> Urls { get; set; } = [];
    public string? SharedSecret { get; set; }
    public int CredentialMinutes { get; set; } = 60;

    internal bool IsConfigured => !string.IsNullOrWhiteSpace(SharedSecret) && SharedSecret.Length >= 32
        && WebRtcOptions.NormalizeUrls(Urls, turnOnly: true).Count > 0;
}

public sealed class WebRtcIceServerOptions
{
    public List<string> Urls { get; set; } = [];
    public string? Username { get; set; }
    public string? Credential { get; set; }
}

public sealed record WebRtcIceServerResponse(List<string> Urls, string? Username, string? Credential);
public sealed record WebRtcIceConfigResponse(List<WebRtcIceServerResponse> IceServers, bool RelayOnly);
