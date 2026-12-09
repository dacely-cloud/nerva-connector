// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import type { ConnectorHostArguments } from 'nerva-connector-protocol/protocol/ConnectorHostArguments.js';
import { Boundary } from 'nerva-connector-protocol/protocol/Boundary.js';
import { HostDesktopError } from './HostDesktopError.js';
import {
    HostDesktopLimits,
    HostDesktopWindowSelectorKind,
    type HostDesktopRectangle,
    type HostDesktopWindow,
    type HostDesktopWindowEntry,
    type HostDesktopWindowSelector,
} from './HostDesktopTypes.js';

/**
 * Chooses the one application window a capture shows, the same way on every platform.
 *
 * @remarks
 * Drivers list windows front to back. A target names one listed window exactly. An application name matches a
 * program name or alias first, case-insensitively and ignoring a `.exe` or `.app` suffix, and otherwise any window
 * whose title contains it; the frontmost visible match wins, so the choice is deterministic. A match that is only
 * minimized is reported as such rather than restored, because restoring would change the user's desktop.
 */
export class HostDesktopWindowSelection {
    /** The optional selector of `desktop_snapshot` or `desktop_screenshot` arguments that passed their contract. */
    public static read(args: ConnectorHostArguments): HostDesktopWindowSelector | null {
        if (args.has(HostDesktopWindowSelectorKind.Target)) {
            return {
                kind: HostDesktopWindowSelectorKind.Target,
                target: args.text(HostDesktopWindowSelectorKind.Target),
            };
        }
        if (args.has(HostDesktopWindowSelectorKind.Application)) {
            return {
                kind: HostDesktopWindowSelectorKind.Application,
                application: args.text(HostDesktopWindowSelectorKind.Application),
            };
        }
        if (args.has(HostDesktopWindowSelectorKind.Active)) {
            return { kind: HostDesktopWindowSelectorKind.Active };
        }
        return null;
    }

    /**
     * The capturable window the selector names.
     *
     * @param entries - Listed windows, front to back
     * @param selector - The requested window
     * @param operation - The desktop operation, for its failure record
     * @throws {HostDesktopError} `window-not-found` when nothing matches, `window-minimized` when only a minimized
     * window does
     */
    public static select(
        entries: readonly HostDesktopWindowEntry[],
        selector: HostDesktopWindowSelector,
        operation: string,
    ): HostDesktopWindow {
        const matches: readonly HostDesktopWindow[] = this.#matches(entries, selector);
        const visible: HostDesktopWindow | undefined = matches.find(
            (window: HostDesktopWindow): boolean => !window.minimized,
        );
        if (visible !== undefined) {
            return visible;
        }
        throw new HostDesktopError(
            operation,
            matches.length === 0 ? 'window-not-found' : 'window-minimized',
            null,
        );
    }

    /** The part of a visible window inside the desktop rectangle, or `null` when none of it is. */
    public static clip(
        window: HostDesktopRectangle,
        desktop: HostDesktopRectangle,
    ): HostDesktopRectangle | null {
        const left: number = Math.max(window.x, desktop.x);
        const top: number = Math.max(window.y, desktop.y);
        const right: number = Math.min(window.x + window.width, desktop.x + desktop.width);
        const bottom: number = Math.min(window.y + window.height, desktop.y + desktop.height);
        return right <= left || bottom <= top
            ? null
            : { x: left, y: top, width: right - left, height: bottom - top };
    }

    /** Public listing entries without the driver's matching aliases. */
    public static list(entries: readonly HostDesktopWindowEntry[]): readonly HostDesktopWindow[] {
        return entries.map((entry: HostDesktopWindowEntry): HostDesktopWindow => entry.window);
    }

    /**
     * One validated window record from native output.
     *
     * @param raw - Untrusted fields a platform helper reported
     * @param target - Checks the platform's identity format
     */
    public static window(raw: unknown, target: (value: unknown) => string): HostDesktopWindow {
        const value: Readonly<Record<string, unknown>> = Boundary.record(raw, [
            'target',
            'application',
            'title',
            'x',
            'y',
            'width',
            'height',
            'foreground',
            'minimized',
        ]);
        if (typeof value['foreground'] !== 'boolean' || typeof value['minimized'] !== 'boolean') {
            throw new Error('Invalid desktop window record');
        }
        const minimized: boolean = value['minimized'];
        const width: number = Boundary.count(value['width'], 65535);
        const height: number = Boundary.count(value['height'], 65535);
        if (!minimized && (width === 0 || height === 0)) {
            throw new Error('Invalid desktop window size');
        }
        return {
            target: target(value['target']),
            application: this.text(value['application']),
            title: this.text(value['title']),
            x: minimized ? 0 : this.#coordinate(value['x']),
            y: minimized ? 0 : this.#coordinate(value['y']),
            width: minimized ? 0 : width,
            height: minimized ? 0 : height,
            foreground: value['foreground'],
            minimized,
        };
    }

    /** Untrusted window text bounded to {@link HostDesktopLimits.windowText} characters without control characters. */
    public static text(raw: unknown): string {
        if (typeof raw !== 'string') {
            throw new Error('Invalid desktop window text');
        }
        return Array.from(raw.replace(/\p{Cc}/gu, ' ').trim())
            .slice(0, HostDesktopLimits.windowText)
            .join('');
    }

    /** A short description of the requested window for activity text, such as `the Notepad window`. */
    public static describe(selector: HostDesktopWindowSelector): string {
        switch (selector.kind) {
            case HostDesktopWindowSelectorKind.Target:
                return 'one application window';
            case HostDesktopWindowSelectorKind.Application:
                return `the ${this.text(selector.application).slice(0, 64)} window`;
            case HostDesktopWindowSelectorKind.Active:
                return 'the active window';
        }
    }

    static #matches(
        entries: readonly HostDesktopWindowEntry[],
        selector: HostDesktopWindowSelector,
    ): readonly HostDesktopWindow[] {
        const windows: readonly HostDesktopWindow[] = this.list(entries);
        switch (selector.kind) {
            case HostDesktopWindowSelectorKind.Target:
                return windows.filter(
                    (window: HostDesktopWindow): boolean => window.target === selector.target,
                );
            case HostDesktopWindowSelectorKind.Active:
                return windows.filter((window: HostDesktopWindow): boolean => window.foreground);
            case HostDesktopWindowSelectorKind.Application: {
                const wanted: string = this.#program(selector.application);
                if (wanted === '') {
                    return [];
                }
                const named: readonly HostDesktopWindow[] = entries
                    .filter((entry: HostDesktopWindowEntry): boolean =>
                        [entry.window.application, ...entry.aliases].some(
                            (name: string): boolean => this.#program(name) === wanted,
                        ),
                    )
                    .map((entry: HostDesktopWindowEntry): HostDesktopWindow => entry.window);
                if (named.length > 0) {
                    return named;
                }
                const text: string = selector.application.trim().toLocaleLowerCase();
                return windows.filter((window: HostDesktopWindow): boolean =>
                    window.title.toLocaleLowerCase().includes(text),
                );
            }
        }
    }

    /** A program name compared without case or a `.exe` / `.app` suffix. */
    static #program(name: string): string {
        return name
            .trim()
            .toLocaleLowerCase()
            .replace(/\.(?:exe|app)$/u, '');
    }

    static #coordinate(raw: unknown): number {
        if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || Math.abs(raw) > 65535) {
            throw new Error('Invalid desktop window origin');
        }
        return raw;
    }
}
