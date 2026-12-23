import { expect, test } from 'vitest';
import { AppError } from '@agent-device/kernel/errors';
import { resolveProviderPlugins, startProviderRegistry } from '@agent-device/plugins/registry';
import type { ProviderPluginHost } from 'agent-device/plugins';
import mulator from './index.ts';

const host = (env: Record<string, string | undefined>): ProviderPluginHost =>
  ({
    env,
    options: {},
    clientVersion: '0.0.0-test',
    diagnostics: { emit: () => {} },
    createError: (code: never, message: string, details?: never) => new AppError(code, message, details),
    runHostCommand: async () => {
      throw new Error('no host commands');
    },
  }) as unknown as ProviderPluginHost;

/** The plugin's one provider contribution. */
const provider = (options?: Parameters<typeof mulator>[0]) => mulator(options).contributes[0]!;

test('the plugin declares itself as agent-device version 3 expects, reading MULATOR_API_KEY and MULATOR_API_URL', () => {
  const plugin = mulator();
  expect(plugin.apiVersion).toBe(3);
  expect(plugin.contributes).toHaveLength(1);
  expect(provider()).toMatchObject({
    kind: 'provider',
    provider: 'mulator',
    credentials: { variables: ['MULATOR_API_KEY', 'MULATOR_API_URL'] },
    hostedAttachment: { attachMode: 'direct' },
  });
  expect(provider().connection?.capabilities).toMatchObject({
    leaseKind: 'direct-device-provider',
    requiresRemoteDaemon: false,
    supportsDeferredAppSelection: false,
    usesCloudWebDriverLease: false,
    holdsCloudDevice: true,
  });
  expect(provider({ apiKey: 'mul_x' }).credentials.variables).toEqual(['MULATOR_API_URL']);
  expect(provider({ apiKey: 'mul_x', baseUrl: 'https://x.test' }).credentials.variables).toEqual([]);
});

test("agent-device's own registry registers the runtime with a key, and keeps Mulator dormant without one", async () => {
  for (const [env, state] of [
    [{ MULATOR_API_KEY: 'mul_test' }, 'active'],
    [{}, 'dormant'],
  ] as const) {
    const resolved = await resolveProviderPlugins([
      { source: 'store', package: '@mulator/agent-device', load: () => mulator() },
    ]);
    const registry = await startProviderRegistry(resolved, { env, cwd: '/tmp' });
    expect(registry.inventory.map((entry) => [entry.provider, entry.state])).toEqual([['mulator', state]]);
    if (state === 'active') {
      expect(registry.registrations[0]?.runtime.provider).toBe('mulator');
    } else {
      expect(registry.inventory[0]).toMatchObject({
        dormant: { reason: 'missing_provider_credentials', message: expect.stringMatching(/MULATOR_API_KEY/) },
      });
    }
    await registry.close();
  }
});

test('connect resolves a profile for either platform without starting a phone, and refuses what Mulator cannot serve', async () => {
  const plugin = provider();
  const context = (
    flags: Record<string, unknown>,
    env: Record<string, string | undefined> = { MULATOR_API_KEY: 'mul_test' },
  ) => ({ flags, env, cwd: '/tmp', stateDir: '/tmp', host: host(env) }) as never;
  expect(await plugin.connection!.resolve(context({}))).toEqual({
    profile: { leaseProvider: 'mulator', platform: 'ios' },
  });
  expect(await plugin.connection!.resolve(context({ platform: 'android', device: 'android' }))).toEqual({
    profile: { leaseProvider: 'mulator', platform: 'android', device: 'Android 14 emulator' },
  });
  expect(await plugin.connection!.resolve(context({ device: 'iphone', providerOsVersion: '27.2' }))).toEqual({
    profile: { leaseProvider: 'mulator', platform: 'ios', device: 'iPhone 17 Pro', providerOsVersion: '27.2' },
  });
  for (const flags of [{ providerDeviceType: 'real' }, { platform: 'macos' }, { device: 'ipad' }, { providerOsVersion: '26' }, { platform: 'android', providerOsVersion: '15' }]) {
    await expect(async () => await plugin.connection!.resolve(context(flags)), JSON.stringify(flags)).rejects.toMatchObject({
      code: 'INVALID_ARGS',
    });
  }
  await expect(async () => await plugin.connection!.resolve(context({}, {}))).rejects.toMatchObject({
    code: 'INVALID_ARGS',
    message: expect.stringMatching(/MULATOR_API_KEY/),
  });
});

test('verify checks the key against the address the options or MULATOR_API_URL name, starting nothing', async () => {
  const asked: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    asked.push(`${init?.method ?? 'GET'} ${String(input)}`);
    return Response.json({ sessions: [], next_before: null });
  }) as typeof globalThis.fetch;
  try {
    const env = { MULATOR_API_KEY: 'mul_test' };
    const verified = await provider({ baseUrl: 'https://staging.mulator.test' }).connection!.verify({
      flags: { platform: 'android' },
      env,
      host: host(env),
    } as never);
    expect(verified).toMatchObject({ provider: 'mulator', device: { status: 'deferred', platform: 'android' } });
    const fromEnv = { MULATOR_API_KEY: 'mul_test', MULATOR_API_URL: 'https://other.mulator.test' };
    await provider().connection!.verify({ flags: {}, env: fromEnv, host: host(fromEnv) } as never);
  } finally {
    globalThis.fetch = realFetch;
  }
  expect(asked).toEqual([
    'GET https://staging.mulator.test/api/v1/simulator/sessions?limit=1',
    'GET https://other.mulator.test/api/v1/simulator/sessions?limit=1',
  ]);
});
