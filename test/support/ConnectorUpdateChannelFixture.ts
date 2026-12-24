// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import { ConnectorUpdateChannel } from '../../src/cli/ConnectorUpdateChannel.js';

/** A fixed probe contains only the console's sanitized public update rows. */
interface ConnectorUpdateProbe {
    readonly rows: readonly string[];
}

const completed: PromiseWithResolvers<undefined> = Promise.withResolvers<undefined>();
const deadline: NodeJS.Timeout = setTimeout((): void => {
    process.exitCode = 1;
    process.disconnect?.();
    completed.resolve(undefined);
}, 5000);
using channel: ConnectorUpdateChannel = new ConnectorUpdateChannel({
    report: (rows: readonly string[]): void => {
        if (rows.includes('Nerva Connector is up to date.')) {
            const probe: ConnectorUpdateProbe = { rows };
            process.send?.(probe, (): void => process.disconnect?.());
        }
    },
    waiting: (): void => undefined,
    release: (): void => undefined,
    resume: (): void => undefined,
    closed: (): void => {
        clearTimeout(deadline);
        process.stdout.write('channel-closed\n');
        completed.resolve(undefined);
    },
});
channel.check();
await completed.promise;
