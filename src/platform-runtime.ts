import { setTimeout as sleep } from 'node:timers/promises';
import { createProviderAppLogOperations } from '@agent-device/capture-kit/provider-app-log';
import type {
  AppDeploymentInput,
  AppDeploymentResult,
  AppUninstallResult,
  DeployMaterializedAppInput,
  MaterializeAppSourceInput,
  PushNotificationInput,
} from '@agent-device/contracts/app-deployment-runtime';
import { appEventRuntimeOperationFacts } from '@agent-device/contracts/app-event-runtime';
import {
  bindDirectApplicationLifecycle,
  bindProviderApplicationLifecycleInteractor,
} from '@agent-device/contracts/application-lifecycle-interaction';
import {
  applicationLifecycleOperationFacts,
  availableApplicationLifecycleOperations,
} from '@agent-device/contracts/application-lifecycle-runtime';
import { backRuntimeOperationFacts } from '@agent-device/contracts/back-runtime';
import type { ProviderDeviceInstallResult } from '@agent-device/contracts/device';
import {
  bindProviderFocusInteractor,
  focusRuntimeOperationFacts,
} from '@agent-device/contracts/focus-runtime';
import { foldRuntimeOperationFacts } from '@agent-device/contracts/fold-runtime';
import { bindAdmittedProviderInteractorOperations } from '@agent-device/contracts/interactor-operation-binding';
import { INTERACTOR_OPERATIONS } from '@agent-device/contracts/interactor-operation-catalog';
import type { Interactor, RunnerContext } from '@agent-device/contracts/interactor-types';
import { orientationRuntimeOperationFacts } from '@agent-device/contracts/orientation-runtime';
import {
  type DeviceBinding,
  PLATFORM_RUNTIME_REASONS,
  providerRuntimeOwner,
  type RuntimeFacts,
  type RuntimeOperationFact,
  type RuntimeOperationUnavailability,
  sameRuntimeOwner,
  unavailableFact,
} from '@agent-device/contracts/platform-runtime';
import type {
  PlatformRuntimeHost,
  PlatformRuntimeOperations,
  PlatformRuntimeOwner,
} from '@agent-device/contracts/platform-runtime-operations';
import { createUnavailablePlatformRuntimeFacts } from '@agent-device/contracts/platform-runtime-unavailable';
import {
  bindProviderScreenshotInteractor,
  defaultCaptureOnly,
  screenshotRuntimeOperationFacts,
} from '@agent-device/contracts/screenshot-runtime';
import {
  bindProviderScrollInteractor,
  scrollRuntimeOperationFacts,
} from '@agent-device/contracts/scroll-runtime';
import { settingsRuntimeOperationFacts } from '@agent-device/contracts/settings-runtime';
import {
  bindProviderSnapshotInteractor,
  snapshotRuntimeOperationFacts,
} from '@agent-device/contracts/snapshot-runtime';
import { systemButtonRuntimeOperationFacts } from '@agent-device/contracts/system-button-runtime';
import {
  bindProviderTouchInteractor,
  touchRuntimeOperationFacts,
} from '@agent-device/contracts/touch-runtime';
import {
  bindProviderTypeTextInteractor,
  typeTextRuntimeOperationFacts,
} from '@agent-device/contracts/type-text-runtime';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { AppError } from '@agent-device/kernel/errors';
import {
  openMulatorAppLogReader,
  type MulatorAppLogDescriptor,
  mulatorAppLogDescriptorCodec,
} from './app-logs.ts';
import {
  isSupportedMulatorDevice,
  MULATOR_PROVIDER,
  MULATOR_SERVICE,
  readMulatorDeviceId,
} from './device.ts';
import { failure } from './interactor.ts';
import type { MulatorPhoneHandle } from './runtime.ts';

const available = Object.freeze({ available: true } as const);
const unsupported = (message: string) =>
  unavailableFact(PLATFORM_RUNTIME_REASONS.unsupportedProviderMode.reason, message);

/** Every operation's verdict when the device names no live Mulator phone. */
const liveSessionUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.ownerCapabilityMissing.reason,
  'Mulator requires a live phone for this device; open it again to start one.',
);

// What a live Mulator phone does not serve through agent-device, each with where to go instead.
const GAPS = {
  apps: unsupported('Mulator does not list installed apps through agent-device; open an app by its bundle id or package name.'),
  appState: unsupported('Mulator does not report the app in front through agent-device; snapshot shows the screen.'),
  network: unsupported('Mulator does not capture network traffic for agent-device.'),
  screenRecording: unsupported(
    'Mulator records a phone through its own phone_screen_record tool; agent-device does not start it.',
  ),
  viewport: unsupported('Mulator phones keep their screen size.'),
  gesture: unsupported(
    'Mulator does not run portable gesture plans; press, double press, long press, scroll and type are available.',
  ),
  elementText: unsupported('Mulator phones read element text from the snapshot only.'),
  fold: unavailableFact(
    PLATFORM_RUNTIME_REASONS.unsupportedDeviceKind.reason,
    'Mulator phones do not fold.',
  ),
  telephony: unsupported('Mulator phones have no telephony.'),
  tvRemote: unavailableFact(
    PLATFORM_RUNTIME_REASONS.unsupportedDeviceKind.reason,
    'Mulator phones have no TV remote.',
  ),
  keyboard: unsupported('Mulator does not expose keyboard actions to agent-device; type and fill are available.'),
  voiceOver: unsupported('Mulator does not expose VoiceOver or TalkBack.'),
  clipboard: unsupported('Mulator does not expose the clipboard.'),
  systemButton: unsupported('Mulator phones press back and home only.'),
  settings: unsupported(
    'Mulator sets appearance, location, permission, text-size and timezone; it does not expose this setting.',
  ),
  alert: unsupported(
    'Mulator shows a system alert in the snapshot, where press answers it.',
  ),
  audioProbe: unsupported('Mulator does not expose the audio probe.'),
  perf: unsupported('Mulator does not expose frame, memory or profiler counters.'),
  shutdown: unsupported('Mulator owns the phone lifecycle; disconnecting ends it.'),
  customSnapshotActions: unsupported(
    'Custom snapshot actions need the Apple runner, which Mulator phones do not expose.',
  ),
  headless: unsupported('Headless boot is unavailable for provider-owned devices.'),
  runtimeHints: unsupported('Runtime hints are not applied to provider-owned devices.'),
  appleRunner: unsupported('Apple runner preparation is unavailable for Mulator phones.'),
  portReverse: unsupported(
    "Mulator phones reach a local port through `npx @mulator/cli tunnel PORT`, on a port of the phone's own.",
  ),
} satisfies Record<string, RuntimeOperationUnavailability>;

export type MulatorPlatformRuntimeOwnerOptions = Readonly<{
  host: PlatformRuntimeHost;
  runtimeInstance: string;
  ownsDevice(device: DeviceInfo): boolean;
  hasLiveSession(device: DeviceInfo): boolean;
  getInteractor(device: DeviceInfo, runner?: RunnerContext): Interactor | undefined;
  phoneFor(device: DeviceInfo): MulatorPhoneHandle | undefined;
  installApp(
    device: DeviceInfo,
    appPath: string,
    appHint: string | undefined,
    signal: AbortSignal,
  ): Promise<ProviderDeviceInstallResult | undefined>;
}>;

function lifecycleFacts(cell: RuntimeOperationFact) {
  return applicationLifecycleOperationFacts({
    resolveOpenTarget: cell,
    prepareApplicationOpen: cell,
    openApplication: cell,
    applyRuntimeHints: GAPS.runtimeHints,
    clearRuntimeHints: GAPS.runtimeHints,
    closeApplication: cell,
    finalizeApplicationClose: cell,
    prepareAppleRunner: GAPS.appleRunner,
    configureProviderPortReverse: GAPS.portReverse,
  });
}

/** What a Mulator phone serves: everything through its tools, or nothing without a live phone. */
export function mulatorRuntimeFacts(
  owner: ReturnType<typeof providerRuntimeOwner>,
  device: DeviceInfo,
  live: boolean,
): RuntimeFacts<PlatformRuntimeOperations> {
  const cell: RuntimeOperationFact =
    live && isSupportedMulatorDevice(device) ? available : liveSessionUnavailable;
  const gap = (fact: RuntimeOperationUnavailability) =>
    cell.available ? fact : liveSessionUnavailable;
  const base = createUnavailablePlatformRuntimeFacts(device, owner, {
    appLog: liveSessionUnavailable,
    apps: gap(GAPS.apps),
    appDeployment: liveSessionUnavailable,
    appState: gap(GAPS.appState),
    network: gap(GAPS.network),
    screenRecording: gap(GAPS.screenRecording),
    screenshot: liveSessionUnavailable,
    snapshot: liveSessionUnavailable,
    viewport: gap(GAPS.viewport),
    focus: liveSessionUnavailable,
    gesture: gap(GAPS.gesture),
    scroll: liveSessionUnavailable,
    typeText: liveSessionUnavailable,
    touch: gap(unsupported('Mulator presses, long-presses and fills at points.')),
    elementText: gap(GAPS.elementText),
    back: liveSessionUnavailable,
    orientation: liveSessionUnavailable,
    fold: GAPS.fold,
    telephony: GAPS.telephony,
    tvRemote: GAPS.tvRemote,
    keyboard: gap(GAPS.keyboard),
    voiceOver: gap(GAPS.voiceOver),
    clipboard: gap(GAPS.clipboard),
    systemButton: gap(GAPS.systemButton),
    triggerAppEvent: liveSessionUnavailable,
    settings: gap(GAPS.settings),
    readAlert: gap(GAPS.alert),
    awaitAlert: gap(GAPS.alert),
    acceptAlert: gap(GAPS.alert),
    dismissAlert: gap(GAPS.alert),
    audioProbeCapture: gap(GAPS.audioProbe),
    audioProbeQuery: gap(GAPS.audioProbe),
    perf: gap(GAPS.perf),
    readiness: liveSessionUnavailable,
    shutdown: gap(GAPS.shutdown),
    lifecycle: lifecycleFacts(cell),
  });
  return Object.freeze({
    device: base.device,
    operations: Object.freeze({
      ...base.operations,
      ...snapshotRuntimeOperationFacts({
        capture: cell,
        customActions: gap(GAPS.customSnapshotActions),
        withoutActiveApp: cell,
      }),
      ...screenshotRuntimeOperationFacts({ capture: cell }),
      ...focusRuntimeOperationFacts({ focus: cell }),
      ...typeTextRuntimeOperationFacts({ type: cell }),
      ...touchRuntimeOperationFacts({
        unsupported: gap(unsupported('Mulator presses, long-presses and fills at points.')),
        tap: cell,
        longPress: cell,
        fill: cell,
      }),
      ...scrollRuntimeOperationFacts({ scroll: cell }),
      ...backRuntimeOperationFacts({ back: cell }),
      // An app event is a deep link, which the phone opens as it opens `open <url>`.
      ...appEventRuntimeOperationFacts({ triggerAppEvent: cell }),
      ...systemButtonRuntimeOperationFacts({ unsupported: gap(GAPS.systemButton), home: cell }),
      // Mulator's app_control sets these; a read of any setting is not offered.
      ...settingsRuntimeOperationFacts({
        target: cell,
        unsupported: gap(GAPS.settings),
        write: {
          appearance: cell,
          location: cell,
          permission: cell,
          'text-size': cell,
          timezone: cell,
          locale: gap(unsupported("Mulator does not set a phone's language or region.")),
        },
      }),
      // Portrait and both landscapes, as Xcode's Rotate Left and Right; no upside down, no unlock.
      ...orientationRuntimeOperationFacts({ orientation: cell }),
      ...foldRuntimeOperationFacts({ fold: GAPS.fold }),
      // `logs start` follows Mulator's app_logs into the session's app.log.
      appLogInspect: cell,
      appLogDoctor: cell,
      appLogStart: cell,
      appLogReattach: cell,
      appLogCleanup: cell,
      ensureReady: cell,
      bootTarget: cell,
      bootTargetHeadless: gap(GAPS.headless),
      deployApp: cell,
      materializeAppSource: cell,
      deployMaterializedApp: cell,
      sendPushNotification: cell,
      uninstallApp: cell,
    }),
  });
}

export function mulatorPlatformRuntimeOwner(
  options: MulatorPlatformRuntimeOwnerOptions,
): PlatformRuntimeOwner {
  const owner = providerRuntimeOwner(MULATOR_PROVIDER, options.runtimeInstance);
  const ownsDevice = (device: DeviceInfo) =>
    isSupportedMulatorDevice(device) && options.ownsDevice(device);
  const live = (device: DeviceInfo) => ownsDevice(device) && options.hasLiveSession(device);
  return Object.freeze({
    owner,
    ownsDevice,
    inspectFacts: async (device) => mulatorRuntimeFacts(owner, device, live(device)),
    bind: async (request) => {
      if (request.intent.kind === 'exact-owner' && !sameRuntimeOwner(request.intent.owner, owner)) {
        throw new AppError('UNSUPPORTED_OPERATION', 'Mulator runtime owner identity does not match');
      }
      if (!isSupportedMulatorDevice(request.device)) {
        throw new AppError('UNSUPPORTED_PLATFORM', 'Mulator serves the phones it started');
      }
      if (!live(request.device)) {
        throw new AppError(
          'UNSUPPORTED_OPERATION',
          'The Mulator phone for this device is no longer live',
          { reason: PLATFORM_RUNTIME_REASONS.providerSessionUnavailable.reason },
        );
      }
      return bindMulatorPhone(options, owner, request.device, request.scope.signal);
    },
    shutdown: async () => undefined,
  });
}

const APP_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function bindMulatorPhone(
  options: MulatorPlatformRuntimeOwnerOptions,
  owner: ReturnType<typeof providerRuntimeOwner>,
  device: DeviceInfo,
  signal: AbortSignal,
): DeviceBinding<PlatformRuntimeOperations> {
  const facts = mulatorRuntimeFacts(owner, device, true);
  const resolveInteractor = (runner: RunnerContext) => options.getInteractor(device, runner);
  const phone = (): MulatorPhoneHandle => {
    const handle = options.phoneFor(device);
    if (handle) return handle;
    throw new AppError(
      'UNSUPPORTED_OPERATION',
      'The Mulator phone for this device is no longer live.',
      { reason: PLATFORM_RUNTIME_REASONS.providerSessionUnavailable.reason },
    );
  };
  const tool = async (name: string, args: Record<string, unknown>) => {
    const { client, phoneId } = phone();
    return await client.tool(phoneId, name, args, signal);
  };
  const install = async (
    appPath: string,
    appHint: string | undefined,
  ): Promise<AppDeploymentResult> => {
    const result = await options.installApp(device, appPath, appHint, signal);
    if (!result)
      throw new AppError(
        'UNSUPPORTED_OPERATION',
        'The Mulator phone for this device is no longer live.',
      );
    return result;
  };
  /** Mulator answers app_not_installed for an app the phone does not have: then nothing was removed. */
  const uninstall = async (app: string): Promise<AppUninstallResult> => {
    const bundleId = requireAppId(app, 'uninstall');
    const removed = await tool('app_control', { action: 'uninstall', app: bundleId });
    if (removed.isError) {
      if ((removed.structured.error as { code?: unknown } | undefined)?.code === 'app_not_installed')
        return { wasInstalled: false };
      throw failure('uninstall', removed);
    }
    return { wasInstalled: true, bundleId };
  };
  const appLogs = createProviderAppLogOperations<
    MulatorAppLogDescriptor,
    ReturnType<typeof openMulatorAppLogReader>
  >({
    host: options.host,
    device,
    owner,
    signal,
    provider: MULATOR_SERVICE,
    backend: device.platform === 'android' ? 'android' : 'ios-simulator',
    sessionCheck: 'mulatorPhoneLive',
    unavailableMessage: 'Mulator app logs require a live phone',
    codec: mulatorAppLogDescriptorCodec,
    openCurrent: async () => {
      const handle = options.phoneFor(device);
      const leaseId = readMulatorDeviceId(device.id)?.leaseId;
      return handle && leaseId
        ? openMulatorAppLogReader({ client: handle.client, leaseId, phoneId: handle.phoneId })
        : undefined;
    },
    describe: (reader, target) => ({
      transport: 'mulator-log-poller' as const,
      leaseId: reader.leaseId,
      phoneId: reader.phoneId,
      appBundleId: target.appBundleId,
      outputPath: target.outputPath,
      ...(target.lifetimeId === undefined ? {} : { lifetimeId: target.lifetimeId }),
    }),
    matchesDevice: (descriptor) => readMulatorDeviceId(device.id)?.leaseId === descriptor.leaseId,
    reconnect: async (descriptor) => {
      const handle = options.phoneFor(device);
      if (!handle) return { status: 'missing' };
      if (handle.phoneId !== descriptor.phoneId) return { status: 'ownership-lost' };
      return {
        status: 'opened',
        reader: openMulatorAppLogReader({
          client: handle.client,
          leaseId: descriptor.leaseId,
          phoneId: handle.phoneId,
        }),
      };
    },
  });
  const operations = {
    ensureReady: async () => ({ ...device, booted: true }),
    bootTarget: async () => ({ ...device, booted: true }),
    ...availableApplicationLifecycleOperations(
      bindDirectApplicationLifecycle({
        owner: MULATOR_SERVICE,
        openTargetIdentity: 'bundle-id',
        closeBeforeRelaunch: true,
        binding: bindProviderApplicationLifecycleInteractor({ device, signal, resolveInteractor }),
      }),
      lifecycleFacts(available),
    ),
    ...bindProviderSnapshotInteractor({
      device,
      signal,
      resolveInteractor,
      presentIosAcquisition: options.host.snapshot.presentIosAcquisition,
    }),
    ...bindProviderScreenshotInteractor({
      device,
      signal,
      resolveInteractor,
      captureCapabilities: defaultCaptureOnly('Mulator captures through its own API'),
    }),
    ...bindProviderFocusInteractor({ device, signal, resolveInteractor }),
    ...bindProviderTypeTextInteractor({ device, signal, resolveInteractor }),
    ...bindProviderTouchInteractor({
      device,
      signal,
      resolveInteractor,
      facts: facts.operations,
      pause: async (milliseconds) => await sleep(milliseconds, undefined, { signal }),
    }),
    ...bindProviderScrollInteractor({ device, signal, resolveInteractor }),
    ...bindAdmittedProviderInteractorOperations({
      operations: INTERACTOR_OPERATIONS,
      device,
      signal,
      resolveInteractor,
      facts: facts.operations,
    }),
    appLogInspect: appLogs.appLogInspect,
    appLogDoctor: appLogs.appLogDoctor,
    appLogStart: appLogs.appLogStart,
    appLogReattach: appLogs.appLogReattach,
    appLogCleanup: appLogs.appLogCleanup,
    // `reinstall` promises a clean app: the old one and its data go first, then the build goes on.
    deployApp: async (input: AppDeploymentInput) => {
      if (input.replaceExisting) await uninstall(requireAppId(input.app, 'reinstall'));
      return await install(input.appPath, input.app);
    },
    // `install-from-source` with a link: agent-device fetches and checks the build here, then it goes
    // to the phone as a local one does.
    materializeAppSource: async (input: MaterializeAppSourceInput) =>
      device.platform === 'android'
        ? await options.host.androidDeployment.prepareArtifact(input, { signal })
        : await options.host.appleDeployment.prepareArtifact(input, { signal }),
    deployMaterializedApp: async (input: DeployMaterializedAppInput) => {
      const artifact = input.artifact as { installablePath: string; bundleId?: string; packageName?: string };
      return await install(artifact.installablePath, artifact.bundleId ?? artifact.packageName);
    },
    uninstallApp: async (input: { app: string }) => await uninstall(input.app),
    sendPushNotification: async (input: PushNotificationInput) => {
      const bundleId = requireAppId(input.appId, 'push');
      const sent = await tool('app_control', {
        action: 'push',
        app: bundleId,
        value: JSON.stringify(input.payload),
      });
      if (sent.isError) throw failure('push', sent);
      return {};
    },
  } satisfies Partial<DeviceBinding<PlatformRuntimeOperations>['operations']>;
  return Object.freeze({
    device,
    owner,
    facts,
    operations: Object.freeze(admittedOperations(facts, operations)),
    [Symbol.asyncDispose]: async () => undefined,
  });
}

/**
 * Drops every operation the binding's own facts refused, so a caller cannot reach one the facts said
 * Mulator has no action for.
 */
function admittedOperations(
  facts: RuntimeFacts<PlatformRuntimeOperations>,
  operations: Partial<PlatformRuntimeOperations>,
): Partial<PlatformRuntimeOperations> {
  const admitted: Record<string, unknown> = {};
  for (const [key, operation] of Object.entries(operations)) {
    if (facts.operations[key as keyof typeof facts.operations]?.available)
      admitted[key] = operation;
  }
  return admitted;
}

/** Mulator names an app by its bundle id or package name; a display name cannot be resolved on the phone. */
function requireAppId(app: string, command: string): string {
  const trimmed = app.trim();
  if (APP_ID.test(trimmed) && trimmed.includes('.')) return trimmed;
  throw new AppError(
    'INVALID_ARGS',
    `Mulator needs the app's bundle id or package name for ${command}, not "${app}".`,
    { hint: 'Pass the bundle id or package name, such as com.example.app.' },
  );
}
