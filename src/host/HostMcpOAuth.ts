// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import * as oauth from 'oauth4webapi';
import { McpOAuthGrant } from 'nerva-connector-protocol/protocol/McpConfigOAuth.js';
import type {
    HostMcpOAuthApproval,
    HostMcpOAuthAuthentication,
    HostMcpOAuthProvider,
} from './HostMcpOAuthApproval.ts';
import { HostMcpOAuthClient } from './HostMcpOAuthClient.ts';
import { HostMcpOAuthDiscovery, type HostMcpOAuthMetadata } from './HostMcpOAuthDiscovery.ts';
import { HostMcpOAuthStore, type HostMcpOAuthCredential } from './HostMcpOAuthStore.ts';
import { WindowsStateError, WindowsStateFailure } from '../windows/WindowsStateProtocol.ts';

import type { HostMcpOAuthLogin } from './HostMcpOAuthOptions.ts';

export type HostMcpOAuthAuthorization = (url: URL) => void;

/** Browser entry on the callback listener and its fixed authorization destination. */
export interface HostMcpOAuthBrowser {
    readonly entry: URL;
    readonly authorization: URL;
}

/** The device runs the browser authorization-code flow and refreshes before dispatching a tool. */
export class HostMcpOAuth {
    readonly #store: HostMcpOAuthStore;

    public constructor(endpoint: URL) {
        this.#store = new HostMcpOAuthStore(endpoint);
    }

    public async provider(
        options: HostMcpOAuthLogin,
        signal: AbortSignal,
    ): Promise<HostMcpOAuthProvider> {
        const metadata: HostMcpOAuthMetadata = await HostMcpOAuthDiscovery.discover(
            this.#store.url,
            signal,
            options.grantType !== McpOAuthGrant.Client,
        );
        return HostMcpOAuthClient.provider(metadata.server, options);
    }

    public async login(
        options: HostMcpOAuthLogin,
        signal: AbortSignal,
        notify: (browser: HostMcpOAuthBrowser) => void,
        approval?: HostMcpOAuthApproval,
    ): Promise<void> {
        const metadata: HostMcpOAuthMetadata = await HostMcpOAuthDiscovery.discover(
            this.#store.url,
            signal,
            options.grantType !== McpOAuthGrant.Client,
        );
        const authentication: HostMcpOAuthAuthentication | undefined = HostMcpOAuthClient.approved(
            metadata.server,
            options,
            approval,
        );
        const scope: string | undefined =
            metadata.challengeScope ?? options.scope ?? metadata.scope;
        if (options.grantType === McpOAuthGrant.Client) {
            if (options.clientId === undefined || authentication === undefined) {
                throw new Error(
                    'OAuth client credentials require a registered confidential client',
                );
            }
            const client: oauth.Client = {
                client_id: options.clientId,
                token_endpoint_auth_method: authentication.method,
            };
            const tokens: oauth.TokenEndpointResponse = await HostMcpOAuthClient.accountToken(
                metadata.server,
                client,
                authentication,
                this.#tokenOptions(metadata.resource.href, signal),
                scope,
            );
            await using directory = await this.#store.open(true);
            signal.throwIfAborted();
            await this.#store.save(
                directory,
                metadata.resource.href,
                metadata.server,
                client,
                tokens,
                {
                    authentication,
                    grantType: McpOAuthGrant.Client,
                    ...(scope === undefined ? {} : { scope }),
                },
            );
            return;
        }
        const state: string = oauth.generateRandomState();
        const codeVerifier: string = oauth.generateRandomCodeVerifier();
        const received: PromiseWithResolvers<URLSearchParams> =
            Promise.withResolvers<URLSearchParams>();
        void received.promise.catch((): void => undefined);
        let browser: HostMcpOAuthBrowser | null = null;
        const registered: URL | null =
            options.redirectUri === undefined ? null : new URL(options.redirectUri);
        const callbackPath: string = registered?.pathname ?? '/callback';
        const listener: Server = createServer(
            (request: IncomingMessage, response: ServerResponse): void => {
                this.#callback(
                    request,
                    response,
                    state,
                    metadata.server,
                    received,
                    browser,
                    callbackPath,
                );
            },
        );
        try {
            listener.listen(
                registered === null ? (options.callbackPort ?? 0) : Number(registered.port),
                '127.0.0.1',
            );
            await once(listener, 'listening', { signal });
            const address: AddressInfo | string | null = listener.address();
            if (address === null || typeof address === 'string') {
                throw new Error('MCP OAuth callback is unavailable');
            }
            const redirect: string =
                options.redirectUri ?? 'http://127.0.0.1:' + address.port.toString() + callbackPath;
            const client: oauth.Client = await HostMcpOAuthClient.register(
                metadata.server,
                redirect,
                options,
                signal,
                authentication,
            );
            const authorization: URL = HostMcpOAuthDiscovery.url(
                metadata.server.authorization_endpoint ?? '',
            );
            const parameters: URLSearchParams = new URLSearchParams({
                client_id: client.client_id,
                code_challenge: await oauth.calculatePKCECodeChallenge(codeVerifier),
                code_challenge_method: 'S256',
                redirect_uri: redirect,
                resource: metadata.resource.href,
                response_type: 'code',
                state,
            });
            const scope: string | undefined =
                metadata.challengeScope ?? options.scope ?? metadata.scope;
            if (scope !== undefined && scope !== '') {
                parameters.set('scope', scope);
            }
            for (const [name, value] of parameters) {
                authorization.searchParams.set(name, value);
            }
            signal.throwIfAborted();
            browser = {
                entry: new URL('/s/' + randomBytes(16).toString('base64url'), redirect),
                authorization,
            };
            notify(browser);
            const callbackSignal: AbortSignal = AbortSignal.any([
                signal,
                AbortSignal.timeout(300000),
            ]);
            const abort: () => void = (): void =>
                received.reject(new Error('MCP OAuth sign-in ended before approval'));
            callbackSignal.addEventListener('abort', abort, { once: true });
            try {
                callbackSignal.throwIfAborted();
                const parameters: URLSearchParams = await received.promise;
                const callback: URLSearchParams = oauth.validateAuthResponse(
                    metadata.server,
                    client,
                    parameters,
                    state,
                );
                const reply: Response = await oauth.authorizationCodeGrantRequest(
                    metadata.server,
                    client,
                    HostMcpOAuthClient.authenticate(authentication),
                    callback,
                    redirect,
                    codeVerifier,
                    this.#tokenOptions(metadata.resource.href, callbackSignal),
                );
                const tokens: oauth.TokenEndpointResponse =
                    await oauth.processAuthorizationCodeResponse(metadata.server, client, reply);
                await using directory = await this.#store.open(true);
                callbackSignal.throwIfAborted();
                await this.#store.save(
                    directory,
                    metadata.resource.href,
                    metadata.server,
                    client,
                    tokens,
                    authentication === undefined ? {} : { authentication },
                );
            } finally {
                callbackSignal.removeEventListener('abort', abort);
            }
        } finally {
            listener.close();
            listener.closeAllConnections();
        }
    }

    public async authorization(signal?: AbortSignal): Promise<string> {
        try {
            signal?.throwIfAborted();
            await using directory = await this.#store.open(false);
            const credential: HostMcpOAuthCredential | null = await this.#store.read(directory);
            if (credential === null) {
                throw new Error('MCP OAuth sign-in is required');
            }
            if (credential.expiresAt === undefined || credential.expiresAt > Date.now() + 15000) {
                return 'Bearer ' + credential.accessToken;
            }
            if (
                credential.refreshToken === undefined &&
                credential.grantType !== McpOAuthGrant.Client
            ) {
                if (credential.expiresAt > Date.now()) {
                    return 'Bearer ' + credential.accessToken;
                }
                throw new Error('MCP OAuth sign-in has expired');
            }
            const issuer: oauth.AuthorizationServer = {
                issuer: credential.issuer,
                token_endpoint: credential.tokenEndpoint,
            };
            const client: oauth.Client = {
                client_id: credential.clientId,
                token_endpoint_auth_method: credential.authentication?.method ?? 'none',
            };
            const token: oauth.TokenEndpointResponse = await this.#renew(
                issuer,
                client,
                credential,
                signal,
            );
            const next: HostMcpOAuthCredential = await this.#store.save(
                directory,
                credential.resource,
                issuer,
                client,
                token,
                credential,
                credential,
            );
            return 'Bearer ' + next.accessToken;
        } catch {
            throw new Error('Sign in to this MCP server on the selected connector');
        }
    }

    public async logout(): Promise<void> {
        try {
            await this.#store.logout();
        } catch (error: unknown) {
            if (
                !(error instanceof Error && 'code' in error && error.code === 'ENOENT') &&
                !(
                    error instanceof WindowsStateError &&
                    error.failure === WindowsStateFailure.Missing
                )
            ) {
                throw error;
            }
        }
    }

    async #renew(
        issuer: oauth.AuthorizationServer,
        client: oauth.Client,
        credential: HostMcpOAuthCredential,
        signal?: AbortSignal,
    ): Promise<oauth.TokenEndpointResponse> {
        const options: oauth.TokenEndpointRequestOptions = this.#tokenOptions(
            credential.resource,
            signal,
        );
        if (
            credential.grantType === McpOAuthGrant.Client &&
            credential.authentication !== undefined
        ) {
            return await HostMcpOAuthClient.accountToken(
                issuer,
                client,
                credential.authentication,
                options,
                credential.scope,
            );
        }
        if (credential.refreshToken === undefined) {
            throw new Error('No MCP OAuth refresh token is available');
        }
        const response: Response = await oauth.refreshTokenGrantRequest(
            issuer,
            client,
            HostMcpOAuthClient.authenticate(credential.authentication),
            credential.refreshToken,
            options,
        );
        return await oauth.processRefreshTokenResponse(issuer, client, response);
    }

    #tokenOptions(resource: string, signal?: AbortSignal): oauth.TokenEndpointRequestOptions {
        return {
            additionalParameters: new URLSearchParams({ resource }),
            [oauth.customFetch]: HostMcpOAuthDiscovery.fetch.bind(HostMcpOAuthDiscovery),
            ...(signal === undefined ? {} : { signal }),
        };
    }

    #callback(
        request: IncomingMessage,
        response: ServerResponse,
        state: string,
        authority: oauth.AuthorizationServer,
        received: PromiseWithResolvers<URLSearchParams>,
        browser: HostMcpOAuthBrowser | null,
        callbackPath: string,
    ): void {
        const address: string | undefined = request.socket.localAddress;
        const host: string = '127.0.0.1:' + (request.socket.localPort?.toString() ?? '');
        const origin: string = 'http://' + host;
        const url: URL | null = URL.parse(request.url ?? '', origin);
        response.setHeader('cache-control', 'no-store');
        response.setHeader('content-type', 'text/plain; charset=utf-8');
        response.setHeader('referrer-policy', 'no-referrer');
        if (
            address !== '127.0.0.1' ||
            request.headers.host !== host ||
            request.method !== 'GET' ||
            url?.origin !== origin
        ) {
            response.writeHead(400).end('Invalid MCP sign-in request.\n');
            return;
        }
        if (browser !== null && url.href === browser.entry.href) {
            response.writeHead(303, { location: browser.authorization.href }).end();
            return;
        }
        if (
            url.pathname !== callbackPath ||
            url.searchParams.getAll('state').length !== 1 ||
            url.searchParams.get('state') !== state
        ) {
            response.writeHead(400).end('Invalid MCP sign-in callback.\n');
            return;
        }
        const issuers: readonly string[] = url.searchParams.getAll('iss');
        if (
            (issuers.length !== 0 && (issuers.length !== 1 || issuers[0] !== authority.issuer)) ||
            (issuers.length === 0 &&
                authority.authorization_response_iss_parameter_supported === true)
        ) {
            response.writeHead(400).end('Invalid MCP sign-in issuer.\n');
            received.reject(new Error('Unexpected OAuth authorization response issuer'));
            return;
        }
        response.end('You can close this tab and return to Nerva Connector.\n');
        received.resolve(url.searchParams);
    }
}
