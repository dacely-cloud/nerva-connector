// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import { HostMcpInputReference } from '../host/HostMcpInputReference.js';
import { type HostMcpInputRecord } from '../host/HostMcpInputStore.js';
import type { ConnectorMcpInputPlan } from '../runtime/ConnectorMcpInputPlan.js';
import type { ConnectorPermissionQuestions } from './ConnectorPermissionPrompt.js';
import {
    ConnectorPromptAction,
    ConnectorPromptKind,
    type ConnectorPromptChoice,
    type ConnectorPromptResult,
} from './ConnectorPromptTypes.js';

/** Collect answers locally. Canceling any prompt leaves the saved configuration untouched. */
export class ConnectorMcpInputPrompts {
    public static async collect(
        plan: ConnectorMcpInputPlan | null,
        questions: ConnectorPermissionQuestions,
    ): Promise<HostMcpInputRecord | null | undefined> {
        if (plan === null || plan.prompts.length === 0) {
            return undefined;
        }
        const answers: Map<string, string> = new Map();
        for (const input of plan.prompts) {
            questions.show({
                context: 'MCP',
                title: input.description,
                description: ['The answer is saved on this computer.'],
            });
            const answer: ConnectorPromptResult =
                input.choices === undefined
                    ? await questions.text({
                          kind: ConnectorPromptKind.Text,
                          id: 'mcp-input',
                          label: 'Value',
                          masked: true,
                          initialValue: input.defaultValue ?? '',
                          maximumLength: HostMcpInputReference.valueBytes,
                          hint: 'Enter save  Esc cancel',
                      })
                    : await questions.select({
                          kind: ConnectorPromptKind.Select,
                          id: 'mcp-input-choice',
                          label: input.description,
                          choices: input.choices.map((item): ConnectorPromptChoice => ({
                              ...item,
                              description: '',
                          })),
                          initialValue: input.defaultValue ?? input.choices[0]?.value ?? '',
                          hint: '↑↓ choose  Enter save  Esc cancel',
                      });
            if (answer.action !== ConnectorPromptAction.Submit) {
                return null;
            }
            answers.set(input.name, answer.value);
        }
        return plan.record(answers);
    }
}
