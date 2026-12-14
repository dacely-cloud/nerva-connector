// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import { constants } from 'node:os';
import { ConnectorLinkFailure } from 'nerva-connector-protocol/protocol/ConnectorLink.js';
import { ConnectorSocket } from '../networking/ConnectorSocket.js';
import { ConnectorLane, ConnectorLaneFailure } from '../runtime/ConnectorLaneFailure.js';
import { ConnectorPairRejected } from '../runtime/ConnectorPairClient.js';
import {
    WindowsStateError,
    WindowsStateFailure,
    WindowsStateOperation,
    WindowsStateCheck,
    WindowsStateScope,
    isWindowsSystemError,
} from '../windows/WindowsStateProtocol.js';
import { desktopMessages } from './ConnectorDesktopMessages.js';

const calls: ReadonlySet<string> = new Set([
    'access',
    'bind',
    'chmod',
    'chown',
    'close',
    'connect',
    'copyfile',
    'fcntl',
    'fstat',
    'fsync',
    'getaddrinfo',
    'getnameinfo',
    'lstat',
    'listen',
    'mkdir',
    'open',
    'openat',
    'read',
    'readdir',
    'readlink',
    'realpath',
    'rename',
    'rmdir',
    'socket',
    'stat',
    'unlink',
    'write',
]);
const codes: ReadonlySet<string> = new Set([
    'EDQUOT',
    'ENOTFOUND',
    'EAI_AGAIN',
    'ERR_TLS_CERT_ALTNAME_INVALID',
    'ERR_TLS_HANDSHAKE_TIMEOUT',
    'ERR_SSL_WRONG_VERSION_NUMBER',
    'ERR_SSL_TLSV1_ALERT_UNKNOWN_CA',
    'ERR_SSL_TLSV1_ALERT_PROTOCOL_VERSION',
    'ERR_SSL_SSLV3_ALERT_HANDSHAKE_FAILURE',
    'ERR_OSSL_EVP_UNSUPPORTED',
    'ERR_INVALID_ARG_TYPE',
    'ERR_INVALID_ARG_VALUE',
    'ERR_INVALID_STATE',
    'ERR_ENCODING_INVALID_ENCODED_DATA',
    'ABORT_ERR',
]);

function windowsDetails(error: WindowsStateError, details: string[]): void {
    if (Object.values(WindowsStateFailure).includes(error.failure)) {
        details.push('Windows storage ' + error.failure);
        const message: string = new WindowsStateError(error.failure).message;
        if (message === error.message) {
            details.push(message);
        }
    }
    if (
        error.operation !== undefined &&
        Object.values(WindowsStateOperation).includes(error.operation)
    ) {
        details.push('operation ' + error.operation);
    }
    if (typeof error.diagnostic === 'string' && error.diagnostic.length <= 64) {
        const [scope, check, extra]: string[] = error.diagnostic.split('/');
        if (
            extra === undefined &&
            Object.values(WindowsStateScope).some(
                (value: WindowsStateScope): boolean => value === scope,
            ) &&
            Object.values(WindowsStateCheck).some(
                (value: WindowsStateCheck): boolean => value === check,
            )
        ) {
            details.push(error.diagnostic);
        }
    }
    if (isWindowsSystemError(error.systemError)) {
        details.push(error.systemError);
    }
}

/** Inspect data fields only. Avoid evaluating a thrown object's accessors or calling its stringifier. */
function field(value: Error, key: string): unknown {
    return Object.getOwnPropertyDescriptor(value, key)?.value;
}

function describe(error: Error): string {
    const details: string[] = [];
    if (error instanceof WindowsStateError) {
        windowsDetails(error, details);
    }
    if (
        error instanceof ConnectorPairRejected &&
        Object.values(ConnectorLinkFailure).includes(error.failure)
    ) {
        details.push('Pairing response ' + error.failure);
    }
    if (error instanceof ConnectorLaneFailure) {
        const lanes: ConnectorLane[] = Object.values(ConnectorLane).filter(
            (lane: ConnectorLane): boolean => error.lanes.includes(lane),
        );
        details.push('Stopped access ' + lanes.join(', '));
    }
    const message: unknown = field(error, 'message');
    if (typeof message === 'string' && message.length <= 256 && desktopMessages.has(message)) {
        details.push(message);
    }
    const code: unknown = field(error, 'code');
    if (
        typeof code === 'string' &&
        code.length <= 80 &&
        (Object.hasOwn(constants.errno, code) ||
            codes.has(code) ||
            ConnectorSocket.knownNetworkCode(code))
    ) {
        details.push(code);
    }
    const syscall: unknown = field(error, 'syscall');
    if (typeof syscall === 'string' && syscall.length <= 24 && calls.has(syscall)) {
        details.push(syscall);
    }
    const errno: unknown = field(error, 'errno');
    if (typeof errno === 'number' && Number.isInteger(errno) && Math.abs(errno) <= 2147483648) {
        details.push('errno ' + String(errno));
    }
    const status: unknown =
        field(error, 'statusCode') ?? field(error, 'httpStatus') ?? field(error, 'status');
    if (typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599) {
        details.push('HTTP ' + String(status));
    }
    if (details.length > 0) {
        return details.join(' · ');
    }
    if (error instanceof SyntaxError) {
        return 'SyntaxError';
    }
    if (error instanceof TypeError) {
        return 'TypeError';
    }
    if (error instanceof RangeError) {
        return 'RangeError';
    }
    if (error instanceof AggregateError) {
        return 'AggregateError';
    }
    const name: unknown = error instanceof DOMException ? error.name : field(error, 'name');
    if (name === 'TimeoutError' || name === 'AbortError') {
        return name;
    }
    return 'Error';
}

/** Bounded breadth-first traversal also handles cycles and nested cleanup failures. */
export function desktopDetails(error: unknown): string {
    const pending: unknown[] = [error];
    const seen: Set<Error> = new Set();
    const lines: string[] = [];
    for (let index: number = 0; index < pending.length; index++) {
        const current: unknown = pending[index];
        try {
            if (!(current instanceof Error) || seen.has(current)) {
                continue;
            }
            seen.add(current);
            lines.push(describe(current));
            for (const key of ['cause', 'error', 'suppressed']) {
                const nested: unknown = field(current, key);
                if (nested !== undefined && pending.length < 24) {
                    pending.push(nested);
                }
            }
            if (current instanceof AggregateError) {
                const errors: unknown = field(current, 'errors');
                if (Array.isArray(errors)) {
                    for (
                        let item: number = 0;
                        item < errors.length && pending.length < 24;
                        item++
                    ) {
                        pending.push(errors[item]);
                    }
                }
            }
        } catch {
            // An unreadable diagnostic must never terminate the control pipe.
        }
    }
    return lines.join('\nCaused by ').slice(0, 2000);
}
