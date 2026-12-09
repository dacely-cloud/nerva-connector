// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import { HostDesktopCommand } from './HostDesktopCommand.js';
import type { HostDesktopFrame } from './HostApplication.js';
import {
    HostDesktopX11Frame,
    type HostDesktopX11Crop,
    type HostDesktopX11Source,
} from './HostDesktopX11Frame.js';
import { HostDesktopX11Windows } from './HostDesktopX11Windows.js';
import { HostWorkspaceValidation } from './HostWorkspaceValidation.js';
import {
    HostDesktopBackend,
    HostDesktopScope,
    HostDesktopUnavailable,
    HostDesktopLimits,
    type HostDesktopDriver,
    type HostDesktopInfo,
    type HostDesktopPointerRequest,
    type HostDesktopKeyRequest,
    type HostDesktopRectangle,
    type HostDesktopWindow,
    type HostDesktopWindowEntry,
} from './HostDesktopTypes.js';
import {
    ConnectorHostKeyAction,
    ConnectorHostPointerAction,
    ConnectorHostPointerButton,
} from 'nerva-connector-protocol/protocol/ConnectorHostArgumentChoices.js';

/** Installed X11 utilities provide ordinary desktop interaction without accessing another display session. */
export class HostDesktopX11 implements HostDesktopDriver {
    /** Held keys and buttons stay down until the session releases them. */
    public readonly closeReleasesInput: boolean = false;
    public constructor(public readonly environment: NodeJS.ProcessEnv) {}

    /** Probe the actual X11 connection and fixed installed dependencies; Wayland alone is explicit unsupported state. */
    public async info(): Promise<HostDesktopInfo> {
        if (process.platform !== 'linux') {
            return this.#unavailable(HostDesktopUnavailable.Unsupported);
        }
        if (this.environment['WAYLAND_DISPLAY']) {
            return this.#unavailable(HostDesktopUnavailable.Unsupported);
        }
        if (!this.environment['DISPLAY']) {
            return this.#unavailable(HostDesktopUnavailable.NoDisplay);
        }
        if (
            !(await HostDesktopCommand.installed('xdotool', this.environment)) ||
            !(await HostDesktopCommand.installed('import', this.environment))
        ) {
            return this.#unavailable(HostDesktopUnavailable.MissingTools);
        }
        try {
            const output: string = (
                await HostDesktopCommand.run(
                    'xdotool',
                    ['getdisplaygeometry'],
                    this.environment,
                    4096,
                )
            )
                .toString('utf8')
                .trim();
            const matches: RegExpMatchArray | null = /^(\d{1,5}) (\d{1,5})$/u.exec(output);
            if (matches === null) {
                throw new Error('Invalid X11 desktop geometry');
            }
            return {
                platform: process.platform,
                backend: HostDesktopBackend.X11,
                scope: HostDesktopScope.Desktop,
                prerequisites: [],
                available: true,
                reason: null,
                x: 0,
                y: 0,
                width: HostWorkspaceValidation.count(Number(matches[1]), 1, 65535),
                height: HostWorkspaceValidation.count(Number(matches[2]), 1, 65535),
            };
        } catch {
            return this.#unavailable(HostDesktopUnavailable.Unavailable);
        }
    }

    /** One inline JPEG of the whole desktop, encoded the same way as the Windows helper's snapshot. */
    public async snapshot(desktop: HostDesktopInfo): Promise<HostDesktopFrame> {
        return await HostDesktopX11Frame.capture(
            {
                window: 'root',
                x: desktop.x,
                y: desktop.y,
                width: desktop.width,
                height: desktop.height,
                crop: null,
            },
            this.environment,
        );
    }

    /** One inline JPEG of a listed client window; its source rectangle is the window's part of the desktop. */
    public async snapshotWindow(
        window: HostDesktopWindow,
        source: HostDesktopRectangle,
    ): Promise<HostDesktopFrame> {
        return await HostDesktopX11Frame.capture(this.#source(window, source), this.environment);
    }

    /** Application windows from the window manager's client list, front to back. */
    public async windows(): Promise<readonly HostDesktopWindowEntry[]> {
        return await new HostDesktopX11Windows(this.environment).list();
    }

    /** One listed client window as bounded PNG bytes. */
    public async captureWindow(
        window: HostDesktopWindow,
        source: HostDesktopRectangle,
        maximumWidth: number,
        maximumHeight: number,
    ): Promise<Buffer> {
        const capture: HostDesktopX11Source = this.#source(window, source);
        return await this.#import(capture.window, capture.crop, maximumWidth, maximumHeight);
    }

    /** Disable ImageMagick disk/map caches; PNG bytes remain bounded in the caller's pipe. */
    public async capture(maximumWidth: number, maximumHeight: number): Promise<Buffer> {
        return await this.#import('root', null, maximumWidth, maximumHeight);
    }

    async #import(
        window: string,
        crop: HostDesktopX11Crop | null,
        maximumWidth: number,
        maximumHeight: number,
    ): Promise<Buffer> {
        return await HostDesktopCommand.run(
            'import',
            [
                '-limit',
                'memory',
                '256MiB',
                '-limit',
                'map',
                '0',
                '-limit',
                'disk',
                '0',
                '-window',
                window,
                ...HostDesktopX11Frame.crop(crop),
                '-resize',
                maximumWidth.toString() + 'x' + maximumHeight.toString() + '>',
                'png:-',
            ],
            this.environment,
            HostDesktopLimits.imageBytes,
        );
    }

    /** Coordinates remain physical full-desktop pixels and button actions use argument vectors. */
    public async pointer(request: HostDesktopPointerRequest): Promise<void> {
        const arguments_: string[] = [
            'mousemove',
            '--sync',
            request.x.toString(),
            request.y.toString(),
        ];
        if (request.action !== ConnectorHostPointerAction.Move) {
            arguments_.push(
                request.action === ConnectorHostPointerAction.Click
                    ? 'click'
                    : request.action === ConnectorHostPointerAction.Down
                      ? 'mousedown'
                      : 'mouseup',
                this.#button(request.button),
            );
        }
        await HostDesktopCommand.run('xdotool', arguments_, this.environment, 4096);
    }

    /** Cleanup releases a button at the actual pointer position. */
    public async releaseButton(button: ConnectorHostPointerButton): Promise<void> {
        await HostDesktopCommand.run(
            'xdotool',
            ['mouseup', this.#button(button)],
            this.environment,
            4096,
        );
    }

    /** Canonical key names map to X11 names without permitting arbitrary key-expression syntax. */
    public async key(request: HostDesktopKeyRequest): Promise<void> {
        const keys: Readonly<Record<string, string>> = {
            Control: 'ctrl',
            Alt: 'alt',
            Shift: 'shift',
            Meta: 'Super_L',
            Enter: 'Return',
            Escape: 'Escape',
            Backspace: 'BackSpace',
            PageUp: 'Prior',
            PageDown: 'Next',
            Space: 'space',
        };
        await HostDesktopCommand.run(
            'xdotool',
            [
                request.action === ConnectorHostKeyAction.Press
                    ? 'key'
                    : request.action === ConnectorHostKeyAction.Down
                      ? 'keydown'
                      : 'keyup',
                keys[request.key] ?? request.key,
            ],
            this.environment,
            4096,
        );
    }

    /** Unicode text is supplied as stdin data, preserving spaces and punctuation without shell interpretation. */
    public async text(text: string): Promise<void> {
        await HostDesktopCommand.run(
            'xdotool',
            ['type', '--clearmodifiers', '--delay', '0', '--file', '-'],
            this.environment,
            4096,
            text,
        );
    }

    /** The window id and the crop that keeps only its part inside the desktop. */
    #source(window: HostDesktopWindow, source: HostDesktopRectangle): HostDesktopX11Source {
        const whole: boolean =
            source.x === window.x &&
            source.y === window.y &&
            source.width === window.width &&
            source.height === window.height;
        return {
            window: '0x' + HostDesktopX11Windows.id(window.target).toString(16),
            ...source,
            crop: whole
                ? null
                : {
                      left: source.x - window.x,
                      top: source.y - window.y,
                      width: source.width,
                      height: source.height,
                  },
        };
    }

    #button(button: ConnectorHostPointerButton | null): string {
        return button === ConnectorHostPointerButton.Left
            ? '1'
            : button === ConnectorHostPointerButton.Middle
              ? '2'
              : '3';
    }

    #unavailable(reason: HostDesktopUnavailable): HostDesktopInfo {
        return {
            platform: process.platform,
            backend: HostDesktopBackend.Unavailable,
            scope: HostDesktopScope.Desktop,
            prerequisites: [],
            available: false,
            reason,
            x: 0,
            y: 0,
            width: 0,
            height: 0,
        };
    }
}
