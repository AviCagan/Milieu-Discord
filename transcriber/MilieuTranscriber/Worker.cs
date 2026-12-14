namespace MilieuTranscriber;

public sealed record WorkerOptions
{
    /// <summary>How long to wait between cycles when all is well.</summary>
    public TimeSpan Poll { get; init; } = TimeSpan.FromSeconds(60);
    /// <summary>The longest wait after errors.</summary>
    public TimeSpan MaxBackoff { get; init; } = TimeSpan.FromMinutes(15);
    public int NotesPerCycle { get; init; } = 10;
    /// <summary>After this many failed attempts in a row, a note gets an empty transcript and a recap gets <see cref="RecapPrompt.Fallback"/>.</summary>
    public int MaxStrikes { get; init; } = 3;
    /// <summary>Where a note's audio and WAV sit while it is transcribed. Each is deleted straight after.</summary>
    public required string TempDir { get; init; }
}

/// <summary>What one cycle did, in counts. This is also what is logged.</summary>
public sealed class CycleReport
{
    public bool Skipped { get; set; }
    public int Notes { get; set; }
    public int Transcribed { get; set; }
    public int Gone { get; set; }
    public int Failed { get; set; }
    public int GaveUp { get; set; }
    public int Recaps { get; set; }
    public int RecapsPosted { get; set; }
    public int RecapsFailed { get; set; }
    public bool BackedOff { get; set; }
    public TimeSpan? RetryAfter { get; set; }

    public override string ToString() => Skipped
        ? "skipped: the last cycle is still running"
        : $"{Notes} note(s): {Transcribed} transcribed, {Gone} gone, {Failed} failed, {GaveUp} given up; " +
          $"{Recaps} recap(s): {RecapsPosted} posted, {RecapsFailed} failed{(BackedOff ? "; backing off" : "")}";
}

/// <summary>
/// The loop. Once a minute: the pending notes, one at a time (audio, ffmpeg, Whisper, post the words), then the
/// pending recaps (Claude, post the recap). A cycle never overlaps another. One bad note does not stop the rest.
/// A 429, 5xx or no answer from the bot ends the cycle and the next one waits longer.
/// </summary>
public sealed class Worker(BotClient bot, IAudioConverter audio, ISpeechToText speech, IRecapWriter recaps, ILog log, WorkerOptions options, TimeProvider? clock = null)
{
    readonly TimeProvider _clock = clock ?? TimeProvider.System;
    readonly Dictionary<long, Strike> _noteStrikes = [];
    readonly Dictionary<long, Strike> _recapStrikes = [];
    int _running;
    int _backoffLevel;

    sealed record Strike(int Count, DateTimeOffset Last);

    /// <summary>Run cycles until <paramref name="stop"/> is cancelled, then return.</summary>
    public async Task RunAsync(CancellationToken stop)
    {
        log.Info($"Started. A cycle every {options.Poll.TotalSeconds:0} s.");
        while (!stop.IsCancellationRequested)
        {
            CycleReport report;
            try
            {
                report = await RunCycleAsync(stop);
            }
            catch (OperationCanceledException) when (stop.IsCancellationRequested)
            {
                break;
            }
            var wait = report.BackedOff ? NextBackoff(report.RetryAfter) : ResetBackoff();
            try
            {
                await Task.Delay(wait, _clock, stop);
            }
            catch (OperationCanceledException)
            {
                break;
            }
        }
        log.Info("Stopped.");
    }

    TimeSpan ResetBackoff()
    {
        _backoffLevel = 0;
        return options.Poll;
    }

    TimeSpan NextBackoff(TimeSpan? retryAfter)
    {
        _backoffLevel = Math.Min(_backoffLevel + 1, 16);
        var wait = TimeSpan.FromTicks(Math.Min(options.Poll.Ticks * (1L << _backoffLevel), options.MaxBackoff.Ticks));
        if (retryAfter is { } asked && asked > wait) wait = asked < TimeSpan.FromHours(1) ? asked : TimeSpan.FromHours(1);
        log.Info($"Waiting {wait.TotalSeconds:0} s before the next cycle.");
        return wait;
    }

    /// <summary>One cycle. If one is already running, this returns at once and does nothing.</summary>
    public async Task<CycleReport> RunCycleAsync(CancellationToken ct)
    {
        var report = new CycleReport();
        if (Interlocked.Exchange(ref _running, 1) == 1)
        {
            report.Skipped = true;
            log.Warn("A cycle was asked for while one is still running. Skipped.");
            return report;
        }
        try
        {
            Directory.CreateDirectory(options.TempDir);
            var notes = await bot.PendingNotesAsync(options.NotesPerCycle, ct);
            report.Notes = notes.Count;
            foreach (var note in notes)
            {
                ct.ThrowIfCancellationRequested();
                if (!await TranscribeAsync(note, report, ct))
                {
                    report.BackedOff = true;
                    break;
                }
            }

            var pending = await bot.PendingRecapsAsync(ct);
            report.Recaps = pending.Count;
            foreach (var recap in pending)
            {
                ct.ThrowIfCancellationRequested();
                if (!await RecapAsync(recap, report, ct))
                {
                    report.BackedOff = true;
                    break;
                }
            }
        }
        catch (BotApiException error)
        {
            report.BackedOff = true;
            report.RetryAfter = error.RetryAfter;
            log.Warn(error.Status == 401
                ? $"{error.Request}: the bot refused the secret (401). Run this program with --set-secret and give it the bot's TRANSCRIPT_API_TOKEN."
                : $"{error.Message}. Ending this cycle.");
        }
        finally
        {
            Forget(_noteStrikes);
            Forget(_recapStrikes);
            Interlocked.Exchange(ref _running, 0);
        }
        if (report.Notes + report.Recaps > 0 || report.BackedOff) log.Info($"Cycle: {report}.");
        return report;
    }

    /// <summary>Transcribe one note. Returns false when the tools themselves are failing and the cycle should stop.</summary>
    async Task<bool> TranscribeAsync(PendingNote note, CycleReport report, CancellationToken ct)
    {
        var ogg = Path.Combine(options.TempDir, $"note-{note.Id}.ogg");
        var wav = Path.Combine(options.TempDir, $"note-{note.Id}.wav");
        try
        {
            var sound = await bot.AudioAsync(note.Id, ct);
            if (sound is null)
            {
                report.Gone++;
                _noteStrikes.Remove(note.Id);
                log.Info($"Note {note.Id}: its audio is gone from Discord (404). Skipped; the bot will not offer it again.");
                return true;
            }
            await File.WriteAllBytesAsync(ogg, sound, ct);

            string words;
            try
            {
                await audio.ToWavAsync(ogg, wav, ct);
                Files.TryDelete(ogg);
                words = TranscriptText.Clean(await speech.TranscribeAsync(wav, ct));
            }
            catch (ToolFailure failure)
            {
                return await NoteFailedAsync(note, failure, report, ct);
            }

            var kept = await bot.PostTranscriptAsync(note.Id, words, ct);
            _noteStrikes.Remove(note.Id);
            if (kept)
            {
                report.Transcribed++;
                log.Info($"Note {note.Id}: transcript posted ({words.Length} characters).");
            }
            else
            {
                report.Gone++;
                log.Info($"Note {note.Id}: the bot no longer has it (404).");
            }
            return true;
        }
        finally
        {
            Files.TryDelete(ogg);
            Files.TryDelete(wav);
        }
    }

    async Task<bool> NoteFailedAsync(PendingNote note, ToolFailure failure, CycleReport report, CancellationToken ct)
    {
        log.Warn($"Note {note.Id}: {failure.Tool} failed ({failure.Reason}).");
        // Is it this note, or are the tools broken? A second of silence tells: if that fails too, no note is to blame.
        if (!await ToolsWorkAsync(ct))
        {
            report.Failed++;
            log.Error("ffmpeg and Whisper fail on a second of silence too, so the tools are broken, not the note. No strike is counted. Check the paths in transcriber.json, or run with --check.");
            return false;
        }
        var count = Hit(_noteStrikes, note.Id);
        if (count < options.MaxStrikes)
        {
            report.Failed++;
            log.Info($"Note {note.Id}: attempt {count} of {options.MaxStrikes} failed. The bot offers it again in about ten minutes.");
            return true;
        }
        // Given up on: an empty transcript means "nothing said", so it is not offered forever.
        var kept = await bot.PostTranscriptAsync(note.Id, "", ct);
        _noteStrikes.Remove(note.Id);
        report.GaveUp++;
        log.Warn($"Note {note.Id}: failed {count} times in a row. {(kept ? "Posted an empty transcript so it is not offered again." : "The bot no longer has it (404).")}");
        return true;
    }

    async Task<bool> ToolsWorkAsync(CancellationToken ct)
    {
        var probe = Path.Combine(options.TempDir, "check-silence.wav");
        try
        {
            await audio.MakeSilenceAsync(probe, ct);
            await speech.TranscribeAsync(probe, ct);
            return true;
        }
        catch (ToolFailure)
        {
            return false;
        }
        finally
        {
            Files.TryDelete(probe);
        }
    }

    /// <summary>Write and post one recap. Returns false when Claude is not answering at all and the rest should wait.</summary>
    async Task<bool> RecapAsync(PendingRecap recap, CycleReport report, CancellationToken ct)
    {
        string text;
        var fallback = false;
        try
        {
            text = await recaps.WriteAsync(recap, ct);
        }
        catch (ToolFailure failure)
        {
            log.Warn($"Pod {recap.Pod}: {failure.Tool} failed on its recap ({failure.Reason}).");
            try
            {
                await recaps.CheckAsync(ct);
            }
            catch (ToolFailure)
            {
                report.RecapsFailed++;
                log.Error("Claude Code does not answer a test question either, so recaps wait. No strike is counted. Run with --check to see why.");
                return false;
            }
            var count = Hit(_recapStrikes, recap.Pod);
            if (count < options.MaxStrikes)
            {
                report.RecapsFailed++;
                log.Info($"Pod {recap.Pod}: recap attempt {count} of {options.MaxStrikes} failed. The bot asks again in about ten minutes.");
                return true;
            }
            text = RecapPrompt.Fallback;
            fallback = true;
        }

        var kept = await bot.PostRecapAsync(recap.Pod, text, recap.Upto, ct);
        _recapStrikes.Remove(recap.Pod);
        if (!kept)
        {
            log.Info($"Pod {recap.Pod}: the pod is closed (404).");
            return true;
        }
        report.RecapsPosted++;
        log.Info(fallback
            ? $"Pod {recap.Pod}: the recap failed {options.MaxStrikes} times in a row, so a plain line saying to listen in the pod room was posted (up to note {recap.Upto})."
            : $"Pod {recap.Pod}: recap posted from {recap.Notes.Count} note(s), up to note {recap.Upto} ({text.Length} characters).");
        return true;
    }

    int Hit(Dictionary<long, Strike> strikes, long id)
    {
        var count = strikes.TryGetValue(id, out var strike) ? strike.Count + 1 : 1;
        strikes[id] = new Strike(count, _clock.GetUtcNow());
        return count;
    }

    // A strike that is a day old belongs to a note or pod the bot has stopped offering.
    void Forget(Dictionary<long, Strike> strikes)
    {
        var old = _clock.GetUtcNow().AddDays(-1);
        foreach (var id in strikes.Where(pair => pair.Value.Last < old).Select(pair => pair.Key).ToList()) strikes.Remove(id);
    }
}
