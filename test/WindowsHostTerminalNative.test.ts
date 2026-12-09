// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import { ConnectorWindowsSources } from '../script/ConnectorWindowsSources.ts';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';
import { HomeScratch } from './support/HomeScratch.js';

it.skipIf(process.platform !== 'linux' || !existsSync('/usr/bin/mcs'))(
    'the actual C#5 terminal broker strictly validates launch geometry, exact control IDs, channel tokens and byte framing without Windows APIs',
    async (): Promise<void> => {
        const directory: string = await HomeScratch.create('nerva-host-terminal-native');
        try {
            const executable: string = join(directory, 'terminal-policy.exe');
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
                    '-main:WindowsHostTerminalFixture',
                    '-out:' + executable,
                    ...ConnectorWindowsSources.hostJob,
                    ...ConnectorWindowsSources.terminal,
                    resolve('test/support/WindowsHostTerminalFixture.cs'),
                ],
                options,
            );
            const output: Awaited<ReturnType<typeof execFile.__promisify__>> = await promisify(
                execFile,
            )('/usr/bin/mono', [executable], options);
            expect(output.stdout.toString()).toMatch(/^windows-host-terminal-checks=\d+\r?\n$/u);
            expect(output.stderr.toString()).toBe('');
        } finally {
            await rm(directory, { recursive: true, force: true });
        }
    },
);
