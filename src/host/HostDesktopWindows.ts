// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import { Boundary } from 'nerva-connector-protocol/protocol/Boundary.js';
import {
    HostApplication,
    type HostApplicationResult,
    type HostDesktopFrame,
} from './HostApplication.js';
import { HostDesktopWindowsChannel } from './HostDesktopWindowsChannel.js';
import { HostDesktopError } from './HostDesktopError.js';
import { ConnectorHostKeyChord } from 'nerva-connector-protocol/protocol/ConnectorHostKeyChord.js';
import { HostDesktopWindowTarget } from './HostDesktopWindowTarget.js';
import { HostDesktopTextFieldOptions } from './HostDesktopTextFieldOptions.js';
import { HostWorkspaceValidation } from './HostWorkspaceValidation.js';
import { HostDesktopWindowSelection } from './HostDesktopWindowSelection.js';
import {
    HostDesktopBackend,
    HostDesktopScope,
    HostDesktopUnavailable,
    HostDesktopLimits,
    type HostDesktopDriver,
    type HostDesktopInfo,
    type HostDesktopPointerRequest,
    type HostDesktopKeyRequest,
    type HostDesktopTextField,
    type HostDesktopRectangle,
    type HostDesktopWindow,
    type HostDesktopWindowEntry,
} from './HostDesktopTypes.js';
import {
    ConnectorHostKeyAction,
    type ConnectorHostPointerButton,
} from 'nerva-connector-protocol/protocol/ConnectorHostArgumentChoices.js';

/**
 * A caller-verified compiled Win32 helper performs bounded desktop operations in the current interactive session.
 *
 * @remarks
 * One long-lived helper answers every operation of the session over {@link HostDesktopWindowsChannel}; it starts on
 * first use and stops when idle or when the session closes.
 */
export class HostDesktopWindows implements HostDesktopDriver, AsyncDisposable {
    /** Held keys and buttons stay down until the session sends their release through the helper. */
    public readonly closeReleasesInput: boolean = false;
    readonly #keys: Map<string, string> = new Map();
    readonly #channel: HostDesktopWindowsChannel | null;

    /**
     * Prepares the driver; the helper starts with the first desktop operation.
     *
     * @param executable - The verified host helper, or undefined when this build has none
     * @param environment - The desktop session environment the helper runs with
     */
    public constructor(
        public readonly executable: string | undefined,
        public readonly environment: NodeJS.ProcessEnv,
    ) {
        this.#channel =
            executable === undefined
                ? null
                : new HostDesktopWindowsChannel(executable, ['--desktop'], environment);
    }

    /** Native observation rejects service/locked/unavailable desktops instead of inventing GUI availability. */
    public async info(): Promise<HostDesktopInfo> {
        if (this.executable === undefined) {
            return {
                platform: process.platform,
                backend: HostDesktopBackend.Unavailable,
                scope: HostDesktopScope.Desktop,
                prerequisites: [],
                available: false,
                reason: HostDesktopUnavailable.Unavailable,
                x: 0,
                y: 0,
                width: 0,
                height: 0,
            };
        }
        const raw: unknown = JSON.parse(
            (await this.#read({ operation: 'info' }, 4096)).toString('utf8'),
        );
        const value: Readonly<Record<string, unknown>> = Boundary.record(raw, [
            'available',
            'x',
            'y',
            'width',
            'height',
        ]);
        if (value['available'] !== true) {
            return {
                platform: process.platform,
                backend: HostDesktopBackend.Unavailable,
                scope: HostDesktopScope.Desktop,
                prerequisites: [],
                available: false,
                reason: HostDesktopUnavailable.Unavailable,
                x: 0,
                y: 0,
                width: 0,
                height: 0,
            };
        }
        return {
            platform: process.platform,
            backend: HostDesktopBackend.Windows,
            scope: HostDesktopScope.Desktop,
            prerequisites: [],
            available: true,
            reason: null,
            x: this.#coordinate(value['x']),
            y: this.#coordinate(value['y']),
            width: HostWorkspaceValidation.count(Boundary.count(value['width'], 65535), 1, 65535),
            height: HostWorkspaceValidation.count(Boundary.count(value['height'], 65535), 1, 65535),
        };
    }

    /** PNG output is decoded from the verified native helper without using temporary files. */
    public async capture(maximumWidth: number, maximumHeight: number): Promise<Buffer> {
        return await this.#read(
            { operation: 'screenshot', maximumWidth, maximumHeight },
            HostDesktopLimits.imageBytes,
        );
    }

    /** Taskbar-style application windows, front to back, each with its verified `win32:v1` identity. */
    public async windows(): Promise<readonly HostDesktopWindowEntry[]> {
        const raw: unknown = JSON.parse(
            (await this.#read({ operation: 'windows' }, HostDesktopLimits.resultBytes)).toString(
                'utf8',
            ),
        );
        const listed: unknown = Boundary.record(raw, ['windows'])['windows'];
        if (!Array.isArray(listed) || listed.length > HostDesktopLimits.windows) {
            throw new Error('Invalid desktop window listing');
        }
        return listed.map((entry: unknown): HostDesktopWindowEntry => ({
            window: HostDesktopWindowSelection.window(entry, (target: unknown): string =>
                HostDesktopWindowTarget.read(target),
            ),
            aliases: [],
        }));
    }

    /** The window renders itself, so windows covering it never appear in its PNG. */
    public async captureWindow(
        window: HostDesktopWindow,
        source: HostDesktopRectangle,
        maximumWidth: number,
        maximumHeight: number,
    ): Promise<Buffer> {
        return await this.#read(
            {
                operation: 'window-screenshot',
                target: window.target,
                ...HostDesktopWindows.#source(source),
                maximumWidth,
                maximumHeight,
            },
            HostDesktopLimits.imageBytes,
        );
    }

    /** One window as an inline JPEG; its source is the window's part of the desktop and its target the window. */
    public async snapshotWindow(
        window: HostDesktopWindow,
        source: HostDesktopRectangle,
    ): Promise<HostDesktopFrame> {
        const raw: unknown = JSON.parse(
            (
                await this.#read(
                    {
                        operation: 'window-snapshot',
                        target: window.target,
                        ...HostDesktopWindows.#source(source),
                    },
                    HostDesktopLimits.resultBytes,
                )
            ).toString('utf8'),
        );
        const frame: HostDesktopFrame = HostApplication.frame(raw);
        if (
            frame.sourceX !== source.x ||
            frame.sourceY !== source.y ||
            frame.sourceWidth !== source.width ||
            frame.sourceHeight !== source.height
        ) {
            throw new HostDesktopError('window-snapshot', 'source-geometry', null);
        }
        return frame;
    }

    /** Exactly the four rectangle fields the helper accepts. */
    static #source(source: HostDesktopRectangle): HostDesktopRectangle {
        return { x: source.x, y: source.y, width: source.width, height: source.height };
    }

    /** Native Start menu resolution and one screen capture share the same bounded callback. */
    public async openApplication(
        name: string,
        url?: string,
        workspaceFile?: string,
    ): Promise<HostApplicationResult> {
        let address: string | undefined;
        if (url !== undefined) {
            try {
                address = HostApplication.address(url);
            } catch {
                throw new HostDesktopError('application-open', 'application-browser-url', null);
            }
        }
        const raw: unknown = JSON.parse(
            (
                await this.#effect(
                    {
                        operation: 'application-open',
                        name,
                        ...(address === undefined ? {} : { url: address }),
                        ...(workspaceFile === undefined ? {} : { workspaceFile }),
                    },
                    HostDesktopLimits.resultBytes,
                )
            ).toString('utf8'),
        );
        return HostApplication.result(raw);
    }

    /** Read a desktop image directly, without creating an artifact or selecting a workspace. */
    public async snapshot(): Promise<HostDesktopFrame> {
        const raw: unknown = JSON.parse(
            (await this.#read({ operation: 'snapshot' }, HostDesktopLimits.resultBytes)).toString(
                'utf8',
            ),
        );
        return HostApplication.frame(raw);
    }

    /** Win32 input uses explicit physical coordinates and named button actions. */
    public async pointer(request: HostDesktopPointerRequest): Promise<void> {
        await this.#effect({ operation: 'pointer', ...request }, 4096);
    }

    /** Cleanup releases owned buttons without changing pointer position. */
    public async releaseButton(button: ConnectorHostPointerButton): Promise<void> {
        await this.#effect({ operation: 'button-up', button }, 4096);
    }

    /** Named keys are translated to native virtual keys by the fixed helper. */
    public async key(request: HostDesktopKeyRequest): Promise<void> {
        if (!ConnectorHostKeyChord.accepts(request.key, request.action)) {
            throw new HostDesktopError('key', 'key-chord', 0);
        }
        const key: string = request.key;
        const owned: string | undefined = this.#keys.get(key);
        if (request.action === ConnectorHostKeyAction.Up && request.target === undefined) {
            if (owned === undefined) {
                throw new HostDesktopError('key', 'keyboard-owned-input-changed', 0);
            }
            await this.#effect({ operation: 'key-release', key }, 4096);
            this.#keys.delete(key);
            return;
        }
        const target: string = this.#target(request.target, 'key');
        if ([...this.#keys.values()].some((heldTarget: string): boolean => heldTarget !== target)) {
            throw new HostDesktopError('key', 'keyboard-owned-input-changed', 0);
        }
        if (
            (request.action === ConnectorHostKeyAction.Up && owned !== target) ||
            (request.action === ConnectorHostKeyAction.Down && owned !== undefined)
        ) {
            throw new HostDesktopError('key', 'keyboard-owned-input-changed', 0);
        }
        const held: string = [...this.#keys.keys()]
            .filter((entry: string): boolean => ConnectorHostKeyChord.modifiers.includes(entry))
            .join(',');
        if (request.action === ConnectorHostKeyAction.Down) {
            this.#keys.set(key, target);
        }
        try {
            await this.#effect(
                { operation: 'key', key, action: request.action, target, held },
                4096,
            );
        } catch (error: unknown) {
            if (
                request.action === ConnectorHostKeyAction.Down &&
                error instanceof HostDesktopError &&
                error.definitive
            ) {
                this.#keys.delete(key);
            }
            throw error;
        }
        if (request.action === ConnectorHostKeyAction.Up) {
            this.#keys.delete(key);
        }
    }

    /** Exact accessibility fields use verified replacement; otherwise Unicode uses guarded foreground input. */
    public async text(
        text: string,
        requested?: string,
        requestedField?: HostDesktopTextField,
    ): Promise<void> {
        const target: string = this.#target(requested, 'text');
        const field: HostDesktopTextField | undefined = HostDesktopTextFieldOptions.read(
            requestedField?.field,
            requestedField?.replace,
        );
        if (typeof text !== 'string' || text.includes('\0') || Buffer.byteLength(text) > 16384) {
            throw new HostDesktopError('text', 'keyboard-text-invalid', 0);
        }
        if (field === undefined && this.#keys.size > 0) {
            throw new HostDesktopError('text', 'keyboard-key-active', 0);
        }
        await this.#effect(
            { operation: 'text', text, target, ...(field ?? {}) },
            4096,
            field === undefined
                ? HostDesktopLimits.textTimeoutMs(text)
                : HostDesktopLimits.timeoutMs,
        );
    }

    #target(raw: string | undefined, operation: string): string {
        if (raw === undefined) {
            throw new HostDesktopError(operation, 'keyboard-target-required', 0);
        }
        try {
            return HostDesktopWindowTarget.read(raw);
        } catch {
            throw new HostDesktopError(operation, 'keyboard-target-invalid', 0);
        }
    }

    /** Stops the helper once the session has released its held input; later operations are refused. */
    public async [Symbol.asyncDispose](): Promise<void> {
        await this.#channel?.[Symbol.asyncDispose]();
    }

    /** An observation without input effect; a helper that stopped before answering it is asked once more. */
    async #read(
        request: Readonly<Record<string, string | number | boolean | null>>,
        maximum: number,
    ): Promise<Buffer> {
        return await this.#send(request, maximum, HostDesktopLimits.timeoutMs, true);
    }

    /** An operation that may change the desktop; it is never sent twice. */
    async #effect(
        request: Readonly<Record<string, string | number | boolean | null>>,
        maximum: number,
        timeoutMs: number = HostDesktopLimits.timeoutMs,
    ): Promise<Buffer> {
        return await this.#send(request, maximum, timeoutMs, false);
    }

    async #send(
        request: Readonly<Record<string, string | number | boolean | null>>,
        maximum: number,
        timeoutMs: number,
        read: boolean,
    ): Promise<Buffer> {
        if (this.#channel === null) {
            throw new Error('Verified Windows desktop helper unavailable');
        }
        return await this.#channel.request({
            json: JSON.stringify(request),
            maximum,
            timeoutMs,
            read,
        });
    }

    #coordinate(value: unknown): number {
        if (typeof value !== 'number' || !Number.isSafeInteger(value) || Math.abs(value) > 65535) {
            throw new Error('Invalid desktop origin');
        }
        return value;
    }
}
