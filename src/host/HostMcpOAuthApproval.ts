// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import type { Readable } from 'node:stream';
import { ExecutionMachineBoundary as Boundary } from 'nerva-connector-protocol/execution/ExecutionMachineBoundary.js';
import { McpOAuthClientAuth } from 'nerva-connector-protocol/protocol/McpConfigOAuth.js';
import { HostMcpOAuthOptions } from './HostMcpOAuthOptions.js';

export type HostMcpOAuthSecretMethod = Exclude<
    McpOAuthClientAuth,
    typeof McpOAuthClientAuth.Secret
>;

export interface HostMcpOAuthAuthentication {
    readonly method: HostMcpOAuthSecretMethod;
    readonly secret: string;
}

export interface HostMcpOAuthProvider {
    readonly issuer: string;
    readonly tokenEndpoint: string;
    readonly method: HostMcpOAuthSecretMethod;
}

export interface HostMcpOAuthApproval {
    readonly provider: HostMcpOAuthProvider;
    readonly secret: string;
}

/** The worker receives a fresh approval and secret over its owned anonymous pipe. */
export class HostMcpOAuthApprovalCodec {
    public static readonly maximumSecretBytes = 4096;
    static readonly #maximumBytes = 65536;

    public static provider(raw: unknown): HostMcpOAuthProvider {
        const fields: Readonly<Record<string, unknown>> = Boundary.record(raw, [
            'issuer',
            'tokenEndpoint',
            'method',
        ]);
        const issuer: URL = HostMcpOAuthOptions.url(Boundary.text(fields['issuer'], 16384));
        const tokenEndpoint: URL = HostMcpOAuthOptions.url(
            Boundary.text(fields['tokenEndpoint'], 16384),
        );
        if (issuer.protocol !== 'https:' || tokenEndpoint.protocol !== 'https:') {
            throw new Error('Confidential MCP OAuth requires HTTPS issuer and token endpoints');
        }
        return {
            issuer: issuer.href,
            tokenEndpoint: tokenEndpoint.href,
            method: this.method(fields['method']),
        };
    }

    public static method(raw: unknown): HostMcpOAuthSecretMethod {
        if (raw !== McpOAuthClientAuth.Basic && raw !== McpOAuthClientAuth.Post) {
            throw new Error('Unsupported OAuth client secret authentication method');
        }
        return raw;
    }

    public static secret(raw: unknown): string {
        const secret: string = Boundary.text(raw, this.maximumSecretBytes);
        if (secret.trim() === '' || secret.includes('\r') || secret.includes('\n')) {
            throw new Error('Enter a nonempty, single-line OAuth client secret');
        }
        return secret;
    }

    public static async read(input: Readable, signal: AbortSignal): Promise<HostMcpOAuthApproval> {
        signal.throwIfAborted();
        const cancel: () => void = (): void => {
            input.destroy(new Error('OAuth client approval canceled'));
        };
        signal.addEventListener('abort', cancel, { once: true });
        const chunks: Buffer[] = [];
        let bytes: number = 0;
        let joined: Buffer | undefined;
        try {
            for await (const raw of input as AsyncIterable<unknown>) {
                if (!Buffer.isBuffer(raw) || raw.byteLength + bytes > this.#maximumBytes) {
                    throw new Error('OAuth client approval exceeds its bound');
                }
                bytes += raw.byteLength;
                chunks.push(raw);
            }
            signal.throwIfAborted();
            joined = Buffer.concat(chunks, bytes);
            const raw: unknown = JSON.parse(
                new TextDecoder('utf-8', { fatal: true }).decode(joined),
            );
            const fields: Readonly<Record<string, unknown>> = Boundary.record(raw, [
                'provider',
                'secret',
            ]);
            return {
                provider: this.provider(fields['provider']),
                secret: this.secret(fields['secret']),
            };
        } finally {
            signal.removeEventListener('abort', cancel);
            joined?.fill(0);
            for (const chunk of chunks) {
                chunk.fill(0);
            }
        }
    }
}
