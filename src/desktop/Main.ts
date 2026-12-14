// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import {
    ConnectorNodeRuntime,
    ConnectorRuntimeUnsupported,
} from '../networking/ConnectorNodeRuntime.js';
import { ConnectorCloudConfiguration } from '../runtime/ConnectorCloudConfiguration.js';
import { ConnectorPrivateDirectory } from '../runtime/ConnectorPrivateDirectory.js';
import { WindowsStateOwner } from '../windows/WindowsStateOwner.js';
import { desktopFailure } from './ConnectorDesktopFailure.js';
import { DesktopState, type DesktopSnapshot } from './ConnectorDesktopProtocol.js';
import { ConnectorDesktop } from './ConnectorDesktop.js';

/** Fixed codes let the native shell explain a failure before the first snapshot without reading diagnostics. */
const DesktopExit = {
    Failure: 1,
    UnsupportedRuntime: 2,
    InvalidPipes: 3,
    StorageUnavailable: 4,
    AlreadyRunning: 5,
} as const;

/** The bundled sidecar accepts only inherited pipes from the desktop shell. */
async function start(signal: AbortSignal): Promise<void> {
    ConnectorNodeRuntime.assertCurrent();
    if (
        process.argv.length !== 3 ||
        process.argv[2] !== 'desktop' ||
        process.stdin.isTTY ||
        process.stdout.isTTY
    ) {
        process.exitCode = DesktopExit.InvalidPipes;
        return;
    }
    let directory: string;
    try {
        directory = await ConnectorCloudConfiguration.defaultDirectory();
    } catch (caught: unknown) {
        const snapshot: DesktopSnapshot = {
            state: DesktopState.Error,
            name: '',
            folder: '',
            activity: [],
            enabled: false,
            environmentId: null,
            code: null,
            expiresAtMs: null,
            error: desktopFailure(
                caught,
                'Connector could not open private storage.',
                null,
                'Locating the Connector storage folder',
            ),
        };
        if (process.stdout.writable) {
            process.stdout.once('error', (): void => {
                /* The shell has already closed. */
            });
            process.stdout.write(JSON.stringify(snapshot) + '\n');
        }
        process.exitCode = ConnectorPrivateDirectory.isBusy(caught)
            ? DesktopExit.AlreadyRunning
            : DesktopExit.StorageUnavailable;
        return;
    }
    await ConnectorDesktop.run(process.stdin, process.stdout, signal, directory);
}

const stop: AbortController = new AbortController();
process.once('SIGINT', (): void => stop.abort());
process.once('SIGTERM', (): void => stop.abort());
try {
    await start(stop.signal);
} catch (caught: unknown) {
    process.exitCode =
        caught instanceof ConnectorRuntimeUnsupported
            ? DesktopExit.UnsupportedRuntime
            : DesktopExit.Failure;
} finally {
    await WindowsStateOwner.close();
}
