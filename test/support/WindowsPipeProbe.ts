// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { ConnectorUpdateStatus } from '../../src/update/ConnectorUpdateMessage.js';
import { WindowsUpdatePipe } from '../../src/windows/WindowsUpdatePipe.js';

/** Talks through the console's own pipe class to the compiled supervisor pipe of the fixture program. */
export class WindowsPipeProbe {
    /**
     * Asks for a check and releases the update that waits.
     *
     * @param executable - The compiled fixture
     * @param expected - The process id the fixture accepts
     * @returns The statuses received up to the installation, or `closed` when the pipe refused this process
     */
    public static async run(executable: string, expected: number): Promise<string> {
        const child: ChildProcessWithoutNullStreams = spawn(executable, [expected.toString()]);
        const exited: PromiseWithResolvers<undefined> = Promise.withResolvers<undefined>();
        child.once('close', (): void => exited.resolve(undefined));
        const result: PromiseWithResolvers<string> = Promise.withResolvers<string>();
        const token: PromiseWithResolvers<string> = Promise.withResolvers<string>();
        let output: string = '';
        child.stderr.resume();
        child.stdout.setEncoding('utf8');
        child.stdout.on('data', (text: string): void => {
            output += text;
            const named: string | undefined = /^pipe=([a-f0-9]{32})\r?$/mu.exec(output)?.[1];
            if (named !== undefined) {
                token.resolve(named);
            }
        });
        child.once('error', token.reject);
        try {
            const received: ConnectorUpdateStatus[] = [];
            using pipe: WindowsUpdatePipe = new WindowsUpdatePipe(
                '\\\\.\\pipe\\nerva-connector-update-' + (await token.promise),
                {
                    received: (status: ConnectorUpdateStatus): void => {
                        received.push(status);
                        if (status === ConnectorUpdateStatus.Waiting) {
                            pipe.send(ConnectorUpdateStatus.Free, (): void => undefined);
                        } else if (status === ConnectorUpdateStatus.Installing) {
                            result.resolve(received.join(' '));
                        }
                    },
                    closed: (): void => result.resolve('closed'),
                },
            );
            pipe.send(ConnectorUpdateStatus.Check, (): void => undefined);
            return await result.promise;
        } finally {
            child.kill();
            await exited.promise;
        }
    }
}
