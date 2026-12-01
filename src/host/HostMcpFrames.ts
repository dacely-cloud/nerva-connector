// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import type { HostJsonObject, HostJsonValue } from './HostMcpProtocol.js';

/** JSON-RPC identifiers retain their original type on the caller's private stream. */
export type HostMcpId = string | number;

/** Only JSON.parse output is passed here. Nested values are already JSON by construction. */
export function mcpRecord(value: unknown): value is HostJsonObject {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function mcpId(value: HostJsonValue | undefined): value is HostMcpId {
    return typeof value === 'string' || (typeof value === 'number' && Number.isSafeInteger(value));
}

/** Incremental framing for one MCP direction. A split UTF-8 sequence is decoded only after LF. */
export class HostMcpFrames {
    /** Matches the MCP client's largest stdio frame; an unfinished line cannot grow indefinitely. */
    public static readonly maximumBytes: number = 32 * 1024 * 1024;
    static readonly #decoder: TextDecoder = new TextDecoder('utf-8', { fatal: true });
    #buffer: Buffer = Buffer.alloc(0);
    #length: number = 0;

    public *read(bytes: Buffer): Generator<HostJsonObject> {
        let offset: number = 0;
        while (offset < bytes.length) {
            const newline: number = bytes.indexOf(10, offset);
            const part: Buffer = bytes.subarray(offset, newline === -1 ? bytes.length : newline);
            if (part.length + this.#length > HostMcpFrames.maximumBytes) {
                throw new Error('MCP frame exceeds the retained stream size');
            }
            let line: Buffer = part;
            if (newline === -1 || this.#length !== 0) {
                const size: number = part.length + this.#length;
                if (size > this.#buffer.length) {
                    const capacity: number = Math.min(
                        HostMcpFrames.maximumBytes,
                        Math.max(256, 2 * this.#buffer.length, size),
                    );
                    const grown: Buffer = Buffer.allocUnsafe(capacity);
                    this.#buffer.copy(grown, 0, 0, this.#length);
                    this.#buffer = grown;
                }
                part.copy(this.#buffer, this.#length);
                this.#length = size;
                if (newline === -1) {
                    return;
                }
                line = this.#buffer.subarray(0, size);
                this.#length = 0;
            }
            offset = newline + 1;
            if (line.length === 0) {
                continue;
            }
            const packet: unknown = JSON.parse(HostMcpFrames.#decoder.decode(line));
            if (!mcpRecord(packet) || packet['jsonrpc'] !== '2.0') {
                throw new Error('Invalid MCP message');
            }
            yield packet;
        }
    }

    public static bytes(packet: HostJsonObject): Buffer {
        return Buffer.from(JSON.stringify(packet) + '\n');
    }
}
