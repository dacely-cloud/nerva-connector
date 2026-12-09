// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;

/// <summary>Bounded desktop interaction in the current user's interactive Win32 session.</summary>
/// <remarks>
/// One helper process serves every desktop operation of a connector session over its private pipes. Each request is
/// a little-endian 32-bit length followed by that many bytes of strict UTF-8 JSON. Each reply is a one-byte kind
/// (0 carries the operation's output, 1 its fixed failure record), a little-endian 32-bit length and that many bytes.
/// Requests are answered one at a time in order, and the helper exits once the connector closes its input between
/// requests.
/// </remarks>
internal static partial class NexaConnectorHostDesktop
{
    private const int RequestBytes = 128 * 1024;

    /// <summary>A reply payload is at most a bounded PNG image, which also bounds every JSON result.</summary>
    private const int ReplyBytes = 16 * 1024 * 1024 + 65536;

    private const byte ReplyOutput = 0;
    private const byte ReplyFailure = 1;

    private static readonly HashSet<string> Operations = new HashSet<string>
    {
        "info",
        "application-open",
        "snapshot",
        "screenshot",
        "windows",
        "window-snapshot",
        "window-screenshot",
        "pointer",
        "button-up",
        "key",
        "key-release",
        "text",
    };

    private static readonly HashSet<string> Reasons = new HashSet<string>
    {
        "input-not-delivered",
        "pointer-move-rejected",
        "pointer-position-unconfirmed",
        "keyboard-focus-unavailable",
        "keyboard-focus-changed",
        "keyboard-target-required",
        "keyboard-target-invalid",
        "keyboard-target-stale",
        "keyboard-target-unavailable",
        "keyboard-focus-denied",
        "keyboard-modifiers-active",
        "keyboard-key-active",
        "keyboard-owned-input-changed",
        "keyboard-text-invalid",
        "keyboard-input-rejected",
        "keyboard-input-partial",
        "keyboard-text-interrupted",
        "keyboard-release-unconfirmed",
        "keyboard-field-invalid",
        "keyboard-field-unsupported",
        "keyboard-field-not-found",
        "keyboard-field-ambiguous",
        "keyboard-field-read-only",
        "keyboard-field-unavailable",
        "keyboard-field-search-limit",
        "keyboard-field-write-unconfirmed",
        "key-chord",
        "desktop-unavailable",
        "application-name",
        "application-browser-url",
        "application-browser-name",
        "application-launch-rejected",
        "application-catalog-limit",
        "desktop-fields",
        "desktop-input-limit",
        "desktop-operation",
        "source-pixels",
        "inline-image-limit",
        "image-limit",
        "image-codec-unavailable",
        "source-geometry",
        "window-not-found",
        "window-minimized",
        "key",
        "key-action",
        "button",
    };

    /// <summary>Serves the connector's framed desktop requests until it closes standard input.</summary>
    internal static int Run()
    {
        return Serve(Console.OpenStandardInput(), Console.OpenStandardOutput(), Operate);
    }

    /// <summary>Answers each framed request with exactly one framed reply, in order, until the input ends.</summary>
    /// <returns>0 when the input ends between requests; 70 when it ends inside one, a request length is out of
    /// bounds, or the connector stopped reading replies.</returns>
    internal static int Serve(
        Stream input,
        Stream output,
        Func<Dictionary<string, object>, byte[]> operate
    )
    {
        try
        {
            while (true)
            {
                byte[] request = ReadFrame(input);
                if (request == null)
                    return 0;
                byte[] reply = Answer(request, operate);
                output.Write(reply, 0, reply.Length);
                output.Flush();
            }
        }
        catch (InvalidDataException)
        {
            return 70;
        }
        catch (IOException)
        {
            return 70;
        }
    }

    /// <summary>Reads one length-prefixed request, or null when the input ends before its first byte.</summary>
    internal static byte[] ReadFrame(Stream input)
    {
        byte[] header = new byte[4];
        int read = Fill(input, header);
        if (read == 0)
            return null;
        if (read != header.Length)
            throw new InvalidDataException("desktop-input-limit");
        int length = header[0] | header[1] << 8 | header[2] << 16 | header[3] << 24;
        if (length < 1 || length > RequestBytes)
            throw new InvalidDataException("desktop-input-limit");
        byte[] request = new byte[length];
        if (Fill(input, request) != length)
            throw new InvalidDataException("desktop-input-limit");
        return request;
    }

    /// <summary>Reads until the buffer is full or the input ends, returning how many bytes arrived.</summary>
    private static int Fill(Stream input, byte[] buffer)
    {
        int filled = 0;
        while (filled < buffer.Length)
        {
            int count = input.Read(buffer, filled, buffer.Length - filled);
            if (count == 0)
                break;
            filled += count;
        }
        return filled;
    }

    /// <summary>Decodes one bounded strict UTF-8 JSON request naming its operation.</summary>
    internal static Dictionary<string, object> ParseRequest(byte[] bytes)
    {
        if (bytes.Length > RequestBytes)
            throw new InvalidOperationException("desktop-input-limit");
        string json = new UTF8Encoding(false, true).GetString(bytes);
        JavaScriptSerializer serializer = new JavaScriptSerializer
        {
            MaxJsonLength = RequestBytes,
            RecursionLimit = 4,
        };
        Dictionary<string, object> request = serializer.Deserialize<Dictionary<string, object>>(
            json
        );
        if (
            request == null
            || !request.ContainsKey("operation")
            || !(request["operation"] is string)
        )
            throw new InvalidOperationException("desktop-operation");
        return request;
    }

    /// <summary>
    /// Runs one operation on a thread of its own in a single-threaded apartment, as Shell COM requires, so no
    /// apartment or COM object outlives the operation that created it.
    /// </summary>
    private static byte[] Answer(byte[] request, Func<Dictionary<string, object>, byte[]> operate)
    {
        byte[] reply = null;
        Thread operation = new Thread(
            delegate()
            {
                reply = Reply(request, operate);
            }
        );
        operation.SetApartmentState(ApartmentState.STA);
        operation.Start();
        operation.Join();
        return reply;
    }

    /// <summary>The framed output of one request, or its fixed failure record without request data.</summary>
    private static byte[] Reply(byte[] request, Func<Dictionary<string, object>, byte[]> operate)
    {
        string operation = "unknown";
        try
        {
            Dictionary<string, object> parsed = ParseRequest(request);
            if (Operations.Contains((string)parsed["operation"]))
                operation = (string)parsed["operation"];
            byte[] output = operate(parsed);
            if (output == null || output.Length > ReplyBytes)
                throw new InvalidOperationException("image-limit");
            return Frame(ReplyOutput, output);
        }
        catch (Exception failure)
        {
            return Frame(
                ReplyFailure,
                new UTF8Encoding(false).GetBytes(Diagnostic(operation, failure))
            );
        }
    }

    private static byte[] Frame(byte kind, byte[] payload)
    {
        byte[] frame = new byte[5 + payload.Length];
        frame[0] = kind;
        frame[1] = (byte)payload.Length;
        frame[2] = (byte)(payload.Length >> 8);
        frame[3] = (byte)(payload.Length >> 16);
        frame[4] = (byte)(payload.Length >> 24);
        Buffer.BlockCopy(payload, 0, frame, 5, payload.Length);
        return frame;
    }

    /// <summary>The fixed record the connector reads: the operation, a known reason and a native code.</summary>
    private static string Diagnostic(string operation, Exception failure)
    {
        string reason = Reasons.Contains(failure.Message) ? failure.Message : "operation-failed";
        Win32Exception native = failure as Win32Exception;
        NexaConnectorHostTextFieldFailure fieldFailure =
            failure as NexaConnectorHostTextFieldFailure;
        return "NERVA_DESKTOP operation="
            + operation
            + " reason="
            + reason
            + " native="
            + (
                fieldFailure != null ? fieldFailure.NativeCode
                : native == null
                    ? (reason == "operation-failed" ? unchecked((uint)failure.HResult) : 0u)
                : unchecked((uint)native.NativeErrorCode)
            ).ToString();
    }

    /// <summary>Performs one validated desktop operation and returns its complete output.</summary>
    private static byte[] Operate(Dictionary<string, object> request)
    {
        SetProcessDPIAware();
        SetThreadDpiAwarenessContext(new IntPtr(-4));
        JavaScriptSerializer serializer = new JavaScriptSerializer
        {
            MaxJsonLength = RequestBytes,
            RecursionLimit = 4,
        };
        string operation = (string)request["operation"];
        bool available = Available();
        Rectangle bounds = new Rectangle(
            GetSystemMetrics(76),
            GetSystemMetrics(77),
            GetSystemMetrics(78),
            GetSystemMetrics(79)
        );
        if (operation == "info")
        {
            Fields(request, "operation");
            return Json(
                serializer.Serialize(
                    new Dictionary<string, object>
                    {
                        { "available", available },
                        { "x", available ? bounds.X : 0 },
                        { "y", available ? bounds.Y : 0 },
                        { "width", available ? bounds.Width : 0 },
                        { "height", available ? bounds.Height : 0 },
                    }
                )
            );
        }
        if (!available || bounds.Width <= 0 || bounds.Height <= 0)
        {
            throw new InvalidOperationException("desktop-unavailable");
        }
        if (operation == "application-open")
        {
            bool workspaceFile = request.ContainsKey("workspaceFile");
            bool navigate = request.ContainsKey("url");
            Fields(
                request,
                workspaceFile ? new string[] { "operation", "name", "workspaceFile" }
                    : navigate ? new string[] { "operation", "name", "url" }
                    : new string[] { "operation", "name" }
            );
            Dictionary<string, object> result = NexaConnectorHostApplication.Open(
                Text(request, "name"),
                navigate ? Text(request, "url") : null,
                workspaceFile ? Text(request, "workspaceFile") : null
            );
            if (
                (string)result["status"] == "launched"
                || (string)result["status"] == "already-running"
            )
            {
                try
                {
                    result["screenshot"] = Snapshot(bounds);
                }
                catch
                {
                    result["screenshot"] = null;
                }
            }
            serializer.MaxJsonLength = 1048576;
            return Json(serializer.Serialize(result));
        }
        if (operation == "snapshot")
        {
            Fields(request, "operation");
            serializer.MaxJsonLength = 1048576;
            return Json(serializer.Serialize(Snapshot(bounds)));
        }
        if (operation == "windows")
        {
            Fields(request, "operation");
            serializer.MaxJsonLength = 1048576;
            return Json(
                serializer.Serialize(
                    new Dictionary<string, object>
                    {
                        { "windows", NexaConnectorHostDesktopWindowList.List() },
                    }
                )
            );
        }
        if (operation == "window-snapshot")
        {
            Fields(request, "operation", "target", "x", "y", "width", "height");
            serializer.MaxJsonLength = 1048576;
            return Json(
                serializer.Serialize(
                    NexaConnectorHostDesktopWindowList.Snapshot(
                        Text(request, "target"),
                        Source(request)
                    )
                )
            );
        }
        if (operation == "window-screenshot")
        {
            Fields(
                request,
                "operation",
                "target",
                "x",
                "y",
                "width",
                "height",
                "maximumWidth",
                "maximumHeight"
            );
            return NexaConnectorHostDesktopWindowList.Screenshot(
                Text(request, "target"),
                Source(request),
                Count(request, "maximumWidth", 1, 4096),
                Count(request, "maximumHeight", 1, 4096)
            );
        }
        if (operation == "screenshot")
        {
            Fields(request, "operation", "maximumWidth", "maximumHeight");
            return Capture(
                bounds,
                Count(request, "maximumWidth", 1, 4096),
                Count(request, "maximumHeight", 1, 4096)
            );
        }
        if (operation == "pointer")
        {
            Fields(request, "operation", "x", "y", "button", "action");
            int x = Count(request, "x", bounds.Left, bounds.Right - 1);
            int y = Count(request, "y", bounds.Top, bounds.Bottom - 1);
            string action = Text(request, "action");
            if (action != "move" && action != "click" && action != "down" && action != "up")
            {
                throw new InvalidOperationException("desktop-fields");
            }
            if (action == "move" ? request["button"] != null : !(request["button"] is string))
            {
                throw new InvalidOperationException("desktop-fields");
            }
            MovePointer(x, y);
            if (action != "move")
            {
                Button(Text(request, "button"), action);
            }
        }
        else if (operation == "button-up")
        {
            Fields(request, "operation", "button");
            Button(Text(request, "button"), "up");
        }
        else if (operation == "key")
        {
            string target = InputTarget(request);
            Fields(
                request,
                request.ContainsKey("held")
                    ? new[] { "operation", "key", "action", "target", "held" }
                    : new[] { "operation", "key", "action", "target" }
            );
            using (
                NexaConnectorHostDesktopWindow window = NexaConnectorHostDesktopWindow.Acquire(
                    target
                )
            )
            using (KeyboardSender sender = new KeyboardSender())
                NexaConnectorHostKeyboard.Key(
                    Text(request, "key"),
                    Text(request, "action"),
                    request.ContainsKey("held") ? Text(request, "held") : "",
                    window,
                    sender
                );
        }
        else if (operation == "key-release")
        {
            Fields(request, "operation", "key");
            using (KeyboardSender sender = new KeyboardSender())
                NexaConnectorHostKeyboard.Release(Text(request, "key"), sender);
        }
        else if (operation == "text")
        {
            string target = InputTarget(request);
            if (request.ContainsKey("field") || request.ContainsKey("replace"))
            {
                if (
                    !request.ContainsKey("field")
                    || !request.ContainsKey("replace")
                    || !(request["field"] is string)
                    || !(request["replace"] is bool)
                    || !(bool)request["replace"]
                )
                    throw new NexaConnectorHostTextFieldFailure("keyboard-field-invalid", null);
                Fields(request, "operation", "text", "target", "field", "replace");
                using (
                    NexaConnectorHostDesktopWindow window = NexaConnectorHostDesktopWindow.Acquire(
                        target
                    )
                )
                    NexaConnectorHostTextField.Replace(
                        Text(request, "text"),
                        Text(request, "field"),
                        window
                    );
            }
            else
            {
                Fields(request, "operation", "text", "target");
                using (
                    NexaConnectorHostDesktopWindow window = NexaConnectorHostDesktopWindow.Acquire(
                        target
                    )
                )
                using (KeyboardSender sender = new KeyboardSender())
                    NexaConnectorHostKeyboard.Text(Text(request, "text"), window, sender);
            }
        }
        else
        {
            throw new InvalidOperationException("desktop-operation");
        }
        return Json("{\"ok\":true}");
    }

    /// <summary>JSON results travel as UTF-8 whatever the console code page is.</summary>
    private static byte[] Json(string json)
    {
        return new UTF8Encoding(false).GetBytes(json);
    }

    private static bool Available()
    {
        if (!Environment.UserInteractive)
        {
            return false;
        }
        IntPtr desktop = OpenInputDesktop(0, false, 0x101);
        if (desktop == IntPtr.Zero)
        {
            return false;
        }
        try
        {
            StringBuilder name = new StringBuilder(256);
            uint length;
            return GetUserObjectInformationW(desktop, 2, name, 512, out length)
                && name.ToString() == "Default";
        }
        finally
        {
            CloseDesktop(desktop);
        }
    }

    private static byte[] Capture(Rectangle bounds, int maximumWidth, int maximumHeight)
    {
        if ((long)bounds.Width * bounds.Height > 16L * 1024 * 1024)
        {
            throw new InvalidOperationException("source-pixels");
        }
        using (
            Bitmap original = new Bitmap(bounds.Width, bounds.Height, PixelFormat.Format32bppArgb)
        )
        {
            using (Graphics graphics = Graphics.FromImage(original))
                graphics.CopyFromScreen(
                    bounds.X,
                    bounds.Y,
                    0,
                    0,
                    bounds.Size,
                    CopyPixelOperation.SourceCopy
                );
            return Png(original, maximumWidth, maximumHeight);
        }
    }

    /// <summary>Scales a captured image to fit the requested bounds and encodes it as PNG.</summary>
    internal static byte[] Png(Bitmap original, int maximumWidth, int maximumHeight)
    {
        double scale = Math.Min(
            1.0,
            Math.Min(
                (double)maximumWidth / original.Width,
                (double)maximumHeight / original.Height
            )
        );
        int width = Math.Max(1, (int)Math.Floor(original.Width * scale));
        int height = Math.Max(1, (int)Math.Floor(original.Height * scale));
        using (Bitmap resized = new Bitmap(width, height, PixelFormat.Format32bppArgb))
        using (Graphics target = Graphics.FromImage(resized))
        using (MemoryStream bytes = new MemoryStream())
        {
            target.InterpolationMode = InterpolationMode.HighQualityBilinear;
            target.DrawImage(original, new Rectangle(0, 0, width, height));
            resized.Save(bytes, ImageFormat.Png);
            if (bytes.Length > ReplyBytes)
            {
                throw new InvalidOperationException("image-limit");
            }
            return bytes.ToArray();
        }
    }

    /// <summary>Only bind a screenshot to a window that stayed foreground throughout capture.</summary>
    private static Dictionary<string, object> Snapshot(Rectangle bounds)
    {
        string target = NexaConnectorHostDesktopWindow.ForegroundTarget();
        Dictionary<string, object> frame = NexaConnectorHostDesktopFrame.Capture(bounds);
        if (target != null && target == NexaConnectorHostDesktopWindow.ForegroundTarget())
        {
            frame["windowTarget"] = target;
        }
        return frame;
    }

    /// <summary>Move the real cursor in visible steps and abandon the gesture if its position changes.</summary>
    private static void MovePointer(int x, int y)
    {
        const int pixelsPerStep = 32;
        const int maximumSteps = 12;
        const int stepDelayMilliseconds = 12;
        CursorPoint origin;
        if (!GetCursorPos(out origin))
            throw new InvalidOperationException("pointer-position-unconfirmed");

        long deltaX = (long)x - origin.X;
        long deltaY = (long)y - origin.Y;
        long distance = Math.Max(Math.Abs(deltaX), Math.Abs(deltaY));
        if (distance == 0)
            return;

        int steps = (int)Math.Min(maximumSteps, (distance + pixelsPerStep - 1) / pixelsPerStep);
        CursorPoint previous = origin;
        for (int step = 1; step <= steps; step++)
        {
            CursorPoint next = new CursorPoint
            {
                X = (int)(origin.X + deltaX * step / steps),
                Y = (int)(origin.Y + deltaY * step / steps),
            };
            // Virtual desktop bounds can contain gaps between displays.
            if (step < steps && MonitorFromPoint(next, 0) == IntPtr.Zero)
                continue;

            ConfirmPointer(previous);
            if (!SetCursorPos(next.X, next.Y))
                throw new Win32Exception(Marshal.GetLastWin32Error(), "pointer-move-rejected");
            ConfirmPointer(next);
            previous = next;
            if (step < steps)
                Thread.Sleep(stepDelayMilliseconds);
        }
    }

    private static void ConfirmPointer(CursorPoint expected)
    {
        CursorPoint observed;
        if (!GetCursorPos(out observed) || observed.X != expected.X || observed.Y != expected.Y)
            throw new InvalidOperationException("pointer-position-unconfirmed");
    }

    private static void Button(string button, string action)
    {
        uint down =
            button == "left" ? 2u
            : button == "right" ? 8u
            : button == "middle" ? 32u
            : 0u;
        if (down == 0)
        {
            throw new InvalidOperationException("button");
        }
        if (action == "click")
        {
            Send(new Input[] { Mouse(down), Mouse(down * 2) });
        }
        else
        {
            Send(new Input[] { Mouse(action == "down" ? down : down * 2) });
        }
    }

    /// <summary>Missing targets never fall back to a newly focused unrelated application.</summary>
    private static string InputTarget(Dictionary<string, object> request)
    {
        object value;
        if (!request.TryGetValue("target", out value) || value == null)
            throw new InvalidOperationException("keyboard-target-required");
        string token = value as string;
        if (token == null)
            throw new InvalidOperationException("keyboard-target-invalid");
        NexaConnectorHostDesktopWindow.Parse(token);
        return token;
    }

    private static Input Mouse(uint flags)
    {
        return new Input
        {
            Type = 0,
            Value = new InputUnion { Mouse = new MouseInput { Flags = flags } },
        };
    }

    private static Input Keyboard(ushort key, ushort scan, uint flags)
    {
        return new Input
        {
            Type = 1,
            Value = new InputUnion
            {
                Keyboard = new KeyboardInput
                {
                    Key = key,
                    Scan = scan,
                    Flags = flags,
                },
            },
        };
    }

    private static void Send(Input[] input)
    {
        if (SendInput((uint)input.Length, input, Marshal.SizeOf(typeof(Input))) != input.Length)
        {
            throw new Win32Exception(Marshal.GetLastWin32Error(), "input-not-delivered");
        }
    }

    private static void Fields(Dictionary<string, object> request, params string[] names)
    {
        if (request.Count != names.Length)
        {
            throw new InvalidOperationException("desktop-fields");
        }
        foreach (string name in names)
        {
            if (!request.ContainsKey(name))
            {
                throw new InvalidOperationException("desktop-fields");
            }
        }
    }

    private static string Text(Dictionary<string, object> request, string name)
    {
        string value = request[name] as string;
        if (value == null || value.IndexOf('\0') >= 0)
        {
            throw new InvalidOperationException("desktop-text");
        }
        return value;
    }

    /// <summary>The physical desktop rectangle a window capture must still cover.</summary>
    private static Rectangle Source(Dictionary<string, object> request)
    {
        return new Rectangle(
            Count(request, "x", -65535, 65535),
            Count(request, "y", -65535, 65535),
            Count(request, "width", 1, 65535),
            Count(request, "height", 1, 65535)
        );
    }

    private static int Count(
        Dictionary<string, object> request,
        string name,
        int minimum,
        int maximum
    )
    {
        if (!(request[name] is int))
        {
            throw new InvalidOperationException("desktop-count");
        }
        int value = (int)request[name];
        if (value < minimum || value > maximum)
        {
            throw new InvalidOperationException("desktop-count");
        }
        return value;
    }
}
