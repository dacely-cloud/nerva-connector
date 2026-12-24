// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import { execFile, fork, type ChildProcess } from 'node:child_process';
import { isBuiltin } from 'node:module';
import { existsSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { rolldown, type RolldownBuild } from 'rolldown';
import { expect, it } from 'vitest';
import { Boundary } from 'nerva-connector-protocol/protocol/Boundary.js';
import { ConnectorConsole } from '../src/cli/ConnectorConsole.js';
import type { ConnectorConsoleChoice } from '../src/cli/ConnectorConsoleScreen.js';
import { ConnectorConsoleModel } from '../src/cli/ConnectorConsoleModel.js';
import { WindowsUpdatePipe } from '../src/windows/WindowsUpdatePipe.js';
import {
    ConnectorUpdateMessage,
    ConnectorUpdateStatus,
} from '../src/update/ConnectorUpdateMessage.js';
import { ConnectorWindowsCompiler } from '../script/ConnectorWindowsCompiler.ts';
import { HomeScratch } from './support/HomeScratch.js';
import { WindowsPipeProbe } from './support/WindowsPipeProbe.js';

const token: string = 'a'.repeat(32);
const supervisor: string = 'C:\\Users\\fixture\\Programs\\Nerva Connector\\Nerva Connector.exe';

it('offers /update for installed Windows, Mac and Linux launchers and leaves source checkouts without installation authority', (): void => {
    for (const platform of ['win32', 'darwin', 'linux'] as const) {
        const model: ConnectorConsoleModel = new ConnectorConsoleModel();
        expect(ConnectorConsole.choices('/update', model, platform)).toHaveLength(0);
        model.updates = true;
        expect(
            ConnectorConsole.choices('/update', model, platform).map(
                (choice: ConnectorConsoleChoice): string => choice.command,
            ),
        ).toEqual(['update']);
    }
});

it('IPC status input cannot call accessors or inherit an update action', (): void => {
    let invoked: boolean = false;
    const accessor: Readonly<Record<string, string>> = {
        get nervaConnectorUpdate(): string {
            invoked = true;
            return 'check';
        },
    };
    expect(ConnectorUpdateMessage.read(accessor)).toBeNull();
    expect(invoked).toBe(false);
    expect(
        ConnectorUpdateMessage.read(Object.create({ nervaConnectorUpdate: 'check' })),
    ).toBeNull();
    expect(
        ConnectorUpdateMessage.read({ nervaConnectorUpdate: 'check', [Symbol('hidden')]: true }),
    ).toBeNull();
});

it('Windows opens only the pipe its installed supervisor named, never a name of another form', (): void => {
    const present: () => boolean = (): boolean => true;
    expect(
        WindowsUpdatePipe.find(
            'win32',
            { NERVA_CONNECTOR_SUPERVISOR: supervisor, NERVA_CONNECTOR_UPDATE_PIPE: token },
            present,
        ),
    ).toBe('\\\\.\\pipe\\nerva-connector-update-' + token);
    for (const environment of [
        { NERVA_CONNECTOR_SUPERVISOR: supervisor },
        { NERVA_CONNECTOR_SUPERVISOR: supervisor, NERVA_CONNECTOR_UPDATE_PIPE: 'other' },
        { NERVA_CONNECTOR_SUPERVISOR: supervisor, NERVA_CONNECTOR_UPDATE_PIPE: token + '\\x' },
        { NERVA_CONNECTOR_SUPERVISOR: 'arbitrary.exe', NERVA_CONNECTOR_UPDATE_PIPE: token },
    ]) {
        expect(WindowsUpdatePipe.find('win32', environment, present)).toBeNull();
    }
});

it('the actual private Node IPC channel forwards /update and accepts only fixed status messages', async (): Promise<void> => {
    const directory: string = await HomeScratch.create('nerva-update-command');
    let child: ChildProcess | null = null;
    try {
        const executable: string = join(directory, 'channel.mjs');
        const bundle: RolldownBuild = await rolldown({
            input: resolve('test/support/ConnectorUpdateChannelFixture.ts'),
            platform: 'node',
            external: (id: string): boolean => isBuiltin(id),
        });
        try {
            await bundle.write({ file: executable, format: 'esm', codeSplitting: false });
        } finally {
            await bundle.close();
        }
        const completed: PromiseWithResolvers<number | null> = Promise.withResolvers<
            number | null
        >();
        child = fork(executable, [], {
            execArgv: [],
            stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
            env: {
                ...process.env,
                NERVA_CONNECTOR_SUPERVISOR: '',
                NERVA_CONNECTOR_UPDATE_PIPE: '',
            },
        });
        const active: ChildProcess = child;
        let output: string = '';
        let rows: readonly string[] | null = null;
        active.stdout?.setEncoding('utf8');
        active.stdout?.on('data', (value: string): void => {
            output += value;
        });
        active.stderr?.resume();
        active.once('error', completed.reject);
        active.once('close', completed.resolve);
        active.on('message', (raw: unknown): void => {
            if (ConnectorUpdateMessage.read(raw) === ConnectorUpdateStatus.Check) {
                active.send({ nervaConnectorUpdate: 'current', injected: 'untrusted text' });
                active.send({ nervaConnectorUpdate: 'current' });
            } else {
                const probe: Readonly<Record<string, unknown>> = Boundary.record(raw, ['rows']);
                rows = Boundary.array(probe['rows'], 4).map((value: unknown): string => {
                    if (typeof value !== 'string') {
                        throw new Error('Invalid probe row');
                    }
                    return value;
                });
            }
        });
        expect(await completed.promise).toBe(0);
        expect(rows).toEqual(['Nerva Connector is up to date.']);
        expect(output).toContain('channel-closed');
    } finally {
        if (child !== null && child.exitCode === null && child.signalCode === null) {
            const stopped: PromiseWithResolvers<undefined> = Promise.withResolvers<undefined>();
            child.once('close', (): void => stopped.resolve(undefined));
            child.kill('SIGKILL');
            await stopped.promise;
        }
        await rm(directory, { recursive: true, force: true });
    }
}, 15000);

it.skipIf(
    process.platform !== 'win32' && !(process.platform === 'linux' && existsSync('/usr/bin/mcs')),
)(
    'the compiled supervisor pipe accepts only exact messages, and on Windows only the process it expects',
    async (): Promise<void> => {
        const directory: string = await HomeScratch.create('nerva-update-native');
        try {
            const executable: string = join(directory, 'update.exe');
            await ConnectorWindowsCompiler.compile({
                sources: [
                    resolve('native/windows/installer/ConnectorUpdatePipe.cs'),
                    resolve('test/support/WindowsUpdatePipeFixture.cs'),
                ],
                entrypoint: 'NexaConnectorUpdatePipeFixture',
                destination: executable,
            });
            if (process.platform !== 'win32') {
                const result: Awaited<ReturnType<typeof execFile.__promisify__>> = await promisify(
                    execFile,
                )('/usr/bin/mono', [executable], { timeout: 10000, maxBuffer: 4096 });
                expect(result.stdout.toString()).toContain('exact_update_lines=true');
                return;
            }
            const other: string = await WindowsPipeProbe.run(executable, process.ppid);
            expect(other).toBe('closed');
            const own: string = await WindowsPipeProbe.run(executable, process.pid);
            expect(own).toBe('checking waiting installing');
        } finally {
            await rm(directory, { recursive: true, force: true });
        }
    },
    30000,
);
