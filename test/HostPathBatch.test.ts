// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
    ConnectorHostErrorCode,
    ConnectorHostOutcome,
    ConnectorHostTool,
    type ConnectorHostCompletion,
    type ConnectorHostPermit,
    type ConnectorHostResponse,
} from 'nerva-connector-protocol/protocol/ConnectorHost.js';
import { expect, it, vi, type MockInstance } from 'vitest';
import { HostFilesystem } from '../src/host/HostFilesystem.js';
import type { HostJsonObject } from '../src/host/HostMcpProtocol.js';
import { HostMcpWorkspaceTools } from '../src/host/HostMcpWorkspaceTools.js';
import type { HostFileMetadata, HostWorkspaceAccess } from '../src/host/HostWorkspaceTypes.js';
import type { ConnectorClientHost } from '../src/runtime/ConnectorClientHost.js';
import {
    ConnectorFolderAccess,
    type ApprovedFolder,
} from '../src/runtime/ConnectorFolderAccess.js';
import { ConnectorHostGrant } from '../src/runtime/ConnectorHostGrant.js';
import type { ConnectorHostLocalGrant } from '../src/runtime/ConnectorHostGrantTypes.js';
import { ConnectorHostFixture } from './support/ConnectorHostFixture.js';
import { HostWorkspaceFixture } from './support/HostWorkspaceFixture.js';

const observations = [ConnectorHostTool.FileStat, ConnectorHostTool.DirectoryList] as const;
type Observation = (typeof observations)[number];

it.each(observations)(
    '%s returns every path in order with the same results as separately signed folder requests',
    async (tool: Observation): Promise<void> => {
        await using fixture: ConnectorHostFixture = await ConnectorHostFixture.create();
        const folders: readonly ApprovedFolder[] = await ConnectorFolderAccess.change(
            fixture.tasks,
            ConnectorHostGrant.directory(fixture.identity),
            undefined,
            { operation: 'start', path: fixture.tasks, revision: '' },
        );
        const grant: ConnectorHostLocalGrant = await ConnectorHostGrant.install(
            fixture.identity,
            fixture.tasks,
            true,
            new AbortController().signal,
            fixture.tasks,
            folders,
        );
        const host: ConnectorClientHost = await fixture.open();
        let lease: string | undefined;
        let sequence: bigint = 0n;
        const options: HostJsonObject =
            tool === ConnectorHostTool.FileStat
                ? { follow: true }
                : { offset: 1, maximumEntries: 1 };
        const request: (args: HostJsonObject) => Promise<ConnectorHostResponse> = async (
            args: HostJsonObject,
        ): Promise<ConnectorHostResponse> => {
            const permit: ConnectorHostPermit = fixture.permit(
                grant,
                ++sequence,
                tool,
                JSON.stringify({ ...options, ...args }),
                lease,
            );
            lease = permit.leaseId;
            const completion: ConnectorHostCompletion = await host.execute(
                permit,
                lease,
                permit.expiresAtMs,
            );
            await host.acknowledge(fixture.acknowledgment(completion), lease);
            return completion.response;
        };
        const path: string = join(fixture.tasks, 'one');
        const other: string = join(fixture.tasks, 'two');
        await mkdir(path);
        await mkdir(other);
        for (const name of ['first', 'second', 'third']) {
            await writeFile(join(path, name), name);
        }
        const additionalPaths: string[] = [join(path, 'missing'), fixture.directory, other, path];
        const start: number = performance.now();
        const separate: ConnectorHostResponse[] = [];
        for (const item of [path, ...additionalPaths]) {
            separate.push(await request({ path: item }));
        }
        const middle: number = performance.now();
        const together: ConnectorHostResponse = await request({ path, additionalPaths });
        if (process.env['NERVA_BENCH_PATHS'] === '1') {
            console.info(
                tool,
                'five signed calls vs one, ms',
                middle - start,
                performance.now() - middle,
            );
        }
        expect(
            separate.map(
                (item: ConnectorHostResponse): ConnectorHostErrorCode | null => item.errorCode,
            ),
        ).toEqual([
            null,
            ConnectorHostErrorCode.NotFound,
            ConnectorHostErrorCode.AdmissionDenied,
            null,
            null,
        ]);
        expect(together.outcome).toBe(ConnectorHostOutcome.Succeeded);
        const results: string[] = separate.map(
            (item: ConnectorHostResponse, index: number): string =>
                item.errorCode === null
                    ? `{"index":${index},"value":${item.resultJson}}`
                    : JSON.stringify({ index, errorCode: item.errorCode }),
        );
        expect(together.resultJson).toBe(`{"results":[${results.join(',')}]}`);
    },
);

it('loses the entire response when the saved approval is revoked between two lookups', async (): Promise<void> => {
    await using fixture: ConnectorHostFixture = await ConnectorHostFixture.create();
    const grant: ConnectorHostLocalGrant = await fixture.grant();
    const host: ConnectorClientHost = await fixture.open();
    const permit: ConnectorHostPermit = fixture.permit(
        grant,
        1n,
        ConnectorHostTool.FileStat,
        JSON.stringify({ path: '.', additionalPaths: ['.', '.'] }),
    );
    const stat: typeof HostFilesystem.stat = HostFilesystem.stat.bind(HostFilesystem);
    using read: MockInstance<typeof HostFilesystem.stat> = vi
        .spyOn(HostFilesystem, 'stat')
        .mockImplementationOnce(
            async (path: string, follow?: boolean): Promise<HostFileMetadata> => {
                const value: HostFileMetadata = await stat(path, follow);
                await rm(join(ConnectorHostGrant.directory(fixture.identity), 'grant.json'));
                return value;
            },
        );
    const completion: ConnectorHostCompletion = await host.execute(
        permit,
        permit.leaseId,
        permit.expiresAtMs,
    );
    expect(completion.response).toMatchObject({
        outcome: ConnectorHostOutcome.Failed,
        resultJson: null,
        errorCode: ConnectorHostErrorCode.AdmissionDenied,
    });
    expect(read).toHaveBeenCalledTimes(1);
});

it.each(observations)(
    '%s checks the shape first and keeps the original scalar form',
    async (tool: Observation): Promise<void> => {
        await using fixture: HostWorkspaceFixture = await HostWorkspaceFixture.create();
        const tools: HostMcpWorkspaceTools = new HostMcpWorkspaceTools(
            fixture.host,
            new AbortController().signal,
        );
        const path: string = fixture.directory;
        using stat: MockInstance<typeof fixture.host.stat> = vi.spyOn(fixture.host, 'stat');
        for (const additionalPaths of [
            null,
            'x',
            ['x', 5],
            ['x', ''],
            ['x', 'bad\0path'],
            ['x', 'y'.repeat(32768)],
        ]) {
            await expect(tools.call(tool, { path, additionalPaths })).rejects.toMatchObject({
                code: ConnectorHostErrorCode.InvalidRequest,
            });
        }
        expect(fixture.checks).toEqual([]);
        const single: string = await tools.call(tool, { path });
        expect(await tools.call(tool, { path, additionalPaths: [] })).toBe(single);
        const options: HostJsonObject =
            tool === ConnectorHostTool.DirectoryList ? { maximumEntries: 1 } : { follow: true };
        expect(await tools.call(tool, { ...options, path, additionalPaths: [path] })).toBe(
            `{"results":[{"index":0,"value":${single}},{"index":1,"value":${single}}]}`,
        );
        expect(
            fixture.checks.map((entry: HostWorkspaceAccess): string | null => entry.path),
        ).toEqual([path, path, path, path]);
        if (tool === ConnectorHostTool.FileStat) {
            expect(
                stat.mock.calls.map(
                    (args: Parameters<typeof fixture.host.stat>): boolean | undefined => args[1],
                ),
            ).toEqual([false, false, true, true]);
        }
    },
);

it('shares a transport page between directories, preserving the offset and the scalar default', async (): Promise<void> => {
    await using fixture: HostWorkspaceFixture = await HostWorkspaceFixture.create();
    const tools: HostMcpWorkspaceTools = new HostMcpWorkspaceTools(
        fixture.host,
        new AbortController().signal,
        {
            maximumDirectoryEntries: 5,
            maximumChunkBytes: 100,
            defaultChunkBytes: 100,
        },
    );
    const tool: Observation = ConnectorHostTool.DirectoryList;
    const path: string = fixture.directory;
    const batch: HostJsonObject = { path, additionalPaths: [path], offset: 1 };
    await expect(tools.call(tool, { ...batch, maximumEntries: 3 })).rejects.toMatchObject({
        code: ConnectorHostErrorCode.InvalidRequest,
    });
    expect(fixture.checks).toEqual([]);
    using list: MockInstance<typeof fixture.host.list> = vi.spyOn(fixture.host, 'list');
    await tools.call(tool, batch);
    await tools.call(tool, { path, additionalPaths: [] });
    expect(
        list.mock.calls.map((args: Parameters<typeof fixture.host.list>): readonly number[] => [
            args[1],
            args[2],
        ]),
    ).toEqual([
        [1, 2],
        [1, 2],
        [0, 5],
    ]);
});

it('drops all results and stops before filesystem access when cancellation arrives during authorization', async (): Promise<void> => {
    await using fixture: HostWorkspaceFixture = await HostWorkspaceFixture.create();
    const stop: AbortController = new AbortController();
    const tools: HostMcpWorkspaceTools = new HostMcpWorkspaceTools(
        fixture.host,
        new AbortController().signal,
    );
    const canceled: DOMException = new DOMException('Stopped', 'AbortError');
    using auth: MockInstance<typeof fixture.authorize> = vi
        .spyOn(fixture, 'authorize')
        .mockImplementationOnce((): Promise<void> => {
            stop.abort(canceled);
            return Promise.resolve();
        });
    using list: MockInstance<typeof HostFilesystem.list> = vi.spyOn(HostFilesystem, 'list');
    await expect(
        tools.call(
            ConnectorHostTool.DirectoryList,
            {
                path: '.',
                additionalPaths: ['.', '.'],
                maximumEntries: 1,
            },
            undefined,
            stop.signal,
        ),
    ).rejects.toBe(canceled);
    expect(auth).toHaveBeenCalledTimes(1);
    expect(list).not.toHaveBeenCalled();
});

it('returns local failures by code but stops on an unexpected host failure', async (): Promise<void> => {
    await using fixture: HostWorkspaceFixture = await HostWorkspaceFixture.create();
    const tools: HostMcpWorkspaceTools = new HostMcpWorkspaceTools(
        fixture.host,
        new AbortController().signal,
    );
    const denied: NodeJS.ErrnoException = new Error('Native details must stay local');
    denied.code = 'EACCES';
    const fatal: Error = new Error('Unexpected storage failure');
    using read: MockInstance<typeof HostFilesystem.stat> = vi
        .spyOn(HostFilesystem, 'stat')
        .mockRejectedValueOnce(denied);
    const single: string = await tools.call(ConnectorHostTool.FileStat, {
        path: '.',
        additionalPaths: ['.'],
    });
    expect(single).toContain('"errorCode":"permission-denied"');
    expect(single).not.toContain(denied.message);
    read.mockRejectedValueOnce(fatal);
    await expect(
        tools.call(ConnectorHostTool.FileStat, { path: '.', additionalPaths: ['.'] }),
    ).rejects.toBe(fatal);
    expect(read).toHaveBeenCalledTimes(3);
});
