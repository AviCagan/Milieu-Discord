using System.Collections.Concurrent;
using System.Net;
using System.Text;
using System.Text.Json;

namespace MilieuTranscriber.Tests;

/// <summary>
/// The bot's transcriber API, in memory, behaving as the README describes. It checks the bearer token on
/// every request but /health, and can be told to answer the next matching request with an error.
/// Nicknames and words here are made up.
/// </summary>
public sealed class FakeBot : HttpMessageHandler
{
    public const string Token = "fake-secret-ZQ7xV2m9Lk4pR8tY1wE6sA3dF5gH0jKc";
    public static readonly Uri Url = new("https://bot.example.test/");

    public sealed record Note(long Id, long Pod, string? Words); // Words null: the audio is gone (404)
    public sealed record Recap(long Pod, string? Previous, long Upto, (string? By, string Text)[] Notes);

    readonly object _gate = new();
    public List<Note> Notes { get; } = [];
    public List<Recap> Recaps { get; } = [];
    public Dictionary<long, string> Transcripts { get; } = [];
    public List<(long Pod, string Text, long Upto)> RecapPosts { get; } = [];
    public List<string> Requests { get; } = [];
    public List<(string Path, int Status, int? RetryAfter)> Failures { get; } = [];
    public bool Unauthorized { get; private set; }
    public int MaxConcurrent { get; private set; }
    public Action<string>? OnRequest { get; set; }
    int _concurrent;

    public void AddNote(long id, long pod, string? words) { lock (_gate) Notes.Add(new Note(id, pod, words)); }
    public void FailNext(string pathStart, int status, int? retryAfterSeconds = null) { lock (_gate) Failures.Add((pathStart, status, retryAfterSeconds)); }
    public int Count(string pathStart) { lock (_gate) return Requests.Count(request => request.Contains(pathStart, StringComparison.Ordinal)); }

    public HttpClient Client() => new(this, disposeHandler: false);

    protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
    {
        var now = Interlocked.Increment(ref _concurrent);
        lock (_gate) MaxConcurrent = Math.Max(MaxConcurrent, now);
        try
        {
            await Task.Yield();
            return await HandleAsync(request, ct);
        }
        finally
        {
            Interlocked.Decrement(ref _concurrent);
        }
    }

    async Task<HttpResponseMessage> HandleAsync(HttpRequestMessage request, CancellationToken ct)
    {
        var path = request.RequestUri!.AbsolutePath;
        var line = $"{request.Method} {path}";
        lock (_gate) Requests.Add(line);
        OnRequest?.Invoke(line);
        if (request.RequestUri.Scheme != "https") return Status(400);
        if (path == "/health") return Json(200, new { ok = true });
        if (request.Headers.Authorization is not { Scheme: "Bearer", Parameter: Token })
        {
            Unauthorized = true;
            return Json(401, new { error = "This needs the token" });
        }
        lock (_gate)
        {
            var failure = Failures.FindIndex(f => path.StartsWith(f.Path, StringComparison.Ordinal));
            if (failure >= 0)
            {
                var (_, status, retryAfter) = Failures[failure];
                Failures.RemoveAt(failure);
                var response = Json(status, new { error = "Something went wrong" });
                if (retryAfter is { } seconds) response.Headers.RetryAfter = new System.Net.Http.Headers.RetryConditionHeaderValue(TimeSpan.FromSeconds(seconds));
                return response;
            }
        }

        if (request.Method == HttpMethod.Get && path == "/v1/notes/pending")
        {
            lock (_gate)
                return Json(200, new
                {
                    notes = Notes.Where(note => !Transcripts.ContainsKey(note.Id)).Select(note => new
                    {
                        id = note.Id, pod = note.Pod, podNumber = $"5{note.Pod:00}", by = "Someone", seconds = 7, sentAt = "2026-12-01T10:00:00.000Z", audio = $"/v1/notes/{note.Id}/audio",
                    }),
                });
        }
        var parts = path.Split('/', StringSplitOptions.RemoveEmptyEntries);
        if (parts is ["v1", "notes", var idText, var what] && long.TryParse(idText, out var id))
        {
            Note? note;
            lock (_gate) note = Notes.FirstOrDefault(n => n.Id == id);
            if (note is null) return Json(404, new { error = "There is no such note." });
            if (what == "audio" && request.Method == HttpMethod.Get)
            {
                if (note.Words is null)
                {
                    lock (_gate) Transcripts[id] = "<given up by the bot>";
                    return Json(404, new { error = "The audio of that note is no longer in Discord." });
                }
                var response = new HttpResponseMessage(HttpStatusCode.OK) { Content = new ByteArrayContent(Encoding.UTF8.GetBytes("OggS" + note.Words)) };
                response.Content.Headers.ContentType = new("audio/ogg");
                return response;
            }
            if (what == "transcript" && request.Method == HttpMethod.Post)
            {
                using var body = JsonDocument.Parse(await request.Content!.ReadAsStringAsync(ct));
                var text = body.RootElement.GetProperty("text").GetString()!;
                if (text.Length > 5000) return Json(400, new { error = "too long" });
                lock (_gate) Transcripts[id] = text.Trim();
                return Json(200, new { ok = true });
            }
        }
        if (request.Method == HttpMethod.Get && path == "/v1/recaps/pending")
        {
            lock (_gate)
                return Json(200, new
                {
                    recaps = Recaps.Select(recap => new
                    {
                        pod = recap.Pod, podNumber = $"5{recap.Pod:00}", previous = recap.Previous, upto = recap.Upto,
                        notes = recap.Notes.Select(note => new { by = note.By, sentAt = "2026-12-01T10:00:00.000Z", text = note.Text }),
                    }),
                });
        }
        if (request.Method == HttpMethod.Post && parts is ["v1", "pods", var podText, "recap"] && long.TryParse(podText, out var pod))
        {
            using var body = JsonDocument.Parse(await request.Content!.ReadAsStringAsync(ct));
            var text = body.RootElement.GetProperty("text").GetString()!;
            var upto = body.RootElement.GetProperty("upto").GetInt64();
            if (text.Trim().Length == 0 || text.Length > 1500) return Json(400, new { error = "bad recap" });
            lock (_gate)
            {
                if (Recaps.All(r => r.Pod != pod)) return Json(404, new { error = "There is no such open pod." });
                RecapPosts.Add((pod, text, upto));
                Recaps.RemoveAll(r => r.Pod == pod);
            }
            return Json(200, new { ok = true, shownTo = 1 });
        }
        return Json(404, new { error = "There is nothing at that address." });
    }

    static HttpResponseMessage Status(int status) => new((HttpStatusCode)status);

    static HttpResponseMessage Json(int status, object body) => new((HttpStatusCode)status)
    {
        Content = new StringContent(JsonSerializer.Serialize(body), Encoding.UTF8, "application/json"),
    };
}

/// <summary>Stands in for ffmpeg: copies the "Ogg" through as the "WAV", or writes "silence".</summary>
public sealed class FakeAudio : IAudioConverter
{
    public bool Broken { get; set; }

    public async Task ToWavAsync(string input, string output, CancellationToken ct)
    {
        if (Broken) throw new ToolFailure("ffmpeg", "exit code 1");
        await File.WriteAllBytesAsync(output, await File.ReadAllBytesAsync(input, ct), ct);
    }

    public async Task MakeSilenceAsync(string output, CancellationToken ct)
    {
        if (Broken) throw new ToolFailure("ffmpeg", "exit code 1");
        await File.WriteAllTextAsync(output, "OggS", ct);
    }
}

/// <summary>Stands in for Whisper: the "audio" holds the words. Can fail for chosen notes, or for everything.</summary>
public sealed class FakeWhisper : ISpeechToText
{
    public HashSet<long> FailingNotes { get; } = [];
    public bool Broken { get; set; }
    public TimeSpan Delay { get; set; }
    public TaskCompletionSource? Entered { get; set; }
    public Task? Gate { get; set; }
    public int MaxConcurrent { get; private set; }
    public ConcurrentBag<string> Seen { get; } = [];
    int _concurrent;

    public async Task<string> TranscribeAsync(string wav, CancellationToken ct)
    {
        var now = Interlocked.Increment(ref _concurrent);
        MaxConcurrent = Math.Max(MaxConcurrent, now);
        try
        {
            Seen.Add(Path.GetFileName(wav));
            Entered?.TrySetResult();
            if (Gate is not null) await Gate.WaitAsync(ct);
            if (Delay > TimeSpan.Zero) await Task.Delay(Delay, ct);
            if (Broken) throw new ToolFailure("whisper", "exit code 3");
            var name = Path.GetFileNameWithoutExtension(wav);
            if (name.StartsWith("note-", StringComparison.Ordinal) && FailingNotes.Contains(long.Parse(name["note-".Length..])))
                throw new ToolFailure("whisper", "exit code 3");
            var content = await File.ReadAllTextAsync(wav, ct);
            return content.StartsWith("OggS", StringComparison.Ordinal) ? content["OggS".Length..] : "";
        }
        finally
        {
            Interlocked.Decrement(ref _concurrent);
        }
    }
}

/// <summary>Stands in for Claude Code.</summary>
public sealed class FakeRecaps : IRecapWriter
{
    public Func<PendingRecap, string> Write { get; set; } = recap => $"{recap.Notes[0].By} has been talking about their week.";
    public HashSet<long> FailingPods { get; } = [];
    public bool Down { get; set; }
    public int Checks { get; private set; }

    public Task<string> WriteAsync(PendingRecap recap, CancellationToken ct) =>
        Down || FailingPods.Contains(recap.Pod) ? throw new ToolFailure("claude", "exit code 1") : Task.FromResult(Write(recap));

    public Task CheckAsync(CancellationToken ct)
    {
        Checks++;
        return Down ? throw new ToolFailure("claude", "exit code 1 on a test question") : Task.CompletedTask;
    }
}

public sealed class MemoryLog : ILog
{
    readonly ConcurrentQueue<string> _lines = new();
    public void Info(string message) => _lines.Enqueue("INFO " + message);
    public void Warn(string message) => _lines.Enqueue("WARN " + message);
    public void Error(string message) => _lines.Enqueue("ERROR " + message);
    public string Text => string.Join("\n", _lines);
}

public sealed class MemorySecrets(string? secret = null) : ISecretStore
{
    public string? Secret { get; private set; } = secret;
    public string? Read() => Secret;
    public void Write(string secret) => Secret = secret;
    public string Where => "memory";
}

/// <summary>
/// Stands in for every outside program at once, by what it is asked to run: ffmpeg writes its output file,
/// whisper writes its .txt, claude answers on standard output. Every run is recorded.
/// </summary>
public sealed class FakeRunner : IProcessRunner
{
    public ConcurrentQueue<ProcessSpec> Runs { get; } = new();
    public string ClaudeAnswer { get; set; } = "Mira and Tomasz have been swapping bread recipes.";
    public string WhisperWords { get; set; } = "Hello from a made-up voice note.";
    public int ClaudeExitCode { get; set; }
    public string ClaudeError { get; set; } = "";

    public async Task<ProcessResult> RunAsync(ProcessSpec spec, CancellationToken ct)
    {
        Runs.Enqueue(spec);
        var name = Path.GetFileNameWithoutExtension(spec.FileName);
        var args = spec.Arguments;
        switch (name)
        {
            case "ffmpeg":
                await File.WriteAllBytesAsync(args[^1], new byte[100], ct);
                return new ProcessResult(0, "", "", false);
            case "whisper-cli":
                var outputBase = args[args.ToList().IndexOf("--output-file") + 1];
                await File.WriteAllTextAsync(outputBase + ".txt", WhisperWords, ct);
                return new ProcessResult(0, "", "", false);
            case "claude":
                return new ProcessResult(ClaudeExitCode, ClaudeExitCode == 0 ? ClaudeAnswer : "", ClaudeError, false);
            default:
                return new ProcessResult(127, "", "not found", false);
        }
    }
}

/// <summary>A clock whose waits are recorded and then pass at once, so backoff can be checked without waiting.</summary>
public sealed class QuickClock : TimeProvider
{
    readonly List<TimeSpan> _waits = [];
    public IReadOnlyList<TimeSpan> Waits { get { lock (_waits) return _waits.ToList(); } }

    public override ITimer CreateTimer(TimerCallback callback, object? state, TimeSpan dueTime, TimeSpan period)
    {
        lock (_waits) _waits.Add(dueTime);
        return System.CreateTimer(callback, state, TimeSpan.FromMilliseconds(1), period);
    }
}

public static class Temp
{
    public static string Dir()
    {
        var dir = Path.Combine(Path.GetTempPath(), "milieu-transcriber-tests", Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        return dir;
    }
}
