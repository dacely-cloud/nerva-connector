// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import { existsSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, expect, it, vi, type Mock } from 'vitest';
import { McpStdioLaunch } from 'nerva-connector-protocol/protocol/McpStdioLaunch.js';
import { ConnectorUpdateChannel } from '../src/cli/ConnectorUpdateChannel.js';
import { ConnectorUpdateWait } from '../src/cli/ConnectorUpdateWait.js';
import { HostLinuxBuild } from '../src/host/HostLinuxBuild.js';
import { HostMcpFrames } from '../src/host/HostMcpFrames.js';
import { HostShellPrompt } from '../src/host/HostShellPrompt.js';
import { HostWindowsBuild } from '../src/host/HostWindowsBuild.js';
import { HostWorkspace } from '../src/host/HostWorkspace.js';
import { HostTerminal } from '../src/host/HostTerminal.js';
import type { HostTerminalRequest, HostTerminalSnapshot } from '../src/host/HostTerminalTypes.js';
import type { HostProcessRequest, HostProcessSnapshot } from '../src/host/HostWorkspaceTypes.js';
import type { ConnectorUpdateLinkObserver } from '../src/update/ConnectorUpdateLink.js';
import {
    ConnectorUpdateMessage,
    ConnectorUpdateStatus,
} from '../src/update/ConnectorUpdateMessage.js';
import { ConnectorUpdateRequests } from '../src/update/ConnectorUpdateRequests.js';
import { WindowsUpdatePipe } from '../src/windows/WindowsUpdatePipe.js';
import { HomeScratch } from './support/HomeScratch.js';
import { HostWorkspaceFixture } from './support/HostWorkspaceFixture.js';

afterEach((): void => {
    vi.useRealTimers();
    vi.restoreAllMocks();
});

/** A program of the test's own Node. */
function program(source: string): HostProcessRequest {
    return {
        executable: process.execPath,
        arguments: ['-e', source],
        shell: null,
        command: null,
        directory: null,
        environment: {},
        timeoutMs: 60000,
    };
}

/** A terminal on a shell that waits for commands. */
const prompt: HostTerminalRequest = {
    executable: '/bin/sh',
    arguments: ['-i'],
    shell: null,
    command: null,
    directory: null,
    environment: { PS1: 'ready> ' },
    timeoutMs: 60000,
    retentionAfterTimeoutMs: 60000,
    cols: 80,
    rows: 24,
};

const native: boolean = process.platform === 'linux' && existsSync(HostLinuxBuild.executable());

it('a running program holds the update and an ended one does not', async (): Promise<void> => {
    await using fixture: HostWorkspaceFixture = await HostWorkspaceFixture.create();
    const take: Mock<() => boolean> = vi.fn<() => boolean>((): boolean => true);
    expect(await fixture.host.whenIdle(take)).toBe(true);
    const running: HostProcessSnapshot = await fixture.host.start(
        program('process.stdin.resume().on("end", () => process.exit(0))'),
    );
    expect(await fixture.host.whenIdle(take)).toBe(false);
    await fixture.host.input(running.processId, Buffer.alloc(0), true);
    await vi.waitFor(async (): Promise<void> => {
        expect(await fixture.host.whenIdle(take)).toBe(true);
    }, 10000);
});

it('an MCP server holds the update only while a request waits for its answer', async (): Promise<void> => {
    await using fixture: HostWorkspaceFixture = await HostWorkspaceFixture.create();
    await using host: HostWorkspace = await HostWorkspace.create({
        directory: fixture.directory,
        authorization: fixture,
        windowsLauncher:
            process.platform === 'win32' ? await HostWindowsBuild.verifiedExecutable() : undefined,
        shareMcp: true,
    });
    const take: Mock<() => boolean> = vi.fn<() => boolean>((): boolean => true);
    const launch: ReturnType<typeof McpStdioLaunch.deviceEnvelope> = McpStdioLaunch.deviceEnvelope(
        {
            command: process.execPath,
            args: [
                '-e',
                `require('node:readline').createInterface({input:process.stdin}).on('line', (line) => {
                    const {id, method} = JSON.parse(line);
                    if (method === 'tools/call') setTimeout(() => process.stdout.write(JSON.stringify({jsonrpc:'2.0', id, result:{}}) + '\\n'), 1500);
                });`,
            ],
            env: {},
            cwd: null,
        },
        host.directory,
    );
    const server: HostProcessSnapshot = await host.start({
        ...program(''),
        executable: launch.command,
        arguments: launch.args,
        directory: launch.cwd,
        environment: launch.env,
    });
    expect(await host.whenIdle(take)).toBe(true);
    await host.input(
        server.processId,
        HostMcpFrames.bytes({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: {} }),
        false,
    );
    expect(await host.whenIdle(take)).toBe(false);
    await vi.waitFor(async (): Promise<void> => {
        expect(await host.whenIdle(take)).toBe(true);
    }, 10000);
}, 40000);

it.skipIf(!native).each([
    { name: 'an empty prompt', line: '', idle: true },
    { name: 'a program started from it', line: 'sleep 60 &\n', idle: false },
    { name: 'a program that took its place', line: 'exec sleep 60\n', idle: false },
    { name: 'a loop inside the shell itself', line: 'while :; do :; done\n', idle: false },
    {
        name: 'a loop that writes without a program',
        line: 'while read -r line; do echo "$line" > copy; done < /dev/zero\n',
        idle: false,
    },
])(
    'a shell with $name lets the update install: $idle',
    async (row): Promise<void> => {
        await using fixture: HostWorkspaceFixture = await HostWorkspaceFixture.create();
        const take: Mock<() => boolean> = vi.fn<() => boolean>((): boolean => true);
        const shell: HostTerminalSnapshot = await fixture.host.terminals.start(prompt);
        await vi.waitFor(async (): Promise<void> => {
            const seen: HostTerminalSnapshot = await fixture.host.terminals.output(
                shell.processId,
                0n,
                4096,
            );
            expect(seen.output.bytes.toString()).toContain('ready> ');
        }, 10000);
        if (row.line !== '') {
            await fixture.host.terminals.input(shell.processId, Buffer.from(row.line));
        }
        await delay(1000);
        expect(await fixture.host.whenIdle(take)).toBe(false);
        await delay(HostTerminal.quietMs - 2000);
        expect(await fixture.host.whenIdle(take)).toBe(false);
        await delay(2500);
        expect(await fixture.host.whenIdle(take)).toBe(row.idle);
    },
    60000,
);

it('a job that starts while the terminals are asked keeps the update waiting', async (): Promise<void> => {
    await using fixture: HostWorkspaceFixture = await HostWorkspaceFixture.create();
    const answer: PromiseWithResolvers<boolean> = Promise.withResolvers<boolean>();
    vi.spyOn(fixture.host.terminals, 'idle').mockReturnValueOnce(answer.promise);
    const take: Mock<() => boolean> = vi.fn<() => boolean>((): boolean => true);
    const asked: Promise<boolean> = fixture.host.whenIdle(take);
    await fixture.host.mkdir('started-and-already-done', false);
    answer.resolve(true);
    expect(await asked).toBe(false);
    expect(take).not.toHaveBeenCalled();
});

it.each([
    ['/usr/bin/zsh', ['-l'], true],
    ['bash', [], true],
    ['C:\\Windows\\System32\\cmd.exe', [], true],
    ['powershell.exe', ['-NoLogo', '-NoExit'], true],
    ['bash', ['-c', 'make'], false],
    ['bash', ['build.sh'], false],
    ['python3', [], false],
])('%s %j is a shell that waits for commands: %s', (executable, arguments_, expected): void => {
    expect(
        HostShellPrompt.opened({
            executable,
            arguments: arguments_,
            windowsVerbatimArguments: false,
        }),
    ).toBe(expected);
});

it('installs after ten quiet seconds, never during work that does not end, and not over a job of the last moment', async (): Promise<void> => {
    vi.useFakeTimers();
    let busy: boolean = true;
    let changed: () => void = (): void => undefined;
    let last: (() => void) | null = null;
    const install: Mock<() => void> = vi.fn<() => void>();
    using wait: ConnectorUpdateWait = new ConnectorUpdateWait({
        activity: {
            subscribe: (listener: () => void): (() => void) => {
                changed = listener;
                return (): void => undefined;
            },
        },
        busy: (): boolean => busy,
        whenIdle: async (take: () => boolean): Promise<boolean> => {
            await Promise.resolve();
            last?.();
            return take();
        },
        install,
        now: (): number => Date.now(),
    });
    expect(wait).toBeInstanceOf(ConnectorUpdateWait);
    await vi.advanceTimersByTimeAsync(86_400_000);
    expect(install).not.toHaveBeenCalled();
    busy = false;
    await vi.advanceTimersByTimeAsync(8000);
    changed();
    await vi.advanceTimersByTimeAsync(9000);
    expect(install).not.toHaveBeenCalled();
    last = (): void => {
        last = null;
        changed();
    };
    await vi.advanceTimersByTimeAsync(2000);
    expect(last).toBeNull();
    expect(install).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(11000);
    expect(install).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(60000);
    expect(install).toHaveBeenCalledOnce();
});

it('/update installs a waiting update at once: admission ends first, and begins again if nothing was installed', (): void => {
    const events: string[] = [];
    let now: number = 0;
    const links: ConnectorUpdateLinkObserver[] = [];
    using channel: ConnectorUpdateChannel = new ConnectorUpdateChannel(
        {
            report: (rows: readonly string[]): void => {
                events.push(...rows);
            },
            waiting: (waiting: boolean): void => {
                events.push('waiting ' + waiting.toString());
            },
            release: (): void => {
                events.push('release');
            },
            resume: (): void => {
                events.push('resume');
            },
            closed: (): void => {
                events.push('closed');
            },
            now: (): number => now,
        },
        (observer: ConnectorUpdateLinkObserver) => {
            links.push(observer);
            return {
                open: true,
                bound: true,
                send: (status: ConnectorUpdateStatus): void => {
                    events.push('send ' + status);
                },
                [Symbol.dispose]: (): void => undefined,
            };
        },
    );
    const supervisor: ConnectorUpdateLinkObserver | undefined = links[0];
    if (supervisor === undefined) {
        throw new Error('The channel opened no link');
    }
    supervisor.received(ConnectorUpdateStatus.Checking);
    supervisor.received(ConnectorUpdateStatus.Waiting);
    expect(channel.waiting).toBe(true);
    now = 2 * ConnectorUpdateRequests.intervalMs;
    channel.request();
    expect(events.splice(0)).toEqual(['waiting true']);
    channel.check();
    expect(channel.waiting).toBe(false);
    expect(events.splice(0)).toEqual(['waiting false', 'release', 'send free']);
    supervisor.received(ConnectorUpdateStatus.Installing);
    supervisor.received(ConnectorUpdateStatus.Failed);
    expect(events.splice(0)).toEqual([
        ...ConnectorUpdateMessage.rows(ConnectorUpdateStatus.Installing),
        ...ConnectorUpdateMessage.rows(ConnectorUpdateStatus.Failed),
        'resume',
    ]);
    channel.check();
    supervisor.received(ConnectorUpdateStatus.Checking);
    supervisor.received(ConnectorUpdateStatus.Waiting);
    expect(events.at(-1)).toBe('send free');
});

it('the Windows pipe carries the same messages in lines and ends on anything else', async (): Promise<void> => {
    const directory: string = await HomeScratch.create('nerva-update-pipe');
    const path: string =
        process.platform === 'win32'
            ? '\\\\.\\pipe\\nerva-connector-update-test-' + process.pid.toString()
            : join(directory, 'pipe');
    const accepted: PromiseWithResolvers<Socket> = Promise.withResolvers<Socket>();
    const server: Server = createServer((socket: Socket): void => accepted.resolve(socket));
    const listening: PromiseWithResolvers<undefined> = Promise.withResolvers<undefined>();
    server.listen(path, (): void => listening.resolve(undefined));
    await listening.promise;
    const received: ConnectorUpdateStatus[] = [];
    const ended: PromiseWithResolvers<undefined> = Promise.withResolvers<undefined>();
    try {
        using pipe: WindowsUpdatePipe = new WindowsUpdatePipe(path, {
            received: (status: ConnectorUpdateStatus): void => {
                received.push(status);
            },
            closed: (): void => ended.resolve(undefined),
        });
        pipe.send(ConnectorUpdateStatus.Check, (): void => undefined);
        const socket: Socket = await accepted.promise;
        const first: PromiseWithResolvers<string> = Promise.withResolvers<string>();
        socket.once('data', (bytes: Buffer): void => first.resolve(bytes.toString()));
        expect(await first.promise).toBe('{"nervaConnectorUpdate":"check"}\n');
        socket.write('{"nervaConnectorUpdate":"checking"}\n{"nervaConnector');
        socket.write('Update":"waiting"}\n{"nervaConnectorUpdate":"current","extra":1}\n');
        await vi.waitFor((): void => {
            expect(received).toEqual([
                ConnectorUpdateStatus.Checking,
                ConnectorUpdateStatus.Waiting,
            ]);
        });
        expect(pipe.open).toBe(true);
        socket.write('no message\n{"nervaConnectorUpdate":"installing"}\n');
        await ended.promise;
        expect(pipe.open).toBe(false);
        expect(received).toHaveLength(2);
    } finally {
        server.close();
        await rm(directory, { recursive: true, force: true });
    }
});
