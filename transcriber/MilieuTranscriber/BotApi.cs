using System.Net;
using System.Net.Http.Headers;
using System.Text.Json;

namespace MilieuTranscriber;

public sealed record PendingNote(long Id, long Pod, string AudioPath);

public sealed record RecapNote(string? By, string SentAt, string Text);

public sealed record PendingRecap(long Pod, string? Previous, long Upto, IReadOnlyList<RecapNote> Notes);

/// <summary>
/// The bot answered with an error, or could not be reached. <see cref="Transient"/> means it is worth
/// waiting and asking again: a 429, a 5xx, a timeout or no connection. The message names the request
/// and the status only.
/// </summary>
public sealed class BotApiException(string request, int? status, bool transient, TimeSpan? retryAfter = null)
    : Exception(status is { } code ? $"{request} answered {code}" : $"{request} could not reach the bot")
{
    public string Request { get; } = request;
    public int? Status { get; } = status;
    public bool Transient { get; } = transient;
    public TimeSpan? RetryAfter { get; } = retryAfter;
}

/// <summary>
/// The bot's transcriber API (see the README, "The transcriber"). Every request but the health check
/// carries the secret as a bearer token, over HTTPS.
/// </summary>
public sealed class BotClient
{
    public const int MaxTranscript = 5000;
    public const int MaxRecap = 1500;
    const int MaxAudioBytes = 25 * 1024 * 1024;

    readonly HttpClient _http;
    readonly Uri _base;
    readonly string _token;

    public BotClient(HttpClient http, Uri baseUrl, string token)
    {
        if (baseUrl.Scheme != Uri.UriSchemeHttps) throw new ArgumentException("The bot is only spoken to over https.", nameof(baseUrl));
        _http = http;
        _base = baseUrl;
        _token = token;
    }

    /// <summary>An HttpClient for the bot: no redirects followed, so the secret only ever goes to the address in the config.</summary>
    public static HttpClient CreateHttpClient() =>
        new(new SocketsHttpHandler { AllowAutoRedirect = false, PooledConnectionLifetime = TimeSpan.FromMinutes(5) })
        {
            Timeout = TimeSpan.FromSeconds(60),
            MaxResponseContentBufferSize = MaxAudioBytes,
        };

    public async Task<bool> HealthAsync(CancellationToken ct)
    {
        using var response = await SendAsync(HttpMethod.Get, "health", null, authorized: false, "GET /health", ct);
        return response.StatusCode == HttpStatusCode.OK;
    }

    public async Task<IReadOnlyList<PendingNote>> PendingNotesAsync(int limit, CancellationToken ct)
    {
        const string name = "GET /v1/notes/pending";
        using var response = await SendAsync(HttpMethod.Get, $"v1/notes/pending?limit={limit}", null, authorized: true, name, ct);
        EnsureSuccess(response, name);
        using var json = await ReadJsonAsync(response, name, ct);
        var notes = new List<PendingNote>();
        foreach (var note in ListOf(json.RootElement, "notes", name))
        {
            var id = Long(note, "id", name);
            notes.Add(new PendingNote(id, Long(note, "pod", name), OptionalString(note, "audio") ?? $"/v1/notes/{id}/audio"));
        }
        return notes;
    }

    /// <summary>The note's audio, an Ogg file with Opus sound; or null when the bot answers 404, which means it is gone for good.</summary>
    public async Task<byte[]?> AudioAsync(long noteId, CancellationToken ct)
    {
        const string name = "GET /v1/notes/{id}/audio";
        using var response = await SendAsync(HttpMethod.Get, $"v1/notes/{noteId}/audio", null, authorized: true, name, ct);
        if (response.StatusCode == HttpStatusCode.NotFound) return null;
        EnsureSuccess(response, name);
        try
        {
            return await response.Content.ReadAsByteArrayAsync(ct);
        }
        catch (HttpRequestException)
        {
            throw new BotApiException(name, null, transient: true);
        }
    }

    /// <summary>Send a note's words. Empty means nothing was said. Returns false if the bot no longer has the note.</summary>
    public async Task<bool> PostTranscriptAsync(long noteId, string text, CancellationToken ct)
    {
        const string name = "POST /v1/notes/{id}/transcript";
        if (text.Length > MaxTranscript) throw new ArgumentException($"A transcript can be at most {MaxTranscript} characters.", nameof(text));
        var body = Json(writer => writer.WriteString("text", text));
        using var response = await SendAsync(HttpMethod.Post, $"v1/notes/{noteId}/transcript", body, authorized: true, name, ct);
        if (response.StatusCode == HttpStatusCode.NotFound) return false;
        EnsureSuccess(response, name);
        return true;
    }

    public async Task<IReadOnlyList<PendingRecap>> PendingRecapsAsync(CancellationToken ct)
    {
        const string name = "GET /v1/recaps/pending";
        using var response = await SendAsync(HttpMethod.Get, "v1/recaps/pending", null, authorized: true, name, ct);
        EnsureSuccess(response, name);
        using var json = await ReadJsonAsync(response, name, ct);
        var recaps = new List<PendingRecap>();
        foreach (var recap in ListOf(json.RootElement, "recaps", name))
        {
            var notes = ListOf(recap, "notes", name)
                .Select(note => new RecapNote(OptionalString(note, "by"), OptionalString(note, "sentAt") ?? "", OptionalString(note, "text") ?? ""))
                .ToList();
            recaps.Add(new PendingRecap(Long(recap, "pod", name), OptionalString(recap, "previous"), Long(recap, "upto", name), notes));
        }
        return recaps;
    }

    /// <summary>Send a pod's recap with the <c>upto</c> that came with the request for it. Returns false if the pod is gone.</summary>
    public async Task<bool> PostRecapAsync(long pod, string text, long upto, CancellationToken ct)
    {
        const string name = "POST /v1/pods/{pod}/recap";
        if (text.Length is 0 or > MaxRecap) throw new ArgumentException($"A recap needs 1 to {MaxRecap} characters.", nameof(text));
        var body = Json(writer =>
        {
            writer.WriteString("text", text);
            writer.WriteNumber("upto", upto);
        });
        using var response = await SendAsync(HttpMethod.Post, $"v1/pods/{pod}/recap", body, authorized: true, name, ct);
        if (response.StatusCode == HttpStatusCode.NotFound) return false;
        EnsureSuccess(response, name);
        return true;
    }

    async Task<HttpResponseMessage> SendAsync(HttpMethod method, string path, byte[]? body, bool authorized, string name, CancellationToken ct)
    {
        using var request = new HttpRequestMessage(method, new Uri(_base, path));
        if (authorized) request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", _token);
        if (body is not null)
        {
            request.Content = new ByteArrayContent(body);
            request.Content.Headers.ContentType = new MediaTypeHeaderValue("application/json") { CharSet = "utf-8" };
        }
        try
        {
            return await _http.SendAsync(request, ct);
        }
        catch (HttpRequestException)
        {
            throw new BotApiException(name, null, transient: true);
        }
        catch (TaskCanceledException) when (!ct.IsCancellationRequested)
        {
            // HttpClient's own timeout, not the program stopping.
            throw new BotApiException(name, null, transient: true);
        }
    }

    static void EnsureSuccess(HttpResponseMessage response, string name)
    {
        if (response.IsSuccessStatusCode) return;
        var status = (int)response.StatusCode;
        var transient = status is 408 or 429 || status >= 500;
        throw new BotApiException(name, status, transient, RetryAfterOf(response));
    }

    static TimeSpan? RetryAfterOf(HttpResponseMessage response)
    {
        var header = response.Headers.RetryAfter;
        if (header?.Delta is { } delta) return delta;
        if (header?.Date is { } date) return date - DateTimeOffset.UtcNow;
        return null;
    }

    static async Task<JsonDocument> ReadJsonAsync(HttpResponseMessage response, string name, CancellationToken ct)
    {
        try
        {
            return await JsonDocument.ParseAsync(await response.Content.ReadAsStreamAsync(ct), cancellationToken: ct);
        }
        catch (JsonException)
        {
            throw new BotApiException(name + " (not JSON)", (int)response.StatusCode, transient: true);
        }
    }

    static IEnumerable<JsonElement> ListOf(JsonElement parent, string property, string name) =>
        parent.ValueKind == JsonValueKind.Object && parent.TryGetProperty(property, out var value) && value.ValueKind == JsonValueKind.Array
            ? value.EnumerateArray().ToList()
            : throw new BotApiException($"{name} (no \"{property}\" list)", 200, transient: true);

    static long Long(JsonElement element, string property, string name) =>
        element.ValueKind == JsonValueKind.Object && element.TryGetProperty(property, out var value) && value.ValueKind == JsonValueKind.Number && value.TryGetInt64(out var number)
            ? number
            : throw new BotApiException($"{name} (no number \"{property}\")", 200, transient: true);

    static string? OptionalString(JsonElement element, string property) =>
        element.ValueKind == JsonValueKind.Object && element.TryGetProperty(property, out var value) && value.ValueKind == JsonValueKind.String ? value.GetString() : null;

    static byte[] Json(Action<Utf8JsonWriter> write)
    {
        using var stream = new MemoryStream();
        using (var writer = new Utf8JsonWriter(stream))
        {
            writer.WriteStartObject();
            write(writer);
            writer.WriteEndObject();
        }
        return stream.ToArray();
    }
}
