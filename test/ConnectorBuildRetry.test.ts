// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import { describe, expect, it } from 'vitest';
import { ConnectorBuildRetry } from '../script/ConnectorBuildRetry.js';

/** The message Node's execFile gives a failed `hdiutil create` once its standard error is no longer closed by `-quiet`. */
const busy: string =
    'Command failed: /usr/bin/hdiutil create -format UDZO -volname Nerva Connector -srcfolder /work/image /work/Nerva-Connector.dmg\nhdiutil: create failed - Resource busy\n';
const transient: RegExp = /\bResource busy\b/u;

/** Records each attempt and fails the listed ones with the supplied errors before succeeding. */
class ScriptedStep {
    readonly #failures: readonly Error[];
    #calls: number = 0;

    public constructor(failures: readonly Error[]) {
        this.#failures = failures;
    }

    public get calls(): number {
        return this.#calls;
    }

    public async run(): Promise<void> {
        const failure: Error | undefined = this.#failures[this.#calls];
        this.#calls++;
        await Promise.resolve();
        if (failure !== undefined) {
            throw failure;
        }
    }
}

describe('build step retry', (): void => {
    it('a step that succeeds first runs once without reporting or waiting', async (): Promise<void> => {
        const step: ScriptedStep = new ScriptedStep([]);
        const lines: string[] = [];
        const started: number = performance.now();
        await ConnectorBuildRetry.run(
            (): Promise<void> => step.run(),
            transient,
            [60000],
            (line: string): void => {
                lines.push(line);
            },
            new AbortController().signal,
        );
        expect(step.calls).toBe(1);
        expect(lines).toEqual([]);
        expect(performance.now() - started).toBeLessThan(1000);
    });

    it('a transient refusal is retried after its pause and each reason is reported', async (): Promise<void> => {
        const step: ScriptedStep = new ScriptedStep([new Error(busy), new Error(busy)]);
        const lines: string[] = [];
        await ConnectorBuildRetry.run(
            (): Promise<void> => step.run(),
            transient,
            [1, 2, 3],
            (line: string): void => {
                lines.push(line);
            },
            new AbortController().signal,
        );
        expect(step.calls).toBe(3);
        expect(lines).toEqual([
            `Attempt 1 of 4 failed: ${busy.trim()}; retrying in 1 ms`,
            `Attempt 2 of 4 failed: ${busy.trim()}; retrying in 2 ms`,
        ]);
    });

    it('a failure without a transient reason stops at once with the original error', async (): Promise<void> => {
        const silent: Error = new Error(
            'Command failed: /usr/bin/hdiutil create -quiet -format UDZO /work/image /work/Nerva-Connector.dmg\n',
        );
        const step: ScriptedStep = new ScriptedStep([silent]);
        const lines: string[] = [];
        await expect(
            ConnectorBuildRetry.run(
                (): Promise<void> => step.run(),
                transient,
                [1, 1],
                (line: string): void => {
                    lines.push(line);
                },
                new AbortController().signal,
            ),
        ).rejects.toBe(silent);
        expect(step.calls).toBe(1);
        expect(lines).toEqual([]);
    });

    it('a refusal that persists past the bound rethrows the last failure with its reason', async (): Promise<void> => {
        const last: Error = new Error(busy);
        const step: ScriptedStep = new ScriptedStep([new Error(busy), new Error(busy), last]);
        const lines: string[] = [];
        await expect(
            ConnectorBuildRetry.run(
                (): Promise<void> => step.run(),
                transient,
                [1, 1],
                (line: string): void => {
                    lines.push(line);
                },
                new AbortController().signal,
            ),
        ).rejects.toBe(last);
        expect(step.calls).toBe(3);
        expect(lines).toHaveLength(2);
    });

    it('cancelling during a pause stops the build without another attempt', async (): Promise<void> => {
        const step: ScriptedStep = new ScriptedStep([new Error(busy), new Error(busy)]);
        const stop: AbortController = new AbortController();
        await expect(
            ConnectorBuildRetry.run(
                (): Promise<void> => step.run(),
                transient,
                [60000, 60000],
                (): void => {
                    stop.abort();
                },
                stop.signal,
            ),
        ).rejects.toMatchObject({ name: 'AbortError' });
        expect(step.calls).toBe(1);
    });
});
