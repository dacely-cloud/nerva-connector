// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { AuthorizationServer, Client, TokenEndpointResponse } from 'oauth4webapi';
import { Boundary } from 'nerva-connector-protocol/protocol/Boundary.js';
import { McpOAuthGrant } from 'nerva-connector-protocol/protocol/McpConfigOAuth.js';
import { ExecutionMachineBoundary as Data } from 'nerva-connector-protocol/execution/ExecutionMachineBoundary.js';
import { ConnectorDarwinStateBusyError } from '../runtime/ConnectorDarwinStateLock.ts';
import { ProtectedFiles } from '../local/ProtectedFiles.ts';
import {
    ConnectorDirectoryPurpose,
    ConnectorPrivateDirectory,
} from '../runtime/ConnectorPrivateDirectory.ts';
import { WindowsStateOwner } from '../windows/WindowsStateOwner.ts';
import {
    WindowsStateError,
    WindowsStateFailure,
    WindowsStateOperation,
    type WindowsStateResponse,
} from '../windows/WindowsStateProtocol.ts';
import { HostMcpOAuthDiscovery } from './HostMcpOAuthDiscovery.ts';

import {
    HostMcpOAuthApprovalCodec,
    type HostMcpOAuthAuthentication,
} from './HostMcpOAuthApproval.ts';

export interface HostMcpOAuthTokenPolicy {
    readonly authentication?: HostMcpOAuthAuthentication;
    readonly grantType?: typeof McpOAuthGrant.Client;
    readonly scope?: string;
}

export interface HostMcpOAuthCredential extends HostMcpOAuthTokenPolicy {
    readonly endpoint: string;
    readonly resource: string;
    readonly issuer: string;
    readonly tokenEndpoint: string;
    readonly clientId: string;
    readonly accessToken: string;
    readonly refreshToken?: string;
    readonly expiresAt?: number;
}

/** Protected on-device credentials and a process-independent lock for token rotation. */
export class HostMcpOAuthStore {
    static readonly #leaf = 'mcp-oauth-credential';
    static readonly #bound = 131072;
    public readonly endpoint: string;

    public constructor(public readonly url: URL) {
        this.endpoint = HostMcpOAuthDiscovery.url(url).href;
    }

    /** Acquire the private credential directory for one read, write or refresh. */
    public async open(create: boolean): Promise<ConnectorPrivateDirectory> {
        let home: string = homedir();
        if (process.platform === 'win32') {
            const result: WindowsStateResponse = await WindowsStateOwner.request(
                WindowsStateOperation.Root,
            );
            if (result.path === null) {
                throw new Error('Cannot locate protected connector state');
            }
            home = result.path;
        }
        const path: string = join(
            home,
            '.nerva-mcp-oauth',
            createHash('sha256').update(this.endpoint).digest('hex'),
        );
        if (create) {
            await ProtectedFiles.createDirectory(path);
        }
        for (let attempt: number = 0; attempt < 80; attempt++) {
            try {
                return await ConnectorPrivateDirectory.open(
                    path,
                    ConnectorDirectoryPurpose.Runtime,
                );
            } catch (error: unknown) {
                if (!HostMcpOAuthStore.#busy(error)) {
                    throw error;
                }
                await delay(100);
            }
        }
        throw new Error('MCP OAuth credential is in use');
    }

    public async read(
        directory: ConnectorPrivateDirectory,
    ): Promise<HostMcpOAuthCredential | null> {
        if (!(await directory.exists(HostMcpOAuthStore.#leaf))) {
            return null;
        }
        const bytes: Buffer = await directory.read(
            HostMcpOAuthStore.#leaf,
            HostMcpOAuthStore.#bound,
        );
        try {
            const raw: unknown = JSON.parse(
                new TextDecoder('utf-8', { fatal: true }).decode(bytes),
            );
            const entry: Readonly<Record<string, unknown>> = Boundary.record(raw, [
                'endpoint',
                'resource',
                'issuer',
                'tokenEndpoint',
                'clientId',
                'accessToken',
                'refreshToken',
                'expiresAt',
                'authentication',
                'grantType',
                'scope',
            ]);
            const resource: URL = HostMcpOAuthDiscovery.url(Data.text(entry['resource'], 16384));
            if (
                entry['endpoint'] !== this.endpoint ||
                resource.href !== new URL(this.url.origin + this.url.pathname).href
            ) {
                throw new Error('MCP OAuth credential is bound to another endpoint');
            }
            const issuer: URL = HostMcpOAuthDiscovery.url(Data.text(entry['issuer'], 16384));
            const tokenEndpoint: URL = HostMcpOAuthDiscovery.url(
                Data.text(entry['tokenEndpoint'], 16384),
            );
            let authentication: HostMcpOAuthAuthentication | undefined;
            if (entry['authentication'] !== undefined) {
                const stored: Readonly<Record<string, unknown>> = Data.record(
                    entry['authentication'],
                    ['method', 'secret'],
                );
                const method = HostMcpOAuthApprovalCodec.method(stored['method']);
                HostMcpOAuthApprovalCodec.provider({
                    issuer: issuer.href,
                    tokenEndpoint: tokenEndpoint.href,
                    method,
                });
                authentication = {
                    method,
                    secret: HostMcpOAuthApprovalCodec.secret(stored['secret']),
                };
            }
            const grantType: unknown = entry['grantType'];
            if (
                grantType !== undefined &&
                (grantType !== McpOAuthGrant.Client || authentication === undefined)
            ) {
                throw new Error('Invalid stored MCP OAuth grant');
            }
            return {
                endpoint: this.endpoint,
                resource: resource.href,
                issuer: issuer.href,
                tokenEndpoint: tokenEndpoint.href,
                ...(authentication === undefined ? {} : { authentication }),
                ...(grantType !== McpOAuthGrant.Client ? {} : { grantType }),
                ...(entry['scope'] === undefined ? {} : { scope: Data.text(entry['scope'], 4096) }),
                clientId: Data.text(entry['clientId'], 4096),
                accessToken: Data.text(entry['accessToken'], 32768),
                ...(entry['refreshToken'] === undefined
                    ? {}
                    : { refreshToken: Data.text(entry['refreshToken'], 32768) }),
                ...(entry['expiresAt'] === undefined
                    ? {}
                    : { expiresAt: Data.count(entry['expiresAt'], 1, Number.MAX_SAFE_INTEGER) }),
            };
        } finally {
            bytes.fill(0);
        }
    }

    public async save(
        directory: ConnectorPrivateDirectory,
        resource: string,
        issuer: AuthorizationServer,
        client: Client,
        tokens: TokenEndpointResponse,
        policy: HostMcpOAuthTokenPolicy,
        previous?: HostMcpOAuthCredential,
    ): Promise<HostMcpOAuthCredential> {
        if (tokens.token_type.toLowerCase() !== 'bearer' || issuer.token_endpoint === undefined) {
            throw new Error('The MCP authorization server did not issue a bearer token');
        }
        const refreshToken: string | undefined =
            policy.grantType === McpOAuthGrant.Client
                ? undefined
                : (tokens.refresh_token ?? previous?.refreshToken);
        const expiresAt: number | undefined =
            tokens.expires_in === undefined
                ? undefined
                : Date.now() + Data.count(tokens.expires_in, 0, 315360000) * 1000;
        const credential: HostMcpOAuthCredential = {
            endpoint: this.endpoint,
            resource,
            issuer: issuer.issuer,
            tokenEndpoint: issuer.token_endpoint,
            clientId: client.client_id,
            accessToken: Data.text(tokens.access_token, 32768),
            ...(policy.authentication === undefined
                ? {}
                : { authentication: policy.authentication }),
            ...(policy.grantType === undefined ? {} : { grantType: policy.grantType }),
            ...(policy.scope === undefined ? {} : { scope: Data.text(policy.scope, 4096) }),
            ...(refreshToken === undefined ? {} : { refreshToken: Data.text(refreshToken, 32768) }),
            ...(expiresAt === undefined ? {} : { expiresAt }),
        };
        const bytes: Buffer = Buffer.from(JSON.stringify(credential));
        try {
            await directory.cleanPartial(HostMcpOAuthStore.#leaf, HostMcpOAuthStore.#bound);
            await directory.write(
                HostMcpOAuthStore.#leaf,
                bytes,
                HostMcpOAuthStore.#bound,
                previous === undefined && !(await directory.exists(HostMcpOAuthStore.#leaf)),
            );
        } finally {
            bytes.fill(0);
        }
        return credential;
    }

    public async logout(): Promise<void> {
        await using directory: ConnectorPrivateDirectory = await this.open(false);
        if (await directory.exists(HostMcpOAuthStore.#leaf)) {
            await directory.remove(HostMcpOAuthStore.#leaf, HostMcpOAuthStore.#bound);
        }
    }

    static #busy(error: unknown): boolean {
        return (
            error instanceof ConnectorDarwinStateBusyError ||
            (error instanceof WindowsStateError && error.failure === WindowsStateFailure.Busy) ||
            (error instanceof Error &&
                'code' in error &&
                (error.code === 'EADDRINUSE' || error.code === 'EAGAIN'))
        );
    }
}
