// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, beforeEach, expect, it } from 'vitest';
import {
    ConnectorHostErrorCode,
    ConnectorHostOutcome,
    ConnectorHostTool,
    type ConnectorHostCompletion,
    type ConnectorHostPermit,
} from 'nerva-connector-protocol/protocol/ConnectorHost.js';
import {
    ConnectorHostLogs,
    type ConnectorHostLogRequest,
    type ConnectorHostLogsResult,
} from 'nerva-connector-protocol/protocol/ConnectorHostLogs.js';
import { ConnectorDiagnosticLogs } from '../src/runtime/ConnectorDiagnosticLogs.js';
import { ConnectorHostFailure } from '../src/runtime/ConnectorHostFailure.js';
import { ConnectorHostProof } from '../src/runtime/ConnectorHostProof.js';
import { ConnectorMcpCatalog } from '../src/runtime/ConnectorMcpCatalog.js';
import type { ConnectorClientHost } from '../src/runtime/ConnectorClientHost.js';
import type { ConnectorHostLocalGrant } from '../src/runtime/ConnectorHostGrantTypes.js';
import { HostDesktopError } from '../src/host/HostDesktopError.js';
import { ConnectorHostFixture } from './support/ConnectorHostFixture.js';

let directory: string = '';

beforeEach(async (): Promise<void> => {
    directory = await mkdtemp(join(tmpdir(), 'nerva-connector-diagnostics-'));
});

afterEach(async (): Promise<void> => {
    await rm(directory, { recursive: true, force: true });
});

/** A log request as the paired runtime reads it from `computer_info` arguments. */
function args(raw: Readonly<Record<string, unknown>>): ConnectorHostLogRequest {
    return ConnectorHostLogs.request({ connectorLogs: raw });
}

/** Writes connection, rotated connection and supervisor lines in the formats the connector and launcher use. */
async function logs(): Promise<void> {
    await writeFile(
        join(directory, 'connection.log.1'),
        JSON.stringify({ time: '2026-11-30T10:00:00.000Z', event: 'connected' }) + '\n',
    );
    await writeFile(
        join(directory, 'connection.log'),
        [
            {
                time: '2026-11-30T10:05:00.000Z',
                event: 'host-operation-failed',
                tool: 'process_start',
                jobId: 'conn_' + 'a'.repeat(64) + ':host:0000000000000000007',
                code: 'operation-failed',
                reason: 'Windows rejected process creation (Win32 2)',
            },
            {
                time: '2026-11-30T10:06:00.000Z',
                event: 'session-closed',
                reason: 'retry with token=abcdef123456',
            },
            { time: '2026-11-30T10:07:00.000Z', event: 'connected' },
        ]
            .map((line: Readonly<Record<string, unknown>>): string => JSON.stringify(line))
            .join('\n') + '\n',
    );
    await writeFile(
        join(directory, 'supervisor.log'),
        "2026-11-30T10:04:00.1234567Z Connector started\r\n2026-11-30T10:08:00.0000000Z Couldn't check for updates\r\n",
    );
}

it('returns the newest lines of every source in time order with secrets redacted', async (): Promise<void> => {
    await logs();
    const result: ConnectorHostLogsResult = await new ConnectorDiagnosticLogs(
        directory,
        'win32',
    ).read(
        args({}),
        [
            {
                server: 'Roblox_Studio',
                stderr: Buffer.from('listening\nAuthorization: Bearer abcdefghijkl\n'),
            },
        ],
        [],
    );
    expect(ConnectorHostLogs.result(result)).toEqual(result);
    expect(result.lines.map((line) => [line.source, line.time])).toEqual([
        ['connection', '2026-11-30T10:00:00.000Z'],
        ['supervisor', '2026-11-30T10:04:00.1234567Z'],
        ['connection', '2026-11-30T10:05:00.000Z'],
        ['connection', '2026-11-30T10:06:00.000Z'],
        ['connection', '2026-11-30T10:07:00.000Z'],
        ['supervisor', '2026-11-30T10:08:00.0000000Z'],
        ['mcp-stderr', null],
        ['mcp-stderr', null],
    ]);
    expect(result.lines[3]?.text).toContain('token=[redacted]');
    expect(result.lines[7]).toEqual({
        source: 'mcp-stderr',
        time: null,
        server: 'Roblox_Studio',
        text: 'Authorization: [redacted]',
    });
    expect(result.redactions).toBe(2);
    expect(result.truncated).toBe(false);
    expect(result.sources).toEqual([
        { source: 'connection', available: true },
        { source: 'updater', available: false },
        { source: 'supervisor', available: true },
        { source: 'mcp-stderr', available: true },
    ]);
});

it('filters by failure, time and job, and keeps the newest lines within the bound', async (): Promise<void> => {
    await logs();
    const reader: ConnectorDiagnosticLogs = new ConnectorDiagnosticLogs(directory, 'linux');
    const failures: ConnectorHostLogsResult = await reader.read(
        args({ failuresOnly: true }),
        [],
        [],
    );
    expect(failures.lines.map((line) => line.time)).toEqual(['2026-11-30T10:05:00.000Z']);
    const job: ConnectorHostLogsResult = await reader.read(
        args({ jobId: 'conn_' + 'a'.repeat(64) + ':host:0000000000000000007' }),
        [{ server: 'Roblox_Studio', stderr: Buffer.from('not part of a job\n') }],
        [],
    );
    expect(job.lines).toHaveLength(1);
    expect(job.lines[0]?.text).toContain('Windows rejected process creation (Win32 2)');
    const recent: ConnectorHostLogsResult = await reader.read(
        args({ sinceMs: String(Date.parse('2026-11-30T10:06:00.000Z')), maximumLines: 1 }),
        [],
        [],
    );
    expect(recent.lines.map((line) => line.time)).toEqual(['2026-11-30T10:07:00.000Z']);
    expect(recent.truncated).toBe(true);
    expect(recent.sources.map((source) => source.source)).not.toContain('supervisor');
});

it('reads only the end of a large log and redacts known secret values', async (): Promise<void> => {
    const filler: string = (
        JSON.stringify({ time: '2026-11-30T09:00:00.000Z', event: 'stall' }) + '\n'
    ).repeat(20000);
    await writeFile(
        join(directory, 'connection.log'),
        filler +
            JSON.stringify({
                time: '2026-11-30T11:00:00.000Z',
                event: 'x',
                value: 'hunter2-saved',
            }) +
            '\n',
    );
    const result: ConnectorHostLogsResult = await new ConnectorDiagnosticLogs(
        directory,
        'linux',
    ).read(args({ maximumLines: 1000 }), [], ['hunter2-saved']);
    expect(result.truncated).toBe(true);
    expect(result.lines).toHaveLength(1000);
    expect(result.lines.at(-1)?.text).toBe(
        '{"time":"2026-11-30T11:00:00.000Z","event":"x","value":"[redacted]"}',
    );
});

it('explains failures with the connector’s own words and never quotes other errors', (): void => {
    expect(
        ConnectorHostFailure.response(
            ConnectorHostTool.DesktopText,
            new HostDesktopError('text', 'keyboard-target-required', null),
        ),
    ).toEqual({
        outcome: ConnectorHostOutcome.Failed,
        resultJson: null,
        errorCode: ConnectorHostErrorCode.InvalidRequest,
        reason: 'Windows input needs the intended windowTarget from a fresh snapshot or verified application launch. No input was sent.',
        detail: 'keyboard-target-required',
    });
    expect(
        ConnectorHostFailure.response(
            ConnectorHostTool.ApplicationOpen,
            new HostDesktopError('application-open', 'application-launch-rejected', 2147942402),
        ).reason,
    ).toBe('Windows rejected the installed application launch. Native code 2147942402.');
    let parse: unknown = null;
    try {
        JSON.parse('{"apiKey": "private-value"');
    } catch (caught: unknown) {
        parse = caught;
    }
    const generic = ConnectorHostFailure.response(ConnectorHostTool.FileRead, parse);
    expect(generic.reason).toBe(
        'The connector stopped with an unexpected SyntaxError. Its local message is in connection.log; read it with connector_logs.',
    );
    expect(JSON.stringify(generic)).not.toContain('private');
    expect(ConnectorHostFailure.response(ConnectorHostTool.FileRead, 'thrown text')).toEqual({
        outcome: ConnectorHostOutcome.Failed,
        resultJson: null,
        errorCode: ConnectorHostErrorCode.OperationFailed,
    });
});

it.skipIf(process.platform !== 'linux')(
    'a computer_info log request runs under an existing approval and names a saved MCP server’s standard error',
    async (): Promise<void> => {
        const state: string | undefined = process.env['XDG_STATE_HOME'];
        process.env['XDG_STATE_HOME'] = directory;
        try {
            await mkdir(join(directory, 'nerva-connector'), { recursive: true });
            await writeFile(
                join(directory, 'nerva-connector', 'connection.log'),
                JSON.stringify({
                    time: '2026-11-30T10:05:00.000Z',
                    event: 'host-operation-failed',
                }) + '\n',
            );
            await using fixture: ConnectorHostFixture = await ConnectorHostFixture.create();
            const grant: ConnectorHostLocalGrant = await fixture.grant();
            expect(ConnectorHostLogs.permitted(grant.profile.tools)).toBe(true);
            const script: string = 'echo "listening token=abcdefgh1234" >&2; sleep 30';
            await ConnectorMcpCatalog.at(fixture.tasks).save(
                {},
                {
                    Roblox_Studio: {
                        command: 'sh',
                        args: ['-c', script],
                        env: { API_SECRET: 'saved-secret-value' },
                    },
                    remote: { url: 'https://example.com/mcp', disabled: true },
                },
                new AbortController().signal,
            );
            const host: ConnectorClientHost = await fixture.open();
            expect(await host.mcpServers()).toEqual([
                { name: 'Roblox_Studio', transport: 'stdio', enabled: true },
                { name: 'remote', transport: 'http', enabled: false },
            ]);
            expect(await host.runningServers()).toEqual([]);
            const start: ConnectorHostPermit = fixture.permit(
                grant,
                1n,
                ConnectorHostTool.ProcessStart,
                JSON.stringify({ executable: 'sh', arguments: ['-c', script], timeoutMs: 60000 }),
            );
            const started: ConnectorHostCompletion = await host.execute(
                start,
                start.leaseId,
                start.expiresAtMs,
            );
            expect(started.response.outcome).toBe(ConnectorHostOutcome.Succeeded);
            await host.acknowledge(fixture.acknowledgment(started), start.leaseId);
            await delay(300);
            expect(await host.runningServers()).toEqual(['Roblox_Studio']);
            const read: ConnectorHostPermit = fixture.permit(
                grant,
                2n,
                ConnectorHostTool.ComputerInfo,
                '{"connectorLogs":{}}',
                start.leaseId,
            );
            const completion: ConnectorHostCompletion = await host.execute(
                read,
                read.leaseId,
                read.expiresAtMs,
            );
            expect(completion.response.outcome).toBe(ConnectorHostOutcome.Succeeded);
            expect(completion.responseHash).toBe(
                ConnectorHostProof.responseHash(completion.response),
            );
            const result: ConnectorHostLogsResult = ConnectorHostLogs.result(
                JSON.parse(completion.response.resultJson ?? 'null'),
            );
            expect(result.lines).toContainEqual({
                source: 'connection',
                time: '2026-11-30T10:05:00.000Z',
                text: '{"time":"2026-11-30T10:05:00.000Z","event":"host-operation-failed"}',
            });
            expect(result.lines).toContainEqual({
                source: 'mcp-stderr',
                time: null,
                server: 'Roblox_Studio',
                text: 'listening token=[redacted]',
            });
            await host.acknowledge(fixture.acknowledgment(completion), read.leaseId);
            const invalid: ConnectorHostPermit = fixture.permit(
                grant,
                3n,
                ConnectorHostTool.ComputerInfo,
                '{"connectorLogs":{"maximumLines":0}}',
                start.leaseId,
            );
            const refused: ConnectorHostCompletion = await host.execute(
                invalid,
                invalid.leaseId,
                invalid.expiresAtMs,
            );
            expect(refused.response).toMatchObject({
                outcome: ConnectorHostOutcome.Failed,
                errorCode: ConnectorHostErrorCode.InvalidRequest,
            });
            expect(refused.response.reason).toContain('maximumLines');
        } finally {
            if (state === undefined) {
                delete process.env['XDG_STATE_HOME'];
            } else {
                process.env['XDG_STATE_HOME'] = state;
            }
        }
    },
);
