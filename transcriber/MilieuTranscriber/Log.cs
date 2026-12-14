namespace MilieuTranscriber;

/// <summary>
/// Where the program says what it is doing. Only counts, note and pod ids, and status go here:
/// never what anyone said, never audio, and never the secret.
/// </summary>
public interface ILog
{
    void Info(string message);
    void Warn(string message);
    void Error(string message);
}

/// <summary>Writes each line to the console and to one file a day in the log folder, and keeps two weeks of files.</summary>
public sealed class FileLog : ILog
{
    const int KeepDays = 14;
    readonly string _dir;
    readonly object _gate = new();
    readonly bool _console;

    public FileLog(string dir, bool console = true)
    {
        _dir = dir;
        _console = console;
        Directory.CreateDirectory(dir);
        foreach (var old in Directory.EnumerateFiles(dir, "transcriber-*.log"))
        {
            try
            {
                if (File.GetLastWriteTimeUtc(old) < DateTime.UtcNow.AddDays(-KeepDays)) File.Delete(old);
            }
            catch (IOException) { }
            catch (UnauthorizedAccessException) { }
        }
    }

    public void Info(string message) => Write("INFO", message);
    public void Warn(string message) => Write("WARN", message);
    public void Error(string message) => Write("ERROR", message);

    void Write(string level, string message)
    {
        var now = DateTime.UtcNow;
        var line = $"{now:yyyy-MM-ddTHH:mm:ssZ} {level} {message}";
        lock (_gate)
        {
            if (_console) Console.WriteLine(line);
            try
            {
                File.AppendAllText(Path.Combine(_dir, $"transcriber-{now:yyyy-MM-dd}.log"), line + Environment.NewLine);
            }
            catch (IOException) { }
            catch (UnauthorizedAccessException) { }
        }
    }
}
