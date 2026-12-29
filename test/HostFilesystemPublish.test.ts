// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import { createHash } from 'node:crypto';
import type { BigIntStats, PathLike, Stats } from 'node:fs';
import { chmod, chown, writeFile, readFile, readdir, stat, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { ConnectorFileDownloadFailure } from 'nerva-connector-protocol/protocol/ConnectorFileDownload.js';
import { ConnectorHostErrorCode } from 'nerva-connector-protocol/protocol/ConnectorHost.js';
import { HostFileReceive } from '../src/host/HostFileReceive.js';
import { ConnectorUploadConflict } from '../src/runtime/ConnectorDownloadRead.js';
import { HostOperationError } from '../src/host/HostOperationError.js';
import { HostFileKind, HostOperation } from '../src/host/HostWorkspaceTypes.js';
import { HostWorkspaceFixture } from './support/HostWorkspaceFixture.js';

/** A targeted OS cleanup failure occurs only after the real atomic hard link has been installed. */
interface HostPublishFaults {
    source: string | null;
}

const faults: HostPublishFaults = vi.hoisted((): HostPublishFaults => ({ source: null }));

vi.mock(
    'node:fs/promises',
    async (
        original: () => Promise<typeof import('node:fs/promises')>,
    ): Promise<typeof import('node:fs/promises')> => {
        const actual: typeof import('node:fs/promises') = await original();
        return {
            ...actual,
            unlink: async (path: PathLike): Promise<void> => {
                if (path === faults.source) {
                    throw new Error('Injected source unlink failure');
                }
                await actual.unlink(path);
            },
        };
    },
);

it('publish atomically refuses overwrite, preserves file identity and authorizes both endpoints', async (): Promise<void> => {
    await using fixture: HostWorkspaceFixture = await HostWorkspaceFixture.create();
    const source: string = join(fixture.directory, 'stage.bin');
    const destination: string = join(fixture.directory, 'final.bin');
    await writeFile(source, 'complete publication');
    const original: BigIntStats = await stat(source, { bigint: true });
    await fixture.host.publish(source, destination);
    expect(await readFile(destination, 'utf8')).toBe('complete publication');
    expect((await stat(destination, { bigint: true })).ino).toBe(original.ino);
    await expect(stat(source)).rejects.toThrow();
    expect(fixture.checks).toContainEqual({
        operation: HostOperation.Publish,
        path: source,
        destinationPath: destination,
        processId: null,
    });
    await writeFile(source, 'replacement must remain');
    await expect(fixture.host.publish(source, destination)).rejects.toMatchObject({
        code: ConnectorHostErrorCode.AlreadyExists,
        definitive: true,
    });
    expect(await readFile(source, 'utf8')).toBe('replacement must remain');
    expect(await readFile(destination, 'utf8')).toBe('complete publication');
    fixture.allowed = false;
    await expect(fixture.host.publish(source, 'refused.bin')).rejects.toThrow('revoked');
    await expect(stat(join(fixture.directory, 'refused.bin'))).rejects.toThrow();
});

it('a post-publication cleanup failure retains both real paths and reports uncertainty without retrying', async (): Promise<void> => {
    await using fixture: HostWorkspaceFixture = await HostWorkspaceFixture.create();
    const source: string = join(fixture.directory, 'stage.bin');
    const destination: string = join(fixture.directory, 'final.bin');
    await writeFile(source, 'installed bytes');
    faults.source = source;
    try {
        const publication: Promise<void> = fixture.host.publish(source, destination);
        await expect(publication).rejects.toThrow('original source cleanup is unconfirmed');
        await expect(publication).rejects.not.toBeInstanceOf(HostOperationError);
        expect(await readFile(source, 'utf8')).toBe('installed bytes');
        expect(await readFile(destination, 'utf8')).toBe('installed bytes');
        expect((await stat(source, { bigint: true })).ino).toBe(
            (await stat(destination, { bigint: true })).ino,
        );
    } finally {
        faults.source = null;
    }
});

it.skipIf(process.platform === 'win32')(
    'publication refuses nonregular and symlink sources while stat following remains explicit',
    async (): Promise<void> => {
        await using fixture: HostWorkspaceFixture = await HostWorkspaceFixture.create();
        const source: string = join(fixture.directory, 'source.bin');
        await writeFile(source, 'target bytes');
        await symlink(source, join(fixture.directory, 'symbolic.bin'));
        expect(await fixture.host.stat('symbolic.bin')).toMatchObject({
            kind: HostFileKind.Symlink,
        });
        expect(await fixture.host.stat('symbolic.bin', true)).toMatchObject({
            kind: HostFileKind.File,
            size: 12n,
        });
        await expect(fixture.host.publish('symbolic.bin', 'refused.bin')).rejects.toThrow(
            'non-symlink',
        );
        await expect(fixture.host.publish('.', 'refused-directory')).rejects.toThrow('non-symlink');
        await expect(stat(join(fixture.directory, 'refused.bin'))).rejects.toThrow();
        expect(await readFile(source, 'utf8')).toBe('target bytes');
    },
);

it('host upload verifies staged bytes and never replaces a name created at commit', async (): Promise<void> => {
    await using fixture: HostWorkspaceFixture = await HostWorkspaceFixture.create();
    const destination: string = join(fixture.directory, 'result');
    const bytes: Buffer<ArrayBuffer> = Buffer.from('original');
    const receive = async (change: boolean): Promise<void> => {
        const target: HostFileReceive = await HostFileReceive.prepare(destination, {
            size: bytes.length.toString(),
            sha256: createHash('sha256').update(bytes).digest('hex'),
        });
        await target.receive(
            {
                open: async (): Promise<void> => {
                    await expect(stat(destination)).rejects.toMatchObject({ code: 'ENOENT' });
                },
                chunks: (async function* (): AsyncGenerator<Buffer<ArrayBuffer>, void> {
                    yield bytes;
                    if (change) {
                        const files: string[] = await readdir(fixture.directory);
                        expect(files).toHaveLength(1);
                        await writeFile(
                            join(fixture.directory, files[0]),
                            Buffer.alloc(bytes.length),
                        );
                    }
                })(),
                commit: async (): Promise<void> => {
                    expect(change).toBe(false);
                    await writeFile(destination, 'other writer', { flag: 'wx' });
                },
            },
            new AbortController().signal,
        );
    };
    await expect(receive(true)).rejects.toThrow('changed before publication');
    expect(await readdir(fixture.directory)).toEqual([]);
    await expect(receive(false)).rejects.toBeInstanceOf(ConnectorUploadConflict);
    expect(await readdir(fixture.directory)).toEqual(['result']);
    expect(await readFile(destination, 'utf8')).toBe('other writer');
});

it('a replacement needs the approved contents, swaps the whole file and keeps its permissions', async (): Promise<void> => {
    await using fixture: HostWorkspaceFixture = await HostWorkspaceFixture.create();
    const destination: string = join(fixture.directory, 'saved');
    const digest = (text: string): string => createHash('sha256').update(text).digest('hex');
    const save = async (from: string, to: string, during?: string): Promise<void> => {
        const target: HostFileReceive = await HostFileReceive.prepare(destination, {
            size: to.length.toString(),
            sha256: digest(to),
            replaces: digest(from),
        });
        await target.receive(
            {
                open: (): Promise<void> => Promise.resolve(),
                chunks: (async function* (): AsyncGenerator<Buffer<ArrayBuffer>, void> {
                    yield Buffer.from(to);
                    expect(await readFile(destination, 'utf8')).toBe(from);
                    if (during !== undefined) {
                        await writeFile(destination, during);
                    }
                })(),
                commit: (): Promise<void> => Promise.resolve(),
            },
            new AbortController().signal,
        );
    };
    const changed: object = { reason: ConnectorFileDownloadFailure.Changed };
    await expect(save('missing', 'new')).rejects.toMatchObject(changed);
    await writeFile(destination, 'first', { mode: 0o640 });
    await save('first', 'second');
    expect(await readFile(destination, 'utf8')).toBe('second');
    if (process.platform !== 'win32') {
        expect((await stat(destination)).mode & 0o777).toBe(0o640);
    }
    if (process.getuid?.() === 0) {
        await chown(destination, 65534, 65534);
        await chmod(destination, 0o6755);
        await save('second', 'first');
        const { uid, gid, mode }: Stats = await stat(destination);
        expect([uid, gid, mode & 0o7777]).toEqual([65534, 65534, 0o6755]);
        await save('first', 'second');
    }
    await expect(save('first', 'third')).rejects.toMatchObject(changed);
    const present: object = { reason: ConnectorFileDownloadFailure.Present };
    await expect(save('first', 'second')).rejects.toMatchObject(present);
    await expect(save('second', 'third', 'third')).rejects.toMatchObject(present);
    expect(await readFile(destination, 'utf8')).toBe('third');
    await writeFile(destination, 'second');
    await expect(save('second', 'third', 'edited here')).rejects.toMatchObject(changed);
    expect(await readFile(destination, 'utf8')).toBe('edited here');
    expect(await readdir(fixture.directory)).toEqual(['saved']);
});
