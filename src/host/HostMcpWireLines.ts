// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

/** Bounded, incremental private transport input. Each complete line owns exactly one message. */
export class HostMcpWireLines {
    public static readonly maximum: number = 1048576;

    public static async *read(
        source: AsyncIterable<unknown>,
    ): AsyncGenerator<string, void, undefined> {
        const decoder: TextDecoder = new TextDecoder('utf-8', { fatal: true });
        const parts: Buffer[] = [];
        let size: number = 0;
        for await (const raw of source) {
            if (!Buffer.isBuffer(raw)) {
                throw new Error('Invalid MCP bridge input bytes');
            }
            let offset: number = 0;
            while (offset < raw.length) {
                const newline: number = raw.indexOf(10, offset);
                const end: number = newline === -1 ? raw.length : newline;
                const part: Buffer = raw.subarray(offset, end);
                size += part.length;
                if (size > this.maximum) {
                    throw new Error('MCP bridge input exceeded its byte limit');
                }
                parts.push(part);
                if (newline !== -1) {
                    yield decoder.decode(parts.length === 1 ? part : Buffer.concat(parts, size));
                    parts.length = 0;
                    size = 0;
                }
                offset = end + 1;
            }
        }
        if (size !== 0) {
            throw new Error('MCP bridge input ended mid-message');
        }
    }
}
