// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;

/// <summary>Resolves Windows batch shims before launch and supplies an explicit System32 interpreter.</summary>
internal static class NexaConnectorHostBatchCommand
{
    private const int PathLength = 4096;
    private const int CmdLineLimit = 8191;
    private const uint FileNotFound = 2;
    private const uint InvalidArgument = 87;
    private const uint FilenameTooLong = 206;
    private const string DefaultExtensions = ".COM;.EXE;.BAT;.CMD";
    private const string Step = "batch-command";
    private static readonly char[] CmdSeparators =
    {
        '&',
        '|',
        '<',
        '>',
        '(',
        ')',
        '^',
        '=',
        ',',
        ';',
    };
    private static readonly char[] InvalidPathCharacters = Path.GetInvalidPathChars();
    private static readonly char[] PathQualifiers = { '\\', '/', ':' };

    // Explicit char[] arguments bind to .NET Framework overloads. Mono's compiler otherwise selects
    // single-char overloads that exist only in Mono and newer .NET, and the whole method then fails
    // to JIT on Windows with MissingMethodException.
    private static readonly char[] ExtensionSeparator = { ';' };
    private static readonly char[] PathQuote = { '"' };
    private static readonly char[] TrailingNameCharacters = { ' ', '.' };

    /// <summary>Resolve a single absolute batch operand before cmd parses its device-local path.</summary>
    internal static string ResolveInterpreterCommand(string executable, string[] arguments)
    {
        if (
            (
                !String.Equals(executable, "cmd.exe", StringComparison.OrdinalIgnoreCase)
                && !String.Equals(executable, "cmd", StringComparison.OrdinalIgnoreCase)
            )
            || arguments.Length != 2
            || !String.Equals(arguments[0], "/c", StringComparison.OrdinalIgnoreCase)
        )
        {
            return null;
        }
        string operand = arguments[1].Trim();
        bool quoted =
            operand.Length >= 2 && operand[0] == '"' && operand[operand.Length - 1] == '"';
        string path = quoted ? operand.Substring(1, operand.Length - 2) : operand;
        if (
            path.Length == 0
            || path.IndexOfAny(InvalidPathCharacters) >= 0
            || (!quoted && path.IndexOfAny(CmdSeparators) >= 0)
            || !IsBatch(Path.GetExtension(path))
        )
        {
            return null;
        }
        if (path.Length > PathLength)
        {
            throw new NexaConnectorHostCreateException(FilenameTooLong, Step);
        }
        // Resolve environment syntax exactly once; the batch launcher quotes the resulting path as data.
        string expanded = Environment.ExpandEnvironmentVariables(path);
        if (expanded.Length > PathLength)
        {
            throw new NexaConnectorHostCreateException(FilenameTooLong, Step);
        }
        if (expanded.IndexOfAny(InvalidPathCharacters) >= 0 || expanded.IndexOf('%') >= 0)
        {
            throw new NexaConnectorHostCreateException(InvalidArgument, Step);
        }
        return Path.IsPathRooted(expanded) && Path.GetPathRoot(expanded).Length >= 3
            ? Resolve(expanded)
            : null;
    }

    /// <summary>Keep Windows executable precedence. Only explicit paths and absolute PATH entries can select a shim.</summary>
    internal static string Resolve(string executable)
    {
        string name = executable.TrimEnd(TrailingNameCharacters);
        if (name.Length == 0 || name.IndexOfAny(InvalidPathCharacters) >= 0)
        {
            return null;
        }
        string extension = Path.GetExtension(name);
        bool explicitBatch = IsBatch(extension);
        if (!explicitBatch && !String.IsNullOrEmpty(extension))
        {
            return null;
        }
        if (!explicitBatch && NativeExecutableExists(executable))
        {
            return null;
        }

        string pathExt = Environment.GetEnvironmentVariable("PATHEXT");
        string[] extensions = explicitBatch
            ? new[] { String.Empty }
            : (String.IsNullOrEmpty(pathExt) ? DefaultExtensions : pathExt).Split(
                ExtensionSeparator
            );
        string resolved =
            name.IndexOfAny(PathQualifiers) >= 0
                ? Find(Path.GetFullPath(name), extensions)
                : FindOnPath(name, extensions);
        if (resolved == null && explicitBatch)
        {
            throw new NexaConnectorHostCreateException(FileNotFound, Step);
        }
        return resolved;
    }

    private static string FindOnPath(string name, string[] extensions)
    {
        string path = Environment.GetEnvironmentVariable("PATH") ?? String.Empty;
        foreach (string raw in path.Split(new[] { ';' }, 1025))
        {
            string directory = raw.Trim(PathQuote);
            // Drive-relative and current-directory entries must never alter a bare batch command.
            if (
                directory.Length < 3
                || directory.IndexOfAny(InvalidPathCharacters) >= 0
                || !Path.IsPathRooted(directory)
                || Path.GetPathRoot(directory).Length < 3
            )
            {
                continue;
            }
            string found = Find(Path.Combine(directory, name), extensions);
            if (found != null)
            {
                return found;
            }
        }
        return null;
    }

    private static bool NativeExecutableExists(string name)
    {
        StringBuilder path = new StringBuilder(PathLength + 1);
        return SearchPathW(null, name, ".exe", (uint)path.Capacity, path, IntPtr.Zero) != 0;
    }

    private static string Find(string file, string[] extensions)
    {
        foreach (string extension in extensions)
        {
            if (extension.Length != 0 && !IsBatch(extension))
            {
                continue;
            }
            string candidate = file + extension;
            if (candidate.Length <= PathLength && File.Exists(candidate))
            {
                return candidate;
            }
        }
        return null;
    }

    private static bool IsBatch(string extension)
    {
        return String.Equals(extension, ".cmd", StringComparison.OrdinalIgnoreCase)
            || String.Equals(extension, ".bat", StringComparison.OrdinalIgnoreCase);
    }

    /// <summary>Encode the launcher's single cmd.exe payload, with AutoRun and delayed expansion disabled.</summary>
    internal static StringBuilder Build(string cmd, string script, string[] arguments)
    {
        StringBuilder result = new StringBuilder(NexaConnectorHostJob.Quote(cmd));
        result.Append(" /d /s /v:off /c \"");
        Append(result, script, true);
        foreach (string argument in arguments)
        {
            result.Append(' ');
            Append(result, argument, false);
        }
        result.Append('"');
        if (result.Length > CmdLineLimit)
        {
            throw new NexaConnectorHostCreateException(FilenameTooLong, Step);
        }
        return result;
    }

    private static void Append(StringBuilder result, string argument, bool forceQuotes)
    {
        foreach (char character in argument)
        {
            // Percent expansion happens even inside quotes. A literal quote can reopen cmd syntax.
            if (
                character == '"'
                || character == '%'
                || (Char.IsControl(character) && character != '\t')
            )
            {
                throw new NexaConnectorHostCreateException(InvalidArgument, Step);
            }
        }
        result.Append(
            NexaConnectorHostJob.Quote(
                argument,
                forceQuotes || argument.IndexOfAny(CmdSeparators) >= 0
            )
        );
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern uint SearchPathW(
        string path,
        string fileName,
        string extension,
        uint capacity,
        StringBuilder buffer,
        IntPtr filePart
    );
}
