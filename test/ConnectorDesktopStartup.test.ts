// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, expect, it, vi, type MockInstance } from 'vitest';

/** Preserve the test worker's signal handlers, stdio, and exit status while executing the real entry point. */
class DesktopProcess extends EventEmitter {
    public readonly argv: string[] = ['node', 'connector.mjs', 'desktop'];
    public readonly versions: NodeJS.ProcessVersions = process.versions;
    public readonly stdin: PassThrough = new PassThrough();
    public readonly stdout: PassThrough = new PassThrough();
    public readonly stderr: PassThrough = new PassThrough();
    public exitCode: number = 0;
}

afterEach((): void => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

it.each([0, 1, 2, 3, 4, 5])(
    'returns desktop exit code %i without exposing diagnostics',
    async (code: number): Promise<void> => {
        vi.resetModules();
        const { ConnectorDesktop }: typeof import('../src/desktop/ConnectorDesktop.js') =
            await import('../src/desktop/ConnectorDesktop.js');
        const { ConnectorNodeRuntime }: typeof import('../src/networking/ConnectorNodeRuntime.js') =
            await import('../src/networking/ConnectorNodeRuntime.js');
        const {
            ConnectorCloudConfiguration,
        }: typeof import('../src/runtime/ConnectorCloudConfiguration.js') =
            await import('../src/runtime/ConnectorCloudConfiguration.js');
        const {
            WindowsStateError,
            WindowsStateFailure,
        }: typeof import('../src/windows/WindowsStateProtocol.js') =
            await import('../src/windows/WindowsStateProtocol.js');
        const shell: DesktopProcess = new DesktopProcess();
        const directory: MockInstance<typeof ConnectorCloudConfiguration.defaultDirectory> = vi
            .spyOn(ConnectorCloudConfiguration, 'defaultDirectory')
            .mockResolvedValue('/fixture');
        const run: MockInstance<typeof ConnectorDesktop.run> = vi
            .spyOn(ConnectorDesktop, 'run')
            .mockResolvedValue(undefined);
        if (code === 1) {
            run.mockRejectedValue(new Error('sensitive'));
        } else if (code === 2) {
            vi.spyOn(ConnectorNodeRuntime, 'assertCurrent').mockImplementation((): void =>
                ConnectorNodeRuntime.validate('0.0.0', '0.0.0'),
            );
        } else if (code === 3) {
            shell.argv.pop();
        } else if (code === 4 || code === 5) {
            directory.mockRejectedValue(
                new WindowsStateError(
                    code === 4 ? WindowsStateFailure.HelperMissing : WindowsStateFailure.Busy,
                ),
            );
        }
        vi.stubGlobal('process', shell);
        await import('../src/desktop/Main.js');
        expect(shell.exitCode).toBe(code);
        if (code === 4 || code === 5) {
            const output: unknown = shell.stdout.read();
            if (!Buffer.isBuffer(output)) {
                throw new Error('Missing initial failure snapshot');
            }
            const snapshot: unknown = JSON.parse(output.toString('utf8'));
            expect(snapshot).toMatchObject({
                state: 'error',
                name: '',
                folder: '',
                enabled: false,
                environmentId: null,
                code: null,
                expiresAtMs: null,
                activity: [],
            });
            expect(output.toString('utf8')).toContain(code === 4 ? 'helper-missing' : 'busy');
        } else {
            expect(shell.stdout.readableLength).toBe(0);
        }
        expect(shell.stderr.readableLength).toBe(0);
        expect(run).toHaveBeenCalledTimes(code <= 1 ? 1 : 0);
    },
);
