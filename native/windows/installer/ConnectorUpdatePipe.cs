// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

using System;
using System.IO;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using System.Threading;

/// <summary>What the supervisor and its console say to each other about updates.</summary>
internal enum NexaConnectorUpdateStatus
{
    Check,
    Checking,
    Current,
    Waiting,
    Free,
    Installing,
    Failed,
}

/// <summary>
/// One private pipe between the supervisor and the console it started. A line carries one fixed word in the same JSON
/// form the Mac and Linux supervisor uses; no path, command or feed setting crosses it.
/// </summary>
internal sealed class NexaConnectorUpdatePipe : IDisposable
{
    private const int LineLimit = 256;
    private const string Prefix = "nerva-connector-update-";
    private readonly object gate = new object();
    private readonly string token = Guid.NewGuid().ToString("N");
    private readonly Predicate<int> accepts;
    private readonly Action<NexaConnectorUpdateStatus> received;
    private readonly NamedPipeServerStream server;
    private bool connected;
    private bool closed;

    /// <param name="accepts">Whether a process id is the console the supervisor started.</param>
    /// <param name="received">Runs on the pipe's thread for each valid message.</param>
    internal NexaConnectorUpdatePipe(
        Predicate<int> accepts,
        Action<NexaConnectorUpdateStatus> received
    )
    {
        this.accepts = accepts;
        this.received = received;
        server = Create();
        Thread listener = new Thread(Listen);
        listener.IsBackground = true;
        listener.Start();
    }

    /// <summary>The random part of the pipe's name, given to the console through its environment.</summary>
    internal string Token
    {
        get { return token; }
    }

    /// <summary>Whether the console holds its end.</summary>
    internal bool Connected
    {
        get
        {
            lock (gate)
            {
                return connected && !closed;
            }
        }
    }

    /// <summary>Tells the console a status; a console that has gone misses it.</summary>
    internal void Send(NexaConnectorUpdateStatus status)
    {
        byte[] line = Encoding.ASCII.GetBytes(Line(status) + "\n");
        lock (gate)
        {
            if (!connected || closed)
            {
                return;
            }
            try
            {
                server.BeginWrite(
                    line,
                    0,
                    line.Length,
                    delegate(IAsyncResult written)
                    {
                        try
                        {
                            server.EndWrite(written);
                        }
                        catch (IOException)
                        {
                            /* The console has gone; the reader notices the same end. */
                        }
                        catch (ObjectDisposedException)
                        {
                            /* As above. */
                        }
                        catch (OperationCanceledException)
                        {
                            /* As above. */
                        }
                    },
                    null
                );
            }
            catch (IOException)
            {
                /* As above. */
            }
        }
    }

    public void Dispose()
    {
        lock (gate)
        {
            closed = true;
            server.Dispose();
        }
    }

    /// <summary>The exact line of a status.</summary>
    internal static string Line(NexaConnectorUpdateStatus status)
    {
        return "{\"nervaConnectorUpdate\":\"" + status.ToString().ToLowerInvariant() + "\"}";
    }

    /// <summary>Reads one line; anything but an exact known message is refused.</summary>
    internal static bool Read(string line, out NexaConnectorUpdateStatus status)
    {
        foreach (
            NexaConnectorUpdateStatus candidate in Enum.GetValues(typeof(NexaConnectorUpdateStatus))
        )
        {
            if (string.Equals(line, Line(candidate), StringComparison.Ordinal))
            {
                status = candidate;
                return true;
            }
        }
        status = NexaConnectorUpdateStatus.Failed;
        return false;
    }

    /// <summary>Only the current user may open the pipe, and only one end exists at a time.</summary>
    private NamedPipeServerStream Create()
    {
        PipeSecurity security = new PipeSecurity();
        security.SetAccessRuleProtection(true, false);
        using (WindowsIdentity user = WindowsIdentity.GetCurrent())
        {
            security.AddAccessRule(
                new PipeAccessRule(user.User, PipeAccessRights.FullControl, AccessControlType.Allow)
            );
        }
        return new NamedPipeServerStream(
            Prefix + token,
            PipeDirection.InOut,
            1,
            PipeTransmissionMode.Byte,
            PipeOptions.Asynchronous,
            4096,
            4096,
            security
        );
    }

    private void Listen()
    {
        while (true)
        {
            try
            {
                server.WaitForConnection();
                int client;
                if (
                    GetNamedPipeClientProcessId(server.SafePipeHandle, out client)
                    && accepts(client)
                )
                {
                    lock (gate)
                    {
                        connected = true;
                    }
                    Receive();
                }
            }
            catch (IOException)
            {
                /* The console ended; the pipe waits for the next one. */
            }
            catch (ObjectDisposedException)
            {
                /* The supervisor closes. */
            }
            catch (OperationCanceledException)
            {
                /* As above. */
            }
            catch (InvalidOperationException)
            {
                /* As above; the supervisor's window is gone. */
            }
            lock (gate)
            {
                connected = false;
                if (closed)
                {
                    return;
                }
                try
                {
                    server.Disconnect();
                }
                catch (IOException)
                {
                    /* Nothing was connected. */
                }
                catch (InvalidOperationException)
                {
                    /* As above. */
                }
            }
        }
    }

    private void Receive()
    {
        StringBuilder line = new StringBuilder();
        byte[] bytes = new byte[LineLimit];
        for (int count; (count = server.Read(bytes, 0, bytes.Length)) > 0; )
        {
            for (int index = 0; index < count; index++)
            {
                if (bytes[index] != (byte)'\n')
                {
                    if (line.Length == LineLimit)
                    {
                        return;
                    }
                    line.Append((char)bytes[index]);
                    continue;
                }
                NexaConnectorUpdateStatus status;
                if (!Read(line.ToString(), out status))
                {
                    return;
                }
                line.Length = 0;
                received(status);
            }
        }
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool GetNamedPipeClientProcessId(
        Microsoft.Win32.SafeHandles.SafePipeHandle pipe,
        out int processId
    );
}
