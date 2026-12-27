// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import { ConnectorWindowsSources } from '../script/ConnectorWindowsSources.ts';
import { execFile, spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';
import { ConnectorWindowsCompiler } from '../script/ConnectorWindowsCompiler.ts';
import { HomeScratch } from './support/HomeScratch.js';
import { windowsBootstrapSources } from './support/WindowsBootstrapSources.js';

it.skipIf(process.platform !== 'win32')(
    'the native bootstrap hands the remaining pipelined MCP bytes and EOF to the launched child',
    async (): Promise<void> => {
        const directory: string = await mkdtemp(join(tmpdir(), 'nerva-bootstrap-stdio-'));
        try {
            const executable: string = join(directory, 'stdio.exe');
            await ConnectorWindowsCompiler.compile({
                sources: [
                    ...(await windowsBootstrapSources(directory)),
                    resolve('test/support/WindowsBootstrapStdioFixture.cs'),
                ],
                entrypoint: 'WindowsBootstrapStdioFixture',
                destination: executable,
            });
            const [node, cwd]: [string, string] = await Promise.all([
                realpath(process.execPath),
                realpath(directory),
            ]);
            const payload: string = '{"jsonrpc":"2.0","id":"€","method":"server/discover"}\n';
            const result: SpawnSyncReturns<string> = spawnSync(executable, [node, cwd], {
                input: '{"header":"€"}\n' + payload,
                encoding: 'utf8',
                timeout: 15000,
                maxBuffer: 8192,
                windowsHide: true,
            });
            expect(result.error).toBeUndefined();
            expect(result.status, result.stderr).toBe(0);
            expect(result.stdout).toBe(payload);
            expect(result.stderr).toBe('');
        } finally {
            await rm(directory, { recursive: true, force: true });
        }
    },
    60000,
);

it.skipIf(process.platform !== 'linux' || !existsSync('/usr/bin/mcs'))(
    'the C#5 bootstrap launcher preserves argument quoting and bounds its sanitized child environment without Windows APIs',
    async (): Promise<void> => {
        const directory: string = await HomeScratch.create('nerva-bootstrap-process');
        try {
            const executable: string = join(directory, 'process-policy.exe');
            const options: Parameters<typeof execFile.__promisify__>[2] = {
                timeout: 30000,
                maxBuffer: 16384,
                env: { PATH: process.env['PATH'] },
            };
            await promisify(execFile)(
                '/usr/bin/mcs',
                [
                    '-target:exe',
                    '-langversion:5',
                    '-warnaserror',
                    '-main:WindowsBootstrapProcessFixture',
                    '-out:' + executable,
                    ...ConnectorWindowsSources.bootstrapProcess,
                    resolve('test/support/WindowsBootstrapProcessFixture.cs'),
                ],
                options,
            );
            const output: Awaited<ReturnType<typeof execFile.__promisify__>> = await promisify(
                execFile,
            )('/usr/bin/mono', [executable], options);
            expect(output.stdout.toString()).toMatch(/^windows-bootstrap-process-checks=22\r?\n$/u);
            expect(output.stderr.toString()).toBe('');
        } finally {
            await rm(directory, { recursive: true, force: true });
        }
    },
);
