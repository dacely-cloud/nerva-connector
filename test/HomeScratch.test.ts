// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import { spawn, spawnSync, type ChildProcess, type SpawnSyncReturns } from 'node:child_process';
import type { BigIntStats } from 'node:fs';
import { lstat, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { expect, it } from 'vitest';
import { HomeScratch } from './support/HomeScratch.js';

it('creates owned folders and fresh paths below one per-repository parent in home', async (): Promise<void> => {
    const directory: string = await HomeScratch.create('home-scratch-test');
    try {
        expect(HomeScratch.parent).toBe(join(homedir(), '.nerva-test', 'nerva-connector'));
        expect(dirname(directory)).toBe(HomeScratch.parent);
        expect(basename(directory)).toMatch(
            new RegExp('^home-scratch-test-' + String(process.pid) + '-[A-Za-z0-9]{6}$', 'u'),
        );
        const fresh: string = await HomeScratch.path('home-scratch-test');
        expect(dirname(fresh)).toBe(HomeScratch.parent);
        expect(basename(fresh)).toMatch(
            new RegExp('^home-scratch-test-' + String(process.pid) + '-[0-9a-f]{16}$', 'u'),
        );
        await expect(lstat(fresh)).rejects.toMatchObject({ code: 'ENOENT' });
        if (process.platform !== 'win32') {
            for (const path of [dirname(HomeScratch.parent), HomeScratch.parent, directory]) {
                const status: BigIntStats = await lstat(path, { bigint: true });
                expect(status.isDirectory()).toBe(true);
                expect(status.mode & 0o777n).toBe(0o700n);
            }
        }
        await expect(HomeScratch.create('../escape')).rejects.toThrow();
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
});

it('sweeps folders of exited owners and keeps live owners and unowned entries', async (): Promise<void> => {
    const exited: SpawnSyncReturns<Buffer> = spawnSync(process.execPath, ['-e', '']);
    expect(exited.status).toBe(0);
    const live: ChildProcess = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
        stdio: 'ignore',
    });
    const created: string[] = [];
    try {
        expect(live.pid).toBeTypeOf('number');
        const first: string = await HomeScratch.create('home-scratch-test');
        created.push(first);
        const dead: string = join(
            HomeScratch.parent,
            'home-scratch-test-' + String(exited.pid) + '-Dead01',
        );
        const kept: string = join(
            HomeScratch.parent,
            'home-scratch-test-' + String(live.pid) + '-Live01',
        );
        const unowned: string = join(HomeScratch.parent, 'home-scratch-test-unowned');
        for (const path of [dead, kept, unowned]) {
            created.push(path);
            await mkdir(join(path, 'nested'), { recursive: true, mode: 0o700 });
            await writeFile(join(path, 'nested', 'file'), 'fixture', { mode: 0o600, flag: 'wx' });
        }
        created.push(await HomeScratch.create('home-scratch-test'));
        const names: readonly string[] = await readdir(HomeScratch.parent);
        expect(names).not.toContain(basename(dead));
        expect(names).toContain(basename(kept));
        expect(names).toContain(basename(unowned));
        expect(names).toContain(basename(first));
    } finally {
        live.kill('SIGKILL');
        for (const path of created) {
            await rm(path, { recursive: true, force: true });
        }
    }
});
