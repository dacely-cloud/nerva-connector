// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import { expect, it } from 'vitest';
import { HostReplyLines } from '../src/host/HostReplyLines.js';

it('expects one answer line per complete JSON-RPC request and at least one for any other input', (): void => {
    const line = (value: unknown): string => JSON.stringify(value) + '\n';
    expect(
        HostReplyLines.expected(
            Buffer.from(
                line({ jsonrpc: '2.0', id: 1, method: 'server/discover' }) +
                    line({ jsonrpc: '2.0', id: 'b', method: 'tools/list' }),
            ),
        ),
    ).toBe(2);
    expect(
        HostReplyLines.expected(
            Buffer.from(
                line({ jsonrpc: '2.0', method: 'notifications/initialized' }) +
                    line({ jsonrpc: '2.0', id: 4, result: {} }) +
                    line({ jsonrpc: '2.0', id: 5, method: 'tools/call' }) +
                    '{"jsonrpc":"2.0","id":6,"method":"tools/list"}',
            ),
        ),
    ).toBe(1);
    expect(HostReplyLines.expected(Buffer.from('Content-Length: 2\r\n\r\n{}'))).toBe(1);
    expect(HostReplyLines.expected(Buffer.from('not json\n[1]\n{broken\n'))).toBe(1);
    expect(HostReplyLines.expected(Buffer.alloc(0))).toBe(1);
});

it('counts complete output lines up to the expected number', (): void => {
    expect(HostReplyLines.complete(Buffer.from('a\nb'), 2)).toBe(false);
    expect(HostReplyLines.complete(Buffer.from('a\nb\n'), 2)).toBe(true);
    expect(HostReplyLines.complete(Buffer.from('a\n\n\n'), 1)).toBe(true);
    expect(HostReplyLines.complete(Buffer.alloc(0), 1)).toBe(false);
});
