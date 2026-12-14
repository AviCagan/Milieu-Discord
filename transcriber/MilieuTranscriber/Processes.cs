using System.Diagnostics;
using System.Text;

namespace MilieuTranscriber;

/// <summary>One run of an outside program: what to run, with which arguments, where, and for how long at most.</summary>
public sealed record ProcessSpec(string FileName, IReadOnlyList<string> Arguments)
{
    public string? WorkingDirectory { get; init; }
    /// <summary>Written to the program's standard input as UTF-8, which is then closed.</summary>
    public string? StandardInput { get; init; }
    /// <summary>Environment changes for the program. A null value removes that variable.</summary>
    public IReadOnlyDictionary<string, string?> Environment { get; init; } = new Dictionary<string, string?>();
    public TimeSpan Timeout { get; init; } = TimeSpan.FromMinutes(5);
}

public sealed record ProcessResult(int ExitCode, string StandardOutput, string StandardError, bool TimedOut);

/// <summary>Runs outside programs. The tests use a fake, so nothing outside runs during them unless a test says so.</summary>
public interface IProcessRunner
{
    Task<ProcessResult> RunAsync(ProcessSpec spec, CancellationToken ct);
}

/// <summary>Runs a program at below-normal priority, and stops it and everything it started if it runs too long or the program is stopping.</summary>
public sealed class SystemProcessRunner : IProcessRunner
{
    const int MaxCapturedChars = 1_000_000;

    public async Task<ProcessResult> RunAsync(ProcessSpec spec, CancellationToken ct)
    {
        var info = new ProcessStartInfo(spec.FileName)
        {
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardInput = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            StandardOutputEncoding = new UTF8Encoding(false),
            StandardErrorEncoding = new UTF8Encoding(false),
            StandardInputEncoding = new UTF8Encoding(false),
        };
        if (spec.WorkingDirectory is not null) info.WorkingDirectory = spec.WorkingDirectory;
        foreach (var argument in spec.Arguments) info.ArgumentList.Add(argument);
        foreach (var (name, value) in spec.Environment)
        {
            if (value is null) info.Environment.Remove(name);
            else info.Environment[name] = value;
        }

        using var process = new Process { StartInfo = info };
        process.Start();
        try
        {
            process.PriorityClass = ProcessPriorityClass.BelowNormal;
        }
        catch (Exception exception) when (exception is InvalidOperationException or System.ComponentModel.Win32Exception or PlatformNotSupportedException)
        {
            // It may already have finished. Either way it runs.
        }

        var stdout = ReadCappedAsync(process.StandardOutput);
        var stderr = ReadCappedAsync(process.StandardError);
        try
        {
            if (spec.StandardInput is not null) await process.StandardInput.WriteAsync(spec.StandardInput.AsMemory(), ct);
            process.StandardInput.Close();
        }
        catch (IOException)
        {
            // The program closed its input early. Its exit code says what happened.
        }

        using var timeout = new CancellationTokenSource(spec.Timeout);
        using var either = CancellationTokenSource.CreateLinkedTokenSource(ct, timeout.Token);
        try
        {
            await process.WaitForExitAsync(either.Token);
        }
        catch (OperationCanceledException)
        {
            Kill(process);
            if (ct.IsCancellationRequested) throw;
            return new ProcessResult(-1, await stdout, await stderr, TimedOut: true);
        }
        return new ProcessResult(process.ExitCode, await stdout, await stderr, TimedOut: false);
    }

    static void Kill(Process process)
    {
        try
        {
            process.Kill(entireProcessTree: true);
            process.WaitForExit(5000);
        }
        catch (Exception exception) when (exception is InvalidOperationException or System.ComponentModel.Win32Exception)
        {
            // Already gone.
        }
    }

    static async Task<string> ReadCappedAsync(StreamReader reader)
    {
        var text = new StringBuilder();
        var buffer = new char[8192];
        int read;
        while ((read = await reader.ReadAsync(buffer)) > 0)
        {
            if (text.Length < MaxCapturedChars) text.Append(buffer, 0, Math.Min(read, MaxCapturedChars - text.Length));
        }
        return text.ToString();
    }
}
