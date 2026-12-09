// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;

/// <summary>Lists the visible top-level application windows and captures one of them without the rest of the desktop.</summary>
internal static class NexaConnectorHostDesktopWindowList
{
    private const int MaximumWindows = 64;
    private const int MaximumTitle = 256;

    /// <summary>Visible, uncloaked application windows from front to back, each with its verified identity.</summary>
    internal static List<Dictionary<string, object>> List()
    {
        List<IntPtr> handles = new List<IntPtr>();
        EnumWindows(
            delegate(IntPtr window, IntPtr parameter)
            {
                handles.Add(window);
                return handles.Count < 4096;
            },
            IntPtr.Zero
        );
        IntPtr foreground = GetForegroundWindow();
        List<Dictionary<string, object>> windows = new List<Dictionary<string, object>>();
        foreach (IntPtr window in handles)
        {
            if (windows.Count >= MaximumWindows)
                break;
            if (!Application(window))
                continue;
            string target = NexaConnectorHostDesktopWindow.Identify(window);
            string executable = NexaConnectorHostDesktopWindow.ExecutablePath(window);
            if (target == null || executable == null)
                continue;
            bool minimized = IsIconic(window);
            Rectangle bounds = minimized ? Rectangle.Empty : Bounds(window);
            if (!minimized && (bounds.Width < 1 || bounds.Height < 1))
                continue;
            windows.Add(
                new Dictionary<string, object>
                {
                    { "target", target },
                    { "application", Path.GetFileNameWithoutExtension(executable) },
                    { "title", Title(window) },
                    { "x", bounds.X },
                    { "y", bounds.Y },
                    { "width", bounds.Width },
                    { "height", bounds.Height },
                    { "foreground", window == foreground },
                    { "minimized", minimized },
                }
            );
        }
        return windows;
    }

    /// <summary>One window as an inline JPEG whose source rectangle is the window's part of the desktop.</summary>
    internal static Dictionary<string, object> Snapshot(string token, Rectangle source)
    {
        using (Bitmap image = Capture(token, source))
        {
            Dictionary<string, object> frame = NexaConnectorHostDesktopFrame.Encode(image, source);
            frame["windowTarget"] = token;
            return frame;
        }
    }

    /// <summary>One window as a PNG on standard output, scaled to fit the requested bounds.</summary>
    internal static void Screenshot(
        string token,
        Rectangle source,
        int maximumWidth,
        int maximumHeight
    )
    {
        using (Bitmap image = Capture(token, source))
            NexaConnectorHostDesktop.WritePng(image, maximumWidth, maximumHeight);
    }

    /// <summary>
    /// The window renders itself, so overlapping windows never appear; a refusal falls back to its screen pixels.
    /// The source is the listed window frame within the virtual screen; a window that moved since must be listed again.
    /// </summary>
    private static Bitmap Capture(string token, Rectangle source)
    {
        NexaConnectorHostDesktopWindow observed;
        try
        {
            observed = NexaConnectorHostDesktopWindow.Observed(token);
        }
        catch (InvalidOperationException)
        {
            throw new InvalidOperationException("window-not-found");
        }
        catch (System.ComponentModel.Win32Exception)
        {
            throw new InvalidOperationException("window-not-found");
        }
        using (NexaConnectorHostDesktopWindow window = observed)
        {
            IntPtr handle = window.Handle;
            if (IsIconic(handle))
                throw new InvalidOperationException("window-minimized");
            Rectangle bounds = Bounds(handle);
            Rect outer;
            if (!GetWindowRect(handle, out outer))
                throw new InvalidOperationException("window-not-found");
            Rectangle whole = Rectangle.FromLTRB(outer.Left, outer.Top, outer.Right, outer.Bottom);
            bounds.Intersect(whole);
            bounds.Intersect(
                new Rectangle(
                    GetSystemMetrics(76),
                    GetSystemMetrics(77),
                    GetSystemMetrics(78),
                    GetSystemMetrics(79)
                )
            );
            if (bounds != source)
                throw new InvalidOperationException("source-geometry");
            if (
                bounds.Width < 1
                || bounds.Height < 1
                || (long)whole.Width * whole.Height > 16L * 1024 * 1024
            )
                throw new InvalidOperationException("source-pixels");
            Bitmap result = new Bitmap(bounds.Width, bounds.Height, PixelFormat.Format32bppArgb);
            try
            {
                if (!Render(handle, whole, bounds, result))
                {
                    using (Graphics screen = Graphics.FromImage(result))
                        screen.CopyFromScreen(
                            bounds.X,
                            bounds.Y,
                            0,
                            0,
                            bounds.Size,
                            CopyPixelOperation.SourceCopy
                        );
                }
                window.CheckObserved();
                return result;
            }
            catch
            {
                result.Dispose();
                throw;
            }
        }
    }

    /// <summary>PrintWindow paints the whole window rectangle; the visible frame is cropped from it.</summary>
    private static bool Render(IntPtr handle, Rectangle whole, Rectangle bounds, Bitmap result)
    {
        using (Bitmap full = new Bitmap(whole.Width, whole.Height, PixelFormat.Format32bppRgb))
        {
            bool rendered;
            using (Graphics canvas = Graphics.FromImage(full))
            {
                IntPtr context = canvas.GetHdc();
                try
                {
                    rendered = PrintWindow(handle, context, 2);
                }
                finally
                {
                    canvas.ReleaseHdc(context);
                }
            }
            if (!rendered)
                return false;
            using (Graphics target = Graphics.FromImage(result))
                target.DrawImage(
                    full,
                    new Rectangle(0, 0, bounds.Width, bounds.Height),
                    new Rectangle(
                        bounds.X - whole.X,
                        bounds.Y - whole.Y,
                        bounds.Width,
                        bounds.Height
                    ),
                    GraphicsUnit.Pixel
                );
            return true;
        }
    }

    /// <summary>Taskbar-style rules: visible, not cloaked, unowned or app windows, never tool windows or the shell.</summary>
    private static bool Application(IntPtr window)
    {
        if (!IsWindowVisible(window) || GetWindowTextLengthW(window) == 0)
            return false;
        int cloaked;
        if (DwmGetWindowAttribute(window, 14, out cloaked, 4) == 0 && cloaked != 0)
            return false;
        long style = GetWindowLongW(window, -20);
        bool app = (style & 0x40000) != 0;
        if (!app && ((style & 0x80) != 0 || GetWindow(window, 4) != IntPtr.Zero))
            return false;
        StringBuilder name = new StringBuilder(64);
        GetClassNameW(window, name, name.Capacity);
        string type = name.ToString();
        return type != "Progman"
            && type != "WorkerW"
            && type != "Shell_TrayWnd"
            && type != "Shell_SecondaryTrayWnd";
    }

    /// <summary>The visible frame excludes the invisible resize border that GetWindowRect includes.</summary>
    private static Rectangle Bounds(IntPtr window)
    {
        Rect frame;
        if (DwmGetWindowAttribute(window, 9, out frame, Marshal.SizeOf(typeof(Rect))) != 0)
        {
            if (!GetWindowRect(window, out frame))
                return Rectangle.Empty;
        }
        return Rectangle.FromLTRB(frame.Left, frame.Top, frame.Right, frame.Bottom);
    }

    private static string Title(IntPtr window)
    {
        StringBuilder title = new StringBuilder(MaximumTitle + 1);
        GetWindowTextW(window, title, title.Capacity);
        StringBuilder clean = new StringBuilder(title.Length);
        foreach (char character in title.ToString())
            clean.Append(char.IsControl(character) ? ' ' : character);
        return clean.ToString();
    }

    private delegate bool EnumWindowsProc(IntPtr window, IntPtr parameter);

    [StructLayout(LayoutKind.Sequential)]
    private struct Rect
    {
        internal int Left;
        internal int Top;
        internal int Right;
        internal int Bottom;
    }

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool EnumWindows(EnumWindowsProc callback, IntPtr parameter);

    [DllImport("user32.dll")]
    private static extern IntPtr GetForegroundWindow();

    [DllImport("user32.dll")]
    private static extern int GetSystemMetrics(int index);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool IsWindowVisible(IntPtr window);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool IsIconic(IntPtr window);

    [DllImport("user32.dll")]
    private static extern IntPtr GetWindow(IntPtr window, uint command);

    [DllImport("user32.dll")]
    private static extern int GetWindowLongW(IntPtr window, int index);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetClassNameW(IntPtr window, StringBuilder name, int capacity);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetWindowTextW(IntPtr window, StringBuilder text, int capacity);

    [DllImport("user32.dll")]
    private static extern int GetWindowTextLengthW(IntPtr window);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool GetWindowRect(IntPtr window, out Rect rectangle);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool PrintWindow(IntPtr window, IntPtr context, uint flags);

    [DllImport("dwmapi.dll")]
    private static extern int DwmGetWindowAttribute(
        IntPtr window,
        int attribute,
        out int value,
        int size
    );

    [DllImport("dwmapi.dll")]
    private static extern int DwmGetWindowAttribute(
        IntPtr window,
        int attribute,
        out Rect value,
        int size
    );
}
