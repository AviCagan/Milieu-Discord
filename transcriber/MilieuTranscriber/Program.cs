using System.Runtime.InteropServices;

namespace MilieuTranscriber;

/// <summary>What the program needs from the computer. The tests give it fakes.</summary>
public sealed record Host
{
    public Func<Settings, ISecretStore> Secrets { get; init; } = settings => new DpapiSecretStore(settings.DataDir);
    public IProcessRunner Runner { get; init; } = new SystemProcessRunner();
    public Func<HttpClient> Http { get; init; } = BotClient.CreateHttpClient;
    public Func<Settings, ILog> Log { get; init; } = settings => new FileLog(settings.LogDir);
    public TextWriter Out { get; init; } = Console.Out;
    public TextWriter Err { get; init; } = Console.Error;
    public Func<string, string?> AskHidden { get; init; } = SetSecret.AskHidden;
    public bool SingleInstance { get; init; } = true;
}

public static class Program
{
    public const string Usage = """
        Milieu transcriber: writes out voice notes with Whisper and recaps with Claude, for the Milieu bot.

          MilieuTranscriber                 run, a cycle every POLL_SECONDS, until stopped
          MilieuTranscriber --set-secret    save the bot's secret (TRANSCRIPT_API_TOKEN) for this Windows user
          MilieuTranscriber --check         check the tools, Claude Code's flags and the bot, then exit
          MilieuTranscriber --once          check, run one cycle, then exit
          --config <path>                   use another config file than transcriber.json next to the program
        """;

    public static async Task<int> Main(string[] args)
    {
        using var stop = new CancellationTokenSource();
        using var interrupt = PosixSignalRegistration.Create(PosixSignal.SIGINT, Stop);
        using var terminate = PosixSignalRegistration.Create(PosixSignal.SIGTERM, Stop);
        using var hangUp = PosixSignalRegistration.Create(PosixSignal.SIGHUP, Stop);
        return await RunAsync(args, new Host(), stop.Token);

        void Stop(PosixSignalContext context)
        {
            context.Cancel = true;
            stop.Cancel();
        }
    }

    public static async Task<int> RunAsync(string[] args, Host host, CancellationToken stop)
    {
        string mode = "run";
        var configPath = Settings.DefaultPath;
        for (var i = 0; i < args.Length; i++)
        {
            switch (args[i])
            {
                case "--set-secret": mode = "set-secret"; break;
                case "--check": mode = "check"; break;
                case "--once": mode = "once"; break;
                case "--config" when i + 1 < args.Length: configPath = args[++i]; break;
                case "--help" or "-h" or "/?":
                    host.Out.WriteLine(Usage);
                    return 0;
                default:
                    host.Err.WriteLine($"Unknown argument: {args[i]}");
                    host.Err.WriteLine(Usage);
                    return 2;
            }
        }

        Settings settings;
        try
        {
            settings = Settings.Load(configPath);
        }
        catch (ConfigException error)
        {
            host.Err.WriteLine($"Not started: {error.Message}");
            return 2;
        }

        var store = host.Secrets(settings);
        if (mode == "set-secret") return SetSecret.Run(store, host.AskHidden, host.Out);

        var log = host.Log(settings);
        string? secret;
        try
        {
            secret = store.Read();
        }
        catch (Exception error) when (error is InvalidOperationException or PlatformNotSupportedException or IOException)
        {
            log.Error($"Not started: {error.Message}");
            return 2;
        }
        if (string.IsNullOrEmpty(secret))
        {
            log.Error("Not started: no bot secret is saved yet. Run this program once with --set-secret.");
            return 2;
        }
        if (secret.Length < SetSecret.MinLength)
        {
            log.Error($"Not started: the saved bot secret is shorter than {SetSecret.MinLength} characters, so the bot would refuse it. Run --set-secret again.");
            return 2;
        }
        if (File.ReadAllText(configPath).Contains(secret, StringComparison.Ordinal))
        {
            log.Error($"Not started: the bot secret is written in {configPath}. Take it out of that file; it is kept by Windows.");
            return 2;
        }

        using var instance = host.SingleInstance ? OneInstance() : null;
        if (host.SingleInstance && instance is null)
        {
            log.Error("Not started: the transcriber is already running for this user.");
            return 3;
        }

        // The temporary folder is emptied, in case the last run was stopped in the middle of a note.
        var tempDir = Path.Combine(settings.DataDir, "tmp");
        Files.Empty(tempDir);
        // Claude Code runs in a folder of its own, kept empty, so no project settings or CLAUDE.md can be found there.
        var claudeWorkDir = Path.Combine(settings.DataDir, "claude-work");
        Files.Empty(claudeWorkDir);
        var instructionsFile = Path.Combine(settings.DataDir, "recap-instructions.txt");
        File.WriteAllText(instructionsFile, RecapPrompt.Instructions);

        using var http = host.Http();
        var bot = new BotClient(http, settings.BotApiUrl, secret);
        var audio = new FfmpegConverter(host.Runner, settings.FfmpegPath, TimeSpan.FromSeconds(settings.NoteTimeoutSeconds));
        var speech = new WhisperCli(host.Runner, settings.WhisperCliPath, settings.WhisperModelPath, settings.WhisperThreads, TimeSpan.FromSeconds(settings.NoteTimeoutSeconds));
        var recaps = new ClaudeRecapWriter(host.Runner, settings.ClaudePath, settings.ClaudeModel, claudeWorkDir, instructionsFile, TimeSpan.FromSeconds(settings.RecapTimeoutSeconds));

        try
        {
            log.Info($"Milieu transcriber {typeof(Program).Assembly.GetName().Version}. Bot at {settings.BotApiUrl.Host}; Claude model {settings.ClaudeModel}; {settings.WhisperThreads} Whisper thread(s).");
            if (!await new SelfCheck(settings, audio, speech, recaps, bot, log).RunAsync(stop))
            {
                log.Error("Not started: the check above failed.");
                return 3;
            }
            if (mode == "check")
            {
                log.Info("Check passed.");
                return 0;
            }

            var worker = new Worker(bot, audio, speech, recaps, log, new WorkerOptions
            {
                Poll = TimeSpan.FromSeconds(settings.PollSeconds),
                TempDir = tempDir,
            });
            if (mode == "once")
            {
                var report = await worker.RunCycleAsync(stop);
                return report.BackedOff ? 1 : 0;
            }
            await worker.RunAsync(stop);
            return 0;
        }
        catch (OperationCanceledException) when (stop.IsCancellationRequested)
        {
            log.Info("Stopped.");
            return 0;
        }
        finally
        {
            Files.Empty(tempDir);
        }
    }

    /// <summary>A lock for this Windows user, so the scheduled task and a copy started by hand never run at once.</summary>
    static Mutex? OneInstance()
    {
        var mutex = new Mutex(initiallyOwned: false, @"Local\MilieuTranscriber");
        try
        {
            if (mutex.WaitOne(0)) return mutex;
        }
        catch (AbandonedMutexException)
        {
            return mutex;
        }
        mutex.Dispose();
        return null;
    }
}
