// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import { readFile } from 'node:fs/promises';
import { HostDesktopCommand } from './HostDesktopCommand.js';
import { HostDesktopError } from './HostDesktopError.js';
import { HostDesktopWindowSelection } from './HostDesktopWindowSelection.js';
import {
    HostDesktopLimits,
    type HostDesktopWindow,
    type HostDesktopWindowEntry,
} from './HostDesktopTypes.js';

/** The root window's client list in stacking order and the focused client, as `xprop -root` reports them. */
export interface HostDesktopX11Clients {
    /** Client window ids from bottom to top, or `null` when no EWMH window manager publishes a list. */
    readonly stacking: readonly number[] | null;
    readonly active: number | null;
}

/** The properties of one client window that decide whether and how it is listed. */
export interface HostDesktopX11Properties {
    readonly instance: string | null;
    readonly className: string | null;
    readonly title: string;
    readonly states: readonly string[];
    readonly types: readonly string[];
    readonly pid: number | null;
}

/** One window's absolute client rectangle and map state, as `xwininfo -id` reports them. */
export interface HostDesktopX11Geometry {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
    readonly viewable: boolean;
}

/**
 * Application windows of an X11 session, read with `xprop` and `xwininfo` from x11-utils.
 *
 * @remarks
 * An EWMH window manager publishes `_NET_CLIENT_LIST_STACKING`, which names the managed client windows in stacking
 * order; without one, the root window's mapped children are the windows. Each candidate is read with one `xprop` and
 * one `xwininfo` call, a few at a time. Docks, desktops, menus, tooltips and windows that skip the taskbar are not
 * application windows. Identities have the form `x11:v1:` followed by the eight-digit hexadecimal window id.
 * Without a window manager, the window with input focus is the active one.
 */
export class HostDesktopX11Windows {
    /** The x11-utils programs a listing needs besides the desktop's own prerequisites. */
    public static readonly programs: readonly string[] = ['xprop', 'xwininfo'];
    static readonly #concurrency: number = 8;
    static readonly #excludedTypes: ReadonlySet<string> = new Set([
        '_NET_WM_WINDOW_TYPE_DESKTOP',
        '_NET_WM_WINDOW_TYPE_DOCK',
        '_NET_WM_WINDOW_TYPE_TOOLBAR',
        '_NET_WM_WINDOW_TYPE_MENU',
        '_NET_WM_WINDOW_TYPE_SPLASH',
        '_NET_WM_WINDOW_TYPE_DROPDOWN_MENU',
        '_NET_WM_WINDOW_TYPE_POPUP_MENU',
        '_NET_WM_WINDOW_TYPE_TOOLTIP',
        '_NET_WM_WINDOW_TYPE_NOTIFICATION',
        '_NET_WM_WINDOW_TYPE_COMBO',
        '_NET_WM_WINDOW_TYPE_DND',
    ]);

    public constructor(public readonly environment: NodeJS.ProcessEnv) {}

    /** The `x11:v1` identity of a window id. */
    public static target(id: number): string {
        return 'x11:v1:' + id.toString(16).padStart(8, '0');
    }

    /** The window id of a well-formed `x11:v1` identity. */
    public static id(target: unknown): number {
        if (typeof target !== 'string' || !/^x11:v1:[0-9a-f]{8}$/u.test(target)) {
            throw new Error('Invalid X11 window target');
        }
        const id: number = Number.parseInt(target.slice(7), 16);
        if (id === 0) {
            throw new Error('Invalid X11 window target');
        }
        return id;
    }

    /** Parse `xprop -root -notype _NET_CLIENT_LIST_STACKING _NET_ACTIVE_WINDOW`. */
    public static clients(output: string): HostDesktopX11Clients {
        const stacking: RegExpMatchArray | null = /^_NET_CLIENT_LIST_STACKING:.*?#(.*)$/mu.exec(
            output,
        );
        const active: RegExpMatchArray | null = /^_NET_ACTIVE_WINDOW:.*?#\s*(0x[0-9a-f]+)/mu.exec(
            output,
        );
        const focused: number | null =
            active?.[1] === undefined ? null : Number.parseInt(active[1], 16);
        return {
            stacking:
                stacking?.[1] === undefined
                    ? null
                    : Array.from(
                          stacking[1].matchAll(/0x[0-9a-f]+/gu),
                          (match: RegExpMatchArray): number => Number.parseInt(match[0], 16),
                      ),
            active: focused === 0 ? null : focused,
        };
    }

    /** Parse the mapped children of `xwininfo -root -children`, bottom to top. */
    public static children(output: string): readonly number[] {
        return Array.from(
            output.matchAll(/^\s+(0x[0-9a-f]+) /gmu),
            (match: RegExpMatchArray): number => Number.parseInt(match[1] ?? '0', 16),
        ).filter((id: number): boolean => id !== 0);
    }

    /** Parse `xprop -id W -notype WM_CLASS _NET_WM_NAME WM_NAME _NET_WM_STATE _NET_WM_WINDOW_TYPE _NET_WM_PID`. */
    public static properties(output: string): HostDesktopX11Properties {
        const values: Map<string, string> = new Map();
        for (const line of output.split('\n')) {
            const match: RegExpMatchArray | null = /^([A-Z_]+) = (.*)$/u.exec(line);
            if (match?.[1] !== undefined && match[2] !== undefined) {
                values.set(match[1], match[2]);
            }
        }
        const classes: readonly string[] = this.#strings(values.get('WM_CLASS') ?? '');
        const title: readonly string[] = this.#strings(
            values.get('_NET_WM_NAME') ?? values.get('WM_NAME') ?? '',
        );
        const pid: number = Number(values.get('_NET_WM_PID') ?? '');
        return {
            instance: classes[0] ?? null,
            className: classes[1] ?? null,
            title: title[0] ?? '',
            states: this.#atoms(values.get('_NET_WM_STATE') ?? ''),
            types: this.#atoms(values.get('_NET_WM_WINDOW_TYPE') ?? ''),
            pid: Number.isSafeInteger(pid) && pid > 0 ? pid : null,
        };
    }

    /** Parse the absolute interior rectangle and map state from `xwininfo -id W`; its corner is the border's. */
    public static geometry(output: string): HostDesktopX11Geometry {
        const field: (name: string) => number = (name: string): number => {
            const match: RegExpMatchArray | null = new RegExp(
                '^\\s*' + name + ':\\s+(-?\\d{1,6})$',
                'mu',
            ).exec(output);
            const value: number = Number(match?.[1] ?? Number.NaN);
            if (!Number.isSafeInteger(value) || Math.abs(value) > 65535) {
                throw new Error('Invalid X11 window geometry');
            }
            return value;
        };
        const border: number = field('Border width');
        return {
            x: field('Absolute upper-left X') + border,
            y: field('Absolute upper-left Y') + border,
            width: field('Width'),
            height: field('Height'),
            viewable: /^\s*Map State:\s+IsViewable$/mu.test(output),
        };
    }

    /** Application windows front to back, bounded to {@link HostDesktopLimits.windows}. */
    public async list(): Promise<readonly HostDesktopWindowEntry[]> {
        for (const program of HostDesktopX11Windows.programs) {
            if (!(await HostDesktopCommand.installed(program, this.environment))) {
                throw new HostDesktopError('windows', 'window-tools-missing', null);
            }
        }
        const clients: HostDesktopX11Clients = HostDesktopX11Windows.clients(
            await this.#text('xprop', [
                '-root',
                '-notype',
                '_NET_CLIENT_LIST_STACKING',
                '_NET_ACTIVE_WINDOW',
            ]),
        );
        const managed: boolean = clients.stacking !== null;
        const ids: readonly number[] = (
            clients.stacking ??
            HostDesktopX11Windows.children(await this.#text('xwininfo', ['-root', '-children']))
        )
            .slice()
            .reverse()
            .slice(0, HostDesktopLimits.windows * 4);
        const active: number | null = clients.active ?? (managed ? null : await this.#focus());
        const entries: (HostDesktopWindowEntry | null)[] = new Array<HostDesktopWindowEntry | null>(
            ids.length,
        ).fill(null);
        let next: number = 0;
        const worker: () => Promise<void> = async (): Promise<void> => {
            while (next < ids.length) {
                const index: number = next;
                next += 1;
                const id: number | undefined = ids[index];
                if (id !== undefined) {
                    entries[index] = await this.#entry(id, id === active, managed);
                }
            }
        };
        await Promise.all(
            Array.from(
                { length: Math.min(HostDesktopX11Windows.#concurrency, ids.length) },
                worker,
            ),
        );
        return entries
            .filter(
                (entry: HostDesktopWindowEntry | null): entry is HostDesktopWindowEntry =>
                    entry !== null,
            )
            .slice(0, HostDesktopLimits.windows);
    }

    /** One window, or `null` when it is gone or is not an application window. */
    async #entry(
        id: number,
        foreground: boolean,
        managed: boolean,
    ): Promise<HostDesktopWindowEntry | null> {
        const hex: string = '0x' + id.toString(16);
        let properties: HostDesktopX11Properties;
        let geometry: HostDesktopX11Geometry;
        try {
            [properties, geometry] = await Promise.all([
                this.#text('xprop', [
                    '-id',
                    hex,
                    '-notype',
                    'WM_CLASS',
                    '_NET_WM_NAME',
                    'WM_NAME',
                    '_NET_WM_STATE',
                    '_NET_WM_WINDOW_TYPE',
                    '_NET_WM_PID',
                ]).then((output: string): HostDesktopX11Properties =>
                    HostDesktopX11Windows.properties(output),
                ),
                this.#text('xwininfo', ['-id', hex]).then(
                    (output: string): HostDesktopX11Geometry =>
                        HostDesktopX11Windows.geometry(output),
                ),
            ]);
        } catch {
            /** A window that closed while it was read is no longer listed. */
            return null;
        }
        if (
            (properties.className === null && properties.title === '') ||
            properties.types.some((type: string): boolean =>
                HostDesktopX11Windows.#excludedTypes.has(type),
            ) ||
            properties.states.includes('_NET_WM_STATE_SKIP_TASKBAR') ||
            (!managed && !geometry.viewable)
        ) {
            return null;
        }
        const minimized: boolean =
            properties.states.includes('_NET_WM_STATE_HIDDEN') || !geometry.viewable;
        if (!minimized && (geometry.width < 1 || geometry.height < 1)) {
            return null;
        }
        const window: HostDesktopWindow = HostDesktopWindowSelection.window(
            {
                target: HostDesktopX11Windows.target(id),
                application: properties.className ?? properties.instance ?? '',
                title: properties.title,
                x: geometry.x,
                y: geometry.y,
                width: geometry.width,
                height: geometry.height,
                foreground,
                minimized,
            },
            (target: unknown): string =>
                HostDesktopX11Windows.target(HostDesktopX11Windows.id(target)),
        );
        return {
            window,
            aliases: [
                ...(properties.instance === null ? [] : [properties.instance]),
                ...(properties.pid === null ? [] : await this.#process(properties.pid)),
            ],
        };
    }

    /** The window with input focus, for a session without a window manager to report an active window. */
    async #focus(): Promise<number | null> {
        try {
            const output: string = (
                await HostDesktopCommand.run('xdotool', ['getwindowfocus'], this.environment, 4096)
            )
                .toString('utf8')
                .trim();
            return /^[1-9][0-9]{0,9}$/u.test(output) ? Number(output) : null;
        } catch {
            /** Focus on the root or pointer root names no application window. */
            return null;
        }
    }

    /** The process name of a local client, when it is readable. */
    async #process(pid: number): Promise<readonly string[]> {
        try {
            const name: string = (await readFile(`/proc/${pid.toString()}/comm`, 'utf8')).trim();
            return name === '' ? [] : [name];
        } catch {
            /** A remote or exited client has no readable local process name. */
            return [];
        }
    }

    async #text(program: string, arguments_: readonly string[]): Promise<string> {
        return (
            await HostDesktopCommand.run(program, arguments_, this.environment, 65536)
        ).toString('utf8');
    }

    /** Quoted values of an xprop string list, with its escapes decoded as UTF-8 bytes. */
    static #strings(value: string): readonly string[] {
        const result: string[] = [];
        let index: number = 0;
        while (index < value.length) {
            if (value[index] !== '"') {
                index += 1;
                continue;
            }
            index += 1;
            const bytes: number[] = [];
            while (index < value.length && value[index] !== '"') {
                const character: string = value[index] ?? '';
                if (character === '\\') {
                    const octal: RegExpMatchArray | null = /^[0-7]{3}/u.exec(
                        value.slice(index + 1, index + 4),
                    );
                    if (octal !== null) {
                        bytes.push(Number.parseInt(octal[0], 8));
                        index += 4;
                        continue;
                    }
                    const escaped: string = value[index + 1] ?? '';
                    bytes.push(
                        ...Buffer.from(
                            escaped === 'n' ? '\n' : escaped === 't' ? '\t' : escaped,
                            'utf8',
                        ),
                    );
                    index += 2;
                    continue;
                }
                const point: number = value.codePointAt(index) ?? 0;
                const text: string = String.fromCodePoint(point);
                bytes.push(...Buffer.from(text, 'utf8'));
                index += text.length;
            }
            result.push(Buffer.from(bytes).toString('utf8'));
            index += 1;
        }
        return result;
    }

    /** Atom names of an xprop atom list. */
    static #atoms(value: string): readonly string[] {
        return value
            .split(',')
            .map((atom: string): string => atom.trim())
            .filter((atom: string): boolean => /^[A-Z_]+$/u.test(atom));
    }
}
