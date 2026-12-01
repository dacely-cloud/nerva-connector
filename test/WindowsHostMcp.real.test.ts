// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import { expect, it } from 'vitest';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
    McpStdioLaunch,
    type McpStdioFields,
} from 'nerva-connector-protocol/protocol/McpStdioLaunch.js';
import { ConnectorMcpCheck } from '../src/host/ConnectorMcpCheck.js';
import { HostWindowsBuild } from '../src/host/HostWindowsBuild.js';
import { HostWorkspace } from '../src/host/HostWorkspace.js';
import type {
    HostProcessRequest,
    HostProcessSnapshot,
    HostWorkspaceOptions,
} from '../src/host/HostWorkspaceTypes.js';
import { ConnectorMcpCatalog } from '../src/runtime/ConnectorMcpCatalog.js';
import {
    HostMcpProtocol,
    type HostJsonObject,
    type HostJsonValue,
} from '../src/host/HostMcpProtocol.js';
import {
    WindowsHostMcp,
    WindowsHostMcpLaunch,
    WindowsHostMcpMethod,
} from './support/WindowsHostMcp.js';

const nativeMcp = it.skipIf(
    process.platform !== 'win32' || process.env['NERVA_WINDOWS_MCP_SMOKE'] !== '1',
);
const BatchArguments: readonly string[] = [
    '--label',
    'space & 日本',
    'C:\\with space\\',
    '--flag=value',
    '',
];

async function exercise(
    launch: WindowsHostMcpLaunch,
    arguments_: readonly string[],
): Promise<void> {
    const originalLocal: string | undefined = process.env['LOCALAPPDATA'];
    await using fixture: WindowsHostMcp = await WindowsHostMcp.create(launch, arguments_);
    let parallelServer: HostJsonObject | undefined;
    if (
        launch === WindowsHostMcpLaunch.RobloxPublished ||
        launch === WindowsHostMcpLaunch.RobloxCommand
    ) {
        const environment: Readonly<Record<string, string>> = fixture.studioEnvironment;
        const localAppDataKey: string | undefined = Object.keys(environment).find(
            (name: string): boolean => name.toUpperCase() === 'LOCALAPPDATA',
        );
        if (localAppDataKey === undefined) {
            throw new Error('Missing fixture LOCALAPPDATA');
        }
        const servers = ConnectorMcpCatalog.parse(
            JSON.stringify({
                mcpServers: {
                    Roblox_Studio: {
                        ...(launch === WindowsHostMcpLaunch.RobloxPublished
                            ? WindowsHostMcp.robloxCommand
                            : WindowsHostMcp.robloxPublished),
                        env: {
                            ...environment,
                            [localAppDataKey]: fixture.localAppData + '\\..\\Local',
                        },
                    },
                },
            }),
        );
        parallelServer = servers['Roblox_Studio'];
        if (parallelServer === undefined) {
            throw new Error('Missing imported Roblox Studio server');
        }
        await expect(
            ConnectorMcpCheck.run(
                fixture.robloxDirectory,
                parallelServer,
                new AbortController().signal,
            ),
        ).resolves.toMatchObject({ tools: 1 });
    }
    const initialized: HostJsonObject = await fixture.request(WindowsHostMcpMethod.Initialize, {
        protocolVersion: HostMcpProtocol.version,
        capabilities: {},
        clientInfo: { name: 'windows-native-proof', version: '1' },
    });
    expect(initialized).toMatchObject({
        protocolVersion: HostMcpProtocol.version,
        serverInfo: { name: 'windows-cmd-stdio-fixture' },
        _meta: { localAppData: fixture.localAppData, argv: arguments_ },
    });
    const metadata: HostJsonObject = HostMcpProtocol.request({
        jsonrpc: '2.0',
        method: 'fixture/meta',
        params: initialized['_meta'],
    }).params;
    const pid: HostJsonValue | undefined = metadata['pid'];
    if (typeof pid !== 'string' || !/^[1-9][0-9]{0,9}$/u.test(pid)) {
        throw new Error('Native MCP process identity is invalid');
    }
    const directory: HostJsonValue | undefined = metadata['directory'];
    if (typeof directory !== 'string') {
        throw new Error('Native MCP working directory is missing');
    }
    const expectedDirectory: string =
        launch === WindowsHostMcpLaunch.RobloxPublished ||
        launch === WindowsHostMcpLaunch.EnvironmentBatch
            ? fixture.directory
            : fixture.robloxDirectory;
    expect(await realpath(directory)).toBe(await realpath(expectedDirectory));
    await fixture.notifyInitialized();
    expect(await fixture.request(WindowsHostMcpMethod.List, {})).toMatchObject({
        tools: [{ name: 'inspect', inputSchema: { type: 'object' } }],
    });
    for (const [index, text] of ['first €', 'second 𝄞'].entries()) {
        const result: HostJsonObject = await fixture.request(WindowsHostMcpMethod.Call, {
            name: 'inspect',
            arguments: { text },
        });
        expect(result).toEqual({
            content: [{ type: 'text', text: JSON.stringify({ pid, call: index + 1, text }) }],
            isError: false,
        });
    }
    expect(await fixture.eof()).toMatchObject({
        running: false,
        treeRunning: false,
        outputComplete: true,
        exitCode: 0,
        signal: null,
        failure: null,
    });
    expect(fixture.starts).toBe(1);
    await fixture.release();
    if (parallelServer !== undefined) {
        await expect(
            ConnectorMcpCheck.run(fixture.directory, parallelServer, new AbortController().signal),
        ).resolves.toMatchObject({ tools: 1 });
    }
    expect(process.env['LOCALAPPDATA']).toBe(originalLocal);
}

nativeMcp(
    'actual Windows cmd.exe standard MCP config preserves environment, persistent stdio and verified Job EOF release',
    (): Promise<void> => exercise(WindowsHostMcpLaunch.RobloxCommand, []),
    60000,
);
nativeMcp(
    'actual Windows published Roblox Studio JSON passes the Connector check and retains stdio',
    (): Promise<void> => exercise(WindowsHostMcpLaunch.RobloxPublished, []),
    60000,
);
nativeMcp(
    'actual Windows allows concurrent stdio owners and stops only the selected process tree',
    async (): Promise<void> => {
        const directory: string = await mkdtemp(join(tmpdir(), 'nerva-win-mcp-owners-'));
        try {
            const options: HostWorkspaceOptions = {
                directory,
                authorization: { authorize: (): Promise<void> => Promise.resolve() },
                windowsLauncher: await HostWindowsBuild.verifiedExecutable(),
            };
            await using first: HostWorkspace = await HostWorkspace.create(options);
            await using second: HostWorkspace = await HostWorkspace.create(options);
            const launch: McpStdioFields = McpStdioLaunch.deviceEnvelope(
                {
                    command: process.execPath,
                    args: [
                        '-e',
                        "require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {detached: true, stdio: 'ignore', windowsHide: true}).unref()",
                    ],
                    cwd: null,
                    env: {},
                },
                directory,
            );
            const input: HostProcessRequest = {
                executable: launch.command,
                arguments: launch.args,
                directory: launch.cwd,
                environment: launch.env,
                shell: null,
                command: null,
                timeoutMs: 30000,
            };
            const [a, b]: readonly [HostProcessSnapshot, HostProcessSnapshot] = await Promise.all([
                first.start(input),
                second.start(input),
            ]);
            expect(a.processId).not.toBe(b.processId);
            for (const [owner, id] of [
                [first, a.processId],
                [second, b.processId],
            ] as const) {
                await expect
                    .poll((): Promise<HostProcessSnapshot> => owner.output(id, 0n, 0n, 1024), {
                        timeout: 10000,
                    })
                    .toMatchObject({ running: false, treeRunning: true, exitCode: 0 });
            }
            await first.stop(a.processId);
            expect(await first.output(a.processId, 0n, 0n, 1024)).toMatchObject({
                treeRunning: false,
            });
            expect(await second.output(b.processId, 0n, 0n, 1024)).toMatchObject({
                treeRunning: true,
            });
            const reopened: HostProcessSnapshot = await first.start(input);
            expect(reopened.processId).not.toBe(a.processId);
            await first.release(a.processId);
            await first.release(reopened.processId);
            await second.release(b.processId);
        } finally {
            await rm(directory, { recursive: true, force: true });
        }
    },
    60000,
);
nativeMcp(
    'actual Windows resolves a vendor-neutral environment batch path without treating spaces or ampersands as syntax',
    (): Promise<void> => exercise(WindowsHostMcpLaunch.EnvironmentBatch, []),
    60000,
);
nativeMcp(
    'actual Windows explicit batch MCP path keeps structured arguments and native Job ownership',
    (): Promise<void> => exercise(WindowsHostMcpLaunch.ExplicitBatch, BatchArguments),
    60000,
);
nativeMcp(
    'actual Windows PATH and PATHEXT resolve a vendor MCP shim without changing structured arguments',
    (): Promise<void> => exercise(WindowsHostMcpLaunch.PathShim, BatchArguments),
    60000,
);
nativeMcp(
    'actual Windows bare npx command launches a stdio MCP peer offline',
    (): Promise<void> => exercise(WindowsHostMcpLaunch.Npx, []),
    60000,
);
nativeMcp(
    'actual Windows batch launch rejects expansion syntax before creating the owned root',
    async (): Promise<void> => {
        await expect(
            WindowsHostMcp.create(WindowsHostMcpLaunch.ExplicitBatch, ['literal %PATH%']),
        ).rejects.toMatchObject({ code: 'invalid-request', definitive: true });
    },
    60000,
);
