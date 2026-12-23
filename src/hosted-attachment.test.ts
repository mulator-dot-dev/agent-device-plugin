import { afterEach, expect, test } from 'vitest';
import type { DeviceLease } from '@agent-device/contracts/device';
import { AppError } from '@agent-device/kernel/errors';
import { resolveProviderPlugins, startProviderRegistry } from '@agent-device/plugins/registry';
import type { AttachmentInput, ProviderPluginHost } from 'agent-device/plugins';
import { inspectMulatorAttachment } from './attachment.ts';
import { mockMulator, PHONE_TOKEN } from './fake-mulator.fixtures.ts';
import { bindMulatorAttachment } from './hosted-attachment.ts';
import mulator from './index.ts';

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const lease = (leaseId: string, platform: 'ios' | 'android' = 'ios'): DeviceLease => ({
  leaseId,
  tenantId: 'cloud',
  runId: 'r',
  backend: `${platform}-instance`,
  leaseProvider: 'mulator',
  createdAt: 0,
  heartbeatAt: 0,
  expiresAt: 0,
});

// The environment of a daemon that also holds an account key: an attachment must never use it.
const ambient = { MULATOR_API_KEY: 'mul_ambient_secret', MULATOR_API_URL: 'https://elsewhere.test' };
const host = (env: Record<string, string | undefined> = ambient): ProviderPluginHost =>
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

/** A booked phone on the fake Mulator, and the attachment a cloud service would hand over for it. */
function booked(options: Parameters<typeof mockMulator>[0] = {}, platform: 'ios' | 'android' = 'ios') {
  const fake = mockMulator(options);
  const phoneId = fake.readyPhone(platform);
  const input: AttachmentInput = {
    sessionId: '9b2e4c1a-1d2f-4c3b-9a8e-7f6d5c4b3a21',
    platform,
    expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
    token: PHONE_TOKEN,
    data: { apiUrl: 'https://api.mulator.dev', phoneId },
  };
  globalThis.fetch = fake.fetch;
  return { fake, input, phoneId };
}

test('inspect names the phone by its address, the same for a renewed token, with no request', () => {
  const { fake, input, phoneId } = booked();
  const inspected = inspectMulatorAttachment(input);
  expect(inspected).toEqual({
    target: 'mobile',
    assignment: `https://api.mulator.dev/api/v1/simulator/sessions/${phoneId}`,
  });
  expect(inspectMulatorAttachment({ ...input, token: `mpt_zzzz9999${'b'.repeat(32)}` })).toEqual(inspected);
  expect(JSON.stringify(inspected)).not.toContain(input.token);
  expect(fake.seen).toEqual([]);
});

test('inspect refuses an attachment this plugin cannot drive safely', () => {
  const { input, phoneId } = booked();
  const refused = (change: Partial<AttachmentInput>, reason = 'provider-attachment-invalid') =>
    expect(() => inspectMulatorAttachment({ ...input, ...change }), JSON.stringify(change)).toThrow(
      expect.objectContaining({ details: expect.objectContaining({ reason }) }),
    );
  refused({ platform: 'macos' as never });
  refused({ sessionId: '../x' });
  refused({ token: 'mul_account_key' });
  refused({ token: 'mpt_short' });
  refused({ data: { apiUrl: 'https://elsewhere.test', phoneId } }, 'provider-attachment-origin-refused');
  refused({ data: { apiUrl: 'http://api.mulator.dev', phoneId } }, 'provider-attachment-origin-refused');
  refused({ data: { apiUrl: 'https://api.mulator.dev.elsewhere.test', phoneId } }, 'provider-attachment-origin-refused');
  refused({ data: { apiUrl: 'https://mulator.dev', phoneId } }, 'provider-attachment-origin-refused');
  refused({ data: { apiUrl: 'https://user:pass@api.mulator.dev', phoneId } });
  refused({ data: { apiUrl: 'https://api.mulator.dev/api', phoneId } });
  refused({ data: { apiUrl: 'https://api.mulator.dev?x=1', phoneId } });
  refused({ data: { apiUrl: 'https://api.mulator.dev', phoneId: 'mac_1' } });
  refused({ data: { apiUrl: 'https://api.mulator.dev' } });
  // Nothing beside the phone's address may ride in data, the token least of all.
  refused({ data: { apiUrl: 'https://api.mulator.dev', phoneId, token: input.token } });
});

test('bind builds the runtime from the input alone: no environment key, no request, no phone started', async () => {
  const { fake, input, phoneId } = booked({}, 'android');
  const { runtime, platformModule } = await bindMulatorAttachment(host(), input);
  expect(fake.seen).toEqual([]);
  expect(platformModule.owner).toMatchObject({ kind: 'provider-runtime', provider: 'mulator' });
  expect(runtime.rentalRecoveryPrincipal).not.toContain(PHONE_TOKEN);
  const allocated = await runtime.leaseLifecycle.allocate!(lease('lease-1', 'android'));
  expect(allocated).toMatchObject({ mulatorPhoneId: phoneId, device: { platform: 'android' } });
  expect(JSON.stringify(allocated)).not.toContain(PHONE_TOKEN);
  const [device] = (await runtime.deviceInventoryProvider({ leaseProvider: 'mulator', leaseId: 'lease-1' }))!;
  await runtime.getInteractor(device!)!.tap(10, 20);
  // Every request went to https://api.mulator.dev with the phone's own token, never the ambient key.
  expect(fake.seen.map((r) => [r.method, `https://api.mulator.dev${r.path}`, r.auth])).toEqual([
    ['GET', `https://api.mulator.dev/api/v1/simulator/sessions/${phoneId}`, `Bearer ${PHONE_TOKEN}`],
    ['POST', `https://api.mulator.dev/api/v1/simulator/sessions/${phoneId}/tools/ui_act`, `Bearer ${PHONE_TOKEN}`],
  ]);
});

test('a lease of the other platform is refused; a release and a shutdown let go of the phone without stopping it', async () => {
  const { fake, input } = booked();
  const { runtime } = await bindMulatorAttachment(host(), input);
  await expect(runtime.leaseLifecycle.allocate!(lease('lease-0', 'android'))).rejects.toMatchObject({ code: 'INVALID_ARGS' });
  await runtime.leaseLifecycle.allocate!(lease('lease-1'));
  await expect(runtime.leaseLifecycle.allocate!(lease('lease-2'))).rejects.toMatchObject({ code: 'DEVICE_IN_USE' });
  expect(await runtime.leaseLifecycle.release!(lease('lease-1'))).toMatchObject({ release: 'confirmed' });
  await runtime.leaseLifecycle.allocate!(lease('lease-2'));
  await runtime.shutdown();
  expect(await runtime.leaseLifecycle.recoverRental!(lease('lease-3'), { instanceId: 'x' }, () => {})).toBe(true);
  expect(fake.seen.filter((r) => r.method !== 'GET')).toEqual([]);
  expect([...fake.phones.values()].map((p) => p.state)).toEqual(['ready']);
});

test('an expired attachment is refused at bind, and a runtime past its end sends nothing more', async () => {
  const { fake, input } = booked();
  await expect(
    bindMulatorAttachment(host(), { ...input, expiresAt: new Date(Date.now() - 1).toISOString() }),
  ).rejects.toMatchObject({ details: { reason: 'cloud_attachment_token_rejected' } });
  const { runtime } = await bindMulatorAttachment(host(), { ...input, expiresAt: new Date(Date.now() + 150).toISOString() });
  await runtime.leaseLifecycle.allocate!(lease('lease-1'));
  const [device] = (await runtime.deviceInventoryProvider({ leaseProvider: 'mulator', leaseId: 'lease-1' }))!;
  const interactor = runtime.getInteractor(device!)!;
  await new Promise((resolve) => setTimeout(resolve, 200));
  const sent = fake.seen.length;
  await expect(interactor.tap(1, 2)).rejects.toMatchObject({ details: { reason: 'cloud_attachment_token_rejected' } });
  expect(fake.seen.length).toBe(sent);
  expect(runtime.hasLiveSession(device!)).toBe(false);
});

test("Mulator's refusal of the token is a typed error that never names the token", async () => {
  const { input } = booked({ rejectToken: true });
  const { runtime } = await bindMulatorAttachment(host(), input);
  const error = await runtime.leaseLifecycle.allocate!(lease('lease-1')).catch((error: unknown) => error);
  expect(error).toMatchObject({ code: 'COMMAND_FAILED', details: { reason: 'cloud_attachment_token_rejected', status: 401 } });
  const said = JSON.stringify({ message: (error as AppError).message, details: (error as AppError).details });
  expect(said).not.toContain(PHONE_TOKEN);
});

test('a phone that ended is the end of the session, not a phone to start again', async () => {
  const { fake, input, phoneId } = booked();
  fake.phones.get(phoneId)!.state = 'ended';
  const { runtime } = await bindMulatorAttachment(host(), input);
  await expect(runtime.leaseLifecycle.allocate!(lease('lease-1'))).rejects.toMatchObject({
    details: { reason: 'cloud_session_ended' },
  });
  expect(fake.seen.map((r) => r.method)).toEqual(['GET']);
});

test("agent-device's registry binds the attachment instead of setup, with no key in its environment", async () => {
  const { input } = booked();
  const resolved = await resolveProviderPlugins([
    { source: 'store', package: '@mulator/agent-device', load: () => mulator() },
  ]);
  const registry = await startProviderRegistry(
    resolved,
    { env: {}, cwd: '/tmp' },
    { hostedAttachment: { plugin: '@mulator/agent-device', input } },
  );
  expect(registry.inventory.map((entry) => [entry.provider, entry.state])).toEqual([['mulator', 'active']]);
  await registry.close();
});
