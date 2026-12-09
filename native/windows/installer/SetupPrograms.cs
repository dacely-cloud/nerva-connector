// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;

/// <summary>Waits for the programs an installation folder started to exit before its files change.</summary>
/// <remarks>
/// The supervisor's single-instance mutex is released as its thread ends, before its process has exited, and the
/// connector and helpers it started can outlive it briefly. Their program files stay in use until they exit, so
/// replacing or deleting the installation must wait for every process whose program file lies in the folder.
/// </remarks>
internal static class NexaConnectorSetupPrograms
{
    private const uint QueryLimitedInformation = 0x1000;
    private const uint Synchronize = 0x100000;
    private const uint WaitObject0 = 0;
    private const int PathCharacters = 32768;

    /// <summary>
    /// Waits until no process started from <paramref name="folder"/> is running, other than this one.
    /// </summary>
    /// <returns>Whether every such process exited within <paramref name="milliseconds"/>.</returns>
    internal static bool AwaitExit(string folder, int milliseconds)
    {
        string prefix = Path.GetFullPath(folder).TrimEnd(new char[] { '\\' }) + "\\";
        int start = Environment.TickCount;
        int self = Process.GetCurrentProcess().Id;
        while (true)
        {
            bool exited = false;
            foreach (Process process in Process.GetProcesses())
            {
                using (process)
                {
                    if (process.Id == self || process.Id == 0)
                        continue;
                    IntPtr handle = OpenProcess(
                        QueryLimitedInformation | Synchronize,
                        false,
                        process.Id
                    );
                    if (handle == IntPtr.Zero)
                        continue;
                    try
                    {
                        if (
                            !StartedFrom(handle, prefix)
                            || WaitForSingleObject(handle, 0) == WaitObject0
                        )
                            continue;
                        int remaining = Math.Max(
                            0,
                            milliseconds - unchecked(Environment.TickCount - start)
                        );
                        if (WaitForSingleObject(handle, (uint)remaining) != WaitObject0)
                            return false;
                        exited = true;
                    }
                    finally
                    {
                        CloseHandle(handle);
                    }
                }
            }
            if (!exited)
                return true;
        }
    }

    /// <summary>Whether the process's program file lies inside the folder.</summary>
    private static bool StartedFrom(IntPtr process, string prefix)
    {
        StringBuilder image = new StringBuilder(PathCharacters);
        int length = image.Capacity;
        return QueryFullProcessImageNameW(process, 0, image, ref length)
            && image.ToString(0, length).StartsWith(prefix, StringComparison.OrdinalIgnoreCase);
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr OpenProcess(uint access, bool inherit, int processId);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool QueryFullProcessImageNameW(
        IntPtr process,
        uint flags,
        StringBuilder name,
        ref int length
    );

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CloseHandle(IntPtr handle);
}
