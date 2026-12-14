namespace MilieuTranscriber.Tests;

/// <summary>The loop against the fake bot, with fake ffmpeg, Whisper and Claude.</summary>
public static class WorkerTests
{
    sealed record Rig(FakeBot Bot, FakeAudio Audio, FakeWhisper Whisper, FakeRecaps Recaps, MemoryLog Log, Worker Worker, string TempDir);

    static Rig Make(TimeProvider? clock = null, TimeSpan? poll = null)
    {
        var bot = new FakeBot();
        var audio = new FakeAudio();
        var whisper = new FakeWhisper();
        var recaps = new FakeRecaps();
        var log = new MemoryLog();
        var temp = Temp.Dir();
        var client = new BotClient(bot.Client(), FakeBot.Url, FakeBot.Token);
        var worker = new Worker(client, audio, whisper, recaps, log, new WorkerOptions { TempDir = temp, Poll = poll ?? TimeSpan.FromSeconds(60) }, clock);
        return new Rig(bot, audio, whisper, recaps, log, worker, temp);
    }

    [Test]
    public static async Task A_cycle_posts_each_notes_words_and_deletes_the_audio()
    {
        var rig = Make();
        rig.Bot.AddNote(11, 1, "I finally fixed my bike today.");
        rig.Bot.AddNote(12, 1, "¿Alguien ha probado el pan de masa madre?");
        var report = await rig.Worker.RunCycleAsync(CancellationToken.None);

        Check.Equal("I finally fixed my bike today.", rig.Bot.Transcripts[11], "first transcript");
        Check.Equal("¿Alguien ha probado el pan de masa madre?", rig.Bot.Transcripts[12], "second transcript, in Spanish, as said");
        Check.Equal(2, report.Transcribed, "transcribed");
        Check.True(!report.BackedOff, "no backoff");
        Check.True(!rig.Bot.Unauthorized, "every request carried the token");
        Check.Equal(0, Directory.GetFiles(rig.TempDir).Length, "no audio or WAV left behind");
    }

    [Test]
    public static async Task A_note_whose_audio_is_gone_is_skipped()
    {
        var rig = Make();
        rig.Bot.AddNote(21, 1, null);
        rig.Bot.AddNote(22, 1, "Still here.");
        var report = await rig.Worker.RunCycleAsync(CancellationToken.None);

        Check.Equal(1, report.Gone, "gone");
        Check.Equal(0, rig.Bot.Count("/v1/notes/21/transcript"), "nothing posted for the gone note");
        Check.Equal("Still here.", rig.Bot.Transcripts[22], "the next note is still done");
        Check.True(!rig.Whisper.Seen.Contains("note-21.wav"), "Whisper never ran on it");
    }

    [Test]
    public static async Task Bot_errors_end_the_cycle_and_the_wait_grows_and_honours_retry_after()
    {
        var clock = new QuickClock();
        var rig = Make(clock);
        rig.Bot.AddNote(31, 1, "Hello there.");
        rig.Bot.FailNext("/v1/notes/pending", 503);
        rig.Bot.FailNext("/v1/notes/pending", 429, retryAfterSeconds: 600);
        rig.Bot.FailNext("/v1/notes/31/transcript", 502);
        using var stop = new CancellationTokenSource();
        rig.Bot.OnRequest = line =>
        {
            if (line == "GET /v1/notes/pending" && rig.Bot.Count("GET /v1/notes/pending") == 5) stop.Cancel();
        };
        await rig.Worker.RunAsync(stop.Token);

        // 503: twice the poll. 429 asking for 600 s: 600 s. 502 on the post: eight times the poll. Then all is well: the poll.
        Check.Sequence(new[] { 120, 600, 480, 60 }, clock.Waits.Take(4).Select(wait => (int)wait.TotalSeconds), "waits between cycles");
        Check.Equal("Hello there.", rig.Bot.Transcripts[31], "the note went through once the bot was back");
        Check.Lacks("strike", rig.Log.Text.ToLowerInvariant(), "a bot error is no strike against the note");
        Check.Contains("answered 503", rig.Log.Text, "the status is logged");
    }

    [Test]
    public static async Task A_401_says_to_set_the_secret_and_backs_off()
    {
        var bot = new FakeBot();
        var log = new MemoryLog();
        var worker = new Worker(new BotClient(bot.Client(), FakeBot.Url, "wrong-secret-0000000000000000000000000"), new FakeAudio(), new FakeWhisper(), new FakeRecaps(), log,
            new WorkerOptions { TempDir = Temp.Dir() });
        var report = await worker.RunCycleAsync(CancellationToken.None);
        Check.True(report.BackedOff, "backed off");
        Check.Contains("--set-secret", log.Text, "the log says what to do");
        Check.Lacks("wrong-secret", log.Text, "the secret is not logged");
    }

    [Test]
    public static async Task A_note_that_fails_three_cycles_in_a_row_gets_an_empty_transcript()
    {
        var rig = Make();
        rig.Bot.AddNote(41, 1, "This one breaks Whisper.");
        rig.Bot.AddNote(42, 1, "This one is fine.");
        rig.Whisper.FailingNotes.Add(41);

        var first = await rig.Worker.RunCycleAsync(CancellationToken.None);
        Check.Equal(1, first.Failed, "first failure");
        Check.Equal("This one is fine.", rig.Bot.Transcripts[42], "one bad note does not stop the next");
        Check.True(!rig.Bot.Transcripts.ContainsKey(41), "not given up yet");
        await rig.Worker.RunCycleAsync(CancellationToken.None);
        Check.True(!rig.Bot.Transcripts.ContainsKey(41), "not given up after two");
        var third = await rig.Worker.RunCycleAsync(CancellationToken.None);

        Check.Equal(1, third.GaveUp, "given up on the third");
        Check.Equal("", rig.Bot.Transcripts[41], "an empty transcript, so it is not offered forever");
        Check.Contains("Note 41: failed 3 times in a row", rig.Log.Text, "the id is logged");
        Check.Equal(0, Directory.GetFiles(rig.TempDir).Length, "nothing left behind");
    }

    [Test]
    public static async Task Broken_tools_count_no_strikes()
    {
        var rig = Make();
        rig.Bot.AddNote(51, 1, "Nothing can transcribe this today.");
        rig.Whisper.Broken = true;
        for (var i = 0; i < 5; i++)
        {
            var report = await rig.Worker.RunCycleAsync(CancellationToken.None);
            Check.True(report.BackedOff, "backs off while the tools are broken");
        }
        Check.True(!rig.Bot.Transcripts.ContainsKey(51), "the note is never given up because of broken tools");
        rig.Whisper.Broken = false;
        await rig.Worker.RunCycleAsync(CancellationToken.None);
        Check.Equal("Nothing can transcribe this today.", rig.Bot.Transcripts[51], "done once the tools work");
    }

    [Test]
    public static async Task A_recap_is_posted_with_its_upto()
    {
        var rig = Make();
        rig.Bot.Recaps.Add(new FakeBot.Recap(3, "They talked about bikes.", 42, [("Mira", "I baked bread again."), ("Tomasz", "Mine never rises.")]));
        rig.Recaps.Write = recap => $"{recap.Notes[0].By} and {recap.Notes[1].By} have been comparing bread.";
        var report = await rig.Worker.RunCycleAsync(CancellationToken.None);

        Check.Equal(1, report.RecapsPosted, "posted");
        Check.Equal((3L, "Mira and Tomasz have been comparing bread.", 42L), rig.Bot.RecapPosts.Single(), "pod, text and upto");
        Check.Lacks("bread", rig.Log.Text, "the recap's words are not logged");
    }

    [Test]
    public static async Task A_recap_that_fails_three_times_gets_a_plain_line_and_a_down_claude_counts_no_strikes()
    {
        var rig = Make();
        rig.Bot.Recaps.Add(new FakeBot.Recap(5, null, 77, [("Ana", "Something Claude keeps failing on.")]));
        rig.Recaps.Down = true;
        for (var i = 0; i < 4; i++) await rig.Worker.RunCycleAsync(CancellationToken.None);
        Check.Equal(0, rig.Bot.RecapPosts.Count, "nothing posted while Claude is down");

        rig.Recaps.Down = false;
        rig.Recaps.FailingPods.Add(5);
        await rig.Worker.RunCycleAsync(CancellationToken.None);
        await rig.Worker.RunCycleAsync(CancellationToken.None);
        Check.Equal(0, rig.Bot.RecapPosts.Count, "not yet after two");
        await rig.Worker.RunCycleAsync(CancellationToken.None);
        Check.Equal((5L, RecapPrompt.Fallback, 77L), rig.Bot.RecapPosts.Single(), "the plain line, with the upto");
    }

    [Test]
    public static async Task Cycles_never_overlap()
    {
        var rig = Make();
        rig.Bot.AddNote(61, 1, "Slow one.");
        var release = new TaskCompletionSource();
        rig.Whisper.Entered = new TaskCompletionSource();
        rig.Whisper.Gate = release.Task;

        var first = rig.Worker.RunCycleAsync(CancellationToken.None);
        await rig.Whisper.Entered.Task;
        var second = await rig.Worker.RunCycleAsync(CancellationToken.None);
        Check.True(second.Skipped, "a second cycle asked for meanwhile does nothing");
        Check.Equal(1, rig.Bot.Count("GET /v1/notes/pending"), "the bot was asked once");
        release.SetResult();
        Check.Equal(1, (await first).Transcribed, "the first finishes");

        // And the loop itself, with a poll far shorter than a note takes.
        var looped = Make(poll: TimeSpan.FromMilliseconds(5));
        for (var id = 70; id < 74; id++) looped.Bot.AddNote(id, 1, $"Note {id}.");
        looped.Whisper.Delay = TimeSpan.FromMilliseconds(60);
        using var stop = new CancellationTokenSource(TimeSpan.FromMilliseconds(900));
        await looped.Worker.RunAsync(stop.Token);
        Check.Equal(4, looped.Bot.Transcripts.Count, "all done");
        Check.Equal(1, looped.Whisper.MaxConcurrent, "one note at a time");
        Check.Equal(1, looped.Bot.MaxConcurrent, "one request at a time");
    }

    [Test]
    public static async Task Stopping_mid_note_returns_promptly_and_leaves_nothing_behind()
    {
        var rig = Make();
        rig.Bot.AddNote(81, 1, "Interrupted.");
        rig.Whisper.Entered = new TaskCompletionSource();
        rig.Whisper.Gate = new TaskCompletionSource().Task; // never opens
        using var stop = new CancellationTokenSource();
        var running = rig.Worker.RunAsync(stop.Token);
        await rig.Whisper.Entered.Task;
        stop.Cancel();
        var finished = await Task.WhenAny(running, Task.Delay(TimeSpan.FromSeconds(5)));
        Check.True(finished == running, "stopped within five seconds");
        Check.Contains("Stopped.", rig.Log.Text, "says so");
        Check.Equal(0, Directory.GetFiles(rig.TempDir).Length, "the audio and WAV were deleted");
        Check.True(!rig.Bot.Transcripts.ContainsKey(81), "nothing half-done was posted");
    }

    [Test]
    public static async Task Logs_hold_counts_ids_and_status_but_never_words_or_the_secret()
    {
        var rig = Make();
        rig.Bot.AddNote(91, 1, "My made-up neighbour Zorvek grows giant marrows.");
        rig.Bot.AddNote(92, 1, null);
        rig.Bot.Recaps.Add(new FakeBot.Recap(9, null, 92, [("Pim", "Marrow talk again.")]));
        rig.Recaps.Write = _ => "Pim has been talking about vegetables.";
        await rig.Worker.RunCycleAsync(CancellationToken.None);
        var log = rig.Log.Text;
        Check.Lacks(FakeBot.Token, log, "secret");
        Check.Lacks("Zorvek", log, "transcript words");
        Check.Lacks("vegetables", log, "recap words");
        Check.Lacks("Marrow", log, "note words in a recap");
        Check.Contains("Note 91", log, "ids are logged");
        Check.Contains("404", log, "status is logged");
    }
}
