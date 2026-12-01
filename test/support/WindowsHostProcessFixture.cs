// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

using System;
using System.Collections.Generic;
using System.IO;
using System.Web.Script.Serialization;

/// <summary>Pure native policy checks never call a Windows API or launch a desktop application.</summary>
public static class WindowsHostProcessFixture
{
    public static void Main()
    {
        CheckMcpAdmission();
        uint[] errors =
        {
            0,
            2,
            3,
            5,
            8,
            10,
            14,
            50,
            120,
            126,
            183,
            193,
            206,
            216,
            267,
            577,
            740,
            1150,
            1223,
            1450,
            1816,
            UInt32.MaxValue,
        };
        string[] expected =
        {
            "operation-failed",
            "not-found",
            "not-found",
            "permission-denied",
            "resource-limit",
            "invalid-request",
            "resource-limit",
            "unsupported",
            "unsupported",
            "not-found",
            "operation-failed",
            "unsupported",
            "invalid-request",
            "unsupported",
            "not-directory",
            "permission-denied",
            "permission-denied",
            "unsupported",
            "canceled",
            "resource-limit",
            "resource-limit",
            "operation-failed",
        };
        string[] arguments =
        {
            "/c",
            "C:\\tail\\",
            "",
            "a b",
            "a\"b",
            "x\\\"y",
            "C:\\tail dir\\",
            "tab\tvalue",
        };
        string[] quoted =
        {
            "/c",
            "C:\\tail\\",
            "\"\"",
            "\"a b\"",
            "\"a\\\"b\"",
            "\"x\\\\\\\"y\"",
            "\"C:\\tail dir\\\\\"",
            "\"tab\tvalue\"",
        };
        for (int index = 0; index < arguments.Length; index++)
        {
            if (NexaConnectorHostJob.Quote(arguments[index]) != quoted[index])
            {
                throw new InvalidOperationException("process-argument-quote-contract");
            }
        }
        JavaScriptSerializer json = new JavaScriptSerializer();
        for (int index = 0; index < errors.Length; index++)
        {
            NexaConnectorHostCreateException error = new NexaConnectorHostCreateException(
                errors[index]
            );
            if (
                error.NativeError != errors[index]
                || error.ErrorCode != expected[index]
                || NexaConnectorHostProcess.RejectionReason(error)
                    != "CreateProcess: Win32 error " + errors[index]
            )
            {
                throw new InvalidOperationException("process-create-error-contract");
            }
            Console.WriteLine(
                json.Serialize(
                    NexaConnectorHostProcess.Rejection(
                        "00000000-0000-0000-0000-000000000000",
                        error
                    )
                )
            );
        }
        Dictionary<string, object> canceled = NexaConnectorHostProcess.Rejection(
            "00000000-0000-0000-0000-000000000000",
            new OperationCanceledException()
        );
        if (
            (string)canceled["errorCode"] != "canceled"
            || canceled["nativeError"] != null
            || (string)canceled["reason"] != "canceled"
        )
        {
            throw new InvalidOperationException("process-cancel-contract");
        }
        Console.WriteLine(json.Serialize(canceled));
        Reason(
            json,
            new NexaConnectorHostCreateException(87, "batch-command"),
            "invalid-request",
            "batch-command: Win32 error 87"
        );
        Reason(
            json,
            new NexaConnectorHostCreateException(
                NexaConnectorHostCreateException.AlreadyExists,
                NexaConnectorHostCreateException.McpAdmissionStep
            ),
            "already-exists",
            "This MCP server already has a connection. Close it in the client or conversation that opened it before retrying."
        );
        Reason(
            json,
            new InvalidOperationException("launch-contract"),
            "operation-failed",
            "launch-contract"
        );
        Reason(
            json,
            new MissingMethodException(
                "Method not found: 'System.String[] System.String.Split(Char, System.StringSplitOptions)'."
            ),
            "operation-failed",
            "MissingMethodException: Method not found: `System.String[] System.String.Split(Char, System.StringSplitOptions)`."
        );
        Reason(
            json,
            new TypeInitializationException(
                "NexaConnectorHostBatchCommand",
                new TypeLoadException("Could not load type 'Missing' <\u00e9>")
            ),
            "operation-failed",
            "TypeLoadException: Could not load type `Missing` `?`"
        );
        Reason(
            json,
            new System.IO.IOException("C:\\Users\\private\\secret.txt is locked"),
            "operation-failed",
            "IOException (HRESULT 0x80131620)"
        );
        Reason(
            json,
            new InvalidOperationException("The path C:\\Users\\private was not accepted"),
            "operation-failed",
            "InvalidOperationException (HRESULT 0x80131509)"
        );
        string bounded = NexaConnectorHostProcess.RejectionReason(
            new MissingFieldException(new String('\'', 400))
        );
        if (bounded.Length != 256 || bounded.IndexOf('\'') >= 0)
        {
            throw new InvalidOperationException("process-reason-bound-contract");
        }
    }

    /// <summary>The documented wrapper and direct batch use the same launch identity.</summary>
    private static void CheckMcpAdmission()
    {
        string localAppData = Path.Combine("Fixture", "nested", "..");
        string studio = Path.GetFullPath(Path.Combine(localAppData, "Roblox", "mcp.bat"));
        if (
            NexaConnectorHostMcpJob.RobloxBatch(
                localAppData,
                null,
                "CMD.EXE",
                new[] { "/C", @"cd /d %LOCALAPPDATA%\Roblox && .\mcp.bat" }
            ) != studio
            || NexaConnectorHostMcpJob.RobloxBatch(localAppData, studio, studio, new string[0]) != studio
            || NexaConnectorHostMcpJob.RobloxBatch(
                localAppData,
                null,
                "cmd.exe",
                new[] { "/c", @"cd /d %LOCALAPPDATA%\Roblox && .\mcp.bat && exit" }
            ) != null
            || NexaConnectorHostMcpJob.RobloxBatch(localAppData, "other.bat", "other.bat", new string[0]) != null
        )
        {
            throw new InvalidOperationException("mcp-roblox-job-identity");
        }
    }

    /// <summary>Each reason names only code-owned text and fits the private frame after JSON escaping.</summary>
    private static void Reason(
        JavaScriptSerializer json,
        Exception error,
        string code,
        string reason
    )
    {
        Dictionary<string, object> rejected = NexaConnectorHostProcess.Rejection(
            "00000000-0000-0000-0000-000000000000",
            error
        );
        if ((string)rejected["errorCode"] != code || (string)rejected["reason"] != reason)
        {
            throw new InvalidOperationException(
                "process-reason-contract " + (string)rejected["reason"]
            );
        }
        Console.WriteLine(json.Serialize(rejected));
    }
}

// These unused modes satisfy the product entry's compile-time links in this isolated fixture.
public static class NexaConnectorHostDesktop
{
    public static int Run()
    {
        throw new InvalidOperationException("desktop-not-a-fixture-operation");
    }
}

public static class NexaConnectorHostTerminal
{
    public static int Run(string[] arguments)
    {
        throw new InvalidOperationException("terminal-not-a-fixture-operation");
    }
}
