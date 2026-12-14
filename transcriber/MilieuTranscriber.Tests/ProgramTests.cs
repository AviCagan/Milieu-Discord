using System.Text.Json;

namespace MilieuTranscriber.Tests;

/// <summary>The config file, the secret, and the whole program wired up with fakes.</summary>
public static class ProgramTests
{
    static Dictionary<string, object> GoodConfig(string dir)
    {
        foreach (var tool in new[] { "ffmpeg.exe", "whisper-cli.exe", "ggml-base.bin", "claude.exe" }) File.WriteAllText(Path.Combine(dir, tool), "");
        return new Dictionary<string, object>
        {
            ["BOT_API_URL"] = FakeBot.Url.ToString(),
            ["FFMPEG_PATH"] = Path.Combine(dir, "ffmpeg.exe"),
            ["WHISPER_CLI_PATH"] = Path.Combine(dir, "whisper-cli.exe"),
            ["WHISPER_MODEL_PATH"] = Path.Combine(dir, "ggml-base.bin"),
            ["CLAUDE_PATH"] = Path.Combine(dir, "claude.exe"),
            ["POLL_SECONDS"] = 60,
            ["DATA_DIR"] = Path.Combine(dir, "data"),
            ["LOG_DIR"] = Path.Combine(dir, "logs"),
        };
    }

    static string Write(string dir, Dictionary<string, object> config)
    {
        var path = Path.Combine(dir, Settings.FileName);
        File.WriteAllText(path, JsonSerializer.Serialize(config, new JsonSerializerOptions { WriteIndented = true }));
        return path;
    }

    sealed record Run(int Code, string Out, string Err, MemoryLog Log);

    static async Task<Run> Start(string configPath, Host host, params string[] args)
    {
        var output = new StringWriter();
        var errors = new StringWriter();
        var log = new MemoryLog();
        var code = await Program.RunAsync([.. args, "--config", configPath], host with { Out = output, Err = errors, Log = _ => log, SingleInstance = false }, CancellationToken.None);
        return new Run(code, output.ToString(), errors.ToString(), log);
    }

    static Host Fakes(FakeBot bot, ISecretStore secrets, FakeRunner? runner = null) =>
        new() { Secrets = _ => secrets, Http = bot.Client, Runner = runner ?? new FakeRunner() };

    [Test]
    public static void The_config_must_have_every_required_setting()
    {
        var error = Check.Throws<ConfigException>(() => Settings.Parse("""{ "BOT_API_URL": "https://bot.example.test" }""", "/base"), "missing settings");
        Check.Contains("FFMPEG_PATH, WHISPER_CLI_PATH, WHISPER_MODEL_PATH, CLAUDE_PATH", error.Message, "names them all");
    }

    [Test]
    public static void The_bot_is_only_reached_over_https()
    {
        var dir = Temp.Dir();
        var config = GoodConfig(dir);
        config["BOT_API_URL"] = "http://bot.example.test";
        var error = Check.Throws<ConfigException>(() => Settings.Parse(JsonSerializer.Serialize(config), dir), "plain http");
        Check.Contains("https://", error.Message, "says https");
    }

    [Test]
    public static void A_secret_in_the_config_file_is_refused()
    {
        var dir = Temp.Dir();
        var config = GoodConfig(dir);
        config["TRANSCRIPT_API_TOKEN"] = FakeBot.Token;
        var error = Check.Throws<ConfigException>(() => Settings.Parse(JsonSerializer.Serialize(config), dir), "a token in the file");
        Check.Contains("--set-secret", error.Message, "says where it goes instead");
        Check.Lacks(FakeBot.Token, error.Message, "and does not repeat it");
    }

    [Test]
    public static void Settings_are_read_with_their_defaults()
    {
        var dir = Temp.Dir();
        var config = GoodConfig(dir);
        config.Remove("POLL_SECONDS");
        config.Remove("DATA_DIR");
        var settings = Settings.Parse(JsonSerializer.Serialize(config), dir);
        Check.Equal("https://bot.example.test/", settings.BotApiUrl.ToString(), "address");
        Check.Equal(60, settings.PollSeconds, "default poll");
        Check.Equal("haiku", settings.ClaudeModel, "default model");
        Check.Equal(Path.Combine(dir, "data"), settings.DataDir, "data next to the config by default");
    }

    [Test]
    public static async Task It_refuses_to_start_without_a_config_file()
    {
        var run = await Start(Path.Combine(Temp.Dir(), "nope.json"), Fakes(new FakeBot(), new MemorySecrets(FakeBot.Token)));
        Check.Equal(2, run.Code, "exit code");
        Check.Contains("There is no config file", run.Err, "says why");
    }

    [Test]
    public static async Task Set_secret_keeps_the_secret_out_of_the_config_and_the_screen()
    {
        var dir = Temp.Dir();
        var path = Write(dir, GoodConfig(dir));
        var before = File.ReadAllText(path);
        var secrets = new MemorySecrets();
        var asked = 0;
        var run = await Start(path, Fakes(new FakeBot(), secrets) with { AskHidden = _ => { asked++; return FakeBot.Token; } }, "--set-secret");

        Check.Equal(0, run.Code, "exit code");
        Check.Equal(2, asked, "asked twice, hidden");
        Check.Equal(FakeBot.Token, secrets.Secret, "saved in the store");
        Check.Equal(before, File.ReadAllText(path), "the config file is untouched");
        Check.Lacks(FakeBot.Token, run.Out + run.Err, "never printed");

        var mismatch = new MemorySecrets();
        var answers = new Queue<string>([FakeBot.Token, FakeBot.Token + "x"]);
        var second = await Start(path, Fakes(new FakeBot(), mismatch) with { AskHidden = _ => answers.Dequeue() }, "--set-secret");
        Check.Equal(1, second.Code, "a mismatch saves nothing");
        Check.Equal(null, mismatch.Secret, "nothing saved");

        var shortOne = await Start(path, Fakes(new FakeBot(), mismatch) with { AskHidden = _ => "too-short" }, "--set-secret");
        Check.Equal(1, shortOne.Code, "a short secret saves nothing");
    }

    [Test]
    public static async Task It_refuses_to_start_without_a_saved_secret_or_with_it_in_the_config()
    {
        var dir = Temp.Dir();
        var path = Write(dir, GoodConfig(dir));
        var none = await Start(path, Fakes(new FakeBot(), new MemorySecrets()));
        Check.Equal(2, none.Code, "no secret");
        Check.Contains("--set-secret", none.Log.Text, "says what to do");

        var config = GoodConfig(dir);
        config["LOG_DIR"] = Path.Combine(dir, FakeBot.Token);
        var leaky = await Start(Write(dir, config), Fakes(new FakeBot(), new MemorySecrets(FakeBot.Token)));
        Check.Equal(2, leaky.Code, "the secret written in the config file");
        Check.Contains("the bot secret is written in", leaky.Log.Text, "says so");
        Check.Lacks(FakeBot.Token, leaky.Log.Text + leaky.Err, "without repeating it");
    }

    [Test]
    public static async Task Once_runs_the_check_and_a_whole_cycle_with_the_real_wiring()
    {
        var dir = Temp.Dir();
        var path = Write(dir, GoodConfig(dir));
        var bot = new FakeBot();
        bot.AddNote(101, 2, "ignored: the fake Whisper decides the words");
        bot.Recaps.Add(new FakeBot.Recap(2, null, 101, [("Mira", "Bread again."), ("Tomasz", "Mine never rises.")]));
        var runner = new FakeRunner { WhisperWords = "  Hola, ¿qué tal? [BLANK_AUDIO]  " };
        var run = await Start(path, Fakes(bot, new MemorySecrets(FakeBot.Token), runner), "--once");

        Check.Equal(0, run.Code, "exit code");
        Check.Equal("Hola, ¿qué tal?", bot.Transcripts[101], "the words, tidied");
        Check.Equal((2L, runner.ClaudeAnswer, 101L), bot.RecapPosts.Single(), "the recap with its upto");
        Check.True(!bot.Unauthorized, "every request carried the secret");
        Check.Contains("Check: Claude Code accepts the recap flags", run.Log.Text, "the claude check ran first");
        Check.Lacks(FakeBot.Token, run.Log.Text + run.Out + run.Err, "the secret is never logged");
        Check.Lacks("Hola", run.Log.Text, "nor what was said");
        Check.Lacks(runner.ClaudeAnswer, run.Log.Text, "nor the recap");
        Check.True(runner.Runs.All(spec => spec.Arguments.All(argument => !argument.Contains(FakeBot.Token))), "the secret is on no command line");
        Check.Equal(0, Directory.GetFiles(Path.Combine(dir, "data", "tmp")).Length, "no audio left behind");
        Check.Equal(0, Directory.GetFileSystemEntries(Path.Combine(dir, "data", "claude-work")).Length, "Claude's working folder is empty");
        Check.Equal(RecapPrompt.Instructions, File.ReadAllText(Path.Combine(dir, "data", "recap-instructions.txt")), "the instructions file");
    }

    [Test]
    public static async Task It_refuses_to_start_when_claude_rejects_a_flag()
    {
        var dir = Temp.Dir();
        var path = Write(dir, GoodConfig(dir));
        var runner = new FakeRunner { ClaudeExitCode = 1, ClaudeError = "error: unknown option '--safe-mode'" };
        var run = await Start(path, Fakes(new FakeBot(), new MemorySecrets(FakeBot.Token), runner));
        Check.Equal(3, run.Code, "exit code");
        Check.Contains("unknown option '--safe-mode'", run.Log.Text, "Claude Code's own message, from the test question");
        Check.Contains("claude update", run.Log.Text, "and what to do");
    }

    [Test]
    public static async Task It_refuses_to_start_when_a_tool_is_missing()
    {
        var dir = Temp.Dir();
        var config = GoodConfig(dir);
        config["WHISPER_MODEL_PATH"] = Path.Combine(dir, "no-such-model.bin");
        var run = await Start(Write(dir, config), Fakes(new FakeBot(), new MemorySecrets(FakeBot.Token)));
        Check.Equal(3, run.Code, "exit code");
        Check.Contains("WHISPER_MODEL_PATH points to", run.Log.Text, "names the setting");
    }
}
