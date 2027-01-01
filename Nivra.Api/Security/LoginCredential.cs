using System.Security.Cryptography;
using System.Text;
using Nivra.Api.Domain;

namespace Nivra.Api.Security;

// The password backup retains its original independent 32-byte salt. These
// parameters apply only to the login credential, never to a backup or a PIN.
public static class LoginCredential
{
    public const string Protocol = "nivra-auth-v1";
    private const string Prefix = Protocol + ":";
    private static readonly byte[] Domain = Encoding.UTF8.GetBytes(Protocol + "\0");

    public static string? Salt(PasswordHash stored) =>
        stored.Algorithm.StartsWith(Prefix, StringComparison.Ordinal)
            ? stored.Algorithm[Prefix.Length..] : null;

    private static bool IsCanonical(string? value, int size)
    {
        if (value is null || value.Length != ((size + 2) / 3) * 4) return false;
        Span<byte> decoded = stackalloc byte[size];
        return Convert.TryFromBase64String(value, decoded, out var count)
            && count == size && Convert.ToBase64String(decoded) == value;
    }

    public static bool Valid(string? password, string? authKey, string? authSalt) =>
        authKey is null && authSalt is null
            ? !string.IsNullOrWhiteSpace(password) && password.Length >= 10
            : string.IsNullOrEmpty(password) && IsCanonical(authKey, 32) && IsCanonical(authSalt, 16);

    public static PasswordHash Store(PasswordHasher hasher, string? password, string? authKey, string? authSalt)
    {
        if (!Valid(password, authKey, authSalt)) throw new ArgumentException("Invalid login credential.");
        if (authKey is null) return hasher.Hash(password!);
        var stored = hasher.Hash(authKey);
        stored.Algorithm = Prefix + authSalt;
        return stored;
    }

    // Only for the first verified upgrade and clients predating the split.
    // A database verifier by itself is never a valid login credential.
    public static string DeriveForLegacyClient(string password, string salt)
    {
        if (!IsCanonical(salt, 16)) throw new ArgumentException("Invalid credential salt.");
        byte[] inputSalt = [.. Domain, .. Convert.FromBase64String(salt)];
        var bytes = Rfc2898DeriveBytes.Pbkdf2(password, inputSalt, 600_000, HashAlgorithmName.SHA256, 32);
        try { return Convert.ToBase64String(bytes); }
        finally { CryptographicOperations.ZeroMemory(bytes); }
    }

    public static bool Verify(PasswordHasher hasher, PasswordHash stored, string? password, string? authKey, string? authSalt)
    {
        var salt = Salt(stored);
        if (salt is null)
            return authKey is null && authSalt is null && !string.IsNullOrWhiteSpace(password) && hasher.Verify(password, stored);

        if (!IsCanonical(salt, 16)) return false;
        if (authKey is null && authSalt is null && !string.IsNullOrWhiteSpace(password))
            authKey = DeriveForLegacyClient(password, salt);
        else if (salt != authSalt || !Valid(password, authKey, authSalt))
            return false;

        return hasher.Verify(authKey!, new PasswordHash("PBKDF2-SHA256", stored.Iterations, stored.Salt, stored.Hash));
    }
}
