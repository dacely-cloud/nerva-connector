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
    private const string RobloxBatch = @"%LOCALAPPDATA%\Roblox\mcp.bat";
    private static readonly char[] CmdSeparators = { '&', '|', '<', '>', '(', ')', '^', '=', ',', ';' };
    private static readonly char[] InvalidPathCharacters = Path.GetInvalidPathChars();
    private static readonly char[] PathQualifiers = { '\\', '/', ':' };

    /// <summary>Resolve the published Roblox Studio command on this device before cmd parses the expanded path.</summary>
    internal static string ResolveRobloxCommand(string executable, string[] arguments)
    {
        if (
            !String.Equals(executable, "cmd.exe", StringComparison.OrdinalIgnoreCase)
            || arguments.Length != 2
            || !String.Equals(arguments[0], "/c", StringComparison.OrdinalIgnoreCase)
            || (!String.Equals(arguments[1], RobloxBatch, StringComparison.OrdinalIgnoreCase)
                && !String.Equals(arguments[1], "\"" + RobloxBatch + "\"", StringComparison.OrdinalIgnoreCase))
        )
        {
            return null;
        }

        string local = Environment.GetEnvironmentVariable("LOCALAPPDATA");
        if (
            String.IsNullOrEmpty(local)
            || local.IndexOfAny(InvalidPathCharacters) >= 0
            || !Path.IsPathRooted(local)
            || Path.GetPathRoot(local).Length < 3
        )
        {
            throw new NexaConnectorHostCreateException(FileNotFound);
        }
        return Resolve(Path.Combine(local, "Roblox", "mcp.bat"));
    }

    /// <summary>Keep Windows executable precedence. Only explicit paths and absolute PATH entries can select a shim.</summary>
    internal static string Resolve(string executable)
    {
        string name = executable.TrimEnd(' ', '.');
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
            : (String.IsNullOrEmpty(pathExt) ? DefaultExtensions : pathExt).Split(';');
        string resolved = name.IndexOfAny(PathQualifiers) >= 0
            ? Find(Path.GetFullPath(name), extensions)
            : FindOnPath(name, extensions);
        if (resolved == null && explicitBatch)
        {
            throw new NexaConnectorHostCreateException(FileNotFound);
        }
        return resolved;
    }

    private static string FindOnPath(string name, string[] extensions)
    {
        string path = Environment.GetEnvironmentVariable("PATH") ?? String.Empty;
        foreach (string raw in path.Split(new[] { ';' }, 1025))
        {
            string directory = raw.Trim('"');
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
            throw new NexaConnectorHostCreateException(FilenameTooLong);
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
                throw new NexaConnectorHostCreateException(InvalidArgument);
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
