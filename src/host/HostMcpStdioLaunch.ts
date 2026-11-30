// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import {
    ConnectorHostErrorCode,
    ConnectorHostPlatform,
} from 'nerva-connector-protocol/protocol/ConnectorHost.js';
import {
    McpStdioLaunch,
    type McpStdioDeviceLaunch,
    type McpStdioFields,
} from 'nerva-connector-protocol/protocol/McpStdioLaunch.js';
import { HostOperationError } from './HostOperationError.js';
import type { HostProcessRequest } from './HostWorkspaceTypes.js';

/** Resolve authorized MCP launches in the Connector process, before any child is created. */
export class HostMcpStdioLaunch {
    public static resolve(request: HostProcessRequest, workspace: string): HostProcessRequest {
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
            const resolved: McpStdioFields = McpStdioLaunch.resolve(
                decoded.fields,
                { directory: decoded.workspace, platform },
                (name: string): string | undefined =>
                    Object.hasOwn(process.env, name) ? process.env[name] : undefined,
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
