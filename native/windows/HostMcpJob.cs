// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

using System;
using System.Collections.Generic;
using System.IO;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Text.RegularExpressions;
using System.Web.Script.Serialization;

/// <summary>Give identical Windows stdio launches one Job per user and desktop session.</summary>
internal static class NexaConnectorHostMcpJob
{
    private static readonly Regex RobloxCommand = new Regex(
        @"\A[ \t]*cd[ \t]+/d[ \t]+(?:""(?<directory>[^""\r\n]+)""[ \t]*|(?<directory>[^""&|<>()^\r\n]+))&&[ \t]*\.\\mcp\.bat[ \t]*\z",
        RegexOptions.IgnoreCase | RegexOptions.CultureInvariant,
        TimeSpan.FromMilliseconds(100)
    );

    /// <summary>The optional private broker field identifies a stdio launch and carries only a digest.</summary>
    internal static string EnvironmentKey(Dictionary<string, object> launch)
    {
        object value;
        if (!launch.TryGetValue("mcpEnvironmentKey", out value))
        {
            return null;
        }
        string key = value as string;
        if (key == null || key.Length != 64)
        {
            throw new InvalidOperationException("launch-contract");
        }
        foreach (char digit in key)
        {
            if (!(digit >= '0' && digit <= '9') && !(digit >= 'a' && digit <= 'f'))
            {
                throw new InvalidOperationException("launch-contract");
            }
        }
        return key;
    }

    /// <summary>Reserve the Roblox bridge regardless of the conversation directory or import form.</summary>
    internal static string Name(
        string environmentKey,
        StringBuilder command,
        string batch,
        string executable,
        string[] arguments
    )
    {
        string localAppData = Environment.GetEnvironmentVariable("LOCALAPPDATA");
        string studioBatch = RobloxBatch(localAppData, batch, executable, arguments);
        if (studioBatch == null && environmentKey == null)
        {
            return null;
        }
        using (WindowsIdentity user = WindowsIdentity.GetCurrent())
        using (SHA256 hash = SHA256.Create())
        {
            string[] identity =
                studioBatch == null
                    ? new[]
                    {
                        user.User.Value,
                        "stdio",
                        Environment.CurrentDirectory.ToUpperInvariant(),
                        command.ToString(),
                        environmentKey,
                    }
                    : new[] { user.User.Value, "roblox-studio", studioBatch.ToUpperInvariant() };
            string encoded = new JavaScriptSerializer().Serialize(identity);
            return @"Local\NervaConnectorMcp-"
                + BitConverter.ToString(hash.ComputeHash(Encoding.UTF8.GetBytes(encoded)))
                    .Replace("-", "");
        }
    }

    /// <summary>Recognize the installed bridge when launched directly or through Roblox's cmd wrapper.</summary>
    internal static string RobloxBatch(
        string localAppData,
        string batch,
        string executable,
        string[] arguments
    )
    {
        if (String.IsNullOrEmpty(localAppData))
        {
            return null;
        }
        string operand = batch == null ? RobloxDirectory(executable, arguments) : null;
        if (batch == null ? operand == null : arguments.Length != 0)
        {
            return null;
        }
        string expected = FullPath(localAppData, Path.Combine("Roblox", "mcp.bat"));
        if (expected == null)
        {
            return null;
        }
        if (String.Equals(operand, @"%LOCALAPPDATA%\Roblox", StringComparison.OrdinalIgnoreCase))
        {
            return expected;
        }
        string target = batch != null ? FullPath(batch, null) : FullPath(operand, "mcp.bat");
        return String.Equals(target, expected, StringComparison.OrdinalIgnoreCase)
            ? expected
            : null;
    }

    private static string RobloxDirectory(string executable, string[] arguments)
    {
        if (
            arguments.Length != 2
            || !String.Equals(arguments[0], "/c", StringComparison.OrdinalIgnoreCase)
            || arguments[1].Length > 8191
            || !(
                String.Equals(executable, "cmd.exe", StringComparison.OrdinalIgnoreCase)
                || String.Equals(executable, "cmd", StringComparison.OrdinalIgnoreCase)
            )
        )
        {
            return null;
        }
        Match match = RobloxCommand.Match(arguments[1]);
        return match.Success ? match.Groups["directory"].Value.Trim() : null;
    }

    /// <summary>Use the same normalization as the batch resolver, including Windows short path segments.</summary>
    private static string FullPath(string path, string child)
    {
        try
        {
            return Path.GetFullPath(child == null ? path : Path.Combine(path, child));
        }
        catch (ArgumentException) { return null; }
        catch (NotSupportedException) { return null; }
        catch (PathTooLongException) { return null; }
    }
}
