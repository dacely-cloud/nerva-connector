// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import { McpConfigLimits } from 'nerva-connector-protocol/protocol/McpConfigInput.js';
import { McpOAuthGrant } from 'nerva-connector-protocol/protocol/McpConfigOAuth.js';
import type { HostMcpOAuthLogin } from '../host/HostMcpOAuthOptions.js';
import {
    ConnectorMcpCatalog,
    type ConnectorMcpEntries,
    type ConnectorMcpImport,
} from '../runtime/ConnectorMcpCatalog.js';
import { ConnectorMcpCheck, type ConnectorMcpCheckResult } from '../host/ConnectorMcpCheck.js';
import {
    ConnectorMcpCheckFailure,
    ConnectorMcpCheckStage,
} from '../host/ConnectorMcpCheckFailure.js';
import type { ConnectorMcpCheckProgress } from '../host/ConnectorMcpCheckTrace.js';
import type { HostMcpInputRecord } from '../host/HostMcpInputStore.js';
import { ConnectorMcpOAuthPrompts, ConnectorMcpOAuthResult } from './ConnectorMcpOAuthPrompts.js';
import { ConnectorMcpInputPrompts } from './ConnectorMcpInputPrompts.js';
import type { HostJsonObject, HostJsonValue } from '../host/HostMcpProtocol.js';
import type { ConnectorPermissionQuestions } from './ConnectorPermissionPrompt.js';
import {
    ConnectorPromptAction,
    ConnectorPromptKind,
    ConnectorPromptTone,
    type ConnectorPromptChoice,
    type ConnectorPromptDetail,
    type ConnectorPromptPanel,
    type ConnectorPromptResult,
} from './ConnectorPromptTypes.js';

const McpAction = {
    Test: 'test',
    Edit: 'edit',
    Toggle: 'toggle',
    Remove: 'remove',
    SignIn: 'sign-in',
    SignInAdvanced: 'sign-in-advanced',
    SignOut: 'sign-out',
} as const;
/** The hosted prompt also owns cancelable diagnostics. */
export interface ConnectorMcpQuestions extends ConnectorPermissionQuestions {
    readonly signal: AbortSignal;
}
interface ConnectorMcpEdit {
    readonly entries: ConnectorMcpEntries;
    readonly inputs?: HostMcpInputRecord;
}
interface McpCheckStatus {
    readonly config: string;
    readonly result: ConnectorMcpCheckResult | null;
    /** Why the last check failed; null when it succeeded. */
    readonly failure: ConnectorMcpCheckFailure | null;
}

/** Console manager. Changes persist locally, and diagnostics never call an MCP tool. */
export class ConnectorMcpWizard {
    readonly #checks: Map<string, McpCheckStatus> = new Map();
    #directory: string | null = null;

    public constructor(
        public readonly authorization: ConnectorMcpOAuthPrompts = new ConnectorMcpOAuthPrompts(),
    ) {}

    public async run(store: ConnectorMcpCatalog, questions: ConnectorMcpQuestions): Promise<void> {
        if (store.directory !== this.#directory) {
            this.#directory = store.directory;
            this.#checks.clear();
        }
        let catalog: ConnectorMcpEntries = await store.list();
        if (Object.keys(catalog).length === 0) {
            const initial: ConnectorMcpEdit | null = await this.#paste(
                questions,
                catalog,
                store.directory,
            );
            if (initial === null) {
                return;
            }
            await store.save(catalog, initial.entries, questions.signal, initial.inputs);
            catalog = initial.entries;
        }
        let selected: string = '';
        while (!questions.signal.aborted) {
            const choices: readonly ConnectorPromptChoice[] = [
                {
                    value: '',
                    label: 'Add server',
                    description: 'Paste an MCP URL or configuration JSON.',
                },
                ...Object.entries(catalog).map(
                    ([id, server]: [string, HostJsonObject]): ConnectorPromptChoice => ({
                        value: id,
                        label: id,
                        badge: this.#status(id, server),
                        description: 'Test, edit, enable, disable or remove this server.',
                    }),
                ),
            ];
            questions.show({
                context: 'MCP',
                title: 'MCP servers',
                description: [
                    'Manage servers on this computer. Name this connector in Nexa to use them.',
                ],
            });
            const answer: ConnectorPromptResult = await questions.select({
                kind: ConnectorPromptKind.Select,
                id: 'mcp-servers',
                label: 'MCP servers',
                choices,
                initialValue: selected,
                hint: '↑↓ choose  Enter open  Esc close',
            });
            if (answer.action !== ConnectorPromptAction.Submit) {
                return;
            }
            selected = answer.value;
            const edited: ConnectorMcpEdit | null =
                selected === ''
                    ? await this.#paste(questions, catalog, store.directory)
                    : await this.#manage(store, questions, catalog, selected);
            if (edited !== null) {
                await store.save(catalog, edited.entries, questions.signal, edited.inputs);
                catalog = edited.entries;
                if (!Object.hasOwn(catalog, selected)) {
                    selected = '';
                }
            }
        }
    }

    async #manage(
        store: ConnectorMcpCatalog,
        questions: ConnectorMcpQuestions,
        catalog: ConnectorMcpEntries,
        id: string,
    ): Promise<ConnectorMcpEdit | null> {
        const server: HostJsonObject | undefined = catalog[id];
        if (server === undefined) {
            return null;
        }
        const disabled: boolean = this.#disabled(server);
        const oauth: boolean = ConnectorMcpOAuthPrompts.enabled(server);
        const endpoint: URL | null = ConnectorMcpOAuthPrompts.endpoint(server);
        const options: HostMcpOAuthLogin =
            endpoint === null ? {} : ConnectorMcpOAuthPrompts.defaults(server);
        const signIn: string =
            options.grantType === McpOAuthGrant.Client
                ? 'Sign in with client credentials'
                : 'Sign in with browser';
        let authNotice: string | null = null;
        const choices: readonly ConnectorPromptChoice[] = [
            ...(!disabled
                ? [
                      {
                          value: McpAction.Test,
                          label: 'Test connection',
                          description: 'Connect and list available tools.',
                      },
                  ]
                : []),
            ...(!disabled && endpoint !== null
                ? [
                      {
                          value: McpAction.SignIn,
                          label: signIn,
                          description: 'Authorize this server on this computer.',
                      },
                      {
                          value: McpAction.SignInAdvanced,
                          label: 'Sign in with OAuth options',
                          description: 'Use a registered client, scopes or a callback URI.',
                      },
                  ]
                : []),
            ...(endpoint !== null && oauth
                ? [
                      {
                          value: McpAction.SignOut,
                          label: 'Sign out',
                          description: 'Clear this server endpoint’s sign-in on this computer.',
                      },
                  ]
                : []),
            {
                value: McpAction.Edit,
                label: 'Replace configuration',
                description: 'Paste a new URL or MCP JSON for this server.',
            },
            {
                value: McpAction.Toggle,
                label: disabled ? 'Enable server' : 'Disable server',
                description: 'Change availability on this computer.',
            },
            {
                value: McpAction.Remove,
                label: 'Remove server',
                description: 'Remove this saved configuration.',
            },
        ];
        while (!questions.signal.aborted) {
            const status: McpCheckStatus | undefined = this.#current(id, server)
                ? this.#checks.get(id)
                : undefined;
            const failure: ConnectorMcpCheckFailure | null = status?.failure ?? null;
            const details: readonly ConnectorPromptDetail[] = this.#details(status);
            questions.show({
                context: 'MCP',
                title: id,
                description: [
                    this.#outcome(id, server, status),
                    ...(authNotice === null ? [] : [authNotice]),
                    ...(failure !== null
                        ? [
                              endpoint === null || disabled
                                  ? 'Check the URL, command or credentials and try again.'
                                  : 'Check the URL or credentials. For OAuth, choose ' +
                                    signIn +
                                    '.',
                          ]
                        : []),
                ],
                ...(details.length === 0 ? {} : { details }),
            });
            const answer: ConnectorPromptResult = await questions.select({
                kind: ConnectorPromptKind.Select,
                id: 'mcp-actions',
                label: id,
                choices,
                initialValue: choices[0]?.value ?? McpAction.Toggle,
                hint: '↑↓ choose  Enter open  Esc back',
            });
            if (answer.action !== ConnectorPromptAction.Submit) {
                return null;
            }
            switch (answer.value) {
                case McpAction.Test:
                    await this.#test(store, questions, id, server);
                    break;
                case McpAction.SignIn:
                case McpAction.SignInAdvanced: {
                    if (endpoint === null || disabled) {
                        break;
                    }
                    const result: ConnectorMcpOAuthResult = await this.authorization.login(
                        endpoint,
                        answer.value === McpAction.SignInAdvanced,
                        options,
                        questions,
                        questions.signal,
                    );
                    if (result === ConnectorMcpOAuthResult.Completed) {
                        this.#checks.delete(id);
                        if (!oauth) {
                            return { entries: { ...catalog, [id]: { ...server, oauth: true } } };
                        }
                        authNotice = 'Signed in on this computer. Choose Test connection.';
                    } else if (result === ConnectorMcpOAuthResult.Failed) {
                        authNotice =
                            'Sign-in failed. Check the server’s OAuth settings or try OAuth options.';
                    }
                    break;
                }
                case McpAction.SignOut: {
                    if (endpoint === null || !oauth) {
                        break;
                    }
                    const result: ConnectorMcpOAuthResult = await this.authorization.logout(
                        endpoint,
                        questions,
                        questions.signal,
                    );
                    if (result === ConnectorMcpOAuthResult.Completed) {
                        this.#checks.delete(id);
                        authNotice = 'Sign-in cleared on this computer.';
                    } else if (result === ConnectorMcpOAuthResult.Failed) {
                        authNotice = 'The local sign-in could not be cleared.';
                    }
                    break;
                }
                case McpAction.Edit:
                    return await this.#paste(questions, catalog, store.directory, id);
                case McpAction.Toggle: {
                    const updated: HostJsonObject = Object.fromEntries(
                        Object.entries(server).filter(
                            ([key]: [string, HostJsonValue]): boolean =>
                                key !== 'enabled' && key !== 'disabled',
                        ),
                    );
                    this.#checks.delete(id);
                    return { entries: { ...catalog, [id]: { ...updated, disabled: !disabled } } };
                }
                case McpAction.Remove: {
                    const removed: ConnectorMcpEntries | null = await this.#remove(
                        questions,
                        catalog,
                        id,
                    );
                    if (removed !== null) {
                        return { entries: removed };
                    }
                    break;
                }
            }
        }
        return null;
    }

    async #paste(
        questions: ConnectorMcpQuestions,
        catalog: ConnectorMcpEntries,
        directory: string,
        selected?: string,
    ): Promise<ConnectorMcpEdit | null> {
        let input: string = '';
        let error: string | null = null;
        for (;;) {
            questions.show({
                context: 'MCP',
                title: selected === undefined ? 'Add MCP server' : `Edit ${selected}`,
                description: ['Paste an MCP server URL or configuration.'],
                ...(error === null
                    ? {}
                    : { status: { text: error, tone: ConnectorPromptTone.Error, busy: false } }),
            });
            const answer: ConnectorPromptResult = await questions.text({
                kind: ConnectorPromptKind.Text,
                id: 'mcp-import',
                label: 'URL or JSON',
                configurationPaste: true,
                initialValue: input,
                maximumLength: McpConfigLimits.Bytes,
                hint: 'Paste  Enter save  Ctrl+U clear  Esc back',
            });
            if (answer.action !== ConnectorPromptAction.Submit) {
                return null;
            }
            input = answer.value;
            try {
                const prepared: ConnectorMcpImport = ConnectorMcpCatalog.prepare(input, directory);
                const entries: ConnectorMcpEntries = this.#merge(
                    catalog,
                    prepared.entries,
                    selected,
                );
                const inputs: HostMcpInputRecord | null | undefined =
                    await ConnectorMcpInputPrompts.collect(prepared.inputPlan, questions);
                if (inputs === null) {
                    return null;
                }
                if (selected !== undefined) {
                    this.#checks.delete(selected);
                }
                return { entries, inputs };
            } catch (caught: unknown) {
                error = caught instanceof Error ? caught.message : 'Invalid MCP configuration.';
            }
        }
    }

    #merge(
        catalog: ConnectorMcpEntries,
        imported: ConnectorMcpEntries,
        selected: string | undefined,
    ): ConnectorMcpEntries {
        if (selected !== undefined) {
            const entries: readonly HostJsonObject[] = Object.values(imported);
            const replacement: HostJsonObject | undefined = entries[0];
            if (replacement === undefined || entries.length !== 1) {
                throw new Error('Paste a single server to replace this configuration.');
            }
            const previous: HostJsonObject | undefined = catalog[selected];
            const keepDisabled: boolean =
                previous !== undefined &&
                this.#disabled(previous) &&
                replacement['enabled'] === undefined &&
                replacement['disabled'] === undefined;
            return {
                ...catalog,
                [selected]: keepDisabled ? { ...replacement, disabled: true } : replacement,
            };
        }
        for (const [id, server] of Object.entries(imported)) {
            if (
                Object.hasOwn(catalog, id) &&
                JSON.stringify(catalog[id]) !== JSON.stringify(server)
            ) {
                throw new Error(`${id} already exists. Select it to replace its configuration.`);
            }
        }
        const updated: ConnectorMcpEntries = { ...catalog, ...imported };
        if (Object.keys(updated).length > McpConfigLimits.Servers) {
            throw new Error(`MCP catalogs can contain up to ${McpConfigLimits.Servers} servers.`);
        }
        return updated;
    }

    async #remove(
        questions: ConnectorMcpQuestions,
        catalog: ConnectorMcpEntries,
        id: string,
    ): Promise<ConnectorMcpEntries | null> {
        questions.show({
            context: 'MCP',
            title: `Remove ${id}?`,
            description: ['This removes the saved configuration from this computer.'],
        });
        const answer: ConnectorPromptResult = await questions.select({
            kind: ConnectorPromptKind.Select,
            id: 'mcp-remove',
            label: 'Remove server',
            initialValue: 'keep',
            choices: [
                { value: 'keep', label: 'Keep server', description: '' },
                { value: McpAction.Remove, label: 'Remove server', description: '' },
            ],
            hint: '↑↓ choose  Enter confirm  Esc back',
        });
        if (answer.action !== ConnectorPromptAction.Submit || answer.value !== McpAction.Remove) {
            return null;
        }
        this.#checks.delete(id);
        return Object.fromEntries(
            Object.entries(catalog).filter(
                ([name]: [string, HostJsonObject]): boolean => name !== id,
            ),
        );
    }

    async #test(
        store: ConnectorMcpCatalog,
        questions: ConnectorMcpQuestions,
        id: string,
        server: HostJsonObject,
    ): Promise<void> {
        const active: AbortController = new AbortController();
        const release: AbortController = new AbortController();
        const signal: AbortSignal = AbortSignal.any([active.signal, questions.signal]);
        questions.show(this.#testing(id, 'Starting the check…'));
        const checking: Promise<McpCheckStatus> = (async (): Promise<McpCheckStatus> => {
            const config: string = JSON.stringify(server);
            try {
                return {
                    config,
                    result: await ConnectorMcpCheck.run(
                        store.directory,
                        ConnectorMcpCatalog.forCheck(server),
                        signal,
                        (progress: ConnectorMcpCheckProgress): void => {
                            if (!release.signal.aborted) {
                                questions.show(
                                    this.#testing(id, ConnectorMcpWizard.#waiting(progress)),
                                );
                            }
                        },
                    ),
                    failure: null,
                };
            } catch (caught: unknown) {
                return {
                    config,
                    result: null,
                    failure:
                        caught instanceof ConnectorMcpCheckFailure
                            ? caught
                            : new ConnectorMcpCheckFailure(
                                  caught instanceof Error && caught.message !== ''
                                      ? caught.message
                                      : 'The MCP check failed.',
                                  [],
                                  { cause: caught },
                              ),
                };
            } finally {
                release.abort();
            }
        })();
        try {
            const result: ConnectorPromptResult = await questions.wait(
                {
                    kind: ConnectorPromptKind.Wait,
                    id: 'mcp-test',
                    label: 'Testing connection',
                    hint: 'Esc cancel',
                },
                release.signal,
            );
            if (result.action !== ConnectorPromptAction.Submit) {
                active.abort();
            }
        } finally {
            const checked: McpCheckStatus = await checking;
            if (!signal.aborted) {
                this.#checks.set(id, checked);
            }
        }
    }

    /** The live screen of a running check; the status line names the step it is waiting on. */
    #testing(id: string, text: string): ConnectorPromptPanel {
        return {
            context: 'MCP',
            title: `Testing ${id}`,
            description: [],
            status: { text, busy: true, tone: ConnectorPromptTone.Neutral },
        };
    }

    static #waiting(progress: ConnectorMcpCheckProgress): string {
        const limit: string =
            progress.timeoutMs % 1000 === 0
                ? (progress.timeoutMs / 1000).toString() + ' s'
                : progress.timeoutMs.toString() + ' ms';
        switch (progress.stage) {
            case ConnectorMcpCheckStage.Start:
                return `Starting the server (up to ${limit})…`;
            case ConnectorMcpCheckStage.Discover:
            case ConnectorMcpCheckStage.Initialize:
                return `Waiting for the server to initialize (up to ${limit})…`;
            case ConnectorMcpCheckStage.List:
                return `Waiting for the server's tool list (up to ${limit})…`;
        }
    }

    /** The first line of a server's screen: the last check's outcome for this exact configuration. */
    #outcome(id: string, server: HostJsonObject, status: McpCheckStatus | undefined): string {
        if (status?.failure != null) {
            return 'Connection failed: ' + status.failure.message;
        }
        const result: ConnectorMcpCheckResult | null | undefined = status?.result;
        if (result == null || result.tools !== 0 || this.#disabled(server)) {
            return this.#status(id, server);
        }
        if (result.offered !== 0) {
            return `Connected, but this entry's tool filter allows none of the server's ${result.offered.toString()} ${result.offered === 1 ? 'tool' : 'tools'}.`;
        }
        return 'Connected, but the server lists no tools yet. If it bridges an application (for example Roblox Studio), open that application, sign in, open a place/project and enable its MCP server, then test again.';
    }

    /** When the last check ran, which tools it found, or what the program wrote to its error output. */
    #details(status: McpCheckStatus | undefined): readonly ConnectorPromptDetail[] {
        if (status === undefined) {
            return [];
        }
        if (status.failure !== null) {
            return status.failure.details
                .slice(-5)
                .map((line: string, index: number): ConnectorPromptDetail => ({
                    label: index === 0 ? 'Program output' : '',
                    value: line,
                }));
        }
        const result: ConnectorMcpCheckResult | null = status.result;
        if (result === null) {
            return [];
        }
        const shown: readonly string[] = result.names.slice(0, 8);
        const more: number = result.tools - shown.length;
        return [
            { label: 'Last checked', value: new Date(result.checkedAt).toLocaleTimeString() },
            ...(shown.length === 0
                ? []
                : [
                      {
                          label: 'Tools',
                          value:
                              shown.join(', ') + (more > 0 ? ` and ${more.toString()} more` : ''),
                      },
                  ]),
        ];
    }

    #status(id: string, server: HostJsonObject): string {
        if (this.#disabled(server)) {
            return 'Disabled';
        }
        const checked: McpCheckStatus | undefined = this.#checks.get(id);
        if (checked === undefined || !this.#current(id, server)) {
            return 'Not tested';
        }
        if (checked.result === null) {
            return 'Connection failed';
        }
        if (checked.result.tools === 0) {
            return 'Connected, no tools';
        }
        return `Working (${checked.result.tools.toString()} ${checked.result.tools === 1 ? 'tool' : 'tools'})`;
    }

    /** A stored check describes only the exact configuration it ran with. */
    #current(id: string, server: HostJsonObject): boolean {
        return this.#checks.get(id)?.config === JSON.stringify(server);
    }

    #disabled(server: HostJsonObject): boolean {
        return server['disabled'] === true || server['enabled'] === false;
    }
}
