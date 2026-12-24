// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

using System;
using System.Globalization;
using System.Threading;

/// <summary>Exact message lines, and one real pipe that answers only the process it expects.</summary>
internal static class NexaConnectorUpdatePipeFixture
{
    private static void Main(string[] arguments)
    {
        NexaConnectorUpdateStatus status;
        foreach (
            string line in new string[]
            {
                null,
                "",
                "check",
                "{\"nervaConnectorUpdate\":\"Check\"}",
                "{\"nervaConnectorUpdate\":\"install\"}",
                "{\"nervaConnectorUpdate\":\"check\",\"path\":\"C:\\\\\"}",
            }
        )
        {
            if (NexaConnectorUpdatePipe.Read(line, out status))
                throw new InvalidOperationException("unknown-line-accepted");
        }
        if (
            !NexaConnectorUpdatePipe.Read("{\"nervaConnectorUpdate\":\"free\"}", out status)
            || status != NexaConnectorUpdateStatus.Free
        )
            throw new InvalidOperationException("known-line-refused");
        Console.WriteLine("exact_update_lines=true");
        if (arguments.Length != 1)
            return;
        int expected = int.Parse(arguments[0], CultureInfo.InvariantCulture);
        using (ManualResetEvent done = new ManualResetEvent(false))
        {
            NexaConnectorUpdatePipe pipe = null;
            pipe = new NexaConnectorUpdatePipe(
                delegate(int client)
                {
                    return client == expected;
                },
                delegate(NexaConnectorUpdateStatus received)
                {
                    if (received == NexaConnectorUpdateStatus.Check)
                    {
                        pipe.Send(NexaConnectorUpdateStatus.Checking);
                        pipe.Send(NexaConnectorUpdateStatus.Waiting);
                    }
                    else if (received == NexaConnectorUpdateStatus.Free)
                    {
                        pipe.Send(NexaConnectorUpdateStatus.Installing);
                        done.Set();
                    }
                }
            );
            using (pipe)
            {
                Console.WriteLine("pipe=" + pipe.Token);
                if (!done.WaitOne(20000))
                    throw new InvalidOperationException("update-not-released");
                Console.ReadLine();
            }
        }
    }
}
