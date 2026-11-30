// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import * as oauth from 'oauth4webapi';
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

    public async login(
        options: HostMcpOAuthLogin,
        signal: AbortSignal,
        notify: (browser: HostMcpOAuthBrowser) => void,
    ): Promise<void> {
        const metadata: HostMcpOAuthMetadata = await HostMcpOAuthDiscovery.discover(
            this.#store.url,
            signal,
        );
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
            const client: oauth.Client = await this.#client(
                metadata.server,
                redirect,
                options,
                signal,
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
                    oauth.None(),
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
            if (credential.refreshToken === undefined) {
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
                token_endpoint_auth_method: 'none',
            };
            const response: Response = await oauth.refreshTokenGrantRequest(
                issuer,
                client,
                oauth.None(),
                credential.refreshToken,
                this.#tokenOptions(credential.resource, signal),
            );
            const token: oauth.TokenEndpointResponse = await oauth.processRefreshTokenResponse(
                issuer,
                client,
                response,
            );
            const next: HostMcpOAuthCredential = await this.#store.save(
                directory,
                credential.resource,
                issuer,
                client,
                token,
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

    async #client(
        issuer: oauth.AuthorizationServer,
        redirect: string,
        options: HostMcpOAuthLogin,
        signal: AbortSignal,
    ): Promise<oauth.Client> {
        const clientId: string | undefined = options.clientId ?? options.clientMetadataUrl;
        if (clientId !== undefined) {
            return { client_id: clientId, token_endpoint_auth_method: 'none' };
        }
        if (issuer.registration_endpoint === undefined) {
            throw new Error('The authorization server requires a registered public OAuth client');
        }
        const reply: Response = await oauth.dynamicClientRegistrationRequest(
            issuer,
            {
                client_name: 'Nerva Connector',
                redirect_uris: [redirect],
                grant_types: ['authorization_code', 'refresh_token'],
                response_types: ['code'],
                token_endpoint_auth_method: 'none',
            },
            {
                [oauth.customFetch]: HostMcpOAuthDiscovery.fetch.bind(HostMcpOAuthDiscovery),
                signal,
            },
        );
        const registered: oauth.Client =
            await oauth.processDynamicClientRegistrationResponse(reply);
        if (registered.token_endpoint_auth_method !== 'none') {
            throw new Error('The authorization server did not register a public client');
        }
        return registered;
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
