// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import { readFile } from 'node:fs/promises';
import { expect, it } from 'vitest';
import { ConnectorLinkFailure } from 'nerva-connector-protocol/protocol/ConnectorLink.js';
import { desktopFailure } from '../src/desktop/ConnectorDesktopFailure.js';
import { ConnectorPairRejected } from '../src/runtime/ConnectorPairClient.js';
import { ConnectorStartupStage } from '../src/runtime/ConnectorStartup.js';
import {
    WindowsStateError,
    WindowsStateOperation,
    WindowsStateFailure,
} from '../src/windows/WindowsStateProtocol.js';

it('keeps system codes from a nested real filesystem failure without its path or untrusted text', async (): Promise<void> => {
    let cause: unknown;
    try {
        await readFile(new URL('./missing-private-file-4581', import.meta.url));
    } catch (caught: unknown) {
        cause = caught;
    }
    const privateText: string = 'https://private.example/AAA-123 token=secret';
    const network: Error = Object.assign(new Error(privateText), {
        code: 'ECONNRESET',
        syscall: 'connect',
        statusCode: 503,
        reason: privateText,
    });
    const outer: Error = new Error('Connector pairing response violates its contract', {
        cause: new AggregateError([network, new AggregateError([cause])], privateText),
    });
    const result: string = desktopFailure(outer, 'Failed', ConnectorStartupStage.Verification);
    for (const part of [
        outer.message,
        ConnectorStartupStage.Verification,
        'ENOENT',
        'open',
        'errno ',
        'ECONNRESET',
        'connect',
        'HTTP 503',
    ]) {
        expect(result).toContain(part);
    }
    expect(result).not.toMatch(/\/|private|4581|secret|AAA-123/u);
});

it('explains a structured Windows check and exact failing operation', (): void => {
    const native: WindowsStateError = new WindowsStateError(
        WindowsStateFailure.Untrusted,
        'connector-state/access-denied',
        WindowsStateOperation.Open,
        'NTSTATUS 0xC0000022',
    );
    const result: string = desktopFailure(native, 'Failed');
    for (const part of [
        'untrusted',
        'operation open',
        'NTSTATUS 0xC0000022',
        'connector-state/access-denied',
        'EACCES',
    ]) {
        expect(result).toContain(part);
    }
});

it('limits cycles and rejects interpolated text, invented codes and unverified server detail', (): void => {
    const rejected: ConnectorPairRejected = new ConnectorPairRejected(
        ConnectorLinkFailure.Conflict,
    );
    const unsafe: Error = Object.assign(
        new Error('Connector pairing authority proof rejected secret'),
        { code: 'ERR_TLS_TOKEN_SUPER_SECRET', syscall: 'private', cause: rejected },
    );
    rejected.cause = unsafe;
    const details: string = desktopFailure(
        unsafe,
        'Failed',
        ConnectorStartupStage.Rejected,
        'Pairing',
        403,
    );
    expect(details).toContain('Pairing response conflict');
    expect(details).toContain('HTTP 403');
    expect(details).not.toMatch(/private|secret|TOKEN/iu);
    expect(
        desktopFailure(
            new AggregateError(
                Array.from(
                    { length: 100 },
                    (): Error => new WindowsStateError(WindowsStateFailure.Stopped),
                ),
            ),
            'Failed',
        ).length,
    ).toBeLessThanOrEqual(2000);
});
