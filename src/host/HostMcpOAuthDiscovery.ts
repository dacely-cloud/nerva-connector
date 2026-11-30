// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import * as oauth from 'oauth4webapi';

interface HostMcpChallenge {
    readonly metadata?: string;
    readonly scope?: string;
}

export interface HostMcpOAuthMetadata {
    readonly server: oauth.AuthorizationServer;
    readonly resource: URL;
    readonly scope?: string;
}

/** Discovers and binds the protected MCP resource and its authorization server. */
export class HostMcpOAuthDiscovery {
    public static url(input: string | URL): URL {
        const url: URL = new URL(input);
        if (
            (url.protocol !== 'https:' &&
                !(
                    url.protocol === 'http:' &&
                    ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
                )) ||
            url.username !== '' ||
            url.password !== '' ||
            url.hash !== ''
        ) {
            throw new Error('MCP OAuth requires HTTPS or an HTTP loopback URL');
        }
        return url;
    }

    /** Discover on the user's own device. Authentication requests do not follow redirects. */
    public static async fetch(
        input: Parameters<typeof fetch>[0],
        init?: RequestInit,
    ): Promise<Response> {
        return fetch(this.url(input instanceof Request ? input.url : input), {
            ...init,
            redirect: 'error',
            signal: AbortSignal.any([
                AbortSignal.timeout(15000),
                ...(init?.signal == null ? [] : [init.signal]),
            ]),
        });
    }

    public static async discover(
        endpoint: URL,
        signal: AbortSignal,
    ): Promise<HostMcpOAuthMetadata> {
        const deadline: AbortSignal = AbortSignal.any([signal, AbortSignal.timeout(30000)]);
        const fetcher: typeof fetch = (input, init): Promise<Response> =>
            this.fetch(input, { ...init, signal: deadline });
        const version = '2026-07-28';
        const probe: Response = await fetcher(endpoint, {
            method: 'POST',
            headers: {
                'content-type': 'application/json',
                accept: 'application/json, text/event-stream',
                'mcp-protocol-version': version,
                'mcp-method': 'server/discover',
            },
            body: JSON.stringify({
                jsonrpc: '2.0',
                id: 1,
                method: 'server/discover',
                params: {
                    _meta: {
                        'io.modelcontextprotocol/protocolVersion': version,
                        'io.modelcontextprotocol/clientCapabilities': {},
                    },
                },
            }),
        });
        await probe.body?.cancel();
        const challenge: HostMcpChallenge =
            probe.status === 401 || probe.status === 403
                ? this.#challenge(probe.headers.get('www-authenticate') ?? '')
                : {};
        const resource: URL = new URL(endpoint.origin + endpoint.pathname);
        const settings: oauth.HttpRequestOptions<'GET'> = {
            [oauth.customFetch]: fetcher,
        };
        let response: Response;
        if (challenge.metadata !== undefined) {
            response = await fetcher(this.url(challenge.metadata), {
                headers: { accept: 'application/json' },
            });
        } else {
            const path: string = '/.well-known/oauth-protected-resource';
            response = await fetcher(
                new URL(
                    path + (resource.pathname === '/' ? '' : resource.pathname),
                    resource.origin,
                ),
                { headers: { accept: 'application/json' } },
            );
            if (response.status === 404 && resource.pathname !== '/') {
                await response.body?.cancel();
                response = await fetcher(new URL(path, resource.origin), {
                    headers: { accept: 'application/json' },
                });
            }
        }
        const metadata: oauth.ResourceServer = await oauth.processResourceDiscoveryResponse(
            resource,
            response,
        );
        const configured: unknown = metadata.authorization_servers;
        const supported: unknown = metadata.scopes_supported;
        const scope: string | undefined =
            challenge.scope ??
            (Array.isArray(supported) &&
            supported.every((entry: unknown): entry is string => typeof entry === 'string')
                ? supported.join(' ')
                : undefined);
        if (!Array.isArray(configured)) {
            throw new Error('MCP OAuth resource does not name an authorization server');
        }
        for (const issuer of configured.slice(0, 8)) {
            deadline.throwIfAborted();
            if (typeof issuer !== 'string') {
                continue;
            }
            try {
                return {
                    resource,
                    server: await this.#issuer(this.url(issuer), settings),
                    ...(scope === undefined ? {} : { scope }),
                };
            } catch {
                // Another issuer can be listed by the same protected resource.
            }
        }
        throw new Error('No compatible MCP OAuth authorization server was discovered');
    }

    static async #issuer(
        issuer: URL,
        settings: oauth.HttpRequestOptions<'GET'>,
    ): Promise<oauth.AuthorizationServer> {
        let response: Response = await oauth.discoveryRequest(issuer, {
            ...settings,
            algorithm: 'oauth2',
        });
        if (response.status === 404) {
            await response.body?.cancel();
            response = await oauth.discoveryRequest(issuer, { ...settings, algorithm: 'oidc' });
        }
        const result: oauth.AuthorizationServer = await oauth.processDiscoveryResponse(
            issuer,
            response,
        );
        if (result.issuer !== issuer.href && result.issuer !== issuer.origin) {
            throw new Error('MCP OAuth issuer metadata does not match the selected issuer');
        }
        if (result.authorization_endpoint === undefined || result.token_endpoint === undefined) {
            throw new Error('MCP OAuth endpoints are missing');
        }
        this.url(result.authorization_endpoint);
        this.url(result.token_endpoint);
        if (!result.code_challenge_methods_supported?.includes('S256')) {
            throw new Error('MCP OAuth requires PKCE with S256');
        }
        return result;
    }

    /** Commas inside quoted auth parameters are data. Each scheme owns its own parameter list. */
    static #challenge(header: string): HostMcpChallenge {
        const statements: string[] = [];
        let start: number = 0;
        let quoted: boolean = false;
        for (let index: number = 0; index < header.length; index++) {
            const character: string | undefined = header[index];
            if (quoted && character === '\\') {
                index++;
            } else if (character === '"') {
                quoted = !quoted;
            } else if (!quoted && character === ',') {
                statements.push(header.slice(start, index).trim());
                start = index + 1;
            }
        }
        if (quoted) {
            throw new Error('Malformed MCP OAuth challenge');
        }
        statements.push(header.slice(start).trim());
        let scheme: string = '';
        const parameters: Map<string, string> = new Map();
        for (const statement of statements) {
            const boundary: number = Array.from(statement).findIndex(
                (character: string): boolean =>
                    character === ' ' || character === '\t' || character === '=',
            );
            const token: string = boundary === -1 ? statement : statement.slice(0, boundary);
            const remainder: string = boundary === -1 ? '' : statement.slice(boundary).trimStart();
            let argument: string = statement;
            if (!remainder.startsWith('=')) {
                if (scheme === 'bearer') {
                    break;
                }
                scheme = token.toLowerCase();
                argument = remainder;
            }
            if (scheme !== 'bearer') {
                continue;
            }
            const equals: number = argument.indexOf('=');
            const name: string = argument.slice(0, equals).trim().toLowerCase();
            if (equals < 0 || (name !== 'resource_metadata' && name !== 'scope')) {
                continue;
            }
            if (parameters.has(name)) {
                throw new Error('Duplicate MCP OAuth challenge parameter');
            }
            const raw: string = argument.slice(equals + 1).trim();
            if (!raw.startsWith('"') || !raw.endsWith('"')) {
                parameters.set(name, raw);
                continue;
            }
            let value: string = '';
            for (let index: number = 1; index < raw.length - 1; index++) {
                if (raw[index] === '\\') {
                    index++;
                }
                value += raw[index] ?? '';
            }
            parameters.set(name, value);
        }
        const metadata: string | undefined = parameters.get('resource_metadata');
        const scope: string | undefined = parameters.get('scope');
        return {
            ...(metadata === undefined ? {} : { metadata }),
            ...(scope === undefined ? {} : { scope }),
        };
    }
}
