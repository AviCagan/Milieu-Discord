namespace MilieuTranscriber;

/// <summary>
/// An outside program failed. <see cref="Reason"/> is an exit code or a timeout, never the program's output,
/// which could hold what someone said.
/// </summary>
public sealed class ToolFailure(string tool, string reason) : Exception($"{tool} failed: {reason}")
{
    public string Tool { get; } = tool;
    public string Reason { get; } = reason;
}

/// <summary>Turns a voice note into the WAV that Whisper reads.</summary>
public interface IAudioConverter
{
    /// <summary>Convert an Ogg/Opus file to 16 kHz mono 16-bit WAV.</summary>
    Task ToWavAsync(string input, string output, CancellationToken ct);
    /// <summary>Write one second of silence as the same kind of WAV, to check that the tools work.</summary>
    Task MakeSilenceAsync(string output, CancellationToken ct);
}

/// <summary>Writes out what was said in a WAV file, in whatever language it was said in.</summary>
public interface ISpeechToText
{
    Task<string> TranscribeAsync(string wav, CancellationToken ct);
}

/// <summary>Writes a pod's recap from its notes.</summary>
public interface IRecapWriter
{
    Task<string> WriteAsync(PendingRecap recap, CancellationToken ct);
    /// <summary>Ask a fixed test question with the same settings. Throws <see cref="ToolFailure"/> if that does not work.</summary>
    Task CheckAsync(CancellationToken ct);
}

/// <summary>ffmpeg, the static Windows build.</summary>
public sealed class FfmpegConverter(IProcessRunner runner, string ffmpegPath, TimeSpan timeout) : IAudioConverter
{
    public Task ToWavAsync(string input, string output, CancellationToken ct) =>
        RunAsync(["-hide_banner", "-nostdin", "-loglevel", "error", "-y", "-i", input, "-vn", "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", output], output, ct);

    public Task MakeSilenceAsync(string output, CancellationToken ct) =>
        RunAsync(["-hide_banner", "-nostdin", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "anullsrc=r=16000:cl=mono", "-t", "1", "-c:a", "pcm_s16le", output], output, ct);

    async Task RunAsync(IReadOnlyList<string> arguments, string output, CancellationToken ct)
    {
        var result = await runner.RunAsync(new ProcessSpec(ffmpegPath, arguments) { Timeout = timeout }, ct);
        if (result.TimedOut) throw new ToolFailure("ffmpeg", $"stopped after {timeout.TotalSeconds:0} s");
        if (result.ExitCode != 0) throw new ToolFailure("ffmpeg", $"exit code {result.ExitCode}");
        if (!File.Exists(output) || new FileInfo(output).Length <= 44) throw new ToolFailure("ffmpeg", "no audio came out");
    }
}

/// <summary>whisper.cpp's command-line program, with a multilingual model and the language detected for each note.</summary>
public sealed class WhisperCli(IProcessRunner runner, string whisperPath, string modelPath, int threads, TimeSpan timeout) : ISpeechToText
{
    public IReadOnlyList<string> Arguments(string wav, string outputBase) =>
    [
        "--model", modelPath,
        "--file", wav,
        "--language", "auto",       // detect the language; never assume English
        "--threads", threads.ToString(System.Globalization.CultureInfo.InvariantCulture),
        "--no-timestamps",
        "--no-prints",
        "--suppress-nst",           // leave out non-speech tokens such as [Music]
        "--output-txt",
        "--output-file", outputBase, // the words go to outputBase + ".txt", as UTF-8
    ];

    public async Task<string> TranscribeAsync(string wav, CancellationToken ct)
    {
        var outputBase = Path.Combine(Path.GetDirectoryName(wav)!, Path.GetFileNameWithoutExtension(wav) + "-words");
        var textFile = outputBase + ".txt";
        try
        {
            var result = await runner.RunAsync(new ProcessSpec(whisperPath, Arguments(wav, outputBase)) { Timeout = timeout }, ct);
            if (result.TimedOut) throw new ToolFailure("whisper", $"stopped after {timeout.TotalSeconds:0} s");
            if (result.ExitCode != 0) throw new ToolFailure("whisper", $"exit code {result.ExitCode}");
            if (!File.Exists(textFile)) throw new ToolFailure("whisper", "it wrote no text file");
            return await File.ReadAllTextAsync(textFile, ct);
        }
        finally
        {
            Files.TryDelete(textFile);
        }
    }
}

/// <summary>
/// Every flag Claude Code is started with to write a recap, in one place. The notes are strangers' words,
/// so the call has no tools, no MCP servers and none of the user's settings or hooks: whatever a note
/// says, the most it can change is the recap's text. <see cref="ClaudeRecapWriter.CheckAsync"/> runs these
/// at start-up, so a Claude Code that does not accept one of them stops the program with a clear message.
/// </summary>
public static class ClaudeFlags
{
    public static IReadOnlyList<string> Arguments(string model, string instructionsFile) =>
    [
        "-p",                                     // print mode: read the prompt from standard input, answer once, exit
        "--model", model,
        "--output-format", "text",                // the answer as plain text
        "--system-prompt-file", instructionsFile, // our instructions replace Claude Code's own system prompt
        "--tools", "",                            // no built-in tools at all
        "--disallowedTools", "mcp__*",            // and no MCP tools, should any server appear anyway
        "--strict-mcp-config",                    // only MCP servers given with --mcp-config, and none are
        "--setting-sources", "",                  // load no user, project or local settings, so none of their hooks
        "--restricted",                           // ignore user, project and local settings files
        "--safe-mode",                            // no hooks, plugins, CLAUDE.md, skills, MCP servers or custom agents
        "--disable-slash-commands",               // a note that starts with "/" is just text
        "--no-session-persistence",               // do not save the conversation, with the notes in it, to disk
        "--permission-mode", "dontAsk",           // anything not allowed beforehand is refused, with nobody asked
        "--max-turns", "1",
    ];

    /// <summary>Changes to Claude Code's environment for the same purpose.</summary>
    public static IReadOnlyDictionary<string, string?> Environment { get; } = new Dictionary<string, string?>
    {
        ["ENABLE_CLAUDEAI_MCP_SERVERS"] = "false", // no connectors from the claude.ai account
        ["CLAUDE_CODE_SKIP_PROMPT_HISTORY"] = "1",  // keep the prompt out of the history file too
        ["ANTHROPIC_API_KEY"] = null,                // use the signed-in subscription, never a paid API key
        ["ANTHROPIC_AUTH_TOKEN"] = null,
    };
}

/// <summary>Claude Code in headless mode, with Haiku by default, from its own empty working folder.</summary>
public sealed class ClaudeRecapWriter(IProcessRunner runner, string claudePath, string model, string workDir, string instructionsFile, TimeSpan timeout)
    : IRecapWriter
{
    public const string CheckPrompt = "Reply with the single word OK.";

    public ProcessSpec Spec(string stdin) =>
        new(claudePath, ClaudeFlags.Arguments(model, instructionsFile))
        {
            WorkingDirectory = workDir,
            StandardInput = stdin,
            Environment = ClaudeFlags.Environment,
            Timeout = timeout,
        };

    public async Task<string> WriteAsync(PendingRecap recap, CancellationToken ct)
    {
        var result = await runner.RunAsync(Spec(RecapPrompt.Input(recap)), ct);
        if (result.TimedOut) throw new ToolFailure("claude", $"stopped after {timeout.TotalSeconds:0} s");
        if (result.ExitCode != 0) throw new ToolFailure("claude", $"exit code {result.ExitCode}");
        var recapText = RecapPrompt.Clean(result.StandardOutput);
        if (recapText.Length == 0) throw new ToolFailure("claude", "an empty answer");
        return recapText;
    }

    public async Task CheckAsync(CancellationToken ct)
    {
        var result = await runner.RunAsync(Spec(CheckPrompt), ct);
        if (result.TimedOut) throw new ToolFailure("claude", $"no answer to a test question within {timeout.TotalSeconds:0} s");
        if (result.ExitCode != 0 || result.StandardOutput.Trim().Length == 0)
        {
            // Our own test question, so Claude Code's message is safe to show. It names a flag it does not accept, or a sign-in problem.
            var said = FirstLine(result.StandardError) ?? FirstLine(result.StandardOutput) ?? "nothing";
            throw new ToolFailure("claude", $"exit code {result.ExitCode} on a test question; it said: {said}");
        }
    }

    static string? FirstLine(string text)
    {
        var line = text.Split('\n').Select(part => part.Trim()).FirstOrDefault(part => part.Length > 0);
        return line is null ? null : line.Length > 300 ? line[..300] : line;
    }
}

public static class Files
{
    public static void TryDelete(string path)
    {
        try
        {
            if (File.Exists(path)) File.Delete(path);
        }
        catch (IOException) { }
        catch (UnauthorizedAccessException) { }
    }

    /// <summary>Empty a folder this program owns, keeping the folder.</summary>
    public static void Empty(string dir)
    {
        Directory.CreateDirectory(dir);
        foreach (var file in Directory.EnumerateFiles(dir)) TryDelete(file);
        foreach (var sub in Directory.EnumerateDirectories(dir))
        {
            try
            {
                Directory.Delete(sub, recursive: true);
            }
            catch (IOException) { }
            catch (UnauthorizedAccessException) { }
        }
    }
}
