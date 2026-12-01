// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';
import { HostMcpRevision } from '../src/host/HostMcpProtocol.js';

/** Bounded executable observation includes the real protocol stdout and separate diagnostics. */
interface HostCliResult {
    readonly code: number | null;
    readonly stdout: string;
    readonly stderr: string;
}

/** Each batch except the last produces one reply that the next batch depends on. */
async function run(
    args: readonly string[],
    batches: readonly string[] = [],
): Promise<HostCliResult> {
    const launcher: string | undefined = process.env['NERVA_HOST_MCP_TEST_LAUNCHER'];
    const child: ChildProcessWithoutNullStreams = spawn(
        launcher ?? process.execPath,
        launcher === undefined
            ? [resolve('build/nerva-connector.mjs'), 'connector', ...args]
            : args,
        {
            stdio: ['pipe', 'pipe', 'pipe'],
            env: { ...process.env, NODE_OPTIONS: '' },
        },
    );
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let bytes: number = 0;
    let sent: number = 0;
    const sendNext = (): void => {
        const input: string | undefined = batches[sent++];
        if (input === undefined || sent === batches.length) {
            child.stdin.end(input);
        } else {
            child.stdin.write(input);
        }
    };
    const timer: NodeJS.Timeout = setTimeout((): void => {
        child.kill('SIGKILL');
    }, 10000);
    try {
        return await new Promise<HostCliResult>(
            (
                resolveResult: (value: HostCliResult) => void,
                reject: (error: Error) => void,
            ): void => {
                child.once('error', reject);
                child.stdout.on('data', (chunk: Buffer): void => {
                    bytes += chunk.byteLength;
                    if (bytes > 2097152) {
                        child.kill('SIGKILL');
                    } else {
                        stdout.push(chunk);
                        if (sent < batches.length && chunk.includes(0x0a)) {
                            sendNext();
                        }
                    }
                });
                child.stderr.on('data', (chunk: Buffer): void => {
                    bytes += chunk.byteLength;
                    if (bytes > 2097152) {
                        child.kill('SIGKILL');
                    } else {
                        stderr.push(chunk);
                    }
                });
                child.once('close', (code: number | null): void =>
                    resolveResult({
                        code,
                        stdout: Buffer.concat(stdout).toString('utf8'),
                        stderr: Buffer.concat(stderr).toString('utf8'),
                    }),
                );
                child.stdin.on('error', (): void => undefined);
                sendNext();
            },
        );
    } finally {
        clearTimeout(timer);
    }
}

it('requires explicit full-computer consent before serving MCP or creating files', async (): Promise<void> => {
    const result: HostCliResult = await run(['host-mcp', '--directory', tmpdir()]);
    expect(result.code).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('--full-computer-access');
});

it('the built standalone MCP serves portable file operations with exact bytes and clean stdout', async (): Promise<void> => {
    const directory: string = await mkdtemp(join(tmpdir(), 'nerva-host-mcp-'));
    try {
        const data: string = 'hello\nworld\0';
        const frames = [
            JSON.stringify({
                jsonrpc: '2.0',
                id: 1,
                method: 'initialize',
                params: {
                    protocolVersion: '2025-11-25',
                    capabilities: {},
                    clientInfo: { name: 'cli-test', version: '1' },
                },
            }),
            JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
            JSON.stringify({
                jsonrpc: '2.0',
                id: 2,
                method: 'tools/call',
                params: {
                    name: 'file_write',
                    arguments: { path: 'hello.txt', data, encoding: 'utf8', mode: 'create' },
                },
            }),
            JSON.stringify({
                jsonrpc: '2.0',
                id: 3,
                method: 'tools/call',
                params: { name: 'file_read', arguments: { path: 'hello.txt' } },
            }),
            JSON.stringify({
                jsonrpc: '2.0',
                id: 4,
                method: 'tools/call',
                params: {
                    name: 'file_write',
                    arguments: {
                        path: 'hello.txt',
                        data: 'replacement',
                        encoding: 'utf8',
                        mode: 'create',
                    },
                },
            }),
        ] as const;
        const result: HostCliResult = await run(
            ['host-mcp', '--full-computer-access', '--directory', directory],
            [
                frames[0] + '\n',
                frames[1] + '\n' + frames[2] + '\n',
                frames[3] + '\n',
                frames[4] + '\n',
            ],
        );
        expect(result.code).toBe(0);
        expect(result.stderr).toContain('Full-computer MCP access is active');
        expect(await readFile(join(directory, 'hello.txt'), 'utf8')).toBe(data);
        const responses: readonly unknown[] = result.stdout
            .trim()
            .split('\n')
            .map((line: string): unknown => JSON.parse(line));
        expect(responses).toHaveLength(4);
        expect(responses[1]).toMatchObject({
            id: 2,
            result: { isError: false, content: [{ text: '{"writtenBytes":"12"}' }] },
        });
        expect(responses[2]).toMatchObject({
            id: 3,
            result: {
                isError: false,
                content: [
                    {
                        text: JSON.stringify({
                            offset: '0',
                            nextOffset: '12',
                            size: '12',
                            eof: true,
                            encoding: 'utf8',
                            data,
                        }),
                    },
                ],
            },
        });
        expect(responses[3]).toMatchObject({ id: 4, result: { isError: true } });
    } finally {
        await rm(directory, { force: true, recursive: true });
    }
});

it('the standalone MCP serves modern discovery and a host tool without initialization', async (): Promise<void> => {
    const directory: string = await mkdtemp(join(tmpdir(), 'nerva-host-mcp-modern-'));
    try {
        const metadata = {
            [HostMcpRevision.Version]: HostMcpRevision.Modern,
            [HostMcpRevision.ClientCapabilities]: {},
        } as const;
        const frames: readonly string[] = [
            JSON.stringify({
                jsonrpc: '2.0',
                id: 1,
                method: 'server/discover',
                params: { _meta: metadata },
            }),
            JSON.stringify({
                jsonrpc: '2.0',
                id: 2,
                method: 'tools/list',
                params: { _meta: metadata },
            }),
            JSON.stringify({
                jsonrpc: '2.0',
                id: 3,
                method: 'tools/call',
                params: {
                    _meta: metadata,
                    name: 'file_write',
                    arguments: { path: 'write.txt', data: '€', encoding: 'utf8', mode: 'create' },
                },
            }),
        ];
        const result: HostCliResult = await run(
            ['host-mcp', '--full-computer-access', '--directory', directory],
            [frames.join('\n') + '\n'],
        );
        expect(result.code).toBe(0);
        const responses: readonly unknown[] = result.stdout
            .trim()
            .split('\n')
            .map((line: string): unknown => JSON.parse(line));
        expect(responses).toHaveLength(3);
        expect(responses[0]).toMatchObject({
            id: 1,
            result: { resultType: 'complete', supportedVersions: HostMcpRevision.Supported },
        });
        expect(responses[1]).toMatchObject({
            id: 2,
            result: { resultType: 'complete' },
        });
        expect(JSON.stringify(responses[1])).toContain('"name":"file_write"');
        expect(responses[2]).toMatchObject({
            id: 3,
            result: { resultType: 'complete', isError: false },
        });
        expect(await readFile(join(directory, 'write.txt'), 'utf8')).toBe('€');
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
});
