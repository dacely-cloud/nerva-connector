// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { Boundary } from 'nerva-connector-protocol/protocol/Boundary.js';

/** Methods the installed .NET Framework compiled, and every member it could not bind. */
export interface WindowsFrameworkBindingReport {
    readonly prepared: number;
    readonly skipped: number;
    readonly failures: readonly string[];
}

/**
 * JIT-compiles every method of compiled Windows helpers on the installed .NET Framework.
 *
 * @remarks
 * Mono's compiler resolves calls against Mono's class library, which has overloads .NET Framework lacks
 * (for example `String.Split(Char, StringSplitOptions)`). Such a call compiles on Linux, then the whole method
 * fails with `MissingMethodException` when Windows first runs it. Preparing each method surfaces that before
 * release, for code paths the behavioral tests never reach.
 */
export class WindowsFrameworkBinding {
    static readonly #script: string = [
        "$ErrorActionPreference = 'Stop'",
        "$flags = [Reflection.BindingFlags]'Public,NonPublic,Instance,Static,DeclaredOnly'",
        '$prepared = 0; $skipped = 0; $failures = New-Object Collections.Generic.List[string]',
        'foreach ($path in (ConvertFrom-Json $env:NERVA_BINDING_PATHS)) {',
        '  $assembly = [Reflection.Assembly]::LoadFile($path)',
        '  try { $types = $assembly.GetTypes() }',
        '  catch [Reflection.ReflectionTypeLoadException] {',
        '    foreach ($loader in $_.Exception.LoaderExceptions) { $failures.Add("$([IO.Path]::GetFileName($path)): $($loader.Message)") }',
        '    $types = @($_.Exception.Types | Where-Object { $_ -ne $null })',
        '  }',
        '  foreach ($type in $types) {',
        '    if ($type.ContainsGenericParameters) { $skipped++; continue }',
        '    $methods = @($type.GetMethods($flags)) + @($type.GetConstructors($flags))',
        '    if ($type.TypeInitializer -ne $null) { $methods += $type.TypeInitializer }',
        '    foreach ($method in $methods) {',
        '      if ($method.IsAbstract -or (($method.Attributes -band [Reflection.MethodAttributes]::PinvokeImpl) -ne 0)) { continue }',
        '      if (($method.GetMethodImplementationFlags() -band [Reflection.MethodImplAttributes]::Runtime) -ne 0) { continue }',
        '      if ($method.ContainsGenericParameters) { $skipped++; continue }',
        '      try { [Runtime.CompilerServices.RuntimeHelpers]::PrepareMethod($method.MethodHandle); $prepared++ }',
        '      catch { $cause = $_.Exception.GetBaseException(); $failures.Add("$([IO.Path]::GetFileName($path)) $($type.FullName)::$($method.Name): $($cause.GetType().Name): $($cause.Message)") }',
        '    }',
        '  }',
        '}',
        '[Console]::Out.Write((ConvertTo-Json -Compress @{ prepared = $prepared; skipped = $skipped; failures = $failures.ToArray() }))',
    ].join('\n');

    /** Runs Windows PowerShell 5.1, whose CLR is the .NET Framework that loads the shipped helpers. */
    public static async audit(paths: readonly string[]): Promise<WindowsFrameworkBindingReport> {
        const systemRoot: string | undefined = process.env['SystemRoot'];
        if (systemRoot === undefined) {
            throw new Error('Windows SystemRoot is required for the binding audit');
        }
        const output: Awaited<ReturnType<typeof execFile.__promisify__>> = await promisify(
            execFile,
        )(
            join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
            [
                '-NoLogo',
                '-NoProfile',
                '-NonInteractive',
                '-ExecutionPolicy',
                'Bypass',
                '-EncodedCommand',
                Buffer.from(this.#script, 'utf16le').toString('base64'),
            ],
            {
                timeout: 120000,
                maxBuffer: 1048576,
                windowsHide: true,
                env: { ...process.env, NERVA_BINDING_PATHS: JSON.stringify(paths) },
            },
        );
        const raw: Readonly<Record<string, unknown>> = Boundary.record(
            JSON.parse(output.stdout.toString()),
            ['prepared', 'skipped', 'failures'],
        );
        return {
            prepared: Boundary.count(raw['prepared'], 1000000),
            skipped: Boundary.count(raw['skipped'], 1000000),
            failures: Boundary.array(raw['failures'], 100000).map((failure: unknown): string => {
                if (typeof failure !== 'string') {
                    throw new Error('Invalid Windows binding audit failure');
                }
                return failure;
            }),
        };
    }
}
