import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from 'vitest';
import type { DeviceLease } from '@agent-device/contracts/device';
import { MulatorClient } from './client.ts';
import { mockMulator, PHONE_TOKEN } from './fake-mulator.fixtures.ts';
import { startMulatorRuntime, leaseLabel, leaseRequestKey } from './runtime.ts';
import { mkdtempForTestSync } from './tmp-dir.fixtures.ts';

const lease = (leaseId: string, platform: 'ios' | 'android' = 'ios'): DeviceLease => ({
  leaseId,
  tenantId: 't',
  runId: 'r',
  backend: `${platform}-instance`,
  leaseProvider: 'mulator',
  createdAt: 0,
  heartbeatAt: 0,
  expiresAt: 0,
});

function runtimeWith(mulator: ReturnType<typeof mockMulator>, apiKey = 'mul_test') {
  const client = new MulatorClient({
    apiKey,
    baseUrl: 'https://api.mulator.test',
    clientVersion: '0.22.10',
    fetch: mulator.fetch,
    putArchive: mulator.putArchive,
    retryPauseMs: 1,
  });
  return startMulatorRuntime({
    apiKey,
    baseUrl: 'https://api.mulator.test',
    clientVersion: '0.22.10',
    client,
    labelRetryMs: 1,
    beatReadMs: 0,
  }).runtime;
}

test("a lease starts a phone of its platform under the lease's request key and label, waits for it, and its release stops it", async () => {
  const mulator = mockMulator({ readyAfter: 2 });
  const runtime = runtimeWith(mulator);
  const allocated = await runtime.leaseLifecycle.allocate!(lease('lease-a'));
  expect(allocated).toMatchObject({
    mulatorPhoneId: expect.stringMatching(/^ses_/),
    device: { id: 'mulator:ios:lease-a', platform: 'apple', appleOs: 'ios', kind: 'simulator', model: 'iPhone 17 Pro', osVersion: '27.2' },
  });
  const start = mulator.seen.find((r) => r.method === 'POST' && r.path === '/api/v1/simulator/sessions')!;
  expect(start.key).toBe('agent-device-lease-lease-a');
  // Only what Mulator's start takes: it refuses any other field.
  expect(start.body).toEqual({ platform: 'ios', label: 'agent-device-lease-a' });
  // Each read of a phone that is not ready waits on Mulator for it.
  expect(mulator.seen.some((r) => /\?wait=\d+$/.test(r.path))).toBe(true);
  const [device] = (await runtime.deviceInventoryProvider({ leaseProvider: 'mulator', leaseId: 'lease-a' })) ?? [];
  expect(device?.id).toBe('mulator:ios:lease-a');
  expect(runtime.getInteractor(device!)).toBeDefined();
  expect(await runtime.deviceInventoryProvider({ leaseProvider: 'mulator', leaseId: 'lease-a', platform: 'android' })).toEqual([]);
  await runtime.leaseLifecycle.release!(lease('lease-a'));
  expect(mulator.seen.some((r) => r.method === 'DELETE')).toBe(true);
  expect(runtime.getInteractor(device!)).toBeUndefined();
});

test('an Android lease starts an Android phone, an Android emulator to agent-device', async () => {
  const mulator = mockMulator();
  const runtime = runtimeWith(mulator);
  const allocated = await runtime.leaseLifecycle.allocate!(lease('lease-and', 'android'));
  expect(allocated).toMatchObject({
    device: { id: 'mulator:android:lease-and', platform: 'android', kind: 'emulator', model: 'Android 14 emulator', osVersion: '14' },
  });
  expect((allocated as { device: { appleOs?: string } }).device.appleOs).toBeUndefined();
  expect(mulator.seen.find((r) => r.method === 'POST')!.body).toEqual({ platform: 'android', label: 'agent-device-lease-and' });
  await expect(
    runtime.leaseLifecycle.allocate!(lease('lease-and2', 'android'), { flags: { providerOsVersion: '15' } }),
  ).rejects.toMatchObject({ code: 'INVALID_ARGS' });
});

test('a phone that does not start is a clear failure; a refused profile field never starts one', async () => {
  const mulator = mockMulator({ failStart: 'capacity_unavailable' });
  const runtime = runtimeWith(mulator);
  await expect(runtime.leaseLifecycle.allocate!(lease('lease-b'))).rejects.toMatchObject({
    code: 'COMMAND_FAILED',
    details: { hint: expect.stringMatching(/free within 5 minutes/) },
  });
  const before = mulator.seen.length;
  await expect(
    runtime.leaseLifecycle.allocate!(lease('lease-c'), { flags: { providerTimezone: 'UTC' } }),
  ).rejects.toMatchObject({ code: 'INVALID_ARGS' });
  await expect(
    runtime.leaseLifecycle.allocate!(lease('lease-c'), { flags: { device: 'ipad' } }),
  ).rejects.toMatchObject({ code: 'INVALID_ARGS' });
  expect(mulator.seen.length).toBe(before);
});

test('a start Mulator refused started nothing, so nothing is looked up or stopped', async () => {
  const mulator = mockMulator({ refuseStart: { status: 402, code: 'insufficient_credit' } });
  const runtime = runtimeWith(mulator);
  await expect(runtime.leaseLifecycle.allocate!(lease('lease-r'))).rejects.toMatchObject({
    details: { mulatorCode: 'insufficient_credit' },
  });
  expect(mulator.seen.filter((r) => r.method !== 'POST')).toHaveLength(0);
});

test("a lease the daemon lost track of is released by its label; another provider's lease is not Mulator's", async () => {
  const mulator = mockMulator();
  await runtimeWith(mulator).leaseLifecycle.allocate!(lease('lease-d'));
  const restarted = runtimeWith(mulator);
  expect(await restarted.leaseLifecycle.release!(lease('lease-d'))).toMatchObject({
    release: 'confirmed',
    provider: { mulatorPhoneId: expect.stringMatching(/^ses_/) },
  });
  expect(mulator.seen.some((r) => r.path === `/api/v1/simulator/sessions?label=agent-device-lease-d&limit=20`)).toBe(true);
  expect([...mulator.phones.values()][0]!.state).toBe('stopping');
  expect(await restarted.leaseLifecycle.release!({ ...lease('x'), leaseProvider: 'limrun' })).toBeUndefined();
});

test('a journaled rental is ended by its phone id, or by its label when the id was never learned', async () => {
  const mulator = mockMulator();
  const first = runtimeWith(mulator);
  const allocated = (await first.leaseLifecycle.allocate!(lease('lease-e'))) as { mulatorPhoneId: string };
  const second = runtimeWith(mulator);
  const recorded: string[] = [];
  expect(await second.leaseLifecycle.recoverRental!(lease('lease-e'), {}, (id) => recorded.push(id))).toBe(true);
  expect(recorded).toEqual([allocated.mulatorPhoneId]);
  expect(mulator.phones.get(allocated.mulatorPhoneId)!.state).toBe('stopping');
});

test('a phone that ended outside the daemon ends its lease on the next beat', async () => {
  const mulator = mockMulator();
  const runtime = runtimeWith(mulator);
  const allocated = (await runtime.leaseLifecycle.allocate!(lease('lease-f'))) as { mulatorPhoneId: string };
  expect(await runtime.leaseLifecycle.heartbeat!(lease('lease-f'))).toBeUndefined();
  mulator.phones.get(allocated.mulatorPhoneId)!.state = 'ended';
  await expect(runtime.leaseLifecycle.heartbeat!(lease('lease-f'))).rejects.toMatchObject({
    code: 'COMMAND_FAILED',
    details: { mulatorPhoneId: allocated.mulatorPhoneId },
  });
  expect((await runtime.deviceInventoryProvider({ leaseProvider: 'mulator', leaseId: 'lease-f' })) ?? null).toBeNull();
});

test('shutdown stops every phone it started', async () => {
  const mulator = mockMulator();
  const runtime = runtimeWith(mulator);
  await runtime.leaseLifecycle.allocate!(lease('lease-g'));
  await runtime.leaseLifecycle.allocate!(lease('lease-h', 'android'));
  await runtime.shutdown!();
  expect([...mulator.phones.values()].map((p) => p.state)).toEqual(['stopping', 'stopping']);
  await expect(runtime.leaseLifecycle.allocate!(lease('lease-i'))).rejects.toMatchObject({ code: 'SESSION_NOT_FOUND' });
});

test('an app goes to the phone by an upload and an install: a .app packed, an archive and an .apk as they are', async () => {
  const mulator = mockMulator({ installJobReads: 2 });
  const runtime = runtimeWith(mulator);
  await runtime.leaseLifecycle.allocate!(lease('lease-j'));
  const [iphone] = (await runtime.deviceInventoryProvider({ leaseProvider: 'mulator', leaseId: 'lease-j' }))!;
  const dir = mkdtempForTestSync('mulator-install-');
  const app = path.join(dir, 'Demo.app');
  fs.mkdirSync(app);
  fs.writeFileSync(path.join(app, 'Info.plist'), 'plist');
  const installed = await runtime.installApp!(iphone!, 'Demo', app);
  expect(installed).toEqual({ bundleId: 'dev.sample.demo', launchTarget: 'dev.sample.demo', appName: 'Demo' });
  expect(mulator.uploads[0]!.file).toMatch(/app\.tar\.gz$/);
  const install = mulator.seen.find((r) => r.path.endsWith('/tools/app_control'))!;
  expect(install.body).toEqual({ action: 'install', upload: expect.stringMatching(/^[a-f0-9]{64}$/) });
  // The packed archive is gone once the install answered.
  expect(fs.existsSync(mulator.uploads[0]!.file)).toBe(false);
  await expect(runtime.installApp!(iphone!, 'Demo', path.join(dir, 'demo.apk'))).rejects.toMatchObject({ code: 'INVALID_ARGS' });
  fs.writeFileSync(path.join(dir, 'demo.apk'), 'apk');
  await expect(runtime.installApp!(iphone!, 'Demo', path.join(dir, 'demo.apk'))).rejects.toMatchObject({ code: 'INVALID_ARGS' });

  await runtime.leaseLifecycle.allocate!(lease('lease-k', 'android'));
  const [android] = (await runtime.deviceInventoryProvider({ leaseProvider: 'mulator', leaseId: 'lease-k' }))!;
  await runtime.installApp!(android!, 'demo', path.join(dir, 'demo.apk'));
  expect(mulator.uploads.at(-1)!.file).toBe(path.join(dir, 'demo.apk'));
  await expect(runtime.installApp!(android!, 'Demo', app)).rejects.toMatchObject({ code: 'INVALID_ARGS' });
});

test('request keys and labels fit what Mulator takes, and long lease ids are hashed', () => {
  expect(leaseRequestKey('a')).toBe('agent-device-lease-a');
  expect(leaseLabel('a')).toBe('agent-device-a');
  // Mulator takes request keys of 8 to 128 characters and labels of up to 64.
  expect(leaseRequestKey('x'.repeat(100))).toBe(`agent-device-lease-${'x'.repeat(100)}`);
  expect(leaseRequestKey('x'.repeat(120))).toMatch(/^agent-device-lease-[a-f0-9]{32}$/);
  expect(leaseLabel('x'.repeat(100))).toMatch(/^agent-device-[a-f0-9]{32}$/);
  expect(leaseRequestKey('a b')).toMatch(/^agent-device-lease-[a-f0-9]{32}$/);
});

test('an attached phone is read, never started or stopped, and let go of at release', async () => {
  const mulator = mockMulator();
  const phoneId = mulator.readyPhone('android');
  const client = new MulatorClient({
    phoneToken: { token: PHONE_TOKEN, endsAt: Date.now() + 60_000 },
    baseUrl: 'https://api.mulator.test',
    clientVersion: '1',
    fetch: mulator.fetch,
  });
  const runtime = startMulatorRuntime({
    attached: { phone: { apiUrl: 'https://api.mulator.dev', phoneId, token: PHONE_TOKEN }, endsAt: Date.now() + 60_000 },
    clientVersion: '1',
    client,
  }).runtime;
  await expect(runtime.leaseLifecycle.allocate!(lease('lease-l'))).rejects.toMatchObject({ code: 'INVALID_ARGS' });
  expect(await runtime.leaseLifecycle.allocate!(lease('lease-m', 'android'))).toMatchObject({ mulatorPhoneId: phoneId });
  await runtime.leaseLifecycle.release!(lease('lease-m', 'android'));
  expect(mulator.seen.every((r) => r.method === 'GET' && r.auth === `Bearer ${PHONE_TOKEN}`)).toBe(true);
});
