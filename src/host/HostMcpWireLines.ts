// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

/** Bounded, incremental private transport input. Each complete line owns exactly one message. */
export class HostMcpWireLines {
    public static readonly maximum: number = 1048576;

    public static async *read(
        source: AsyncIterable<unknown>,
        maximumBytes: number = this.maximum,
    ): AsyncGenerator<string, void, undefined> {
        if (
            !Number.isSafeInteger(maximumBytes) ||
            maximumBytes <= 0 ||
            maximumBytes > this.maximum
        ) {
            throw new Error('Invalid pipe input limit');
        }
        const decoder: TextDecoder = new TextDecoder('utf-8', { fatal: true });
        // Complete lines decode in-place. Fragments share a bounded scratch buffer so even
        // one-byte reads cannot retain a list of their (potentially much larger) backing buffers.
        let scratch: Buffer | null = null;
        let size: number = 0;
        for await (const raw of source) {
            if (!Buffer.isBuffer(raw)) {
                throw new Error('Invalid MCP bridge input bytes');
            }
            let offset: number = 0;
            while (offset < raw.length) {
                const newline: number = raw.indexOf(10, offset);
                const end: number = newline === -1 ? raw.length : newline;
                const next: number = size + end - offset;
                if (next > maximumBytes) {
                    throw new Error('MCP bridge input exceeded its byte limit');
                }
                if (size === 0 && newline !== -1) {
                    yield decoder.decode(raw.subarray(offset, end));
                } else {
                    if (scratch === null || next > scratch.length) {
                        const capacity: number = Math.min(
                            maximumBytes,
                            Math.max(next, (scratch?.length ?? 128) * 2),
                        );
                        const expanded: Buffer = Buffer.allocUnsafe(capacity);
                        scratch?.copy(expanded, 0, 0, size);
                        scratch = expanded;
                    }
                    raw.copy(scratch, size, offset, end);
                    size = next;
                    if (newline !== -1) {
                        yield decoder.decode(scratch.subarray(0, size));
                        size = 0;
                    }
                }
                offset = end + 1;
            }
        }
        if (size !== 0) {
            throw new Error('MCP bridge input ended mid-message');
        }
    }
}
