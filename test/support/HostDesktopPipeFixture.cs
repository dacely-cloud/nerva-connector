// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;

/// <summary>Serves the actual native desktop request loop with fixture operations instead of desktop APIs.</summary>
internal static class HostDesktopPipeFixture
{
    public static int Main(string[] arguments)
    {
        return NexaConnectorHostDesktop.Serve(
            Console.OpenStandardInput(),
            Console.OpenStandardOutput(),
            delegate(Dictionary<string, object> request)
            {
                return Operate(arguments, request);
            }
        );
    }

    /// <summary>Digests typed text, reports its process, returns sized output, fails, sleeps or exits mid-request.</summary>
    private static byte[] Operate(string[] arguments, Dictionary<string, object> request)
    {
        string operation = (string)request["operation"];
        if (operation == "text")
        {
            string text = (string)request["text"];
            byte[] bytes = new UTF8Encoding(false, true).GetBytes(text);
            string digest;
            using (SHA256 hash = SHA256.Create())
            {
                digest = BitConverter
                    .ToString(hash.ComputeHash(bytes))
                    .Replace("-", "")
                    .ToLowerInvariant();
            }
            return Json(
                new Dictionary<string, object>
                {
                    { "arguments", arguments },
                    { "operation", operation },
                    { "textUtf8Bytes", bytes.Length },
                    { "textSha256", digest },
                }
            );
        }
        if (operation == "process")
        {
            return Json(
                new Dictionary<string, object>
                {
                    { "process", Process.GetCurrentProcess().Id },
                    { "apartment", Thread.CurrentThread.GetApartmentState().ToString() },
                }
            );
        }
        if (operation == "bytes")
        {
            byte[] output = new byte[(int)request["count"]];
            for (int index = 0; index < output.Length; index++)
                output[index] = 42;
            return output;
        }
        if (operation == "window-snapshot")
        {
            throw new InvalidOperationException("window-not-found");
        }
        if (operation == "sleep")
        {
            Thread.Sleep((int)request["milliseconds"]);
            return Json(new Dictionary<string, object> { { "slept", true } });
        }
        if (operation == "exit-once")
        {
            string marker = (string)request["marker"];
            if (!File.Exists(marker))
            {
                File.WriteAllText(marker, "exited");
                Environment.Exit(3);
            }
            return Json(new Dictionary<string, object> { { "retried", true } });
        }
        throw new InvalidOperationException("desktop-operation");
    }

    private static byte[] Json(Dictionary<string, object> value)
    {
        return new UTF8Encoding(false).GetBytes(new JavaScriptSerializer().Serialize(value));
    }
}
