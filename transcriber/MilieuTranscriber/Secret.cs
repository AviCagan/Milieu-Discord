using System.Runtime.InteropServices;
using System.Text;

namespace MilieuTranscriber;

/// <summary>Where the bot's secret is kept. It is never in the config file and never logged.</summary>
public interface ISecretStore
{
    /// <summary>The secret, or null if none has been saved.</summary>
    string? Read();
    void Write(string secret);
    /// <summary>Where it is kept, in words, for messages.</summary>
    string Where { get; }
}

/// <summary>
/// Keeps the secret encrypted with Windows DPAPI for the current user. Only this Windows account, on this
/// computer, can read the file back; copied anywhere else it is useless.
/// </summary>
public sealed class DpapiSecretStore(string dataDir) : ISecretStore
{
    // Mixed into the encryption, so another program using DPAPI for the same user cannot mistake this file for its own.
    static readonly byte[] Entropy = Encoding.UTF8.GetBytes("MilieuTranscriber/bot-secret/v1");

    public string FilePath { get; } = Path.Combine(dataDir, "bot-secret.dpapi");
    public string Where => $"{FilePath}, encrypted for this Windows user";

    public string? Read()
    {
        if (!File.Exists(FilePath)) return null;
        var plain = Unprotect(File.ReadAllBytes(FilePath));
        try
        {
            return Encoding.UTF8.GetString(plain);
        }
        finally
        {
            Array.Clear(plain);
        }
    }

    public void Write(string secret)
    {
        Directory.CreateDirectory(Path.GetDirectoryName(FilePath)!);
        var plain = Encoding.UTF8.GetBytes(secret);
        try
        {
            var sealedBytes = Protect(plain);
            var temporary = FilePath + ".new";
            File.WriteAllBytes(temporary, sealedBytes);
            File.Move(temporary, FilePath, overwrite: true);
        }
        finally
        {
            Array.Clear(plain);
        }
    }

    static byte[] Protect(byte[] plain) => Crypt(plain, protect: true);
    static byte[] Unprotect(byte[] sealedBytes) => Crypt(sealedBytes, protect: false);

    static byte[] Crypt(byte[] input, bool protect)
    {
        if (!OperatingSystem.IsWindows())
            throw new PlatformNotSupportedException("The secret is kept with Windows DPAPI, so this needs Windows.");
        var inputHandle = GCHandle.Alloc(input, GCHandleType.Pinned);
        var entropyHandle = GCHandle.Alloc(Entropy, GCHandleType.Pinned);
        try
        {
            var dataIn = new DataBlob { Size = input.Length, Data = inputHandle.AddrOfPinnedObject() };
            var entropy = new DataBlob { Size = Entropy.Length, Data = entropyHandle.AddrOfPinnedObject() };
            var ok = protect
                ? CryptProtectData(ref dataIn, "Milieu transcriber bot secret", ref entropy, IntPtr.Zero, IntPtr.Zero, UiForbidden, out var dataOut)
                : CryptUnprotectData(ref dataIn, IntPtr.Zero, ref entropy, IntPtr.Zero, IntPtr.Zero, UiForbidden, out dataOut);
            if (!ok)
                throw new InvalidOperationException(protect
                    ? $"Windows could not encrypt the secret (error {Marshal.GetLastPInvokeError()})."
                    : $"Windows could not decrypt the saved secret (error {Marshal.GetLastPInvokeError()}). It was saved by another Windows user or computer: run --set-secret again.");
            try
            {
                var output = new byte[dataOut.Size];
                Marshal.Copy(dataOut.Data, output, 0, dataOut.Size);
                return output;
            }
            finally
            {
                LocalFree(dataOut.Data);
            }
        }
        finally
        {
            inputHandle.Free();
            entropyHandle.Free();
        }
    }

    const int UiForbidden = 0x1;

    [StructLayout(LayoutKind.Sequential)]
    struct DataBlob
    {
        public int Size;
        public IntPtr Data;
    }

    [DllImport("crypt32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern bool CryptProtectData(ref DataBlob dataIn, string description, ref DataBlob entropy, IntPtr reserved, IntPtr prompt, int flags, out DataBlob dataOut);

    [DllImport("crypt32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern bool CryptUnprotectData(ref DataBlob dataIn, IntPtr description, ref DataBlob entropy, IntPtr reserved, IntPtr prompt, int flags, out DataBlob dataOut);

    [DllImport("kernel32.dll")]
    static extern IntPtr LocalFree(IntPtr memory);
}

/// <summary>The <c>--set-secret</c> mode: asks for the secret twice, without showing it, and saves it.</summary>
public static class SetSecret
{
    /// <summary>The bot ignores a shorter token, so a shorter one is refused here too.</summary>
    public const int MinLength = 32;

    public static int Run(ISecretStore store, Func<string, string?> askHidden, TextWriter output)
    {
        output.WriteLine("This saves the secret the transcriber sends to the bot: the same value as TRANSCRIPT_API_TOKEN in the bot's Railway variables.");
        output.WriteLine("Nothing shows on screen as you type or paste it.");
        var first = askHidden("Secret: ")?.Trim();
        if (string.IsNullOrEmpty(first))
        {
            output.WriteLine("Nothing was typed, so nothing was saved.");
            return 1;
        }
        if (first.Length < MinLength)
        {
            output.WriteLine($"That is {first.Length} characters. The bot only accepts a secret of at least {MinLength}, so nothing was saved.");
            return 1;
        }
        if (first.Any(char.IsWhiteSpace))
        {
            output.WriteLine("That has a space or line break in it, which a secret here cannot have. Nothing was saved.");
            return 1;
        }
        var second = askHidden("The same again, to check: ")?.Trim();
        if (second != first)
        {
            output.WriteLine("The two did not match, so nothing was saved. Run --set-secret again.");
            return 1;
        }
        store.Write(first);
        output.WriteLine($"Saved in {store.Where}. It is not in the config file.");
        return 0;
    }

    /// <summary>Read a line from the console without echoing it. If input is piped, read it plainly.</summary>
    public static string? AskHidden(string prompt)
    {
        Console.Write(prompt);
        if (Console.IsInputRedirected) return Console.ReadLine();
        var typed = new StringBuilder();
        while (true)
        {
            var key = Console.ReadKey(intercept: true);
            if (key.Key == ConsoleKey.Enter) break;
            if (key.Key == ConsoleKey.Escape) { typed.Clear(); break; }
            if (key.Key == ConsoleKey.Backspace) { if (typed.Length > 0) typed.Length--; continue; }
            if (!char.IsControl(key.KeyChar)) typed.Append(key.KeyChar);
        }
        Console.WriteLine();
        return typed.ToString();
    }
}
