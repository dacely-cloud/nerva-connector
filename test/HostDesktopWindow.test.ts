// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';
import { ConnectorHostWriteMode } from 'nerva-connector-protocol/protocol/ConnectorHostArgumentChoices.js';
import type { HostDesktopFrame } from '../src/host/HostApplication.js';
import { HostDesktopCommand } from '../src/host/HostDesktopCommand.js';
import { HostDesktopError } from '../src/host/HostDesktopError.js';
import {
    HostDesktopWindowSelectorKind,
    type HostDesktopScreenshot,
    type HostDesktopWindow,
    type HostDesktopWindowEntry,
    type HostDesktopWindowListing,
} from '../src/host/HostDesktopTypes.js';
import { HostDesktopWindowSelection } from '../src/host/HostDesktopWindowSelection.js';
import { HostDesktopX11Frame } from '../src/host/HostDesktopX11Frame.js';
import { HostDesktopX11Windows } from '../src/host/HostDesktopX11Windows.js';
import { HostMcpWorkspaceTools } from '../src/host/HostMcpWorkspaceTools.js';
import { HostDesktopFixture } from './support/HostDesktopFixture.js';

/** Real X11 window checks need an isolated Xvfb display, the desktop tools and x11-utils. */
const x11Qualification: boolean =
    process.platform === 'linux' &&
    (
        await Promise.all(
            ['Xvfb', 'xev', 'xdotool', 'import', 'xprop', 'xwininfo'].map(
                (program: string): Promise<boolean> =>
                    HostDesktopCommand.installed(program, process.env),
            ),
        )
    ).every((available: boolean): boolean => available);

/** One listed window with fixed identity fields. */
function entry(
    target: string,
    application: string,
    title: string,
    state: Partial<HostDesktopWindow> = {},
    aliases: readonly string[] = [],
): HostDesktopWindowEntry {
    return {
        window: {
            target,
            application,
            title,
            x: 0,
            y: 0,
            width: 100,
            height: 80,
            foreground: false,
            minimized: false,
            ...state,
        },
        aliases,
    };
}

/** The selection failure reason, or the empty string when selection succeeds. */
function refusal(run: () => unknown): string {
    try {
        run();
        return '';
    } catch (caught: unknown) {
        return caught instanceof HostDesktopError ? caught.reason : 'other';
    }
}

it('selects the frontmost visible window by program name, alias, title text, target or focus', (): void => {
    const listed: readonly HostDesktopWindowEntry[] = [
        entry('x11:v1:00000001', 'Gimp', 'Untitled', { minimized: true }),
        entry('x11:v1:00000002', 'firefox', 'Docs - Mozilla Firefox', { foreground: true }),
        entry('x11:v1:00000003', 'Notepad.exe', 'notes.txt - Notepad', {}, ['notepad']),
        entry('x11:v1:00000004', 'firefox', 'Second window'),
        entry('x11:v1:00000005', 'Code', 'report.md - Visual Studio Code', {}, ['code-oss']),
    ];
    const select: (kind: string, value: string) => string = (kind: string, value: string): string =>
        HostDesktopWindowSelection.select(
            listed,
            kind === 'target'
                ? { kind: HostDesktopWindowSelectorKind.Target, target: value }
                : kind === 'active'
                  ? { kind: HostDesktopWindowSelectorKind.Active }
                  : { kind: HostDesktopWindowSelectorKind.Application, application: value },
            'window-snapshot',
        ).target;
    expect(select('application', 'FIREFOX')).toBe('x11:v1:00000002');
    expect(select('application', 'notepad.exe')).toBe('x11:v1:00000003');
    expect(select('application', 'code-oss')).toBe('x11:v1:00000005');
    expect(select('application', 'visual studio')).toBe('x11:v1:00000005');
    expect(select('application', 'Second')).toBe('x11:v1:00000004');
    expect(select('target', 'x11:v1:00000004')).toBe('x11:v1:00000004');
    expect(select('active', '')).toBe('x11:v1:00000002');
    expect(
        refusal((): unknown =>
            HostDesktopWindowSelection.select(
                listed,
                { kind: HostDesktopWindowSelectorKind.Application, application: 'gimp' },
                'window-snapshot',
            ),
        ),
    ).toBe('window-minimized');
    expect(
        refusal((): unknown =>
            HostDesktopWindowSelection.select(
                listed,
                { kind: HostDesktopWindowSelectorKind.Application, application: 'Calculator' },
                'window-snapshot',
            ),
        ),
    ).toBe('window-not-found');
    expect(
        refusal((): unknown =>
            HostDesktopWindowSelection.select(
                listed.slice(2),
                { kind: HostDesktopWindowSelectorKind.Active },
                'window-snapshot',
            ),
        ),
    ).toBe('window-not-found');
});

it('clips windows to the desktop and validates native window records', (): void => {
    const desktop: HostDesktopWindow = entry('x11:v1:00000001', 'a', 'b', {
        width: 800,
        height: 600,
    }).window;
    expect(
        HostDesktopWindowSelection.clip({ x: 700, y: -20, width: 200, height: 100 }, desktop),
    ).toEqual({ x: 700, y: 0, width: 100, height: 80 });
    expect(
        HostDesktopWindowSelection.clip({ x: 800, y: 0, width: 50, height: 50 }, desktop),
    ).toBeNull();
    const target: (value: unknown) => string = (value: unknown): string =>
        HostDesktopX11Windows.target(HostDesktopX11Windows.id(value));
    const record: Readonly<Record<string, unknown>> = {
        target: 'x11:v1:0000002a',
        application: 'Term\u0007inal',
        title: 'x'.repeat(400),
        x: -5,
        y: 10,
        width: 300,
        height: 200,
        foreground: true,
        minimized: false,
    };
    expect(HostDesktopWindowSelection.window(record, target)).toEqual({
        ...record,
        application: 'Term inal',
        title: 'x'.repeat(256),
    });
    expect(
        HostDesktopWindowSelection.window(
            { ...record, minimized: true, width: 0, height: 0 },
            target,
        ),
    ).toMatchObject({ x: 0, y: 0, width: 0, height: 0, minimized: true });
    expect((): unknown =>
        HostDesktopWindowSelection.window({ ...record, extra: 1 }, target),
    ).toThrow();
    expect((): unknown =>
        HostDesktopWindowSelection.window({ ...record, width: 0 }, target),
    ).toThrow();
    expect((): unknown =>
        HostDesktopWindowSelection.window({ ...record, target: 'x11:v1:00000000' }, target),
    ).toThrow();
    expect((): unknown =>
        HostDesktopWindowSelection.window({ ...record, target: 'win32:v1:1' }, target),
    ).toThrow();
});

it('parses xprop and xwininfo output, including escaped UTF-8 titles', (): void => {
    expect(
        HostDesktopX11Windows.clients(
            '_NET_CLIENT_LIST_STACKING: window id # 0x1a00003, 0x2400007\n_NET_ACTIVE_WINDOW: window id # 0x2400007\n',
        ),
    ).toEqual({ stacking: [0x1a00003, 0x2400007], active: 0x2400007 });
    expect(
        HostDesktopX11Windows.clients(
            '_NET_CLIENT_LIST_STACKING:  no such atom on any window.\n_NET_ACTIVE_WINDOW: window id # 0x0\n',
        ),
    ).toEqual({ stacking: null, active: null });
    expect(
        HostDesktopX11Windows.children(
            '  Root window id: 0x21f (the root window) (has no name)\n     2 children:\n     0x200020 "a": ("a" "A")  300x100+50+60  +50+60\n     0x400001 (has no name): ()  1x1+0+0  +0+0\n',
        ),
    ).toEqual([0x200020, 0x400001]);
    expect(
        HostDesktopX11Windows.properties(
            [
                'WM_CLASS = "gnome-terminal-server", "Gnome-terminal"',
                '_NET_WM_NAME = "caf\\303\\251 \\"quoted\\" \\\\ done"',
                'WM_NAME = "ignored"',
                '_NET_WM_STATE = _NET_WM_STATE_HIDDEN, _NET_WM_STATE_SKIP_TASKBAR',
                '_NET_WM_WINDOW_TYPE = _NET_WM_WINDOW_TYPE_NORMAL',
                '_NET_WM_PID = 4242',
            ].join('\n'),
        ),
    ).toEqual({
        instance: 'gnome-terminal-server',
        className: 'Gnome-terminal',
        title: 'café "quoted" \\ done',
        states: ['_NET_WM_STATE_HIDDEN', '_NET_WM_STATE_SKIP_TASKBAR'],
        types: ['_NET_WM_WINDOW_TYPE_NORMAL'],
        pid: 4242,
    });
    expect(
        HostDesktopX11Windows.geometry(
            '  Absolute upper-left X:  -12\n  Absolute upper-left Y:  40\n  Width: 640\n  Height: 480\n  Border width: 2\n  Map State: IsViewable\n',
        ),
    ).toEqual({ x: -10, y: 42, width: 640, height: 480, viewable: true });
    expect((): unknown => HostDesktopX11Windows.geometry('Width: 1\n')).toThrow();
});

it.skipIf(!x11Qualification)(
    'an isolated X11 desktop lists its window and captures only that window, clipped to the screen',
    async (): Promise<void> => {
        await using fixture: HostDesktopFixture = await HostDesktopFixture.create();
        const tools: HostMcpWorkspaceTools = new HostMcpWorkspaceTools(
            fixture.host,
            new AbortController().signal,
        );
        const listing: HostDesktopWindowListing = await fixture.host.desktopWindows();
        expect(listing.windows).toHaveLength(1);
        const window: HostDesktopWindow | undefined = listing.windows[0];
        expect(window).toMatchObject({
            title: 'NervaDesktopTest',
            x: 22,
            y: 22,
            width: 400,
            height: 300,
            foreground: true,
            minimized: false,
        });
        expect(window?.target).toMatch(/^x11:v1:[0-9a-f]{8}$/u);
        expect(JSON.stringify(await tools.call('desktop_info', { windows: true }))).toContain(
            'NervaDesktopTest',
        );

        const frame: HostDesktopFrame = await fixture.host.desktopSnapshot(undefined, {
            kind: HostDesktopWindowSelectorKind.Application,
            application: 'nervadesktoptest',
        });
        expect(frame).toMatchObject({
            width: 400,
            height: 300,
            sourceX: 22,
            sourceY: 22,
            sourceWidth: 400,
            sourceHeight: 300,
            window: { target: window?.target, x: 22, y: 22, width: 400, height: 300 },
        });
        expect(HostDesktopX11Frame.size(Buffer.from(frame.data, 'base64'))).toEqual([400, 300]);
        expect(JSON.stringify(await tools.call('desktop_snapshot', { active: true }))).toContain(
            'image/jpeg',
        );

        await tools.call('desktop_pointer', {
            x: 10,
            y: 15,
            action: 'click',
            button: 'left',
            image: {
                width: frame.width,
                height: frame.height,
                sourceX: frame.sourceX,
                sourceY: frame.sourceY,
                sourceWidth: frame.sourceWidth,
                sourceHeight: frame.sourceHeight,
            },
        });
        await expect
            .poll((): string => fixture.events, { timeout: 5000 })
            .toMatch(/ButtonPress[\s\S]*?\(10,15\), root:\(32,37\)/u);

        await promisify(execFile)(
            'xdotool',
            ['search', '--name', '^NervaDesktopTest$', 'windowmove', '--sync', '600', '450'],
            { env: fixture.environment, timeout: 5000, maxBuffer: 4096 },
        );
        const shot: HostDesktopScreenshot = await fixture.host.desktopScreenshot(
            'window.png',
            ConnectorHostWriteMode.Create,
            4096,
            4096,
            undefined,
            { kind: HostDesktopWindowSelectorKind.Target, target: window?.target ?? '' },
        );
        expect(shot).toMatchObject({
            width: 198,
            height: 148,
            window: { target: window?.target, x: 602, y: 452, width: 198, height: 148 },
        });
        const png: Buffer = await readFile(join(fixture.files.directory, 'window.png'));
        expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([198, 148]);

        await expect(
            tools.call('desktop_snapshot', { application: 'Calculator' }),
        ).rejects.toMatchObject({ reason: 'window-not-found' });
    },
);
