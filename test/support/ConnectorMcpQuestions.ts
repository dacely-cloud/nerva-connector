// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import { expect } from 'vitest';
import type { ConnectorMcpQuestions } from '../../src/cli/ConnectorMcpWizard.js';
import {
    ConnectorPromptAction,
    type ConnectorPromptPanel,
    type ConnectorPromptResult,
    type ConnectorPromptSelect,
    type ConnectorPromptText,
} from '../../src/cli/ConnectorPromptTypes.js';

/** Drive the same typed prompt controls as the native console. */
export class McpQuestions implements ConnectorMcpQuestions {
    public readonly panels: ConnectorPromptPanel[] = [];
    public readonly choices: ConnectorPromptSelect[] = [];
    public readonly fields: ConnectorPromptText[] = [];
    #index: number = 0;

    public constructor(
        public readonly answers: readonly ConnectorPromptResult[],
        public readonly signal: AbortSignal = new AbortController().signal,
    ) {}

    public show(panel: ConnectorPromptPanel): void {
        this.panels.push(panel);
    }
    public text(question: ConnectorPromptText): Promise<ConnectorPromptResult> {
        this.fields.push(question);
        return Promise.resolve(this.#next());
    }
    public select(question: ConnectorPromptSelect): Promise<ConnectorPromptResult> {
        this.choices.push(question);
        const answer: ConnectorPromptResult = this.#next();
        if (answer.action === ConnectorPromptAction.Submit) {
            expect(question.choices.some((choice): boolean => choice.value === answer.value)).toBe(
                true,
            );
        }
        return Promise.resolve(answer);
    }
    public confirm(): Promise<ConnectorPromptResult> {
        throw new Error('Unexpected confirmation control');
    }
    public async wait(
        _question: Parameters<ConnectorMcpQuestions['wait']>[0],
        release: AbortSignal,
    ): Promise<ConnectorPromptResult> {
        if (!release.aborted) {
            await new Promise<void>((resolve: () => void): void =>
                release.addEventListener('abort', resolve, { once: true }),
            );
        }
        return submit('');
    }
    #next(): ConnectorPromptResult {
        const answer: ConnectorPromptResult | undefined = this.answers[this.#index++];
        if (answer === undefined) {
            throw new Error('Unexpected MCP screen');
        }
        return answer;
    }
}

export function submit(value: string): ConnectorPromptResult {
    return { action: ConnectorPromptAction.Submit, value };
}
