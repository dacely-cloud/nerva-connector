// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import { Readable } from 'node:stream';
import { it, type TestContext } from 'vitest';
import { DesktopFrameBytes } from '../src/desktop/ConnectorDesktopProtocol.js';
import { HostMcpWireLines } from '../src/host/HostMcpWireLines.js';

/** Measure frame decoding and verify identical contents and counts for both common and fragmented input. */
it('measures the desktop pipe under batched and fragmented reads', async ({
    bench,
}: TestContext): Promise<void> => {
    const status = '{"action":"status"}';
    const batch: readonly Buffer[] = [Buffer.from((status + '\n').repeat(1024))];
    const split: readonly Buffer[] = [Buffer.from('{"action"'), Buffer.from(':"status"}\n')];
    const fragmented: readonly Buffer[] = [
        ...Array<Buffer>(4096).fill(Buffer.from('a')),
        Buffer.from('\n'),
    ];
    const padded: string = 'a'.repeat(4096);
    async function decode(
        chunks: readonly Buffer[],
        expected: string,
        frames: number,
    ): Promise<void> {
        let count: number = 0;
        for await (const message of HostMcpWireLines.read(
            Readable.from(chunks),
            DesktopFrameBytes,
        )) {
            if (message !== expected) {
                throw new Error('Frame content changed');
            }
            count++;
        }
        if (count !== frames) {
            throw new Error('Frame count changed');
        }
    }
    await bench('1024 complete requests', (): Promise<void> => decode(batch, status, 1024)).run({
        time: 500,
        warmupTime: 100,
    });
    await bench('request split across two reads', (): Promise<void> =>
        decode(split, status, 1),
    ).run({ time: 500, warmupTime: 100 });
    await bench('4096 single-byte fragments', (): Promise<void> =>
        decode(fragmented, padded, 1),
    ).run({ time: 500, warmupTime: 100 });
});
