// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import { expect, it, vi, type MockInstance } from 'vitest';
import { ConnectorHostErrorCode } from 'nerva-connector-protocol/protocol/ConnectorHost.js';
import { ConnectorHostWriteMode } from 'nerva-connector-protocol/protocol/ConnectorHostArgumentChoices.js';
import { HostWindowsFiles } from '../src/host/HostWindowsFiles.js';
import { HostWorkspace } from '../src/host/HostWorkspace.js';
import { HostFilesystem } from '../src/host/HostFilesystem.js';
import { HostTerminal } from '../src/host/HostTerminal.js';

// Exercise the real workspace admission path on every platform without touching OS files.
vi.mock('../src/host/HostFilesystem.js');
vi.mock('../src/host/HostFileDigest.js');
vi.mock('../src/host/HostTerminal.js');
vi.mock(
    '../src/host/HostWindowsFiles.js',
    async (
        original: () => Promise<typeof import('../src/host/HostWindowsFiles.js')>,
    ): Promise<typeof import('../src/host/HostWindowsFiles.js')> => {
        const actual: typeof import('../src/host/HostWindowsFiles.js') = await original();
        return {
            ...actual,
            windowsFiles: new actual.HostWindowsFiles(
                ['Q:\\Operating System'],
                (path: string): Promise<string> =>
                    Promise.resolve(
                        path.endsWith('personal.txt')
                            ? 'Q:\\Users\\personal.txt'
                            : 'Q:\\Operating System\\System32\\item',
                    ),
            ),
        };
    },
);

const denied = { code: ConnectorHostErrorCode.PermissionDenied, definitive: true } as const;

it('uses the installed Windows locations and preserves unrelated, similarly named folders', async (): Promise<void> => {
    const files: HostWindowsFiles = new HostWindowsFiles(
        ['R:\\OS Files', 'S:\\Windows'],
        (path: string): Promise<string> => Promise.resolve(path),
    );
    for (const path of [
        'r:\\os files',
        'R:/OS Files/System32/settings',
        'R:\\Users\\..\\OS Files\\new.txt',
        '\\\\?\\R:\\OS Files\\data',
        'S:\\WINDOWS\\System32',
    ]) {
        await expect(files.check(path)).rejects.toMatchObject(denied);
    }
    for (const path of [
        'R:\\OS Files backup\\notes',
        'R:\\Users\\Windows\\report',
        'R:\\Users\\System32\\document',
        'T:\\Windows\\data',
    ]) {
        await expect(files.check(path)).resolves.toBeUndefined();
    }
});

it('resolves existing files and the nearest existing parent anew for each operation', async (): Promise<void> => {
    let directory: string = 'R:\\Users\\Documents';
    const files: HostWindowsFiles = new HostWindowsFiles(
        ['R:\\OS'],
        (path: string): Promise<string> => {
            if (path === 'T:\\Shared') {
                return Promise.resolve(directory);
            }
            if (path === 'T:\\Shared\\current.txt') {
                return Promise.resolve(directory + '\\current.txt');
            }
            return Promise.reject(Object.assign(new Error('Missing entry'), { code: 'ENOENT' }));
        },
    );
    const existing = 'T:\\Shared\\current.txt';
    const created = 'T:\\Shared\\new\\result.txt';
    await expect(files.check(existing, created)).resolves.toBeUndefined();
    directory = 'R:\\OS\\System32';
    await expect(files.check(existing)).rejects.toMatchObject(denied);
    await expect(files.check(created)).rejects.toMatchObject(denied);
});

it('checks both file targets after local authorization and leaves program launches alone', async (): Promise<void> => {
    let granted: boolean = true;
    await using host: HostWorkspace = await HostWorkspace.create({
        directory: process.cwd(),
        authorization: {
            authorize: (): Promise<void> =>
                granted ? Promise.resolve() : Promise.reject(new Error('Revoked')),
        },
    });
    const user = 'personal.txt';
    const system = 'system.txt';
    const mode: ConnectorHostWriteMode = ConnectorHostWriteMode.Create;
    const bytes: Buffer = Buffer.from('notes');
    const write: MockInstance<typeof HostFilesystem.write> = vi
        .spyOn(HostFilesystem, 'write')
        .mockResolvedValue(5n);
    const read: MockInstance<typeof HostFilesystem.read> = vi
        .spyOn(HostFilesystem, 'read')
        .mockResolvedValue({
            bytes,
            offset: 0n,
            nextOffset: 5n,
            size: 5n,
            eof: true,
        });
    vi.spyOn(HostTerminal, 'available').mockResolvedValue(true);
    await expect(host.write(user, bytes, mode, 0n)).resolves.toBe(5n);
    await expect(host.read(user, 0n, 5)).resolves.toMatchObject({ bytes });
    await expect(host.read(system, 0n, 1)).rejects.toMatchObject(denied);
    await expect(
        host.digest(system, { identity: 'test', modifiedAtNs: 0n, size: 0n }),
    ).rejects.toMatchObject(denied);
    await expect(host.stat(system)).rejects.toMatchObject(denied);
    await expect(host.list(system, 0, 1)).rejects.toMatchObject(denied);
    await expect(host.write(system, bytes, mode, 0n)).rejects.toMatchObject(denied);
    await expect(host.mkdir(system, true)).rejects.toMatchObject(denied);
    await expect(host.remove(system, true)).rejects.toMatchObject(denied);
    await expect(host.rename(user, system)).rejects.toMatchObject(denied);
    await expect(host.rename(system, user)).rejects.toMatchObject(denied);
    await expect(host.publish(user, system)).rejects.toMatchObject(denied);
    await expect(host.publish(system, user)).rejects.toMatchObject(denied);
    await expect(host.terminals.available()).resolves.toBe(true);
    granted = false;
    await expect(host.write(user, bytes, mode, 0n)).rejects.toThrow('Revoked');
    expect(read).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledTimes(1);
});
