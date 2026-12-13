// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import { Boundary } from 'nerva-connector-protocol/protocol/Boundary.js';
import { ConnectorEnrollmentCodec } from 'nerva-connector-protocol/protocol/ConnectorEnrollmentCodec.js';
import { ConnectorSetupCodec } from '../runtime/ConnectorSetupCodec.js';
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
    readonly error: string | null;
}

export interface DesktopSnapshot extends DesktopStatus {
    readonly activity: readonly DesktopActivity[];
}

/** A single privileged command binds the reviewed environment and task directory to the local grant. */
export const DesktopAction = {
    Status: 'status',
    Setup: 'setup',
    Connect: 'connect',
    Renew: 'renew',
    Pause: 'pause',
    Enable: 'enable',
    Disable: 'disable',
    Logout: 'logout',
} as const;

interface DesktopControl {
    readonly action: Exclude<
        (typeof DesktopAction)[keyof typeof DesktopAction],
        typeof DesktopAction.Setup | typeof DesktopAction.Enable
    >;
}
export interface DesktopSetup {
    readonly action: typeof DesktopAction.Setup;
    readonly name: string;
    readonly folder: string;
}
export interface DesktopEnable {
    readonly action: typeof DesktopAction.Enable;
    readonly environmentId: string;
    readonly folder: string;
}
export type DesktopCommand = DesktopControl | DesktopSetup | DesktopEnable;

/** Accept only the local control protocol, never a CLI argument list, URL, script or arbitrary config. */
export function desktopCommand(line: string): DesktopCommand {
    const raw: unknown = JSON.parse(line);
    const value: Readonly<Record<string, unknown>> = Boundary.record(raw, [
        'action',
        'name',
        'folder',
        'environmentId',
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
        case DesktopAction.Setup:
        case DesktopAction.Enable: {
            const folder: unknown = value['folder'];
            if (
                typeof folder !== 'string' ||
                ConnectorSetupCodec.tasksDirectory(folder) !== folder
            ) {
                throw new Error('Invalid task folder');
            }
            if (action === DesktopAction.Enable) {
                Boundary.record(value, ['action', 'folder', 'environmentId']);
                return { action, folder, environmentId: Boundary.id(value['environmentId']) };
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
