// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

using System;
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
            args[0],
            new string[] { "-e", "process.stdin.pipe(process.stdout)" },
            args[1],
            false,
            CancellationToken.None,
            true
        );
    }
}
