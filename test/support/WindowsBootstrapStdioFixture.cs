// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

using System;
using System.IO;
using System.Text;
using System.Threading;

/// <summary>Exercises the real bootstrap input boundary and Windows child handle inheritance.</summary>
public static class WindowsBootstrapStdioFixture
{
    public static int Main(string[] args)
    {
        Console.InputEncoding = new UTF8Encoding(false, true);
        if (NexaConnectorStateOwner.ReadBootstrapHeader() != "{\"header\":\"\u20ac\"}")
        {
            throw new InvalidOperationException("unexpected-header");
        }
        return NexaConnectorBootstrapProcess.Run(
            Path.GetFullPath(args[0]),
            new string[] { "-e", "process.stdin.pipe(process.stdout)" },
            Path.GetFullPath(args[1]),
            false,
            CancellationToken.None,
            true
        );
    }
}
