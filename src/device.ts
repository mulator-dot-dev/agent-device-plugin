import type { DeviceLease } from '@agent-device/contracts/device';
import type { ProviderProfileFieldDeclaration } from '@agent-device/contracts/provider-profile-fields';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { AppError } from '@agent-device/kernel/errors';

export const MULATOR_PROVIDER = 'mulator';
export const MULATOR_SERVICE = 'Mulator';

/**
 * Mulator has one phone per platform, so `--device` only names it (`iphone` or `android`, or the
 * model's name) and `--provider-os-version` only checks it (27 or 27.x on iOS, 14 on Android).
 * Every other cloud profile field is refused rather than silently dropped.
 */
export const MULATOR_PROFILE_FIELDS: ProviderProfileFieldDeclaration = {
  provider: MULATOR_PROVIDER,
  label: MULATOR_SERVICE,
  fields: {
    providerApp: 'refused',
    providerOsVersion: 'consumed',
    providerDeviceType: 'refused',
    providerProject: 'refused',
    providerBuild: 'refused',
    providerSessionName: 'refused',
    providerDeviceOrientation: 'refused',
    providerEgressHosts: 'refused',
    providerGeoLocation: 'refused',
    providerTimezone: 'refused',
    providerAppiumVersion: 'refused',
    providerLanguage: 'refused',
    providerLocale: 'refused',
    providerNetworkProfile: 'refused',
    providerCustomNetwork: 'refused',
    providerNoResignApp: 'refused',
    providerNetworkLogs: 'refused',
    providerNetworkHosts: 'refused',
    awsProjectArn: 'refused',
    awsDeviceArn: 'refused',
    awsAppArn: 'refused',
    awsRegion: 'refused',
    awsInteractionMode: 'refused',
  },
};

/** The platforms Mulator starts phones on, spelled as its API spells `platform`. */
export type MulatorPlatform = 'ios' | 'android';

type PhoneNames = Readonly<{
  /** Mulator's name for the phone (`device` at a start). */
  device: string;
  model: string;
  osVersion: string;
  os: string;
}>;

const PHONES: Readonly<Record<MulatorPlatform, PhoneNames>> = {
  ios: { device: 'iphone', model: 'iPhone 17 Pro', osVersion: '27.2', os: 'iOS' },
  android: { device: 'android', model: 'Android 14 emulator', osVersion: '14', os: 'Android' },
};

/** The model and OS a platform's phone runs. */
export function mulatorPhone(platform: MulatorPlatform): PhoneNames {
  return PHONES[platform];
}

/** The platform a connect or a lease asks for: iOS unless it names Android. */
export function mulatorPlatform(
  flags: Readonly<Record<string, unknown>> | undefined,
): MulatorPlatform {
  const platform = readString(flags?.platform)?.toLowerCase();
  if (platform === undefined || platform === 'ios' || platform === 'apple') return 'ios';
  if (platform === 'android') return 'android';
  throw new AppError(
    'INVALID_ARGS',
    `Mulator has iOS Simulators and Android emulators; pass --platform ios or --platform android, not ${platform}.`,
  );
}

/**
 * Checks what a lease asks of its phone against the one phone of its platform: the device's name (or
 * the model's) and the OS version, if given.
 */
export function checkMulatorPhone(
  platform: MulatorPlatform,
  flags: Readonly<Record<string, unknown>> | undefined,
): PhoneNames {
  const phone = PHONES[platform];
  const name = readString(flags?.device)?.toLowerCase();
  if (name !== undefined && name !== phone.device && name !== phone.model.toLowerCase()) {
    throw new AppError(
      'INVALID_ARGS',
      platform === 'ios'
        ? `Mulator has no "${name}"; its iOS phone is the iPhone 17 Pro, so leave --device out or pass iphone.`
        : `Mulator has no "${name}"; its Android phone is an Android 14 emulator, so leave --device out or pass android.`,
    );
  }
  const version = readString(flags?.providerOsVersion);
  const major = phone.osVersion.split('.')[0];
  if (version !== undefined && version.split('.')[0] !== major) {
    throw new AppError(
      'INVALID_ARGS',
      `Mulator has no ${phone.os} ${version}; its ${phone.os} phones run ${phone.os} ${phone.osVersion}, so leave --provider-os-version out or pass ${major}.`,
    );
  }
  return phone;
}

/** The platform of a lease's backend, or undefined for a lease this plugin does not serve. */
export function mulatorLeasePlatform(backend: string): MulatorPlatform | undefined {
  if (backend === 'ios-instance') return 'ios';
  if (backend === 'android-instance') return 'android';
  return undefined;
}

export function buildMulatorDevice(lease: DeviceLease, platform: MulatorPlatform): DeviceInfo {
  const phone = PHONES[platform];
  return {
    platform: platform === 'ios' ? 'apple' : 'android',
    ...(platform === 'ios' ? { appleOs: 'ios' as const } : {}),
    id: mulatorDeviceId(platform, lease.leaseId),
    // `--device` selects a device by its name, and connect saves the model's name as the device.
    name: phone.model,
    kind: platform === 'ios' ? 'simulator' : 'emulator',
    target: 'mobile',
    model: phone.model,
    osVersion: phone.osVersion,
    booted: true,
  };
}

/** Exactly the three parts `mulatorDeviceId` writes; anything else is not this plugin's. */
export function readMulatorDeviceId(
  value: string,
): { platform: MulatorPlatform; leaseId: string } | undefined {
  const parts = value.split(':');
  if (parts.length !== 3) return undefined;
  const [prefix, platform, leaseId] = parts;
  if (prefix !== MULATOR_PROVIDER || (platform !== 'ios' && platform !== 'android') || !leaseId)
    return undefined;
  return { platform, leaseId };
}

/** The exact identities a Mulator runtime owns: the phones it built ids for, on their own shape. */
export function isSupportedMulatorDevice(device: DeviceInfo): boolean {
  const parsed = readMulatorDeviceId(device.id);
  if (!parsed || device.target !== 'mobile' || device.iosPhysicalDeviceBackend !== undefined)
    return false;
  return parsed.platform === 'ios'
    ? device.platform === 'apple' && device.appleOs === 'ios' && device.kind === 'simulator'
    : device.platform === 'android' && device.appleOs === undefined && device.kind === 'emulator';
}

function mulatorDeviceId(platform: MulatorPlatform, leaseId: string): string {
  return `${MULATOR_PROVIDER}:${platform}:${leaseId}`;
}

function readString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}
