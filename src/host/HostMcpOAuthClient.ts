// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import * as oauth from 'oauth4webapi';
import { McpOAuthClientAuth } from 'nerva-connector-protocol/protocol/McpConfigOAuth.js';
import {
    HostMcpOAuthApprovalCodec,
    type HostMcpOAuthApproval,
    type HostMcpOAuthAuthentication,
    type HostMcpOAuthProvider,
} from './HostMcpOAuthApproval.ts';
import { HostMcpOAuthDiscovery } from './HostMcpOAuthDiscovery.ts';
import type { HostMcpOAuthLogin } from './HostMcpOAuthOptions.ts';

/** Own client registration and token-endpoint authentication for an exact discovered issuer. */
export class HostMcpOAuthClient {
    public static provider(
        issuer: oauth.AuthorizationServer,
        options: HostMcpOAuthLogin,
    ): HostMcpOAuthProvider {
        if (options.clientAuth === undefined) {
            throw new Error('Confidential MCP OAuth settings are required');
        }
        const methods: readonly string[] = issuer.token_endpoint_auth_methods_supported ?? [
            McpOAuthClientAuth.Basic,
        ];
        const method: McpOAuthClientAuth =
            options.clientAuth === McpOAuthClientAuth.Secret
                ? methods.includes(McpOAuthClientAuth.Basic)
                    ? McpOAuthClientAuth.Basic
                    : McpOAuthClientAuth.Post
                : options.clientAuth;
        if (!methods.includes(method)) {
            throw new Error('The issuer does not support the selected OAuth client authentication');
        }
        return HostMcpOAuthApprovalCodec.provider({
            issuer: issuer.issuer,
            tokenEndpoint: issuer.token_endpoint,
            method,
        });
    }

    public static approved(
        issuer: oauth.AuthorizationServer,
        options: HostMcpOAuthLogin,
        approval: HostMcpOAuthApproval | undefined,
    ): HostMcpOAuthAuthentication | undefined {
        if (approval === undefined && options.clientAuth === undefined) {
            return undefined;
        }
        const provider: HostMcpOAuthProvider = this.provider(issuer, options);
        if (
            approval === undefined ||
            approval.provider.issuer !== provider.issuer ||
            approval.provider.tokenEndpoint !== provider.tokenEndpoint ||
            approval.provider.method !== provider.method
        ) {
            throw new Error('The approved OAuth issuer or token endpoint changed');
        }
        return {
            method: provider.method,
            secret: HostMcpOAuthApprovalCodec.secret(approval.secret),
        };
    }

    public static authenticate(authentication?: HostMcpOAuthAuthentication): oauth.ClientAuth {
        if (authentication === undefined) {
            return oauth.None();
        }
        return authentication.method === McpOAuthClientAuth.Basic
            ? oauth.ClientSecretBasic(authentication.secret)
            : oauth.ClientSecretPost(authentication.secret);
    }

    public static async register(
        issuer: oauth.AuthorizationServer,
        redirect: string,
        options: HostMcpOAuthLogin,
        signal: AbortSignal,
        authentication?: HostMcpOAuthAuthentication,
    ): Promise<oauth.Client> {
        const clientId: string | undefined = options.clientId ?? options.clientMetadataUrl;
        if (clientId !== undefined) {
            return {
                client_id: clientId,
                token_endpoint_auth_method: authentication?.method ?? 'none',
            };
        }
        if (issuer.registration_endpoint === undefined) {
            throw new Error('The authorization server requires a registered public OAuth client');
        }
        const reply: Response = await oauth.dynamicClientRegistrationRequest(
            issuer,
            {
                client_name: 'Nerva Connector',
                application_type: 'native',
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

    public static async accountToken(
        issuer: oauth.AuthorizationServer,
        client: oauth.Client,
        authentication: HostMcpOAuthAuthentication,
        options: oauth.TokenEndpointRequestOptions,
        scope?: string,
    ): Promise<oauth.TokenEndpointResponse> {
        const parameters: URLSearchParams = new URLSearchParams(options.additionalParameters);
        if (scope !== undefined && scope !== '') {
            parameters.set('scope', scope);
        }
        const response: Response = await oauth.clientCredentialsGrantRequest(
            issuer,
            client,
            this.authenticate(authentication),
            parameters,
            options,
        );
        return await oauth.processClientCredentialsResponse(issuer, client, response);
    }
}
