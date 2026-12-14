using System.Reflection;
using System.Runtime.CompilerServices;

namespace MilieuTranscriber.Tests;

[AttributeUsage(AttributeTargets.Method)]
public sealed class TestAttribute : Attribute;

public sealed class AssertionFailed(string message) : Exception(message);

/// <summary>A small test runner, so the tests need no packages: every public static method marked [Test] is run.</summary>
public static class Runner
{
    public static async Task<int> Main(string[] args)
    {
        var filter = args.FirstOrDefault();
        var tests = typeof(Runner).Assembly.GetTypes()
            .SelectMany(type => type.GetMethods(BindingFlags.Public | BindingFlags.Static))
            .Where(method => method.GetCustomAttribute<TestAttribute>() is not null)
            .Where(method => filter is null || $"{method.DeclaringType!.Name}.{method.Name}".Contains(filter, StringComparison.OrdinalIgnoreCase))
            .OrderBy(method => method.DeclaringType!.Name).ThenBy(method => method.MetadataToken)
            .ToList();
        var failed = 0;
        foreach (var test in tests)
        {
            var name = $"{test.DeclaringType!.Name}.{test.Name}";
            try
            {
                var run = test.Invoke(null, null) as Task;
                if (run is not null)
                {
                    var finished = await Task.WhenAny(run, Task.Delay(TimeSpan.FromSeconds(60)));
                    if (finished != run) throw new AssertionFailed("timed out after 60 s");
                    await run;
                }
                Console.WriteLine($"ok    {name}");
            }
            catch (Exception error)
            {
                failed++;
                var cause = error is TargetInvocationException { InnerException: { } inner } ? inner : error;
                Console.WriteLine($"FAIL  {name}: {cause.GetType().Name}: {cause.Message}");
                if (cause is not AssertionFailed) Console.WriteLine(cause.StackTrace);
            }
        }
        Console.WriteLine($"{tests.Count - failed} passed, {failed} failed.");
        return failed == 0 && tests.Count > 0 ? 0 : 1;
    }
}

public static class Check
{
    public static void True(bool condition, string what, [CallerArgumentExpression(nameof(condition))] string? expression = null)
    {
        if (!condition) throw new AssertionFailed($"{what} ({expression})");
    }

    public static void Equal<T>(T expected, T actual, string what)
    {
        if (!EqualityComparer<T>.Default.Equals(expected, actual)) throw new AssertionFailed($"{what}: expected <{expected}>, got <{actual}>");
    }

    public static void Sequence<T>(IEnumerable<T> expected, IEnumerable<T> actual, string what)
    {
        var e = expected.ToList();
        var a = actual.ToList();
        if (!e.SequenceEqual(a)) throw new AssertionFailed($"{what}: expected [{string.Join(", ", e)}], got [{string.Join(", ", a)}]");
    }

    public static void Contains(string needle, string haystack, string what)
    {
        if (!haystack.Contains(needle, StringComparison.Ordinal)) throw new AssertionFailed($"{what}: <{needle}> not found");
    }

    public static void Lacks(string needle, string haystack, string what)
    {
        if (haystack.Contains(needle, StringComparison.Ordinal)) throw new AssertionFailed($"{what}: <{needle}> should not be there");
    }

    public static T Throws<T>(Action action, string what) where T : Exception
    {
        try
        {
            action();
        }
        catch (T error)
        {
            return error;
        }
        throw new AssertionFailed($"{what}: expected {typeof(T).Name}");
    }
}
