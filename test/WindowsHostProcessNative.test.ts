// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import { ConnectorWindowsSources } from '../script/ConnectorWindowsSources.ts';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';
import {
    HostProcessWindowsProtocol,
    type HostProcessWindowsFrame,
} from '../src/host/HostProcessWindowsProtocol.js';

it.skipIf(process.platform !== 'linux' || !existsSync('/usr/bin/mcs'))(
    'actual C# creation failures preserve exact bounded Win32 codes and non-secret reasons across the private TypeScript decoder',
    async (): Promise<void> => {
        const directory: string = await mkdtemp(join(homedir(), '.nerva-host-process-native-'));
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
                    '-r:System.Web.Extensions',
                    '-main:WindowsHostProcessFixture',
                    '-out:' + executable,
                    ...ConnectorWindowsSources.hostJob,
                    ...ConnectorWindowsSources.hostProcess,
                    resolve('test/support/WindowsHostProcessFixture.cs'),
                ],
                options,
            );
            const output: Awaited<ReturnType<typeof execFile.__promisify__>> = await promisify(
                execFile,
            )('/usr/bin/mono', [executable], options);
            const lines: readonly string[] = output.stdout.toString().trim().split(/\r?\n/u);
            expect(lines).toHaveLength(30);
            const reasons: string[] = [];
            for (const line of lines) {
                const raw: unknown = JSON.parse(line);
                const frame: HostProcessWindowsFrame = HostProcessWindowsProtocol.decode(
                    raw,
                    '00000000-0000-0000-0000-000000000000',
                );
                if (frame.kind !== 'launch-rejected') {
                    throw new Error('Expected a native launch rejection');
                }
                reasons.push(frame.reason);
            }
            expect(reasons).toEqual(
                expect.arrayContaining([
                    'CreateProcess: Win32 error 2',
                    'canceled',
                    'batch-command: Win32 error 87',
                    'This MCP server already has a connection. Close it in the client or conversation that opened it before retrying.',
                    'launch-contract',
                    'MissingMethodException: Method not found: `System.String[] System.String.Split(Char, System.StringSplitOptions)`.',
                    'IOException (HRESULT 0x80131620)',
                ]),
            );
            expect(reasons.join('\n')).not.toContain('private');
            expect(output.stderr.toString()).toBe('');
        } finally {
            await rm(directory, { recursive: true, force: true });
        }
    },
);
