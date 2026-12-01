// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

using System;
using System.Runtime.InteropServices;
using System.Text;

/// <summary>Win32 desktop input layouts and imports use the exact native field order.</summary>
internal static partial class NexaConnectorHostDesktop
{
    /// <summary>Logical keyboard batches share the already qualified INPUT layout.</summary>
    private sealed class KeyboardSender : INexaConnectorHostKeyboardSender, IDisposable
    {
        /// <summary>Milliseconds between typed units. Windows 11 Notepad on a 4-vCPU VM typed 2 KB of mixed text exactly at 25 and 40 ms and scrambled it at 10 ms. HostDesktopLimits.textUnitMs budgets for it.</summary>
        private const int PaceMs = 30;
        private int error;
        private bool fineTimer;

        public int Error
        {
            get { return error; }
        }

        public bool Down(ushort key)
        {
            return (GetAsyncKeyState(key) & 0x8000) != 0;
        }

        public uint Send(NexaConnectorHostKeyboardStroke[] strokes)
        {
            Input[] input = new Input[strokes.Length];
            for (int index = 0; index < strokes.Length; index++)
                input[index] = Keyboard(
                    strokes[index].Key,
                    strokes[index].Scan,
                    strokes[index].Flags
                );
            ClearLastError(0);
            uint accepted = SendInput((uint)input.Length, input, Marshal.SizeOf(typeof(Input)));
            error = Marshal.GetLastWin32Error();
            return accepted;
        }

        /// <summary>A one-millisecond timer for this helper keeps the pause near PaceMs instead of the 15.6 ms default tick.</summary>
        public void Pace()
        {
            if (!fineTimer)
                fineTimer = timeBeginPeriod(1) == 0;
            System.Threading.Thread.Sleep(PaceMs);
        }

        public void Dispose()
        {
            if (fineTimer)
            {
                timeEndPeriod(1);
                fineTimer = false;
            }
        }
    }

    [DllImport("winmm.dll")]
    private static extern uint timeBeginPeriod(uint period);

    [DllImport("winmm.dll")]
    private static extern uint timeEndPeriod(uint period);

    [StructLayout(LayoutKind.Sequential)]
    private struct Input
    {
        internal uint Type;
        internal InputUnion Value;
    }

    [StructLayout(LayoutKind.Explicit)]
    private struct InputUnion
    {
        [FieldOffset(0)]
        internal MouseInput Mouse;

        [FieldOffset(0)]
        internal KeyboardInput Keyboard;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct MouseInput
    {
        internal int X;
        internal int Y;
        internal uint Data;
        internal uint Flags;
        internal uint Time;
        internal UIntPtr Extra;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct KeyboardInput
    {
        internal ushort Key;
        internal ushort Scan;
        internal uint Flags;
        internal uint Time;
        internal UIntPtr Extra;
    }

    [DllImport("user32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool SetProcessDPIAware();

    [DllImport("user32.dll", SetLastError = true)]
    private static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);

    [StructLayout(LayoutKind.Sequential)]
    private struct CursorPoint
    {
        internal int X;
        internal int Y;
    }

    [DllImport("user32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool GetCursorPos(out CursorPoint point);

    [DllImport("user32.dll")]
    private static extern IntPtr MonitorFromPoint(CursorPoint point, uint flags);

    [DllImport("user32.dll")]
    private static extern IntPtr GetForegroundWindow();

    [DllImport("user32.dll")]
    private static extern short GetAsyncKeyState(int key);

    [DllImport("kernel32.dll", EntryPoint = "SetLastError")]
    private static extern void ClearLastError(uint error);

    [DllImport("user32.dll")]
    private static extern int GetSystemMetrics(int index);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern IntPtr OpenInputDesktop(
        uint flags,
        [MarshalAs(UnmanagedType.Bool)] bool inherit,
        uint access
    );

    [DllImport("user32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool CloseDesktop(IntPtr desktop);

    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool GetUserObjectInformationW(
        IntPtr handle,
        int index,
        StringBuilder information,
        uint length,
        out uint needed
    );

    [DllImport("user32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool SetCursorPos(int x, int y);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern uint SendInput(uint count, Input[] input, int size);
}
