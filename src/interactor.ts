import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { isDeepLinkTarget } from '@agent-device/contracts/command';
import type { DeviceRotation } from '@agent-device/contracts/device';
import type {
  FillBackendResult,
  Interactor,
  ScreenshotOptions,
} from '@agent-device/contracts/interactor-types';
import { PLATFORM_RUNTIME_REASONS } from '@agent-device/contracts/platform-runtime';
import type { ScrollExecutionOptions } from '@agent-device/contracts/scroll-command';
import {
  parseAppearanceAction,
  parsePermissionAction,
  parsePermissionTarget,
  parseTextSizeCategory,
  parseTimeZoneId,
  type SettingOptions,
} from '@agent-device/contracts/settings';
import { SETTING_RESET_STATE } from '@agent-device/contracts/settings-catalog';
import { AppError, discloseDispatchAfterSteps } from '@agent-device/kernel/errors';
import type { MulatorClient, MulatorToolResult } from './client.ts';
import type { MulatorPlatform } from './device.ts';
import type { MulatorPhoneState, MulatorScreenSize } from './phone-state.ts';

/**
 * A Mulator phone driven through its tools: touches and text as `ui_act` steps at points (`tap @x,y`,
 * `hold @x,y 0.8`, `type "text"`), apps and the phone's settings through `app_control`, the screen
 * through `ui_look`, a rotation through `device_use`.
 */
export type MulatorPhoneSession = Readonly<{
  client: MulatorClient;
  phoneId: string;
  platform: MulatorPlatform;
  /** What the runtime has learned about the phone, shared by every command on it. */
  state?: MulatorPhoneState;
  /** The command's own signal: a caller that hangs up stops the calls still to be sent. */
  signal?: AbortSignal;
  /** The pause between a fill's tries when its field went stale (1 s; tests make it short). */
  fillRetryPauseMs?: number;
}>;

/** A fill's tries when the screen changed between its look and its fill: about 3 s in all. */
const FILL_TRIES = 4;

export function mulatorInteractor(session: MulatorPhoneSession): Interactor {
  return new MulatorInteractor(session);
}

/** Hold applied when the caller names no duration; matches the other interactors. */
const DEFAULT_LONG_PRESS_MS = 800;

/** The permissions each platform's phone sets, by agent-device's names (Mulator's are the same). */
const PERMISSIONS: Readonly<Record<MulatorPlatform, ReadonlySet<string>>> = {
  ios: new Set([
    'all',
    'calendar',
    'camera',
    'contacts',
    'contacts-limited',
    'location',
    'location-always',
    'media-library',
    'microphone',
    'motion',
    'photos',
    'reminders',
    'siri',
  ]),
  android: new Set([
    'all',
    'calendar',
    'camera',
    'contacts',
    'location',
    'microphone',
    'motion',
    'notifications',
    'photos',
  ]),
};

/** agent-device's rotations as Mulator's `device_use rotate` names them. */
const ROTATIONS: Partial<Record<DeviceRotation, string>> = {
  portrait: 'portrait',
  'landscape-left': 'landscape_left',
  'landscape-right': 'landscape_right',
};

// A turned phone's look says so on its first line, with the screen's size: "· landscape left (874x402 points)".
const TURNED = /· (?:landscape left|landscape right|upside down) \((\d+)x(\d+) points\)/;
// A rotation's answer: "... is in landscape left: its screen is 874x402 points, ...".
const ROTATED = /its screen is (\d+)x(\d+) points/;

class MulatorInteractor implements Interactor {
  private readonly session: MulatorPhoneSession;

  constructor(session: MulatorPhoneSession) {
    this.session = session;
  }

  async open(app: string, options?: { url?: string; launchArgs?: string[] }): Promise<void> {
    if (options?.url) {
      await this.launch(app, options.launchArgs);
      await this.appControl({ action: 'open_url', value: options.url });
      return;
    }
    if (isDeepLinkTarget(app)) {
      await this.appControl({ action: 'open_url', value: app });
      return;
    }
    await this.launch(app, options?.launchArgs);
  }

  /** app_control launch takes the app's launch arguments as shell words in its value. */
  private async launch(app: string, launchArgs: readonly string[] = []): Promise<void> {
    await this.appControl({
      action: 'launch',
      app,
      ...(launchArgs.length ? { value: launchArgs.map(shellWord).join(' ') } : {}),
    });
  }

  async openDevice(): Promise<void> {}

  /** A terminate of an app that is not running succeeds on the phone; anything else is a real failure. */
  async close(app: string): Promise<void> {
    if (app) await this.appControl({ action: 'terminate', app });
  }

  async tap(x: number, y: number): Promise<void> {
    await this.act([`tap ${point(x, y)}`]);
  }

  /** Mulator's double tap is one fused pair, which a view reads as a double tap. */
  async doubleTap(x: number, y: number): Promise<void> {
    await this.act([`double tap ${point(x, y)}`]);
  }

  async longPress(x: number, y: number, durationMs = DEFAULT_LONG_PRESS_MS): Promise<void> {
    const seconds = Math.min(10, Math.max(0.1, durationMs / 1000));
    await this.act([`hold ${point(x, y)} ${String(Number(seconds.toFixed(2)))}`]);
  }

  async focus(x: number, y: number): Promise<void> {
    await this.tap(x, y);
  }

  /** Types into whatever holds focus. A delay types one character at a time. */
  async type(text: string, delayMs?: number): Promise<void> {
    if (!text) return;
    if (delayMs && delayMs > 0) {
      let dispatchedChars = 0;
      try {
        for (const char of Array.from(text)) {
          await this.act([`type ${JSON.stringify(char)}`]);
          dispatchedChars += 1;
          await sleep(delayMs, undefined, { signal: this.session.signal });
        }
      } catch (error) {
        throw discloseDispatchAfterSteps(error, dispatchedChars);
      }
      return;
    }
    await this.act([`type ${JSON.stringify(text)}`]);
  }

  /**
   * Mulator fills a field it names: the field under the point in a fresh look, by its ref. Its fill
   * taps the field, replaces its text (an empty text clears it) and reads the field back, so a fill
   * that answers has seen its own field take the text. A fill whose field went stale (the screen changed
   * after the look) looks again and tries again, about 3 s in all; nothing was typed by the stale one.
   */
  async fill(x: number, y: number, text: string, delayMs?: number): Promise<FillBackendResult> {
    if (delayMs && delayMs > 0) {
      unsupported(
        'fill',
        'Mulator fills a field at once; drop --delay-ms, or focus it and type with a delay.',
      );
    }
    const { elementAt } = await import('./snapshot.ts');
    // A ref names a field on one screen. When the screen changes between the look and the fill (an app
    // still settling after its launch, as Settings on a new phone), Mulator answers `stale_ref` and types
    // nothing; the field under the same point is then looked for again, and filled, up to FILL_TRIES times.
    const pauseMs = this.session.fillRetryPauseMs ?? 1000;
    for (let tries = 1; ; tries += 1) {
      const look = await this.tool('ui_look', {});
      if (look.isError) throw failure('fill', look);
      const field = elementAt(look.structured, x, y, true);
      if (!field?.ref) {
        // after a stale ref, a screen that lists no field yet is the same screen still settling
        if (tries > 1 && tries < FILL_TRIES) {
          await sleep(pauseMs, undefined, { signal: this.session.signal });
          continue;
        }
        throw new AppError(
          'COMMAND_FAILED',
          `Mulator's phone shows no text field at ${point(x, y)}.`,
          {
            command: 'fill',
            hint: 'Take a new snapshot and fill a field it lists, or press the field and type.',
          },
        );
      }
      const ref = field.ref.startsWith('@') ? field.ref : `@${field.ref}`;
      const result = await this.tool('ui_act', { steps: [`fill ${ref} ${JSON.stringify(text)}`] });
      if (!result.isError) return { textEntryReadiness: 'focused-element' };
      const code = (result.structured.error as { code?: unknown } | undefined)?.code;
      if (code !== 'stale_ref' || tries >= FILL_TRIES) throw failure('fill', result);
      await sleep(pauseMs, undefined, { signal: this.session.signal });
    }
  }

  /** One pass: a slow drag over most of the screen, its distance Mulator's own. */
  async scroll(
    direction: 'up' | 'down' | 'left' | 'right',
    options?: ScrollExecutionOptions,
  ): Promise<void> {
    if (
      options?.amount !== undefined ||
      options?.pixels !== undefined ||
      options?.durationMs !== undefined
    ) {
      unsupported(
        'scroll',
        'Mulator scrolls about 0.8 of the screen per pass; drop the amount, --pixels and --duration-ms.',
      );
    }
    await this.act([`scroll ${direction}`]);
  }

  /**
   * Mulator serves the screen as a JPEG sized to the screen's points (dp on Android); the PNG-only
   * readers behind `outPath` get a PNG. It is written beside the target and renamed into place, so a
   * failed capture never leaves half a PNG at the path asked for.
   */
  async screenshot(outPath: string, options?: ScreenshotOptions): Promise<void> {
    if (options?.pixelDensity !== undefined && options.pixelDensity !== 1) {
      unsupported(
        'screenshot',
        'Mulator screenshots are one pixel per point (dp on Android); drop --pixel-density.',
      );
    }
    if (options?.normalizeStatusBar) {
      await this.appControl({ action: 'status_bar', value: 'clean' });
      try {
        await this.capture(outPath);
      } finally {
        await this.appControl({ action: 'status_bar', value: 'clear' }).catch(() => {});
      }
      return;
    }
    await this.capture(outPath);
  }

  private async capture(outPath: string): Promise<void> {
    const look = await this.tool('ui_look', { screenshot: true });
    const image = look.content.find((c) => c.type === 'image' && c.data);
    if (look.isError || !image?.data) throw failure('screenshot', look);
    const { decodeScreenshotImageAsync, encodePngAsync } =
      await import('@agent-device/capture-kit/png-worker-client');
    const png = await decodeScreenshotImageAsync(
      Buffer.from(image.data, 'base64'),
      'Mulator screenshot',
    );
    const bytes = await encodePngAsync(png);
    const directory = path.dirname(outPath);
    fs.mkdirSync(directory, { recursive: true });
    const temporary = path.join(directory, `.${path.basename(outPath)}.${randomUUID()}.tmp`);
    try {
      await fs.promises.writeFile(temporary, bytes);
      await fs.promises.rename(temporary, outPath);
    } finally {
      await fs.promises.rm(temporary, { force: true });
    }
  }

  /**
   * The screen as Mulator's look reads it, placed on the screen: the turned screen's size when the
   * look says the phone is turned, else the phone's own size, read once from `devices`.
   */
  async snapshot() {
    const { mulatorSnapshotFromLook } = await import('./snapshot.ts');
    const look = await this.tool('ui_look', {});
    if (look.isError) throw failure('snapshot', look);
    const screen = await this.screenOf(look);
    return mulatorSnapshotFromLook(
      this.session.platform,
      look.structured,
      this.session.phoneId,
      screen,
    );
  }

  private async screenOf(look: MulatorToolResult): Promise<MulatorScreenSize> {
    const turned = TURNED.exec(look.text.split('\n')[0] ?? '');
    if (turned) return { width: Number(turned[1]), height: Number(turned[2]) };
    const { state } = this.session;
    if (state?.screen && state.screen.height >= state.screen.width) return state.screen;
    const devices = await this.tool('devices', {});
    const points = devices.structured.screen?.points as unknown;
    if (
      devices.isError ||
      !Array.isArray(points) ||
      typeof points[0] !== 'number' ||
      typeof points[1] !== 'number'
    )
      throw failure('snapshot', devices);
    const screen = { width: points[0], height: points[1] };
    if (state) state.screen = screen;
    return screen;
  }

  async back(): Promise<void> {
    await this.act(['back']);
  }

  async home(): Promise<void> {
    await this.act(['home']);
  }

  /** Turns the phone as Xcode's Rotate Left and Right do; every point after it is the turned screen's. */
  async setOrientation(orientation: DeviceRotation): Promise<{ orientation: DeviceRotation }> {
    const rotate = ROTATIONS[orientation];
    if (!rotate) {
      unsupported(
        'orientation',
        'Mulator turns a phone to portrait, landscape-left or landscape-right; it has no upside down.',
      );
    }
    const turned = await this.tool('device_use', { rotate });
    if (turned.isError) throw failure('rotate', turned);
    const size = ROTATED.exec(turned.text);
    if (this.session.state && size)
      this.session.state.screen = { width: Number(size[1]), height: Number(size[2]) };
    return { orientation };
  }

  /**
   * The settings Mulator's app_control sets: appearance, a location fix or an app's location grant,
   * permissions, text size and time zone. Anything else is refused, naming it.
   */
  async setSetting(
    setting: string,
    state: string,
    appBundleId?: string,
    options?: SettingOptions,
  ): Promise<Record<string, unknown> | void> {
    switch (setting) {
      case 'appearance': {
        const action = parseAppearanceAction(state);
        if (action === 'toggle') {
          unsupported(
            'settings',
            'Mulator sets light or dark, and does not read which one the phone shows, so it cannot toggle.',
            'Run settings appearance light or settings appearance dark.',
          );
        }
        await this.appControl({ action: 'appearance', value: action });
        return { appearance: action };
      }
      case 'location':
        return await this.setLocation(state, appBundleId, options);
      case 'permission':
        return await this.setPermission(state, appBundleId, options);
      case 'text-size': {
        const category = parseTextSizeCategory(state);
        await this.appControl({ action: 'text_size', value: category });
        return { textSize: category };
      }
      case 'timezone': {
        if (state === SETTING_RESET_STATE) {
          await this.appControl({ action: 'timezone', value: 'clear' });
          return { timezone: 'reset' };
        }
        const zone = parseTimeZoneId(state);
        await this.appControl({ action: 'timezone', value: zone });
        return { timezone: zone };
      }
      case 'locale':
        unsupported('settings', "Mulator does not set a phone's language or region.");
    }
    unsupported(
      'settings',
      `Mulator does not set ${setting}; it sets appearance, location, permission, text-size and timezone.`,
    );
  }

  /** `set <lat> <lon>` moves the phone; `on|off` is the app's location grant. */
  private async setLocation(
    state: string,
    appBundleId: string | undefined,
    options: SettingOptions | undefined,
  ): Promise<Record<string, unknown>> {
    const { latitude, longitude } = options ?? {};
    if (latitude !== undefined && longitude !== undefined) {
      await this.appControl({ action: 'location', value: `${latitude},${longitude}` });
      return { latitude, longitude };
    }
    if (state !== 'on' && state !== 'off') {
      unsupported('settings', `Mulator cannot set location ${state}.`);
    }
    const app = requireSettingsApp('location', appBundleId);
    await this.appControl({
      action: state === 'on' ? 'grant' : 'revoke',
      app,
      value: 'location',
    });
    return { app, permission: 'location', action: state === 'on' ? 'grant' : 'deny' };
  }

  private async setPermission(
    state: string,
    appBundleId: string | undefined,
    options: SettingOptions | undefined,
  ): Promise<Record<string, unknown>> {
    const action = parsePermissionAction(state);
    const target = parsePermissionTarget(options?.permissionTarget);
    if (options?.permissionMode !== undefined && options.permissionMode !== 'full') {
      unsupported('settings', 'Mulator grants photos in full; it has no limited mode.');
    }
    const platform = this.session.platform;
    if (!PERMISSIONS[platform].has(target)) {
      unsupported(
        'settings',
        `Mulator cannot set the ${target} permission on ${platform === 'ios' ? 'an iOS Simulator' : 'an Android emulator'}; it sets ${[...PERMISSIONS[platform]].join(', ')}.`,
      );
    }
    const app = requireSettingsApp('permission', appBundleId);
    await this.appControl({
      action: action === 'grant' ? 'grant' : action === 'deny' ? 'revoke' : 'reset_permissions',
      app,
      value: target,
    });
    return { app, permission: target, action };
  }

  private async act(steps: string[]): Promise<MulatorToolResult> {
    const result = await this.tool('ui_act', { steps });
    if (result.isError) throw failure(steps[0]!.split(' ')[0]!, result);
    return result;
  }

  private async appControl(args: Record<string, unknown>): Promise<MulatorToolResult> {
    const result = await this.tool('app_control', args);
    if (result.isError) throw failure(String(args.action), result);
    return result;
  }

  private async tool(name: string, args: Record<string, unknown>): Promise<MulatorToolResult> {
    return await this.session.client.tool(this.session.phoneId, name, args, this.session.signal);
  }
}

/** The app a permission names: agent-device resolves --app or the session's app before it gets here. */
function requireSettingsApp(setting: string, appBundleId: string | undefined): string {
  const app = appBundleId?.trim();
  if (app) return app;
  throw new AppError('INVALID_ARGS', `The ${setting} setting needs an app.`, {
    command: 'settings',
    hint: 'Pass --app <bundle id or package name>, or open the app first.',
  });
}

/** One launch argument as one shell word, the way app_control's value reads them. */
function shellWord(word: string): string {
  return /^[A-Za-z0-9_./:=@%+,-]+$/.test(word)
    ? word
    : `'${word.replaceAll("'", String.raw`'\''`)}'`;
}

/** Points as ui_act takes them: whole points when they are, else two decimals. */
function point(x: number, y: number): string {
  const f = (v: number) => (Number.isInteger(v) ? String(v) : v.toFixed(2));
  return `@${f(x)},${f(y)}`;
}

/** A tool's refusal, Mulator's first line and code kept. */
export function failure(command: string, result: MulatorToolResult): AppError {
  const error = result.structured.error as { code?: unknown } | undefined;
  return new AppError(
    'COMMAND_FAILED',
    `Mulator's phone could not ${command}: ${result.text.split('\n')[0]?.slice(0, 300) || 'no answer'}`,
    {
      command,
      ...(typeof error?.code === 'string' ? { mulatorCode: error.code } : {}),
      phoneAnswer: result.text.slice(0, 2000),
    },
  );
}

function unsupported(command: string, message: string, hint?: string): never {
  throw new AppError('UNSUPPORTED_OPERATION', message, {
    reason: PLATFORM_RUNTIME_REASONS.unsupportedProviderMode.reason,
    command,
    ...(hint ? { hint } : {}),
  });
}
