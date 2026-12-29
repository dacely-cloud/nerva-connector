// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary
import { ConnectorHostFixture } from './support/ConnectorHostFixture.js';
import { ConnectorHostGrant } from '../src/runtime/ConnectorHostGrant.js';
import type { ConnectorHostLocalGrant } from '../src/runtime/ConnectorHostGrantTypes.js';
import type { ConnectorClientHost } from '../src/runtime/ConnectorClientHost.js';
import {
    ConnectorHostTool,
    ConnectorHostOutcome,
    type ConnectorHostPermit,
    type ConnectorHostCompletion,
} from 'nerva-connector-protocol/protocol/ConnectorHost.js';
import { readFile, readdir, link, mkdir, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import {
    ConnectorFolderAccess,
    type ApprovedFolder,
} from '../src/runtime/ConnectorFolderAccess.js';
import { HostOperation } from '../src/host/HostWorkspaceTypes.js';
import { HostWorkspace } from '../src/host/HostWorkspace.js';
import { HomeScratch } from './support/HomeScratch.js';

it('checks the operation, both paths, folder identity and link targets at the workspace boundary', async (): Promise<void> => {
    const root: string = await HomeScratch.create('folder-access');
    try {
        const tasks: string = join(root, 'tasks');
        const extra: string = join(root, 'extra');
        const other: string = join(root, 'extra-two');
        const privateRoot: string = join(root, 'state');
        for (const dir of [tasks, extra, other, privateRoot]) {
            await mkdir(dir);
        }
        const base: readonly ApprovedFolder[] = await ConnectorFolderAccess.change(
            tasks,
            privateRoot,
            undefined,
            { operation: 'start', revision: '', path: tasks },
        );
        for (const path of [root, privateRoot, join(root, 'absent')]) {
            await expect(
                ConnectorFolderAccess.change(tasks, privateRoot, base, {
                    operation: 'write',
                    revision: '1',
                    path,
                }),
            ).rejects.toThrow();
        }
        const roots: readonly ApprovedFolder[] = await ConnectorFolderAccess.change(
            tasks,
            privateRoot,
            base,
            { operation: 'read', revision: '1', path: extra },
        );
        const check = (
            operation: HostOperation,
            path: string,
            destinationPath: string | null = null,
        ): Promise<void> =>
            ConnectorFolderAccess.authorize(roots, {
                operation,
                path,
                destinationPath,
                processId: null,
            });
        await using workspace: HostWorkspace = await HostWorkspace.create({
            directory: tasks,
            authorization: {
                authorize: (access) => ConnectorFolderAccess.authorize(roots, access),
            },
        });
        const file: string = join(extra, 'index');
        await writeFile(file, 'ok');
        await writeFile(join(other, 'index'), 'unshared');
        await expect(workspace.read(file, 0n, 10)).resolves.toBeDefined();
        await expect(workspace.read(join(other, 'index'), 0n, 10)).rejects.toThrow();
        await expect(check(HostOperation.Write, join(tasks, 'new'))).resolves.toBeUndefined();
        for (const [operation, path] of [
            [HostOperation.Start, tasks],
            [HostOperation.Write, file],
            [HostOperation.Write, join(extra, 'new')],
            [HostOperation.Read, join(tasks, '.nerva-connector', 'mcp.json')],
            [HostOperation.Write, tasks],
        ] as const) {
            await expect(check(operation, path)).rejects.toThrow();
        }
        await expect(check(HostOperation.Rename, join(tasks, 'new'), file)).rejects.toThrow();
        await symlink(
            other,
            join(tasks, 'alias'),
            process.platform === 'win32' ? 'junction' : 'dir',
        );
        await expect(check(HostOperation.Write, join(tasks, 'alias', 'index'))).rejects.toThrow();
        await link(file, join(tasks, 'copy'));
        await expect(check(HostOperation.Write, join(tasks, 'copy'))).rejects.toThrow();
        await rename(extra, join(root, 'old'));
        await mkdir(extra);
        await expect(check(HostOperation.List, extra)).rejects.toThrow();
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

it('uses the task folder as a starting point when the computer was approved in full', async (): Promise<void> => {
    await using fixture: ConnectorHostFixture = await ConnectorHostFixture.create();
    const grant: ConnectorHostLocalGrant = await fixture.grant();
    const host: ConnectorClientHost = await fixture.open();
    const directory: string = join(fixture.directory, 'Other work');
    const path: string = join(directory, 'check.txt');
    const data: string = 'Writing outside the task folder';
    await mkdir(directory);
    const steps: readonly (readonly [ConnectorHostTool, string])[] = [
        [ConnectorHostTool.DirectoryList, JSON.stringify({ path: directory })],
        [
            ConnectorHostTool.FileWrite,
            JSON.stringify({ path, mode: 'create', encoding: 'utf8', data }),
        ],
        [ConnectorHostTool.FileRead, JSON.stringify({ path })],
        [ConnectorHostTool.FileRemove, JSON.stringify({ path, recursive: false })],
    ];
    let lease: string | undefined;
    let sequence = 0n;
    for (const [tool, args] of steps) {
        const permit: ConnectorHostPermit = fixture.permit(grant, ++sequence, tool, args, lease);
        lease = permit.leaseId;
        const completion: ConnectorHostCompletion = await host.execute(
            permit,
            lease,
            permit.expiresAtMs,
        );
        expect(completion.response.outcome, tool).toBe(ConnectorHostOutcome.Succeeded);
        if (tool === ConnectorHostTool.FileWrite) {
            expect(await readFile(path, 'utf8')).toBe(data);
        } else if (tool === ConnectorHostTool.FileRead) {
            const result: unknown = JSON.parse(completion.response.resultJson ?? 'null');
            expect(result).toMatchObject({ data, encoding: 'utf8' });
        }
        await host.acknowledge(fixture.acknowledgment(completion), lease);
    }
    expect(await readdir(directory)).toEqual([]);
    expect(await readdir(fixture.tasks)).toEqual([]);
});

it('enforces the signed local permissions on real file tool calls', async (): Promise<void> => {
    await using fixture: ConnectorHostFixture = await ConnectorHostFixture.create();
    const state: string = ConnectorHostGrant.directory(fixture.identity);
    const docs: string = join(fixture.directory, 'docs');
    const output: string = join(fixture.directory, 'output');
    await mkdir(docs);
    await mkdir(output);
    await writeFile(join(docs, 'index'), 'original');
    const base: readonly ApprovedFolder[] = await ConnectorFolderAccess.change(
        fixture.tasks,
        state,
        undefined,
        { operation: 'start', path: fixture.tasks, revision: '' },
    );
    const limited: readonly ApprovedFolder[] = await ConnectorFolderAccess.change(
        fixture.tasks,
        state,
        base,
        { operation: 'read', path: docs, revision: '1' },
    );
    const folders: readonly ApprovedFolder[] = await ConnectorFolderAccess.change(
        fixture.tasks,
        state,
        limited,
        { operation: 'write', path: output, revision: '2' },
    );
    const grant: ConnectorHostLocalGrant = await ConnectorHostGrant.install(
        fixture.identity,
        fixture.tasks,
        true,
        new AbortController().signal,
        fixture.tasks,
        folders,
    );
    expect(grant.profile.tools).not.toContain(ConnectorHostTool.ProcessStart);
    expect(grant.profile.tools).not.toContain(ConnectorHostTool.DesktopPointer);
    expect(() =>
        ConnectorHostGrant.decode({ ...grant, folders: base }, fixture.identity),
    ).toThrow();
    const host: ConnectorClientHost = await fixture.open();
    let lease: string | undefined;
    let sequence = 0n;
    async function call(tool: ConnectorHostTool, path: string): Promise<ConnectorHostCompletion> {
        const permit: ConnectorHostPermit = fixture.permit(
            grant,
            ++sequence,
            tool,
            JSON.stringify(
                tool === ConnectorHostTool.FileWrite
                    ? { path, mode: 'replace', encoding: 'utf8', data: 'updated' }
                    : { path },
            ),
            lease,
        );
        lease = permit.leaseId;
        const completion: ConnectorHostCompletion = await host.execute(
            permit,
            lease,
            permit.expiresAtMs,
        );
        await host.acknowledge(fixture.acknowledgment(completion), lease);
        return completion;
    }
    expect((await call(ConnectorHostTool.FileRead, join(docs, 'index'))).response.outcome).toBe(
        ConnectorHostOutcome.Succeeded,
    );
    expect((await call(ConnectorHostTool.FileWrite, join(docs, 'index'))).response.outcome).toBe(
        ConnectorHostOutcome.Failed,
    );
    expect(await readFile(join(docs, 'index'), 'utf8')).toBe('original');
    expect((await call(ConnectorHostTool.FileWrite, join(output, 'index'))).response.outcome).toBe(
        ConnectorHostOutcome.Succeeded,
    );
    expect(await readFile(join(output, 'index'), 'utf8')).toBe('updated');
    expect(
        (await call(ConnectorHostTool.FileWrite, join(fixture.directory, 'index'))).response
            .outcome,
    ).toBe(ConnectorHostOutcome.Failed);
});
