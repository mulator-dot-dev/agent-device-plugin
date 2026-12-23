import { PROVIDER_CREDENTIAL_REASONS } from '@agent-device/kernel/errors';
import type { ProviderAgentDevicePlugin, ProviderPluginHost } from 'agent-device/plugins';
import { inspectMulatorAttachment } from './attachment.ts';
import { MULATOR_PROVIDER } from './device.ts';
import {
  MULATOR_BASE_URL_VARIABLE,
  MULATOR_CREDENTIAL_VARIABLE,
  MULATOR_KEY_URL,
} from './variables.ts';

export type MulatorPluginOptions = {
  /** Used instead of `MULATOR_API_KEY` when set. */
  apiKey?: string;
  /** Mulator's address; https://api.mulator.dev unless `MULATOR_API_URL` or this says otherwise. */
  baseUrl?: string;
};

const loadConnection = async () => await import('./connection.ts');

/**
 * Mulator as an agent-device provider: an iOS Simulator (iPhone 17 Pro, iOS 27.2) or an
 * Android emulator (Android 14) from Mulator, one per lease, billed per minute by Mulator. The key comes from
 * `options.apiKey`, else `MULATOR_API_KEY`, and Mulator's address from `options.baseUrl`, else
 * `MULATOR_API_URL`. The daemon fingerprints only the variables the plugin still reads from the
 * environment: the key and the address, unless the options carry them.
 *
 * A phone a cloud service booked is driven through the hosted attachment instead: with that phone's
 * own token, never the environment's key.
 */
function mulator(options: MulatorPluginOptions = {}): ProviderAgentDevicePlugin {
  // The options stand in for the environment in every callback: connect, verify and the runtime.
  const withKey = (host: ProviderPluginHost): ProviderPluginHost =>
    options.apiKey || options.baseUrl
      ? {
          ...host,
          env: {
            ...host.env,
            ...(options.apiKey ? { [MULATOR_CREDENTIAL_VARIABLE]: options.apiKey } : {}),
            ...(options.baseUrl ? { [MULATOR_BASE_URL_VARIABLE]: options.baseUrl } : {}),
          },
        }
      : host;
  return {
    apiVersion: 3,
    contributes: [
      {
        kind: 'provider',
        provider: MULATOR_PROVIDER,
        credentials: {
          variables: [
            ...(options.apiKey ? [] : [MULATOR_CREDENTIAL_VARIABLE]),
            ...(options.baseUrl ? [] : [MULATOR_BASE_URL_VARIABLE]),
          ],
        },
        connection: {
          capabilities: {
            leaseKind: 'direct-device-provider',
            requiresAppAttachment: false,
            requiresRemoteDaemon: false,
            supportsArtifacts: false,
            // Mulator keeps no uploaded apps to pick at allocation: a phone starts empty and
            // `install` fills it, so `open <app>` allocates like any other command.
            supportsDeferredAppSelection: false,
            supportsDirectPortReverse: false,
            usesCloudWebDriverLease: false,
            // A phone bills by the minute while held.
            holdsCloudDevice: true,
          },
          resolve: async (context) =>
            (await loadConnection()).mulatorConnectionProfile({
              flags: context.flags,
              env: withKey(context.host).env,
            }),
          verify: async (context) =>
            await (
              await loadConnection()
            ).verifyMulatorConnection({
              flags: context.flags,
              env: withKey(context.host).env,
              clientVersion: context.host.clientVersion,
            }),
        },
        hostedAttachment: {
          // The phone's calls go straight to Mulator, with the phone's own token.
          attachMode: 'direct',
          inspect: (input) => inspectMulatorAttachment(input),
          bind: async (host, input) =>
            await (await import('./hosted-attachment.ts')).bindMulatorAttachment(host, input),
        },
        // No network and no phone here: a lease starts the phone on its first device command.
        setup: async (host) => {
          const env = withKey(host).env;
          const apiKey = env[MULATOR_CREDENTIAL_VARIABLE]?.trim();
          if (!apiKey) {
            return {
              dormant: {
                reason: PROVIDER_CREDENTIAL_REASONS.missing.reason,
                message: `Mulator needs ${MULATOR_CREDENTIAL_VARIABLE}, a Mulator account's API key.`,
                hint: `Create an API key at ${MULATOR_KEY_URL} and set it as ${MULATOR_CREDENTIAL_VARIABLE}.`,
              },
            };
          }
          const { startMulatorRuntime } = await import('./runtime.ts');
          return startMulatorRuntime({
            apiKey,
            baseUrl: env[MULATOR_BASE_URL_VARIABLE]?.trim() || undefined,
            clientVersion: host.clientVersion,
            env: host.env,
          });
        },
      },
    ],
  };
}

export { mulator as default };
