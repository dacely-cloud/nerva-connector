// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import { HostOperationError } from '../host/HostOperationError.js';
import { HostDesktopError } from '../host/HostDesktopError.js';
import {
    ConnectorHostTool,
    ConnectorHostOutcome,
    ConnectorHostLimits,
    type ConnectorHostResponse,
} from 'nerva-connector-protocol/protocol/ConnectorHost.js';
import { ConnectorHostLogs } from 'nerva-connector-protocol/protocol/ConnectorHostLogs.js';

/** Why a host operation failed, as one failed response carries it to Nexa. */
export interface ConnectorHostExplanation {
    readonly reason?: string;
    readonly detail?: string;
}

/**
 * Public error codes and effect certainty remain separate; the reason a response carries is the connector's own
 * fixed prose, never native output.
 *
 * @remarks
 * A host operation error or desktop error is written by the connector as fixed product language without paths,
 * command data or typed text, so its message is the reason. Any other error's message can quote what it read, as a
 * JSON parser quotes its input, so only its name and errno-style code leave the computer; the full local diagnosis
 * stays in `connection.log`, which `connector_logs` can return.
 */
export class ConnectorHostFailure {
    static readonly #observations: ReadonlySet<ConnectorHostTool> = new Set([
        ConnectorHostTool.ComputerInfo,
        ConnectorHostTool.NetworkResolve,
        ConnectorHostTool.EnvironmentInspect,
        ConnectorHostTool.FileRead,
        ConnectorHostTool.FileDigest,
        ConnectorHostTool.FileStat,
        ConnectorHostTool.DirectoryList,
        ConnectorHostTool.ProcessRead,
        ConnectorHostTool.TerminalRead,
        ConnectorHostTool.DesktopInfo,
        ConnectorHostTool.DesktopSnapshot,
    ]);
    static readonly #detail: RegExp = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/u;

    /** Only observations or an operation owner's explicit pre-effect evidence establish definitive failure. */
    public static response(tool: ConnectorHostTool, caught: unknown): ConnectorHostResponse {
        return {
            outcome:
                this.#observations.has(tool) ||
                (caught instanceof HostOperationError && caught.definitive) ||
                (caught instanceof HostDesktopError && caught.definitive)
                    ? ConnectorHostOutcome.Failed
                    : ConnectorHostOutcome.Indeterminate,
            resultJson: null,
            errorCode: HostOperationError.code(caught),
            ...this.explain(caught),
        };
    }

    /**
     * The reason and native cause a failed response carries for a thrown value.
     *
     * @param caught - What the operation threw
     * @returns A bounded single-line reason and, when the cause names one, a stable detail code
     */
    public static explain(caught: unknown): ConnectorHostExplanation {
        try {
            const detail: string | null = this.#cause(caught);
            const reason: string | null =
                caught instanceof HostOperationError || caught instanceof HostDesktopError
                    ? caught.message
                    : this.#generic(caught);
            const native: string =
                caught instanceof HostDesktopError && caught.nativeCode !== null
                    ? ` Native code ${caught.nativeCode.toString()}.`
                    : '';
            const text: string | null =
                reason === null ? null : this.#reason(reason.trim() + native);
            return {
                ...(text === null ? {} : { reason: text }),
                ...(detail === null ? {} : { detail }),
            };
        } catch {
            /** A hostile getter on the thrown value cannot stop the code from being reported. */
            return {};
        }
    }

    /** The stable identifier a cause names: a desktop reason, or the errno-style code behind the error. */
    static #cause(caught: unknown): string | null {
        let current: unknown = caught;
        for (let depth: number = 0; depth < 4 && current instanceof Error; depth++) {
            if (current instanceof HostDesktopError && current.reason !== 'operation-failed') {
                return this.#detail.test(current.reason) ? current.reason : null;
            }
            const code: unknown = Reflect.get(current, 'code');
            if (
                !(current instanceof HostOperationError) &&
                typeof code === 'string' &&
                this.#detail.test(code)
            ) {
                return code;
            }
            current = current.cause;
        }
        return null;
    }

    /** Errors the connector did not word itself are named, never quoted. */
    static #generic(caught: unknown): string | null {
        if (!(caught instanceof Error)) {
            return null;
        }
        const code: unknown = Reflect.get(caught, 'code');
        const syscall: unknown = Reflect.get(caught, 'syscall');
        if (typeof code === 'string' && this.#detail.test(code)) {
            return (
                `The operating system reported ${code}` +
                (typeof syscall === 'string' && this.#detail.test(syscall)
                    ? ` during ${syscall}.`
                    : '.')
            );
        }
        const name: string = this.#detail.test(caught.name) ? caught.name : 'Error';
        return `The connector stopped with an unexpected ${name}. Its local message is in connection.log; read it with connector_logs.`;
    }

    static #reason(text: string): string | null {
        const clean: string = ConnectorHostLogs.line(ConnectorHostLogs.redact(text).text);
        if (clean === '') {
            return null;
        }
        return clean.length > ConnectorHostLimits.reasonLength
            ? clean.slice(0, ConnectorHostLimits.reasonLength - 1).toWellFormed() + '…'
            : clean;
    }
}
