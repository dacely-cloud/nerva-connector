// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ConnectorWindowsCompiler } from '../script/ConnectorWindowsCompiler.js';
import { ConnectorWindowsSources } from '../script/ConnectorWindowsSources.ts';
import { HostDesktopError } from '../src/host/HostDesktopError.js';
import { HostDesktopWindowsChannel } from '../src/host/HostDesktopWindowsChannel.js';
import type { HostDesktopWindowsRequest } from '../src/host/HostDesktopWindowsHelper.js';

/** What the fixture reports about the helper process that answered. */
interface FixtureProcess {
    readonly process: number;
    readonly apartment: string;
}

const mono: string = '/usr/bin/mono';

describe.skipIf(process.platform !== 'linux' || !existsSync('/usr/bin/mcs') || !existsSync(mono))(
    'the persistent Windows desktop channel over the actual native request loop',
    (): void => {
        let directory: string = '';
        let executable: string = '';

        beforeAll(async (): Promise<void> => {
            directory = await mkdtemp(join(tmpdir(), 'nerva-desktop-channel-'));
            executable = join(directory, 'desktop-pipe-fixture.exe');
            await ConnectorWindowsCompiler.compile({
                sources: [
                    ...ConnectorWindowsSources.desktop,
                    resolve('test/support/HostDesktopPipeFixture.cs'),
                ],
                entrypoint: 'HostDesktopPipeFixture',
                destination: executable,
            });
        });

        afterAll(async (): Promise<void> => {
            await rm(directory, { recursive: true, force: true });
        });

        /** A fixture request; reads may be retried once, effects never. */
        function fixture(
            request: Readonly<Record<string, string | number>>,
            read: boolean,
            maximum: number = 4096,
            timeoutMs: number = 10000,
        ): HostDesktopWindowsRequest {
            return { json: JSON.stringify(request), maximum, timeoutMs, read };
        }

        function channel(idleMs?: number): HostDesktopWindowsChannel {
            return new HostDesktopWindowsChannel(
                mono,
                [executable, '--desktop'],
                process.env,
                ...(idleMs === undefined ? [] : [idleMs]),
            );
        }

        async function helperProcess(owner: HostDesktopWindowsChannel): Promise<FixtureProcess> {
            const raw: unknown = JSON.parse(
                (await owner.request(fixture({ operation: 'process' }, true))).toString('utf8'),
            );
            if (
                typeof raw !== 'object' ||
                raw === null ||
                !('process' in raw) ||
                typeof raw.process !== 'number' ||
                !('apartment' in raw) ||
                typeof raw.apartment !== 'string'
            ) {
                throw new TypeError('Fixture process reply is malformed');
            }
            return { process: raw.process, apartment: raw.apartment };
        }

        function running(pid: number): boolean {
            try {
                process.kill(pid, 0);
                return true;
            } catch {
                /** The probe fails once the process is gone. */
                return false;
            }
        }

        async function exited(pid: number): Promise<boolean> {
            for (let attempt: number = 0; attempt < 100 && running(pid); attempt += 1) {
                await new Promise<void>((done: () => void): void => {
                    setTimeout(done, 50);
                });
            }
            return !running(pid);
        }

        it('reuses one helper in order, keeps it after a failure record, and stops it on close', async (): Promise<void> => {
            const owner: HostDesktopWindowsChannel = channel();
            const first: FixtureProcess = await helperProcess(owner);
            expect(first.apartment).toBe('STA');
            const replies: readonly Buffer[] = await Promise.all(
                [3, 1, 2].map((count: number): Promise<Buffer> =>
                    owner.request(fixture({ operation: 'bytes', count }, true)),
                ),
            );
            expect(replies.map((reply: Buffer): number => reply.length)).toEqual([3, 1, 2]);
            await expect(
                owner.request(fixture({ operation: 'window-snapshot' }, true)),
            ).rejects.toMatchObject({ operation: 'window-snapshot', reason: 'window-not-found' });
            expect((await helperProcess(owner)).process).toBe(first.process);
            await owner[Symbol.asyncDispose]();
            expect(await exited(first.process)).toBe(true);
            await expect(owner.request(fixture({ operation: 'process' }, true))).rejects.toThrow(
                'Desktop session closed',
            );
        });

        it('retries a read once on a fresh helper when its helper stops before replying, but never an effect', async (): Promise<void> => {
            await using owner: HostDesktopWindowsChannel = channel();
            const read: string = join(directory, 'read-marker');
            const reply: Buffer = await owner.request(
                fixture({ operation: 'exit-once', marker: read }, true),
            );
            expect(JSON.parse(reply.toString('utf8'))).toEqual({ retried: true });
            const effect: string = join(directory, 'effect-marker');
            const first: FixtureProcess = await helperProcess(owner);
            const failure: unknown = await owner
                .request(fixture({ operation: 'exit-once', marker: effect }, false))
                .then(
                    (): null => null,
                    (error: unknown): unknown => error,
                );
            expect(failure).toBeInstanceOf(HostDesktopError);
            expect(failure).toMatchObject({ reason: 'helper-exited', definitive: false });
            expect(existsSync(effect)).toBe(true);
            const second: FixtureProcess = await helperProcess(owner);
            expect(second.process).not.toBe(first.process);
            expect(await exited(first.process)).toBe(true);
        });

        it('replaces a helper that was killed while idle, timed out, or replied beyond its limit', async (): Promise<void> => {
            await using owner: HostDesktopWindowsChannel = channel();
            const killed: FixtureProcess = await helperProcess(owner);
            process.kill(killed.process, 'SIGKILL');
            expect(await exited(killed.process)).toBe(true);
            const recovered: FixtureProcess = await helperProcess(owner);
            expect(recovered.process).not.toBe(killed.process);
            await expect(
                owner.request(fixture({ operation: 'sleep', milliseconds: 5000 }, true, 4096, 300)),
            ).rejects.toMatchObject({ reason: 'timeout', definitive: false });
            expect(await exited(recovered.process)).toBe(true);
            const late: FixtureProcess = await helperProcess(owner);
            expect(late.process).not.toBe(recovered.process);
            await expect(
                owner.request(fixture({ operation: 'bytes', count: 4097 }, true)),
            ).rejects.toMatchObject({ reason: 'helper-reply-invalid', definitive: false });
            expect(await exited(late.process)).toBe(true);
            expect((await helperProcess(owner)).process).not.toBe(late.process);
            await expect(
                owner.request({
                    json: 'x'.repeat(128 * 1024 + 1),
                    maximum: 4096,
                    timeoutMs: 1000,
                    read: true,
                }),
            ).rejects.toThrow('pipe limits');
        });

        it('lets an idle helper exit and starts another for the next operation', async (): Promise<void> => {
            await using owner: HostDesktopWindowsChannel = channel(200);
            const idle: FixtureProcess = await helperProcess(owner);
            expect(await exited(idle.process)).toBe(true);
            expect((await helperProcess(owner)).process).not.toBe(idle.process);
        });
    },
);
