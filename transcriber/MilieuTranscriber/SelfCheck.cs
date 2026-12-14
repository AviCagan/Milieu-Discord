namespace MilieuTranscriber;

/// <summary>
/// The start-up check: every tool is where the config says, ffmpeg and Whisper work on a second of silence,
/// Claude Code accepts every flag in <see cref="ClaudeFlags"/> and answers a test question, and the bot can be
/// reached. Only the bot may be down: the loop waits for it. Anything else stops the program with a reason.
/// </summary>
public sealed class SelfCheck(Settings settings, IAudioConverter audio, ISpeechToText speech, IRecapWriter recaps, BotClient bot, ILog log)
{
    public async Task<bool> RunAsync(CancellationToken ct)
    {
        var ok = true;
        foreach (var (name, path) in new[]
                 {
                     ("FFMPEG_PATH", settings.FfmpegPath),
                     ("WHISPER_CLI_PATH", settings.WhisperCliPath),
                     ("WHISPER_MODEL_PATH", settings.WhisperModelPath),
                     ("CLAUDE_PATH", settings.ClaudePath),
                 })
        {
            if (File.Exists(path)) continue;
            log.Error($"Check: {name} points to {path}, and there is no file there.");
            ok = false;
        }
        if (!ok) return false;

        var probe = Path.Combine(settings.DataDir, "tmp", "check-silence.wav");
        try
        {
            Directory.CreateDirectory(Path.GetDirectoryName(probe)!);
            await audio.MakeSilenceAsync(probe, ct);
            await speech.TranscribeAsync(probe, ct);
            log.Info("Check: ffmpeg and Whisper work.");
        }
        catch (ToolFailure failure)
        {
            log.Error($"Check: {failure.Message}. Transcription cannot work until this is fixed.");
            ok = false;
        }
        finally
        {
            Files.TryDelete(probe);
        }

        try
        {
            await recaps.CheckAsync(ct);
            log.Info("Check: Claude Code accepts the recap flags (no tools, no MCP, no settings or hooks) and answers.");
        }
        catch (ToolFailure failure)
        {
            log.Error($"Check: {failure.Message}. If it names an unknown option, update Claude Code (claude update); if it is about signing in, run claude once and sign in.");
            ok = false;
        }

        try
        {
            log.Info(await bot.HealthAsync(ct) ? "Check: the bot is up." : "Check: the bot answered, but not with OK. The loop will keep trying.");
        }
        catch (BotApiException error)
        {
            log.Warn($"Check: {error.Message}. The loop will keep trying.");
        }
        return ok;
    }
}
