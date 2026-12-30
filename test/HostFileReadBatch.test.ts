// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
    ConnectorHostErrorCode,
    ConnectorHostLimits,
    ConnectorHostTool,
} from 'nerva-connector-protocol/protocol/ConnectorHost.js';
import { expect, it, vi, type MockInstance } from 'vitest';
import { HostMcpWorkspaceTools } from '../src/host/HostMcpWorkspaceTools.js';
import type { HostJsonObject } from '../src/host/HostMcpProtocol.js';
import type { HostFileMetadata, HostFileRead } from '../src/host/HostWorkspaceTypes.js';
import { HostWorkspaceFixture } from './support/HostWorkspaceFixture.js';

const tool = ConnectorHostTool.FileRead;

it('shares the paired output window, preserving per-file byte limits and returning each occurrence', async (): Promise<void> => {
    await using fixture: HostWorkspaceFixture = await HostWorkspaceFixture.create();
    const maximumBytes: number = ConnectorHostLimits.chunkBytes;
    const total: number = ConnectorHostLimits.outputBytes;
    const tools: HostMcpWorkspaceTools = new HostMcpWorkspaceTools(
        fixture.host,
        new AbortController().signal,
        {
            maximumChunkBytes: maximumBytes,
            defaultChunkBytes: maximumBytes,
            maximumOutputBytes: total,
            maximumDirectoryEntries: ConnectorHostLimits.directoryEntries,
            compactEncodedBytes: true,
        },
    );
    const path: string = join(fixture.directory, 'binary');
    const bytes: Buffer = Buffer.alloc(maximumBytes + 1, 255);
    await writeFile(path, bytes);
    const width: number = Math.floor(total / maximumBytes);
    const additionalPaths: string[] = Array.from({ length: width - 1 }, (): string => path);
    const larger: string[] = [...additionalPaths, path];
    await expect(
        tools.call(tool, { path, additionalPaths: larger, maximumBytes }),
    ).rejects.toMatchObject({
        code: ConnectorHostErrorCode.InvalidRequest,
    });
    await expect(
        tools.call(tool, { path, additionalPaths, offset: '9007199254740992' }),
    ).rejects.toMatchObject({
        code: ConnectorHostErrorCode.InvalidRequest,
    });
    expect(fixture.checks).toEqual([]);
    using reads: MockInstance<typeof fixture.host.read> = vi.spyOn(fixture.host, 'read');
    const group: string = await tools.call(tool, { path, additionalPaths, maximumBytes });
    expect(Buffer.byteLength(group)).toBeLessThan(ConnectorHostLimits.resultBytes);
    const prefix: string = bytes.subarray(0, maximumBytes).toString('base64');
    expect(group.split(prefix).length - 1).toBe(width);
    expect(reads).toHaveBeenCalledTimes(width);
    reads.mockClear();
    await tools.call(tool, { path, additionalPaths: larger });
    expect(reads).toHaveBeenCalledTimes(width + 1);
    for (const [, , maximum] of reads.mock.calls) {
        expect(maximum).toBe(Math.floor(total / (width + 1)));
    }
});

it('preserves wide scalar snapshots with empty additional paths and refuses to reuse one snapshot for a group', async (): Promise<void> => {
    await using fixture: HostWorkspaceFixture = await HostWorkspaceFixture.create();
    const tools: HostMcpWorkspaceTools = new HostMcpWorkspaceTools(
        fixture.host,
        new AbortController().signal,
        {
            maximumChunkBytes: 8,
            defaultChunkBytes: 3,
            maximumDirectoryEntries: 8,
            maximumSnapshotBytes: 16,
            compactEncodedBytes: true,
        },
    );
    const path: string = join(fixture.directory, 'pinned');
    await writeFile(path, 'original text');
    const metadata: HostFileMetadata = await fixture.host.stat(path);
    const snapshot: HostJsonObject = {
        identity: metadata.identity,
        size: metadata.size.toString(),
        modifiedAtNs: metadata.modifiedAtNs.toString(),
    };
    const pinned: HostJsonObject = { path, maximumBytes: 16, snapshot };
    const scalar: string = await tools.call(tool, pinned);
    expect(scalar).toContain('"data":"original text"');
    expect(await tools.call(tool, { ...pinned, additionalPaths: [] })).toBe(scalar);
    using reads: MockInstance<typeof fixture.host.read> = vi.spyOn(fixture.host, 'read');
    const additionalPaths: string[] = [path];
    await expect(tools.call(tool, { path, snapshot, additionalPaths })).rejects.toMatchObject({
        code: ConnectorHostErrorCode.InvalidRequest,
    });
    await expect(
        tools.call(tool, { path, maximumBytes: 5, additionalPaths }),
    ).rejects.toMatchObject({
        code: ConnectorHostErrorCode.InvalidRequest,
    });
    expect(reads).not.toHaveBeenCalled();
    const together: string = await tools.call(tool, { path, additionalPaths });
    expect(together.split('"data":"ori"')).toHaveLength(3);
    await writeFile(path, 'changed');
    await expect(tools.call(tool, { ...pinned, additionalPaths: [] })).rejects.toMatchObject({
        code: ConnectorHostErrorCode.SnapshotChanged,
    });
});

it('drops the first read after cancellation and never opens the next file', async (): Promise<void> => {
    await using fixture: HostWorkspaceFixture = await HostWorkspaceFixture.create();
    const stop: AbortController = new AbortController();
    const tools: HostMcpWorkspaceTools = new HostMcpWorkspaceTools(
        fixture.host,
        new AbortController().signal,
    );
    const path: string = join(fixture.directory, 'text');
    await writeFile(path, 'first');
    const canceled: DOMException = new DOMException('Canceled', 'AbortError');
    const read: typeof fixture.host.read = fixture.host.read.bind(fixture.host);
    using reads: MockInstance<typeof read> = vi
        .spyOn(fixture.host, 'read')
        .mockImplementationOnce(async (...args: Parameters<typeof read>): Promise<HostFileRead> => {
            const result: HostFileRead = await read(...args);
            stop.abort(canceled);
            return result;
        });
    await expect(
        tools.call(tool, { path, additionalPaths: [path] }, undefined, stop.signal),
    ).rejects.toBe(canceled);
    expect(reads).toHaveBeenCalledTimes(1);
});
