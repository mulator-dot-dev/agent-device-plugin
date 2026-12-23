import type { CliFlags } from '@agent-device/contracts/command';
import { rejectRefusedProviderProfileFields } from '@agent-device/contracts/provider-profile-fields';
import type { ProviderConnectionVerification } from '@agent-device/contracts/remote';
import { AppError, PROVIDER_CREDENTIAL_REASONS } from '@agent-device/kernel/errors';
import { MulatorClient } from './client.ts';
import {
  checkMulatorPhone,
  MULATOR_PROFILE_FIELDS,
  MULATOR_PROVIDER,
  MULATOR_SERVICE,
  mulatorPlatform,
} from './device.ts';
import {
  MULATOR_BASE_URL_VARIABLE,
  MULATOR_CREDENTIAL_VARIABLE,
  MULATOR_KEY_URL,
} from './variables.ts';

export { MULATOR_BASE_URL_VARIABLE, MULATOR_CREDENTIAL_VARIABLE };

export function mulatorApiKeyFrom(
  env: Readonly<Record<string, string | undefined>>,
  command: string,
): string {
  const key = env[MULATOR_CREDENTIAL_VARIABLE]?.trim();
  if (!key) {
    throw new AppError(
      'INVALID_ARGS',
      `${command} needs ${MULATOR_CREDENTIAL_VARIABLE}, a Mulator account's API key.`,
      {
        reason: PROVIDER_CREDENTIAL_REASONS.missing.reason,
        hint: `Create an API key at ${MULATOR_KEY_URL}`,
        variables: [MULATOR_CREDENTIAL_VARIABLE],
      },
    );
  }
  return key;
}

/** `agent-device connect mulator`: the profile a lease reads; no phone starts until a device command. */
export function mulatorConnectionProfile({
  flags,
  env,
}: {
  flags: CliFlags;
  env: Readonly<Record<string, string | undefined>>;
}) {
  rejectRefusedProviderProfileFields(flags, MULATOR_PROFILE_FIELDS);
  mulatorApiKeyFrom(env, `connect ${MULATOR_PROVIDER}`);
  const platform = mulatorPlatform(flags);
  const phone = checkMulatorPhone(platform, flags);
  return {
    profile: {
      leaseProvider: MULATOR_PROVIDER,
      platform,
      // The model's name: the name the lease's device carries, so later commands select it by it.
      ...(flags.device ? { device: phone.model } : {}),
      ...(flags.providerOsVersion ? { providerOsVersion: flags.providerOsVersion } : {}),
    } as const,
  };
}

/** Checks the key against Mulator: it reads the account's phones, which starts and bills nothing. */
export async function verifyMulatorConnection({
  flags,
  env,
  clientVersion,
  fetch,
}: {
  flags: CliFlags;
  env: Readonly<Record<string, string | undefined>>;
  clientVersion: string;
  fetch?: typeof globalThis.fetch;
}): Promise<ProviderConnectionVerification> {
  const apiKey = mulatorApiKeyFrom(env, `connect ${MULATOR_PROVIDER}`);
  const platform = mulatorPlatform(flags);
  const phone = checkMulatorPhone(platform, flags);
  const client = new MulatorClient({
    apiKey,
    baseUrl: env[MULATOR_BASE_URL_VARIABLE],
    clientVersion,
    fetch,
  });
  await client.request('GET', '/api/v1/simulator/sessions?limit=1', { timeoutMs: 15_000 });
  return {
    provider: MULATOR_PROVIDER,
    service: MULATOR_SERVICE,
    verificationMessage: 'Mulator key verified.',
    device: {
      status: 'deferred',
      name: `${phone.model} (${phone.os} ${phone.osVersion})`,
      platform,
      osVersion: phone.osVersion,
      message: `Mulator starts the phone on the first device command and bills it per minute until it stops.`,
    },
    app: {
      status: 'missing',
      message:
        platform === 'ios'
          ? 'Install a Simulator build after the phone starts: agent-device install <app> <path to .app, .zip or .tar.gz>.'
          : 'Install an app after the phone starts: agent-device install <app> <path to .apk or .aab>.',
    },
  };
}
