// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import { ConnectorMcpOAuthProcess } from '../host/ConnectorMcpOAuthProcess.js';
import { HostMcpOAuthOptions, type HostMcpOAuthLogin } from '../host/HostMcpOAuthOptions.js';
import type { HostJsonObject } from '../host/HostMcpProtocol.js';
import { ConnectorMcpCatalog } from '../runtime/ConnectorMcpCatalog.js';
import { ConnectorMcpBrowser, type ConnectorMcpOpenBrowser } from './ConnectorMcpBrowser.js';
import type { ConnectorPermissionQuestions } from './ConnectorPermissionPrompt.js';
import {
    ConnectorPromptAction,
    ConnectorPromptKind,
    ConnectorPromptTone,
    type ConnectorPromptResult,
} from './ConnectorPromptTypes.js';

export const ConnectorMcpOAuthResult = {
    Completed: 'completed',
    Canceled: 'canceled',
    Failed: 'failed',
} as const;
export type ConnectorMcpOAuthResult =
    (typeof ConnectorMcpOAuthResult)[keyof typeof ConnectorMcpOAuthResult];

/** Own the browser and cancellation UI while the private worker performs OAuth. */
export class ConnectorMcpOAuthPrompts {
    public constructor(
        public readonly worker: ConnectorMcpOAuthProcess = new ConnectorMcpOAuthProcess(),
        public readonly open: ConnectorMcpOpenBrowser = ConnectorMcpBrowser.open.bind(
            ConnectorMcpBrowser,
        ),
    ) {}

    public static endpoint(server: HostJsonObject): URL | null {
        if (typeof server['url'] !== 'string') {
            return null;
        }
        try {
            const enabled: boolean = this.enabled(server);
            ConnectorMcpCatalog.forCheck(enabled ? server : { ...server, oauth: true });
            return HostMcpOAuthOptions.url(server['url']);
        } catch {
            return null;
        }
    }

    public static enabled(server: HostJsonObject): boolean {
        return server['oauth'] !== undefined && server['oauth'] !== false;
    }

    public static defaults(server: HostJsonObject): HostMcpOAuthLogin {
        const raw: HostJsonObject[string] | undefined = server['oauth'];
        return this.enabled(server) && raw !== true ? HostMcpOAuthOptions.read(raw) : {};
    }

    public async login(
        endpoint: URL,
        advanced: boolean,
        defaults: HostMcpOAuthLogin,
        questions: ConnectorPermissionQuestions,
        signal: AbortSignal,
    ): Promise<ConnectorMcpOAuthResult> {
        const options: HostMcpOAuthLogin | null = advanced
            ? await this.#options(questions, defaults)
            : defaults;
        if (options === null) {
            return ConnectorMcpOAuthResult.Canceled;
        }
        questions.show({
            context: 'MCP',
            title: 'Browser sign-in',
            description: [endpoint.host],
            status: {
                text: 'Preparing the authorization page…',
                tone: ConnectorPromptTone.Neutral,
                busy: true,
            },
        });
        return await this.#wait(
            questions,
            signal,
            'Waiting for browser approval',
            async (active: AbortSignal): Promise<void> => {
                await this.worker.login(
                    endpoint,
                    options,
                    (url: URL): void => {
                        if (active.aborted) {
                            return;
                        }
                        questions.show({
                            context: 'MCP',
                            title: 'Browser sign-in',
                            description: ['Approve access in the browser on this computer.'],
                            status: {
                                text: 'Waiting for approval…',
                                tone: ConnectorPromptTone.Neutral,
                                busy: true,
                            },
                        });
                        void this.#browser(url, questions, active);
                    },
                    active,
                );
            },
        );
    }

    public async logout(
        endpoint: URL,
        questions: ConnectorPermissionQuestions,
        signal: AbortSignal,
    ): Promise<ConnectorMcpOAuthResult> {
        questions.show({
            context: 'MCP',
            title: 'Sign out',
            description: [endpoint.host],
            status: {
                text: 'Clearing the local credential…',
                tone: ConnectorPromptTone.Neutral,
                busy: true,
            },
        });
        return await this.#wait(
            questions,
            signal,
            'Clearing sign-in',
            (active: AbortSignal): Promise<void> => this.worker.logout(endpoint, active),
        );
    }

    async #browser(
        url: URL,
        questions: ConnectorPermissionQuestions,
        signal: AbortSignal,
    ): Promise<void> {
        let opened: boolean = false;
        try {
            opened = await this.open(url);
        } catch {
            // The terminal can still show the URL if the desktop opener is unavailable.
        }
        if (!opened && !signal.aborted) {
            questions.show({
                context: 'MCP',
                title: 'Browser sign-in',
                description: ['Open this address in a browser on this computer.'],
                link: url.href,
                status: {
                    text: 'Waiting for approval…',
                    tone: ConnectorPromptTone.Neutral,
                    busy: true,
                },
            });
        }
    }

    async #wait(
        questions: ConnectorPermissionQuestions,
        signal: AbortSignal,
        label: string,
        run: (active: AbortSignal) => Promise<void>,
    ): Promise<ConnectorMcpOAuthResult> {
        const canceled: AbortController = new AbortController();
        const release: AbortController = new AbortController();
        const active: AbortSignal = AbortSignal.any([
            signal,
            canceled.signal,
            AbortSignal.timeout(360000),
        ]);
        const work: Promise<ConnectorMcpOAuthResult> =
            (async (): Promise<ConnectorMcpOAuthResult> => {
                try {
                    await run(active);
                    return ConnectorMcpOAuthResult.Completed;
                } catch {
                    return signal.aborted || canceled.signal.aborted
                        ? ConnectorMcpOAuthResult.Canceled
                        : ConnectorMcpOAuthResult.Failed;
                } finally {
                    canceled.abort();
                    release.abort();
                }
            })();
        try {
            const answer: ConnectorPromptResult = await questions.wait(
                {
                    kind: ConnectorPromptKind.Wait,
                    id: 'mcp-oauth',
                    label,
                    hint: 'Esc cancel',
                },
                release.signal,
            );
            if (answer.action !== ConnectorPromptAction.Submit) {
                canceled.abort();
            }
        } catch (error: unknown) {
            canceled.abort();
            await work;
            throw error;
        }
        return await work;
    }

    async #options(
        questions: ConnectorPermissionQuestions,
        defaults: HostMcpOAuthLogin,
    ): Promise<HostMcpOAuthLogin | null> {
        let error: string | null = null;
        let initialValue: string = JSON.stringify(defaults, null, 2);
        for (;;) {
            questions.show({
                context: 'MCP',
                title: 'OAuth options',
                description: [
                    'Enter public OAuth settings as JSON: scope, clientId, clientMetadataUrl, callbackPort or redirectUri.',
                ],
                ...(error === null
                    ? {}
                    : { status: { text: error, tone: ConnectorPromptTone.Error, busy: false } }),
            });
            const answer: ConnectorPromptResult = await questions.text({
                kind: ConnectorPromptKind.Text,
                id: 'mcp-oauth-options',
                label: 'Public client settings',
                initialValue,
                configurationPaste: true,
                maximumLength: 16384,
                hint: 'Enter continue  Esc cancel',
            });
            if (answer.action !== ConnectorPromptAction.Submit) {
                return null;
            }
            initialValue = answer.value;
            try {
                return HostMcpOAuthOptions.read(JSON.parse(initialValue));
            } catch {
                error = 'Enter valid JSON with public OAuth settings';
            }
        }
    }
}
