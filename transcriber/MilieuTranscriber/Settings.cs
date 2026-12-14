using System.Text.Json;
using System.Text.RegularExpressions;

namespace MilieuTranscriber;

/// <summary>Something wrong with the config file. The message says what, and never contains a secret.</summary>
public sealed class ConfigException(string message) : Exception(message);

/// <summary>
/// The settings, from <c>transcriber.json</c> next to the program. The bot's secret is never here:
/// it is kept by Windows for this user (see <see cref="DpapiSecretStore"/>) and set with <c>--set-secret</c>.
/// </summary>
public sealed record Settings
{
    public const string FileName = "transcriber.json";

    /// <summary>The bot's public address, https only, for example https://milieu.up.railway.app.</summary>
    public required Uri BotApiUrl { get; init; }
    public required string FfmpegPath { get; init; }
    public required string WhisperCliPath { get; init; }
    public required string WhisperModelPath { get; init; }
    public required string ClaudePath { get; init; }
    /// <summary>The model the recaps are written with, as Claude Code names it.</summary>
    public string ClaudeModel { get; init; } = "haiku";
    public int PollSeconds { get; init; } = 60;
    public int WhisperThreads { get; init; } = Math.Clamp(Environment.ProcessorCount, 1, 4);
    /// <summary>How long one note may take, ffmpeg and Whisper together, before it is stopped.</summary>
    public int NoteTimeoutSeconds { get; init; } = 600;
    public int RecapTimeoutSeconds { get; init; } = 180;
    /// <summary>The secret, temporary audio and Claude's empty working folder live here.</summary>
    public required string DataDir { get; init; }
    public required string LogDir { get; init; }

    static readonly string[] Required = ["BOT_API_URL", "FFMPEG_PATH", "WHISPER_CLI_PATH", "WHISPER_MODEL_PATH", "CLAUDE_PATH"];

    static readonly HashSet<string> Known =
    [
        .. Required,
        "CLAUDE_MODEL", "POLL_SECONDS", "WHISPER_THREADS", "NOTE_TIMEOUT_SECONDS", "RECAP_TIMEOUT_SECONDS", "DATA_DIR", "LOG_DIR",
    ];

    // A name like one of these means someone has put a secret in the file, where it does not belong.
    static readonly Regex SecretLike = new("TOKEN|SECRET|PASSWORD|API_?KEY", RegexOptions.IgnoreCase);

    /// <summary>The config file next to the program.</summary>
    public static string DefaultPath => Path.Combine(AppContext.BaseDirectory, FileName);

    public static Settings Load(string path)
    {
        if (!File.Exists(path))
            throw new ConfigException($"There is no config file at {path}. The installer writes one; transcriber.example.json shows what goes in it.");
        return Parse(File.ReadAllText(path), Path.GetDirectoryName(Path.GetFullPath(path))!);
    }

    /// <summary>Read the settings from the file's text. <paramref name="baseDir"/> is where DATA_DIR and LOG_DIR default to.</summary>
    public static Settings Parse(string json, string baseDir)
    {
        JsonDocument document;
        try
        {
            document = JsonDocument.Parse(json, new JsonDocumentOptions { CommentHandling = JsonCommentHandling.Skip, AllowTrailingCommas = true });
        }
        catch (JsonException)
        {
            throw new ConfigException($"{FileName} is not valid JSON. Check for a missing comma or quote, and that backslashes in paths are doubled (C:\\\\Users\\\\...).");
        }

        using (document)
        {
            if (document.RootElement.ValueKind != JsonValueKind.Object)
                throw new ConfigException($"{FileName} must be one JSON object, like {{ \"BOT_API_URL\": \"https://...\" }}.");

            var values = new Dictionary<string, JsonElement>(StringComparer.Ordinal);
            foreach (var property in document.RootElement.EnumerateObject())
            {
                if (SecretLike.IsMatch(property.Name))
                    throw new ConfigException(
                        $"{FileName} has \"{property.Name}\", which looks like a secret. The bot's secret does not go in this file. " +
                        "Delete that line, then run the program once with --set-secret.");
                if (!Known.Contains(property.Name))
                    throw new ConfigException($"{FileName} has \"{property.Name}\", which is not a setting. The settings are: {string.Join(", ", Known)}.");
                values[property.Name] = property.Value.Clone();
            }

            var missing = Required.Where(name => !values.ContainsKey(name) || Text(values, name).Length == 0).ToList();
            if (missing.Count > 0)
                throw new ConfigException($"{FileName} is missing {string.Join(", ", missing)}. The program will not start without them.");

            return new Settings
            {
                BotApiUrl = BotUrl(Text(values, "BOT_API_URL")),
                FfmpegPath = PathOf(values, "FFMPEG_PATH"),
                WhisperCliPath = PathOf(values, "WHISPER_CLI_PATH"),
                WhisperModelPath = PathOf(values, "WHISPER_MODEL_PATH"),
                ClaudePath = PathOf(values, "CLAUDE_PATH"),
                ClaudeModel = ModelName(values.ContainsKey("CLAUDE_MODEL") ? Text(values, "CLAUDE_MODEL") : "haiku"),
                PollSeconds = Number(values, "POLL_SECONDS", 60, 5, 3600),
                WhisperThreads = Number(values, "WHISPER_THREADS", Math.Clamp(Environment.ProcessorCount, 1, 4), 1, 64),
                NoteTimeoutSeconds = Number(values, "NOTE_TIMEOUT_SECONDS", 600, 10, 7200),
                RecapTimeoutSeconds = Number(values, "RECAP_TIMEOUT_SECONDS", 180, 10, 3600),
                DataDir = values.ContainsKey("DATA_DIR") ? PathOf(values, "DATA_DIR") : Path.Combine(baseDir, "data"),
                LogDir = values.ContainsKey("LOG_DIR") ? PathOf(values, "LOG_DIR") : Path.Combine(baseDir, "logs"),
            };
        }
    }

    static string Text(Dictionary<string, JsonElement> values, string name)
    {
        var value = values[name];
        if (value.ValueKind != JsonValueKind.String) throw new ConfigException($"{name} in {FileName} must be text in quotes.");
        return value.GetString()!.Trim();
    }

    static string PathOf(Dictionary<string, JsonElement> values, string name)
    {
        var text = Text(values, name);
        if (text.Length == 0) throw new ConfigException($"{name} in {FileName} is empty.");
        // %USERPROFILE% and the like are allowed, so the file can be written by hand.
        return Environment.ExpandEnvironmentVariables(text);
    }

    static int Number(Dictionary<string, JsonElement> values, string name, int fallback, int min, int max)
    {
        if (!values.TryGetValue(name, out var value)) return fallback;
        int number;
        if (value.ValueKind == JsonValueKind.Number && value.TryGetInt32(out number)) { }
        else if (value.ValueKind == JsonValueKind.String && int.TryParse(value.GetString(), out number)) { }
        else throw new ConfigException($"{name} in {FileName} must be a whole number.");
        if (number < min || number > max) throw new ConfigException($"{name} in {FileName} must be from {min} to {max}.");
        return number;
    }

    static Uri BotUrl(string text)
    {
        if (!Uri.TryCreate(text, UriKind.Absolute, out var url) || url.Scheme != Uri.UriSchemeHttps)
            throw new ConfigException(
                $"BOT_API_URL in {FileName} must be the bot's https:// address, like https://your-bot.up.railway.app. Plain http is refused: the secret travels with every request.");
        if (!string.IsNullOrEmpty(url.Query) || !string.IsNullOrEmpty(url.Fragment) || !string.IsNullOrEmpty(url.UserInfo))
            throw new ConfigException($"BOT_API_URL in {FileName} must be just the address, with no ?, # or user name in it.");
        return new Uri(url.GetLeftPart(UriPartial.Path).TrimEnd('/') + "/");
    }

    static string ModelName(string text)
    {
        // It goes on Claude Code's command line, so only plain model names are allowed.
        if (!Regex.IsMatch(text, "^[A-Za-z0-9][A-Za-z0-9._\\-\\[\\]]{0,63}$"))
            throw new ConfigException($"CLAUDE_MODEL in {FileName} must be a model name such as haiku.");
        return text;
    }
}
