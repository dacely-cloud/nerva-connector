// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import { execFile } from 'node:child_process';
import type { BigIntStats } from 'node:fs';
import { chmod, chown, lstat, mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ConnectorInstallerPaths } from '../src/install/ConnectorInstallerPaths.js';
import { LinuxPrivateGroup } from '../src/local/LinuxPrivateGroup.js';
import { ProtectedFiles } from '../src/local/ProtectedFiles.js';
import { ConnectorUpdatePaths } from '../src/update/ConnectorUpdatePaths.js';
import { HomeScratch } from './support/HomeScratch.js';

/** A Debian-style account list: `dev` and `ana` each have a private group, and both share `users`. */
const passwd: string = [
    'root:x:0:0:root:/root:/bin/bash',
    'dev:x:1000:1000:Dev,,,:/home/dev:/bin/bash',
    'ana:x:1001:1001::/home/ana:/bin/sh',
    '',
].join('\n');
const group: string = ['root:x:0:', 'users:x:100:dev,ana', 'dev:x:1000:', 'ana:x:1001:', ''].join(
    '\n',
);

/** Writes one pair of account databases and reports how the private-group rule judges it. */
async function decide(
    directory: string,
    passwdText: string,
    groupText: string,
    uid: bigint,
    gid: bigint,
): Promise<boolean> {
    await writeFile(join(directory, 'passwd'), passwdText);
    await writeFile(join(directory, 'group'), groupText);
    return await new LinuxPrivateGroup({
        passwd: join(directory, 'passwd'),
        group: join(directory, 'group'),
    }).owns(uid, gid);
}

/** The same folder status as seen by account 1000 in group 1000, with the given mode bits. */
function owned(status: BigIntStats, mode: bigint): BigIntStats {
    return Object.assign(Object.create(status) as BigIntStats, { uid: 1000n, gid: 1000n, mode });
}

describe('Linux user private groups', (): void => {
    let directory: string = '';
    beforeAll(async (): Promise<void> => {
        directory = await HomeScratch.create('private-group');
    });
    afterAll(async (): Promise<void> => {
        await rm(directory, { recursive: true, force: true });
    });

    it('accepts the account’s own same-named primary group with no other member', async (): Promise<void> => {
        await expect(decide(directory, passwd, group, 1000n, 1000n)).resolves.toBe(true);
        await expect(
            decide(directory, passwd, group.replace('dev:x:1000:', 'dev:x:1000:dev'), 1000n, 1000n),
        ).resolves.toBe(true);
    });

    it('refuses shared, foreign, renamed, duplicated and imported groups', async (): Promise<void> => {
        const refused: readonly (readonly [string, string, bigint, bigint])[] = [
            [passwd, group, 1000n, 100n],
            [passwd, group, 1000n, 1001n],
            [passwd, group.replace('dev:x:1000:', 'dev:x:1000:ana'), 1000n, 1000n],
            [passwd, group.replace('dev:x:1000:', 'staff:x:1000:'), 1000n, 1000n],
            [passwd, group + 'extra:x:1000:\n', 1000n, 1000n],
            [passwd + 'svc:x:999:1000::/:/usr/sbin/nologin\n', group, 1000n, 1000n],
            [passwd.replace('dev:x:1000:1000', 'dev:x:1000:100'), group, 1000n, 1000n],
            [passwd, group + '+@nis\n', 1000n, 1000n],
            [passwd + '+\n', group, 1000n, 1000n],
            [passwd + 'broken:x:12\n', group, 1000n, 1000n],
            [passwd, group + 'broken:x:abc:\n', 1000n, 1000n],
            [passwd, group, 4242n, 4242n],
        ];
        for (const [passwdText, groupText, uid, gid] of refused) {
            await expect(decide(directory, passwdText, groupText, uid, gid)).resolves.toBe(false);
        }
    });

    it('refuses when an account database is missing and rereads a changed database', async (): Promise<void> => {
        const files: LinuxPrivateGroup = new LinuxPrivateGroup({
            passwd: join(directory, 'passwd'),
            group: join(directory, 'missing-group'),
        });
        await writeFile(join(directory, 'passwd'), passwd);
        await expect(files.owns(1000n, 1000n)).resolves.toBe(false);
        await writeFile(join(directory, 'missing-group'), group);
        await expect(files.owns(1000n, 1000n)).resolves.toBe(true);
        await writeFile(
            join(directory, 'missing-group'),
            group.replace('dev:x:1000:', 'dev:x:1000:ana'),
        );
        await expect(files.owns(1000n, 1000n)).resolves.toBe(false);
        await rm(join(directory, 'missing-group'));
    });

    it('trusts only a closed-to-others folder owned by the account in its private group', async (): Promise<void> => {
        await writeFile(join(directory, 'passwd'), passwd);
        await writeFile(join(directory, 'group'), group);
        const files: LinuxPrivateGroup = new LinuxPrivateGroup({
            passwd: join(directory, 'passwd'),
            group: join(directory, 'group'),
        });
        const folder: string = join(directory, 'folder');
        await mkdir(folder, { mode: 0o700 });
        try {
            await chmod(folder, 0o775);
            const status: BigIntStats = await lstat(folder, { bigint: true });
            await expect(files.trusts(status, status.uid, status.gid)).resolves.toBe(
                await files.owns(status.uid, status.gid),
            );
            const own: BigIntStats = owned(status, status.mode & ~0o002n);
            await expect(files.trusts(own, 1000n, 1000n)).resolves.toBe(true);
            await expect(
                files.trusts(owned(status, status.mode | 0o002n), 1000n, 1000n),
            ).resolves.toBe(false);
            await expect(files.trusts(own, 1001n, 1000n)).resolves.toBe(false);
            await expect(files.trusts(own, 1000n, 100n)).resolves.toBe(false);
        } finally {
            await rm(folder, { recursive: true, force: true });
        }
    });
});

describe.skipIf(process.platform !== 'linux')('group-writable ancestry on Linux', (): void => {
    const uid: bigint = BigInt(process.getuid?.() ?? -1);
    const gid: bigint = BigInt(process.getgid?.() ?? -1);
    const system: LinuxPrivateGroup = new LinuxPrivateGroup({
        passwd: '/etc/passwd',
        group: '/etc/group',
    });
    let directory: string = '';
    beforeAll(async (): Promise<void> => {
        directory = await HomeScratch.create('group-ancestry');
    });
    afterAll(async (): Promise<void> => {
        await rm(directory, { recursive: true, force: true });
    });

    /** Runs the installers' shared ancestry check against one folder. */
    async function installerAccepts(path: string): Promise<boolean> {
        const script: string = [
            'set -eu',
            'PATH=/usr/bin:/bin; export PATH',
            'fail() { echo "Nerva Connector: $*" >&2; exit 1; }',
            ...ConnectorInstallerPaths.definitions(),
            'ancestry "$1"',
        ].join('\n');
        try {
            await promisify(execFile)('/bin/sh', ['-c', script, 'ancestry', path], {
                timeout: 10000,
                maxBuffer: 65536,
            });
            return true;
        } catch (caught: unknown) {
            if (caught instanceof Error && 'stderr' in caught) {
                expect(String(caught.stderr)).toContain(path);
                return false;
            }
            throw caught;
        }
    }

    /** Whether the connector's own state and update checks accept one folder. */
    async function connectorAccepts(path: string): Promise<boolean> {
        const state: boolean = await ProtectedFiles.directory(path).then(
            (): boolean => true,
            (): boolean => false,
        );
        const update: boolean = await ConnectorUpdatePaths.directory(path).then(
            (): boolean => true,
            (): boolean => false,
        );
        expect(update).toBe(state);
        return state;
    }

    it('accepts a 775 folder in the account’s own private group exactly when the account files say so', async (): Promise<void> => {
        const folder: string = join(directory, 'local');
        await mkdir(join(folder, 'share'), { recursive: true, mode: 0o700 });
        await chmod(folder, 0o775);
        await chmod(join(folder, 'share'), 0o775);
        const expected: boolean = await system.owns(uid, gid);
        await expect(connectorAccepts(join(folder, 'share'))).resolves.toBe(expected);
        await expect(installerAccepts(join(folder, 'share'))).resolves.toBe(expected);
        await chmod(folder, 0o700);
        await chmod(join(folder, 'share'), 0o700);
        await expect(connectorAccepts(join(folder, 'share'))).resolves.toBe(true);
        await expect(installerAccepts(join(folder, 'share'))).resolves.toBe(true);
    });

    it('keeps a folder that holds secrets closed to its group while its parents use the private group', async (): Promise<void> => {
        const parent: string = join(directory, 'share');
        const state: string = join(parent, 'nerva-connector');
        await mkdir(state, { recursive: true, mode: 0o700 });
        await chmod(parent, 0o775);
        await writeFile(join(state, 'grant.json'), '{}\n', { mode: 0o600 });
        const read: () => Promise<boolean> = async (): Promise<boolean> =>
            await ProtectedFiles.readPrivate(join(state, 'grant.json'), 16).then(
                (): boolean => true,
                (): boolean => false,
            );
        await expect(read()).resolves.toBe(await system.owns(uid, gid));
        await chmod(state, 0o770);
        await expect(read()).resolves.toBe(false);
        await expect(connectorAccepts(state)).resolves.toBe(await system.owns(uid, gid));
    });

    it('refuses world-writable folders even in the private group', async (): Promise<void> => {
        const folder: string = join(directory, 'open');
        await mkdir(folder, { mode: 0o700 });
        await chmod(folder, 0o777);
        await expect(connectorAccepts(folder)).resolves.toBe(false);
        await expect(installerAccepts(folder)).resolves.toBe(false);
        await chmod(folder, 0o1777);
        await expect(connectorAccepts(folder)).resolves.toBe(false);
        await expect(installerAccepts(folder)).resolves.toBe(false);
    });

    it.runIf(uid === 0n)(
        'refuses a group-writable folder whose group is not the account’s private group',
        async (): Promise<void> => {
            const folder: string = join(directory, 'shared');
            await mkdir(folder, { mode: 0o700 });
            await chown(folder, 0, 1);
            await chmod(folder, 0o770);
            await expect(connectorAccepts(folder)).resolves.toBe(false);
            await expect(installerAccepts(folder)).resolves.toBe(false);
        },
    );
});
