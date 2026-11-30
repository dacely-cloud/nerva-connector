// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import { HostMcpInputReference } from './HostMcpInputReference.ts';
import {
    ConnectorHostErrorCode,
    ConnectorHostPlatform,
} from 'nerva-connector-protocol/protocol/ConnectorHost.js';
import {
    McpStdioLaunch,
    type McpStdioDeviceLaunch,
    type McpStdioFields,
} from 'nerva-connector-protocol/protocol/McpStdioLaunch.js';
import { HostMcpInputStore } from './HostMcpInputStore.ts';
import { HostOperationError } from './HostOperationError.js';
import type { HostProcessRequest } from './HostWorkspaceTypes.js';

/** Resolve authorized MCP launches in the Connector process, before any child is created. */
export class HostMcpStdioLaunch {
    public static async resolve(
        request: HostProcessRequest,
        workspace: string,
    ): Promise<HostProcessRequest> {
        try {
            const decoded: McpStdioDeviceLaunch = McpStdioLaunch.readDeviceEnvelope({
                command: McpStdioLaunch.deviceExecutable,
                args: request.arguments,
                env: request.environment,
                cwd: workspace,
            });
            const platform: ConnectorHostPlatform =
                process.platform === 'win32'
                    ? ConnectorHostPlatform.Windows
                    : process.platform === 'darwin'
                      ? ConnectorHostPlatform.MacOs
                      : ConnectorHostPlatform.Linux;
            const values: readonly string[] = [
                decoded.fields.command,
                ...decoded.fields.args,
                ...Object.values(decoded.fields.env),
                decoded.fields.cwd ?? '',
            ];
            const names: readonly string[] = values.flatMap((value: string): readonly string[] =>
                HostMcpInputReference.references(value),
            );
            const answers: ReadonlyMap<string, string> =
                names.length === 0
                    ? new Map<string, string>()
                    : await HostMcpInputStore.resolve(
                          names,
                          HostMcpInputReference.stdioTarget(decoded.fields, decoded.workspace),
                      );
            const resolved: McpStdioFields = McpStdioLaunch.resolve(
                decoded.fields,
                { directory: decoded.workspace, platform },
                (name: string): string | undefined =>
                    HostMcpInputReference.reserved(name)
                        ? answers.get(name)
                        : Object.hasOwn(process.env, name)
                          ? process.env[name]
                          : undefined,
            );
            if (resolved.command === McpStdioLaunch.deviceExecutable) {
                throw new Error('MCP launch cannot reference the Connector launcher itself');
            }
            return {
                ...request,
                executable: resolved.command,
                arguments: resolved.args,
                environment: resolved.env,
                directory: resolved.cwd,
            };
        } catch (error: unknown) {
            throw new HostOperationError(
                ConnectorHostErrorCode.InvalidRequest,
                error instanceof Error ? error.message : 'Invalid Connector MCP launch',
                true,
            );
        }
    }
}
