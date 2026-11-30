// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

/** The step of an MCP check that was in progress when it failed. */
export const ConnectorMcpCheckStage = {
    Start: 'start',
    Discover: 'discover',
    Initialize: 'initialize',
    List: 'list',
} as const;
/** One step of an MCP check. */
export type ConnectorMcpCheckStage =
    (typeof ConnectorMcpCheckStage)[keyof typeof ConnectorMcpCheckStage];

/** What a local stdio check observed of the program it started. */
export interface ConnectorMcpCheckProgram {
    /** The program's last non-empty error-output lines, oldest first. */
    readonly stderr: readonly string[];
    /** True once the program and its process tree have ended. */
    readonly exited: boolean;
    /** The operating system could not start the program, so it has no exit code. */
    readonly launchFailed: boolean;
    /** The program's exit code once it has exited. */
    readonly exitCode: number | null;
    /** The signal that ended the program, on POSIX. */
    readonly signal: string | null;
}

/** What a check knew when it failed. */
export interface ConnectorMcpCheckObservation {
    /** The step in progress. */
    readonly stage: ConnectorMcpCheckStage;
    /** The started stdio program, or null for a network server or a program that never started. */
    readonly program: ConnectorMcpCheckProgram | null;
    /** The program closed its output before replying. */
    readonly closed: boolean;
    /** The time limit of the phase whose deadline ended the check, or null when none did. */
    readonly timeoutMs: number | null;
    /** The server was reached by URL rather than started as a program. */
    readonly network: boolean;
}

/**
 * A failed MCP check that names its concrete cause.
 *
 * @remarks
 * The message says what failed and while doing what: the program could not start, it exited (with its code) before
 * answering, it did not answer in time, or the server refused or returned something invalid. The details carry the
 * last lines the program wrote to its error output. Both are shown only in this computer's own console.
 */
export class ConnectorMcpCheckFailure extends Error {
    static readonly #stageText: Readonly<Record<ConnectorMcpCheckStage, string>> = {
        [ConnectorMcpCheckStage.Start]: 'starting',
        [ConnectorMcpCheckStage.Discover]: 'the discovery request',
        [ConnectorMcpCheckStage.Initialize]: 'the initialize request',
        [ConnectorMcpCheckStage.List]: 'the tools/list request',
    };

    /**
     * @param message - One line naming the cause
     * @param details - The program's last error-output lines, oldest first
     */
    public constructor(
        message: string,
        public readonly details: readonly string[],
        options?: ErrorOptions,
    ) {
        super(message, options);
        this.name = 'ConnectorMcpCheckFailure';
    }

    /**
     * Describe why a check failed from what it observed.
     *
     * @param caught - What the check threw
     * @param observed - The step in progress and what the check saw of the program
     * @returns The failure to show; an existing failure is returned unchanged
     */
    public static describe(
        caught: unknown,
        observed: ConnectorMcpCheckObservation,
    ): ConnectorMcpCheckFailure {
        if (caught instanceof ConnectorMcpCheckFailure) {
            return caught;
        }
        const program: ConnectorMcpCheckProgram | null = observed.program;
        const cause: string =
            caught instanceof Error && caught.message.trim() !== ''
                ? this.#line(caught.message)
                : 'The MCP check failed.';
        const step: string =
            observed.stage === ConnectorMcpCheckStage.Start && observed.network
                ? 'connecting to the server'
                : this.#stageText[observed.stage];
        let message: string;
        if (observed.closed && program?.launchFailed === true) {
            message =
                'Could not start the MCP program. Check that the command exists on this computer.';
        } else if (observed.closed) {
            message =
                'The MCP program ' +
                (program?.exited === true ? 'exited' : 'closed its output') +
                (program?.exitCode !== null && program?.exitCode !== undefined
                    ? ' with code ' + program.exitCode.toString()
                    : program?.signal !== null && program?.signal !== undefined
                      ? ' on ' + program.signal
                      : '') +
                ' before answering ' +
                step +
                '.';
        } else if (observed.timeoutMs !== null) {
            const limit: string = this.#duration(observed.timeoutMs);
            message =
                observed.stage === ConnectorMcpCheckStage.Start
                    ? 'Timed out ' + step + ' after ' + limit + '.'
                    : 'No answer to ' + step + ' within ' + limit + '.';
        } else if (observed.stage === ConnectorMcpCheckStage.Start && !observed.network) {
            message = 'Could not start the MCP program: ' + cause;
        } else {
            message = cause;
        }
        return new ConnectorMcpCheckFailure(message, program?.stderr ?? [], { cause: caught });
    }

    /** Whole seconds when exact, otherwise milliseconds. */
    static #duration(milliseconds: number): string {
        if (milliseconds % 1000 !== 0) {
            return milliseconds.toString() + ' ms';
        }
        const seconds: number = milliseconds / 1000;
        return seconds.toString() + (seconds === 1 ? ' second' : ' seconds');
    }

    /** Keep one bounded line of printable text. */
    static #line(text: string): string {
        const line: string = text.replace(/[\p{Cc}\p{Cf}]+/gu, ' ').trim();
        return line.length > 300 ? line.slice(0, 299) + '…' : line;
    }
}
