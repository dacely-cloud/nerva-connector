// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import { ConnectorNodeRuntime } from '../networking/ConnectorNodeRuntime.js';
import { WindowsStateOwner } from '../windows/WindowsStateOwner.js';
import { ConnectorDesktop } from './ConnectorDesktop.js';

/** The bundled sidecar accepts only inherited pipes from the desktop shell. */
const stop: AbortController = new AbortController();
process.once('SIGINT', (): void => stop.abort());
process.once('SIGTERM', (): void => stop.abort());
try {
    ConnectorNodeRuntime.assertCurrent();
    if (
        process.argv.length !== 3 ||
        process.argv[2] !== 'desktop' ||
        process.stdin.isTTY ||
        process.stdout.isTTY
    ) {
        throw new Error('Desktop requires private pipes');
    }
    await ConnectorDesktop.run(process.stdin, process.stdout, stop.signal);
} catch {
    process.exitCode = 1;
} finally {
    await WindowsStateOwner.close();
}
