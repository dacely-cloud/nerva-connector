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
        if (
            String.IsNullOrEmpty(localAppData)
            || localAppData.IndexOfAny(Path.GetInvalidPathChars()) >= 0
        )
        {
            return null;
        }
        string directory = Path.Combine(localAppData, "Roblox");
        string expected = Path.Combine(directory, "mcp.bat");
        if (batch != null && arguments.Length == 0)
        {
            return String.Equals(batch, expected, StringComparison.OrdinalIgnoreCase)
                ? expected
                : null;
        }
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
        if (!match.Success)
        {
            return null;
        }
        string operand = match.Groups["directory"].Value.Trim();
        return String.Equals(operand, @"%LOCALAPPDATA%\Roblox", StringComparison.OrdinalIgnoreCase)
            || String.Equals(operand, directory, StringComparison.OrdinalIgnoreCase)
            ? expected
            : null;
    }
}
