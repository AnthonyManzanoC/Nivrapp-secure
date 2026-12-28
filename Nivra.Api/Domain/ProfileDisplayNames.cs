namespace Nivra.Api.Domain;

public static class ProfileDisplayNames
{
    // Older clients send the empty name field even when only editing the alias.
    // A missing field always preserves the stored name. An ID account may also
    // explicitly clear its optional name without changing how it signs in.
    public static bool TryResolve(UserAccount user, string? requested, out string? displayName)
    {
        displayName = user.DisplayName;
        if (requested is null) return true;
        var value = requested.Trim();
        if (value.Length > 160 || (value.Length == 0 && !user.IsPrivateAccount)) return false;
        displayName = value.Length == 0 ? null : value;
        return true;
    }
}
