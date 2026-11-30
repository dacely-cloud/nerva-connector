// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import { HostMcpEnvironmentFile } from '../host/HostMcpEnvironmentFile.js';
import { HostMcpInputReference } from '../host/HostMcpInputReference.js';
import { ExecutionMachineBoundary as Boundary } from 'nerva-connector-protocol/execution/ExecutionMachineBoundary.js';
import {
    McpConfigInput,
    type McpConfigEntries,
    type McpConfigServer,
    type McpConfigStdio,
} from 'nerva-connector-protocol/protocol/McpConfigInput.js';
import { type HostMcpInputRecord, type HostMcpInputValue } from '../host/HostMcpInputStore.js';
import {
    HostMcpProtocol,
    type HostJsonObject,
    type HostJsonValue,
} from '../host/HostMcpProtocol.js';

interface InputChoice {
    readonly label: string;
    readonly value: string;
}

interface InputDefinition {
    readonly name: string;
    readonly description: string;
    readonly defaultValue?: string;
    readonly choices?: readonly InputChoice[];
    readonly editorCommand?: true;
}

export interface ConnectorMcpInputPrompt {
    readonly name: string;
    readonly description: string;
    readonly defaultValue?: string;
    readonly choices?: readonly InputChoice[];
    readonly targets: readonly string[];
}

/** Translate editor input variables before handing the portable catalog to the shared validator. */
export class ConnectorMcpInputPlan {
    static readonly #reference = '${input:';

    private constructor(
        public readonly entries: McpConfigEntries,
        public readonly prompts: readonly ConnectorMcpInputPrompt[],
        public readonly ticket: string,
        public readonly files: ReadonlyMap<string, HostMcpInputValue>,
    ) {}

    public static prepare(raw: unknown, workspace: string | undefined): ConnectorMcpInputPlan {
        const root: HostJsonObject = HostMcpProtocol.request({
            jsonrpc: '2.0',
            method: 'configuration',
            params: raw,
        }).params;
        const registered: HostJsonValue | undefined = root['inputs'];
        const ticket: string = HostMcpInputReference.createTicket();
        const definitions: Map<string, InputDefinition> = new Map();
        const supplied: readonly unknown[] =
            registered === undefined ? [] : Boundary.array(registered, HostMcpInputReference.slots);
        for (const [index, entry] of supplied.entries()) {
            const value: HostJsonObject = HostMcpProtocol.request({
                jsonrpc: '2.0',
                method: 'input',
                params: entry,
            }).params;
            const id: string = Boundary.text(value['id'], 128);
            if (id.trim() === '' || id.includes('}') || id.includes('\r') || id.includes('\n')) {
                throw new Error('Invalid MCP input ID');
            }
            if (definitions.has(id)) {
                throw new Error('MCP configuration has duplicate input IDs');
            }
            definitions.set(id, this.#definition(value, HostMcpInputReference.name(ticket, index)));
        }
        const settings: HostJsonObject = Object.fromEntries(
            Object.entries(root).filter(
                ([key]: [string, HostJsonValue]): boolean => key !== 'inputs',
            ),
        );
        const parsed: McpConfigEntries = McpConfigInput.read(
            registered === undefined ? settings : this.#rewrite(settings, definitions),
        );
        const files: Map<string, HostMcpInputValue> = new Map();
        const entries: McpConfigEntries = Object.fromEntries(
            Object.entries(parsed).map(
                ([id, server]: [string, McpConfigServer]): readonly [string, McpConfigServer] => [
                    id,
                    this.#file(server, ticket, workspace, files),
                ],
            ),
        );
        const prompts: ConnectorMcpInputPrompt[] = [];
        for (const input of definitions.values()) {
            const targets: Set<string> = new Set();
            const marker: string = HostMcpInputReference.reference(input.name);
            for (const server of Object.values(entries)) {
                if ('url' in server && server.url.includes(input.name)) {
                    throw new Error(
                        'Enter a fixed MCP server URL before importing credential inputs',
                    );
                }
                if (JSON.stringify(server).includes(marker)) {
                    targets.add(this.#target(server, workspace));
                }
            }
            if (targets.size !== 0) {
                prompts.push({
                    name: input.name,
                    description: input.description,
                    defaultValue: input.defaultValue,
                    choices: input.choices,
                    targets: [...targets],
                });
            }
        }
        return new ConnectorMcpInputPlan(entries, prompts, ticket, files);
    }

    public record(answers: ReadonlyMap<string, string>): HostMcpInputRecord | undefined {
        if (this.prompts.length === 0 && this.files.size === 0) {
            return undefined;
        }
        const inputs: Readonly<Record<string, HostMcpInputValue>> = Object.fromEntries([
            ...this.files,
            ...this.prompts.map(
                (input: ConnectorMcpInputPrompt): readonly [string, HostMcpInputValue] => {
                    const value: string = ConnectorMcpInputPlan.#value(answers.get(input.name));
                    if (
                        input.choices !== undefined &&
                        !input.choices.some(
                            (choice: InputChoice): boolean => choice.value === value,
                        )
                    ) {
                        throw new Error('Choose one of the configured MCP input values');
                    }
                    return [input.name, { value, targets: input.targets }];
                },
            ),
        ]);
        return {
            ticket: this.ticket,
            inputs,
        };
    }

    static #file(
        server: McpConfigServer,
        ticket: string,
        workspace: string | undefined,
        files: Map<string, HostMcpInputValue>,
    ): McpConfigServer {
        if ('url' in server || server.envFile === undefined) {
            return server;
        }
        if (workspace === undefined) {
            throw new Error('Import the MCP environment file through /mcp on this computer');
        }
        const { envFile, ...configured }: McpConfigStdio = server;
        if (
            Object.hasOwn(configured.env ?? {}, HostMcpInputReference.environmentFileKey) ||
            HostMcpInputReference.references(envFile).length !== 0 ||
            envFile.includes(this.#reference)
        ) {
            throw new Error(
                'Give the MCP environment file a local path without editor input references',
            );
        }
        const value: string = HostMcpEnvironmentFile.path(envFile, workspace);
        const name: string = HostMcpInputReference.name(
            ticket,
            HostMcpInputReference.slots + files.size,
        );
        const entry: McpConfigStdio = {
            ...configured,
            env: {
                ...configured.env,
                [HostMcpInputReference.environmentFileKey]: HostMcpInputReference.reference(name),
            },
        };
        files.set(name, {
            value,
            targets: [this.#target(entry, workspace)],
            environmentFile: true,
        });
        return entry;
    }

    static #target(server: McpConfigServer, workspace: string | undefined): string {
        if ('url' in server) {
            return HostMcpInputReference.networkTarget(new URL(server.url));
        }
        if (workspace === undefined) {
            throw new Error('Provide these inputs in the Connector MCP setup wizard');
        }
        return HostMcpInputReference.stdioTarget(
            {
                command: server.command,
                args: server.args ?? [],
                env: server.env ?? {},
                cwd: server.cwd ?? null,
                ...(server.inheritEnvironment === undefined
                    ? {}
                    : { inheritEnvironment: server.inheritEnvironment }),
            },
            workspace,
        );
    }

    static #definition(value: HostJsonObject, name: string): InputDefinition {
        const type: HostJsonValue | undefined = value['type'];
        if (type === 'command') {
            return { name, description: '', editorCommand: true };
        }
        const description: string = Boundary.text(value['description'], 512).trim();
        if (description.length === 0) {
            throw new Error('A Connector MCP input needs a description');
        }
        const defaultValue: string | undefined =
            value['default'] === undefined ? undefined : this.#value(value['default']);
        if (type === 'promptString') {
            if (value['password'] !== undefined && typeof value['password'] !== 'boolean') {
                throw new Error('Invalid MCP input password setting');
            }
            return { name, description, defaultValue };
        }
        if (type !== 'pickString') {
            throw new Error('Unsupported MCP input type');
        }
        const choices: readonly InputChoice[] = Boundary.array(value['options'], 32).map(
            (item: unknown): InputChoice => {
                if (typeof item === 'string') {
                    const text: string = this.#value(item);
                    return { label: text, value: text };
                }
                const option: Readonly<Record<string, unknown>> = Boundary.record(item, [
                    'label',
                    'value',
                ]);
                return {
                    label: Boundary.text(option['label'], 256),
                    value: this.#value(option['value']),
                };
            },
        );
        const distinct: Set<string> = new Set(
            choices.map((choice: InputChoice): string => choice.value),
        );
        if (
            choices.length === 0 ||
            distinct.size !== choices.length ||
            (defaultValue !== undefined && !distinct.has(defaultValue))
        ) {
            throw new Error('MCP input choices or default are invalid');
        }
        return { name, description, defaultValue, choices };
    }

    static #value(raw: unknown): string {
        const value: string = Boundary.text(raw, HostMcpInputReference.valueBytes);
        if (value.includes('\r') || value.includes('\n')) {
            throw new Error('MCP input values must fit on one line');
        }
        return value;
    }

    static #rewrite(
        raw: HostJsonValue,
        definitions: ReadonlyMap<string, InputDefinition>,
    ): HostJsonValue {
        if (typeof raw === 'string') {
            return this.#substitute(raw, definitions);
        }
        if (raw === null || typeof raw !== 'object') {
            return raw;
        }
        if (Array.isArray(raw)) {
            return raw.map((item: HostJsonValue): HostJsonValue =>
                this.#rewrite(item, definitions),
            );
        }
        return Object.fromEntries(
            Object.entries(raw).map(
                ([name, item]: [string, HostJsonValue]): readonly [string, HostJsonValue] => [
                    name,
                    this.#rewrite(item, definitions),
                ],
            ),
        );
    }

    static #substitute(text: string, definitions: ReadonlyMap<string, InputDefinition>): string {
        let result: string = '';
        let cursor: number = 0;
        for (;;) {
            const start: number = text.indexOf(this.#reference, cursor);
            if (start === -1) {
                return result + text.slice(cursor);
            }
            const end: number = text.indexOf('}', start + this.#reference.length);
            if (end === -1) {
                throw new Error('Unclosed MCP input reference');
            }
            const definition: InputDefinition | undefined = definitions.get(
                text.slice(start + this.#reference.length, end),
            );
            if (definition === undefined) {
                throw new Error('MCP configuration refers to an undeclared input');
            }
            if (definition.editorCommand === true) {
                throw new Error(
                    'Provide the editor command result as a local environment value before importing',
                );
            }
            result += text.slice(cursor, start) + HostMcpInputReference.reference(definition.name);
            cursor = end + 1;
        }
    }
}
