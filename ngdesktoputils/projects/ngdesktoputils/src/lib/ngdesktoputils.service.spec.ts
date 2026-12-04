import { TestBed } from '@angular/core/testing';
import { describe, it, expect, afterEach, vi } from 'vitest';
import { LoggerFactory, WindowRefService } from '@servoy/public';
import { NGDesktopFileService } from '@servoy/ngdesktopfile';

import { NGDesktopUtilsService } from './ngdesktoputils.service';

// ---------------------------------------------------------------------------
// NGDesktopUtilsService only works inside the NG Desktop (Electron) client, where it
// reaches Electron and node modules through window.require. Tests install a fake
// window.require on a fake native window and use a user agent with " electron/".
// NGDesktopFileService.waitForDefered (queues work until pending file calls are done)
// is replaced by a direct call.
// ---------------------------------------------------------------------------

const ELECTRON_UA = 'Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 ngdesktop/2026.12 Chrome/130 Electron/33.0.0 Safari/537.36';

interface FakeEnv {
    platform: string;
    exec: ReturnType<typeof vi.fn>;
    appExit: ReturnType<typeof vi.fn>;
    openExternal: ReturnType<typeof vi.fn>;
    clipboard: { writeText: ReturnType<typeof vi.fn>; readText: ReturnType<typeof vi.fn> } | undefined;
    ipc: { on: ReturnType<typeof vi.fn>; send: ReturnType<typeof vi.fn>; listeners: Record<string, (...a: any[]) => void> };
    printer: { print: ReturnType<typeof vi.fn>; getPrinters: ReturnType<typeof vi.fn>; getDefaultPrinter: ReturnType<typeof vi.fn> };
    required: string[];
}

function createEnv(options: { platform?: string; clipboard?: boolean; servoyPrinter?: boolean }): FakeEnv {
    const listeners: Record<string, (...a: any[]) => void> = {};
    const env: FakeEnv = {
        platform: options.platform ?? 'win32',
        exec: vi.fn(),
        appExit: vi.fn(),
        openExternal: vi.fn(),
        clipboard: options.clipboard === false ? undefined : { writeText: vi.fn(), readText: vi.fn(() => 'clip') },
        ipc: {
            listeners,
            on: vi.fn((channel: string, fn: (...a: any[]) => void) => { listeners[channel] = fn; }),
            send: vi.fn()
        },
        printer: {
            print: vi.fn(async () => undefined),
            getPrinters: vi.fn(async () => []),
            getDefaultPrinter: vi.fn(async () => null)
        },
        required: []
    };
    return env;
}

describe('NGDesktopUtilsService', () => {
    let env: FakeEnv;
    let warn: ReturnType<typeof vi.fn>;

    function createService(options: { platform?: string; clipboard?: boolean; servoyPrinter?: boolean; electron?: boolean } = {}) {
        TestBed.resetTestingModule();
        vi.restoreAllMocks();
        env = createEnv(options);

        const electron = { shell: { openExternal: env.openExternal }, ipcRenderer: env.ipc, clipboard: env.clipboard };
        const fakeRequire = (name: string) => {
            env.required.push(name);
            switch (name) {
                case 'os': return { platform: () => env.platform };
                case 'electron': return electron;
                case '@electron/remote': return { app: { exit: env.appExit } };
                case 'child_process': return { exec: env.exec };
                case '@servoy/pdf-to-printer':
                    if (options.servoyPrinter === false) throw new Error('Cannot find module');
                    return env.printer;
                case 'pdf-to-printer':
                case 'unix-print':
                    return env.printer;
                default: throw new Error('unexpected require: ' + name);
            }
        };
        vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(options.electron === false ? 'Mozilla/5.0 jsdom' : ELECTRON_UA);

        warn = vi.fn();
        const logger = { warn, error: vi.fn(), debug: vi.fn(), info: vi.fn(), spam: vi.fn() };
        TestBed.configureTestingModule({
            providers: [
                { provide: NGDesktopFileService, useValue: { waitForDefered: (fn: () => any) => fn() } },
                { provide: WindowRefService, useValue: { nativeWindow: { require: fakeRequire } } },
                { provide: LoggerFactory, useValue: { getLogger: () => logger } }
            ]
        });
        return TestBed.inject(NGDesktopUtilsService);
    }

    afterEach(() => {
        vi.restoreAllMocks();
    });

    describe('construction', () => {
        it('warns and is not NGDesktop outside Electron', () => {
            const service = createService({ electron: false });
            expect(warn).toHaveBeenCalledWith(expect.stringContaining('none electron environment'));
            expect(service.isNGDesktop()).toBe(false);
        });

        it('uses @servoy/pdf-to-printer on Windows', () => {
            const service = createService({ platform: 'win32' });
            expect(service.isNGDesktop()).toBe(true);
            expect(env.required).toContain('@servoy/pdf-to-printer');
            expect(env.required).not.toContain('pdf-to-printer');
        });

        it('falls back to pdf-to-printer on Windows when the Servoy fork is missing', () => {
            createService({ platform: 'win32', servoyPrinter: false });
            expect(env.required).toContain('pdf-to-printer');
        });

        it('uses unix-print on macOS and Linux', () => {
            createService({ platform: 'darwin' });
            expect(env.required).toContain('unix-print');
        });
    });

    describe('application and commands', () => {
        it('exit closes the NGDesktop application', () => {
            createService().exit();
            expect(env.appExit).toHaveBeenCalled();
        });

        it('executeCommand quotes a program path with spaces and appends the arguments', () => {
            createService().executeCommand('C:\\Program Files\\app.exe', ['-a', 'b']);
            expect(env.exec).toHaveBeenCalledWith('"C:\\Program Files\\app.exe" -a b', null, expect.any(Function));
            // a successful run does not throw
            expect(() => env.exec.mock.calls[0][2](null)).not.toThrow();
        });

        it('executeCommand rethrows a command error', () => {
            createService().executeCommand('ls', null);
            expect(env.exec).toHaveBeenCalledWith('ls', null, expect.any(Function));
            const error = new Error('not found');
            expect(() => env.exec.mock.calls[0][2](error)).toThrow(error);
        });

        it('executeCommandSync resolves with stdout', async () => {
            const result = createService().executeCommandSync('echo', ['hi']);
            env.exec.mock.calls[0][2](null, 'hi\n', '');
            await expect(result).resolves.toBe('hi\n');
        });

        it('executeCommandSync rejects with stderr on an error', async () => {
            const result = createService().executeCommandSync('bad', null);
            const error = new Error('exit 1');
            expect(() => env.exec.mock.calls[0][2](error, '', 'boom')).toThrow(error);
            await expect(result).rejects.toBe('boom');
        });

        it('showExternal opens the url with the default application', () => {
            createService().showExternal('https://servoy.com');
            expect(env.openExternal).toHaveBeenCalledWith('https://servoy.com');
        });

        it('getSystemInformation asks the main process and resolves with the answer', async () => {
            const result = createService().getSystemInformation();
            expect(env.ipc.send).toHaveBeenCalledWith('get-info', null);
            const info = { ngDesktopVersion: '2026.12', osPlatform: 'win32' };
            env.ipc.listeners['get-info-response']({}, info);
            await expect(result).resolves.toEqual(info);
        });

        it('getSystemInformation resolves null when ipc fails', async () => {
            const service = createService();
            env.ipc.on.mockImplementation(() => { throw new Error('no ipc'); });
            await expect(service.getSystemInformation()).resolves.toBeNull();
        });
    });

    describe('clipboard', () => {
        it('uses the Electron clipboard when the renderer still has it', () => {
            const service = createService();
            service.setClipboardContent('hello');
            expect(env.clipboard!.writeText).toHaveBeenCalledWith('hello');
            expect(service.getClipboardContent()).toBe('clip');
        });

        it('falls back to the W3C Clipboard API on newer Electron', async () => {
            const service = createService({ clipboard: false });
            const writeText = vi.fn(async () => undefined);
            const readText = vi.fn(async () => 'from navigator');
            const original = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
            Object.defineProperty(navigator, 'clipboard', { value: { writeText, readText }, configurable: true });
            try {
                await service.setClipboardContent('hello');
                expect(writeText).toHaveBeenCalledWith('hello');
                await expect(service.getClipboardContent()).resolves.toBe('from navigator');
            } finally {
                if (original) Object.defineProperty(navigator, 'clipboard', original);
                else delete (navigator as any).clipboard;
            }
        });
    });

    describe('printing', () => {
        it('printPDF prints and logs a failure', async () => {
            const service = createService();
            service.printPDF('/tmp/a.pdf', { printer: 'P1' });
            expect(env.printer.print).toHaveBeenCalledWith('/tmp/a.pdf', { printer: 'P1' });

            const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
            env.printer.print.mockRejectedValueOnce('no printer');
            service.printPDF('/tmp/b.pdf', {});
            await Promise.resolve();
            await Promise.resolve();
            expect(log).toHaveBeenCalledWith('no printer');
        });

        it('returns the Windows printers as they are', async () => {
            const service = createService({ platform: 'win32' });
            const printers = [{ deviceId: 'P1', name: 'Printer 1' }];
            env.printer.getPrinters.mockResolvedValueOnce(printers);
            env.printer.getDefaultPrinter.mockResolvedValueOnce(printers[0]);
            await expect(service.getPrinters()).resolves.toEqual(printers);
            await expect(service.getDefaultPrinter()).resolves.toEqual(printers[0]);
        });

        it('maps unix-print printers to deviceId/name', async () => {
            const service = createService({ platform: 'linux' });
            env.printer.getPrinters.mockResolvedValueOnce([{ printer: 'lp0', description: 'Laser' }]);
            env.printer.getDefaultPrinter.mockResolvedValueOnce({ printer: 'lp0', description: 'Laser' });
            await expect(service.getPrinters()).resolves.toEqual([{ deviceId: 'lp0', name: 'Laser' }]);
            await expect(service.getDefaultPrinter()).resolves.toEqual({ deviceId: 'lp0', name: 'Laser' });
        });

        it('resolves an empty list / null when the printer lookup fails', async () => {
            const service = createService();
            vi.spyOn(console, 'log').mockImplementation(() => undefined);
            env.printer.getPrinters.mockRejectedValueOnce('spooler down');
            env.printer.getDefaultPrinter.mockRejectedValueOnce('spooler down');
            await expect(service.getPrinters()).resolves.toEqual([]);
            await expect(service.getDefaultPrinter()).resolves.toBeNull();
        });
    });
});
