// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import {
    FolderOperation,
    type FolderChange,
    type ApprovedFolder,
} from '../runtime/ConnectorFolderAccess.js';
import { Boundary } from 'nerva-connector-protocol/protocol/Boundary.js';
import { ConnectorEnrollmentCodec } from 'nerva-connector-protocol/protocol/ConnectorEnrollmentCodec.js';
import { ConnectorSetupCodec } from '../runtime/ConnectorSetupCodec.js';
import type { McpServerTransport } from 'nerva-connector-protocol/system/McpServerSummary.js';
import type { ConnectorActivityEntry } from '../runtime/ConnectorActivity.js';

/** UTF-8 frame bound shared with the native shell. */
export const DesktopFrameBytes = 65536;

/** The shell receives complete public snapshots. Device identity files and proofs stay in the child. */
export const DesktopState = {
    Paused: 'paused',
    Connecting: 'connecting',
    Pairing: 'pairing',
    Expired: 'expired',
    Denied: 'denied',
    Revoked: 'revoked',
    Online: 'online',
    Reconnecting: 'reconnecting',
    Error: 'error',
} as const;
export type DesktopState = (typeof DesktopState)[keyof typeof DesktopState];

/** Only fixed descriptions cross the pipe, never file paths, arguments, results or command lines. */
export type DesktopActivity = Pick<
    ConnectorActivityEntry,
    'id' | 'title' | 'state' | 'startedAtMs'
>;

/** Wire fields are a whitelist. In particular there is no general-purpose logging event. */
export interface DesktopStatus {
    readonly state: DesktopState;
    readonly name: string;
    readonly folder: string;
    readonly enabled: boolean;
    readonly environmentId: string | null;
    readonly code: string | null;
    readonly expiresAtMs: string | null;
    /** SHA-256 of the issued link ID, a newline and the local public key. */
    readonly pairingFingerprint?: string;
    readonly error: string | null;
    readonly mcp?: DesktopMcpResult;
    readonly folderAccess?: DesktopFolderAccess;
}
export interface DesktopFolderAccess {
    readonly revision: string;
    readonly roots: readonly Pick<ApprovedFolder, 'path' | 'writable'>[];
}
/** The computer and task directory shown during a local review. */
interface DesktopTarget {
    readonly environmentId: string;
    readonly folder: string;
}
export interface DesktopFolders extends FolderChange, DesktopTarget {
    readonly action: typeof DesktopAction.Folders;
}

export interface DesktopSnapshot extends DesktopStatus {
    readonly activity: readonly DesktopActivity[];
}

/** A single privileged command binds the reviewed environment and task directory to the local grant. */
export const DesktopAction = {
    Status: 'status',
    Mcp: 'mcp',
    Folders: 'folders',
    Setup: 'setup',
    Connect: 'connect',
    Renew: 'renew',
    Pause: 'pause',
    Enable: 'enable',
    Disable: 'disable',
    Logout: 'logout',
} as const;

export interface DesktopControl {
    readonly action: Exclude<
        (typeof DesktopAction)[keyof typeof DesktopAction],
        | typeof DesktopAction.Folders
        | typeof DesktopAction.Setup
        | typeof DesktopAction.Enable
        | typeof DesktopAction.Mcp
    >;
}
export interface DesktopSetup {
    readonly action: typeof DesktopAction.Setup;
    readonly name: string;
    readonly folder: string;
}
export interface DesktopEnable extends DesktopTarget {
    readonly action: typeof DesktopAction.Enable;
    /** Present only when explicitly replacing the reviewed folder approval. */
    readonly revision?: string;
}
export const McpOperation = { List: 'list', Add: 'add', Remove: 'remove', Check: 'check' } as const;
export const McpFailure = {
    Access: 'access',
    Invalid: 'invalid',
    Duplicate: 'duplicate',
    Changed: 'changed',
    Storage: 'storage',
    Limit: 'limit',
    Inputs: 'inputs',
} as const;
export type McpFailure = (typeof McpFailure)[keyof typeof McpFailure];

export interface DesktopMcp extends DesktopTarget {
    readonly action: typeof DesktopAction.Mcp;
    readonly requestId: string;
    readonly operation: (typeof McpOperation)[keyof typeof McpOperation];
    readonly revision: string;
    readonly value: string;
}

/** A legacy definition can still be removed if its transport no longer validates. */
export interface DesktopMcpServer {
    readonly name: string;
    readonly transport: McpServerTransport | null;
    readonly enabled: boolean;
}
export interface DesktopMcpResult {
    readonly requestId: string;
    readonly revision: string;
    readonly servers: readonly DesktopMcpServer[];
    readonly error: McpFailure | null;
    readonly running?: readonly string[];
    readonly check?: DesktopMcpCheck;
}
export interface DesktopMcpCheck {
    readonly name: string;
    readonly tools: number | null;
}
export type DesktopCommand =
    DesktopControl | DesktopSetup | DesktopEnable | DesktopMcp | DesktopFolders;

const folderRevision: RegExp = /^[1-9]\d{0,19}$/u;

/** Only the local catalog command may carry an MCP import, as one bounded text field. */
export function desktopCommand(line: string): DesktopCommand {
    const raw: unknown = JSON.parse(line);
    const value: Readonly<Record<string, unknown>> = Boundary.record(raw, [
        'action',
        'name',
        'path',
        'folder',
        'environmentId',
        'requestId',
        'operation',
        'revision',
        'value',
    ]);
    // JSON.parse keeps the last duplicate. Require exactly one key separator per field
    // in this flat grammar, counting outside strings (including escaped field names).
    let fields: number = 0;
    let quoted: boolean = false;
    for (let index: number = 0; index < line.length; index++) {
        if (quoted && line[index] === '\\') {
            index++;
        } else if (line[index] === '"') {
            quoted = !quoted;
        } else if (!quoted && line[index] === ':') {
            fields++;
        }
    }
    if (fields !== Object.keys(value).length) {
        throw new Error('Duplicate desktop field');
    }
    const action: unknown = value['action'];
    switch (action) {
        case DesktopAction.Connect:
        case DesktopAction.Status:
        case DesktopAction.Renew:
        case DesktopAction.Pause:
        case DesktopAction.Disable:
        case DesktopAction.Logout:
            Boundary.record(value, ['action']);
            return { action };
        case DesktopAction.Folders:
        case DesktopAction.Mcp:
        case DesktopAction.Setup:
        case DesktopAction.Enable: {
            const folder: unknown = value['folder'];
            if (
                typeof folder !== 'string' ||
                ConnectorSetupCodec.tasksDirectory(folder) !== folder
            ) {
                throw new Error('Invalid task folder');
            }
            if (action === DesktopAction.Folders) {
                Boundary.record(value, [
                    'action',
                    'folder',
                    'environmentId',
                    'operation',
                    'path',
                    'revision',
                ]);
                const operation: unknown = value['operation'];
                const path: unknown = value['path'];
                const revision: unknown = value['revision'];
                if (
                    (operation !== FolderOperation.Start &&
                        operation !== FolderOperation.Read &&
                        operation !== FolderOperation.Write &&
                        operation !== FolderOperation.Remove) ||
                    typeof path !== 'string' ||
                    ConnectorSetupCodec.tasksDirectory(path) !== path ||
                    typeof revision !== 'string' ||
                    (operation === FolderOperation.Start
                        ? path !== folder || revision !== ''
                        : path === folder || !folderRevision.test(revision))
                ) {
                    throw new Error('Invalid folder request');
                }
                return {
                    action,
                    folder,
                    environmentId: Boundary.id(value['environmentId']),
                    operation,
                    path,
                    revision,
                };
            }
            if (action === DesktopAction.Mcp) {
                Boundary.record(value, [
                    'action',
                    'folder',
                    'environmentId',
                    'operation',
                    'value',
                    'revision',
                    'requestId',
                ]);
                const operation: unknown = value['operation'];
                const revision: unknown = value['revision'];
                const input: unknown = value['value'];
                if (
                    (operation !== McpOperation.List &&
                        operation !== McpOperation.Add &&
                        operation !== McpOperation.Check &&
                        operation !== McpOperation.Remove) ||
                    typeof revision !== 'string' ||
                    typeof input !== 'string' ||
                    !input.isWellFormed() ||
                    (operation === McpOperation.List
                        ? revision !== '' || input !== ''
                        : !/^[a-f0-9]{64}$/u.test(revision) ||
                          input.trim() === '' ||
                          Buffer.byteLength(input) > DesktopFrameBytes)
                ) {
                    throw new Error('Invalid MCP request');
                }
                return {
                    action,
                    folder,
                    environmentId: Boundary.id(value['environmentId']),
                    requestId: Boundary.id(value['requestId']),
                    operation,
                    revision,
                    value: input,
                };
            }
            if (action === DesktopAction.Enable) {
                Boundary.record(value, ['action', 'folder', 'environmentId', 'revision']);
                const environmentId: string = Boundary.id(value['environmentId']);
                if (!Object.hasOwn(value, 'revision')) {
                    return { action, folder, environmentId };
                }
                const revision: unknown = value['revision'];
                if (typeof revision !== 'string' || !folderRevision.test(revision)) {
                    throw new Error('Invalid folder approval revision');
                }
                return { action, folder, environmentId, revision };
            }
            Boundary.record(value, ['action', 'name', 'folder']);
            const name: string = ConnectorEnrollmentCodec.name(value['name']);
            if (name.trim() === '' || !name.isWellFormed() || /[\p{Cc}\p{Cf}]/u.test(name)) {
                throw new Error('Invalid name');
            }
            return { action, name, folder };
        }
        default:
            throw new Error('Unknown desktop action');
    }
}
