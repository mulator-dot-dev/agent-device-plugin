import fs from 'node:fs';
import { expect, test } from 'vitest';
import type { DeviceLease } from '@agent-device/contracts/device';
import type { PlatformRuntimeHost } from '@agent-device/contracts/platform-runtime-operations';
import { MulatorClient } from './client.ts';
import { mockMulator } from './fake-mulator.fixtures.ts';
import { startMulatorRuntime } from './runtime.ts';
import { mkdtempForTestSync } from './tmp-dir.fixtures.ts';

const lease = (platform: 'ios' | 'android' = 'ios'): DeviceLease => ({
  leaseId: `lease-${platform}`,
  tenantId: 't',
  runId: 'r',
  backend: `${platform}-instance`,
  leaseProvider: 'mulator',
  createdAt: 0,
  heartbeatAt: 0,
  expiresAt: 0,
});
const prepared: string[] = [];
const host = {
  snapshot: { presentIosAcquisition: async () => ({}) },
  appleDeployment: { prepareArtifact: async () => (prepared.push('apple'), {}) },
  androidDeployment: { prepareArtifact: async () => (prepared.push('android'), {}) },
} as unknown as PlatformRuntimeHost;

async function setup(options: Parameters<typeof mockMulator>[0] = {}) {
  const mulator = mockMulator(options);
  const client = new MulatorClient({
    apiKey: 'mul_test',
    baseUrl: 'https://api.mulator.test',
    clientVersion: '1',
    fetch: mulator.fetch,
    putArchive: mulator.putArchive,
    retryPauseMs: 1,
  });
  const { runtime, platformModule } = startMulatorRuntime({
    apiKey: 'mul_test',
    baseUrl: 'https://api.mulator.test',
    clientVersion: '1',
    client,
  });
  const owner = await platformModule.loadRuntime(host);
  return { runtime, owner, mulator };
}

async function bound(platform: 'ios' | 'android' = 'ios', options: Parameters<typeof mockMulator>[0] = {}) {
  const { runtime, owner, mulator } = await setup(options);
  await runtime.leaseLifecycle.allocate!(lease(platform));
  const [device] = (await runtime.deviceInventoryProvider({ leaseProvider: 'mulator', leaseId: `lease-${platform}` }))!;
  const binding = await owner.bind({
    device: device!,
    intent: { kind: 'ordinary' },
    scope: { signal: new AbortController().signal } as never,
  });
  const facts = (await owner.inspectFacts(device!)).operations as Record<string, { available: boolean; hint?: string }>;
  const tools = () =>
    mulator.seen.filter((r) => r.path.includes('/tools/')).map((r) => [r.path.split('/').pop(), r.body]);
  return { runtime, owner, device: device!, binding, ops: binding.operations as Record<string, any>, facts, tools, mulator };
}

const SERVED = [
  'captureSnapshot',
  'captureScreenshot',
  'tapPoint',
  'longPressPoint',
  'fillPoint',
  'focusPoint',
  'typeText',
  'scrollDirection',
  'back',
  'home',
  'setOrientation',
  'openApplication',
  'closeApplication',
  'triggerAppEvent',
  'deployApp',
  'materializeAppSource',
  'deployMaterializedApp',
  'ensureReady',
  'appLogStart',
  'setSetting',
  'uninstallApp',
  'sendPushNotification',
];
const NOT_SERVED = [
  'unlockOrientation',
  'readClipboard',
  'listApps',
  'appState',
  'performGesturePlan',
  'readSetting',
  'acceptAlert',
  'configureProviderPortReverse',
  'setFoldPose',
  'screenRecordingStart',
  'keyboardEnter',
];

for (const platform of ['ios', 'android'] as const) {
  test(`a live ${platform} phone's facts: what Mulator serves is available, every gap says why`, async () => {
    const { facts, owner, device } = await bound(platform);
    for (const op of SERVED) expect(facts[op]?.available, op).toBe(true);
    for (const op of NOT_SERVED) expect(facts[op]?.available, op).toBe(false);
    expect(JSON.stringify(facts.configureProviderPortReverse)).toMatch(/tunnel/);
    expect(owner.ownsDevice(device)).toBe(true);
  });
}

test('a phone that is no longer live reports nothing available and refuses to bind', async () => {
  const { runtime, owner, device } = await bound();
  await runtime.leaseLifecycle.release!(lease());
  const facts = (await owner.inspectFacts(device)).operations as Record<string, { available: boolean }>;
  expect(Object.values(facts).every((f) => !f.available)).toBe(true);
  await expect(
    owner.bind({ device, intent: { kind: 'ordinary' }, scope: { signal: new AbortController().signal } as never }),
  ).rejects.toMatchObject({ code: 'UNSUPPORTED_OPERATION' });
});

test("a bound phone's operations reach its tools: a press, a rotation, an app event", async () => {
  const phone = await bound('android');
  expect(phone.tools()).toHaveLength(0);
  await phone.ops.tapPoint({
    point: { x: 201, y: 350 },
    options: { button: 'primary', count: 1, intervalMs: 0, holdMs: 0, jitterPx: 0, doubleTap: false },
  });
  await phone.ops.setOrientation({ rotation: 'landscape-right' });
  await phone.ops.triggerAppEvent({ eventUrl: 'demo://items/3' });
  expect(phone.tools()).toEqual([
    ['ui_act', { steps: ['tap @201,350'] }],
    ['device_use', { rotate: 'landscape_right' }],
    ['app_control', { action: 'open_url', value: 'demo://items/3' }],
  ]);
  await phone.binding[Symbol.asyncDispose]();
});

test('uninstall says whether the app was there; reinstall removes it first; push sends its payload', async () => {
  const phone = await bound();
  const dir = mkdtempForTestSync('mulator-reinstall-');
  fs.mkdirSync(`${dir}/Demo.app`);
  fs.writeFileSync(`${dir}/Demo.app/Info.plist`, '<plist/>');
  expect(await phone.ops.uninstallApp({ app: 'dev.sample.demo' })).toEqual({ wasInstalled: false });
  expect(await phone.ops.deployApp({ app: 'dev.sample.demo', appPath: `${dir}/Demo.app` })).toMatchObject({
    bundleId: 'dev.sample.demo',
  });
  expect(
    await phone.ops.deployApp({ app: 'dev.sample.demo', appPath: `${dir}/Demo.app`, replaceExisting: true }),
  ).toMatchObject({ bundleId: 'dev.sample.demo' });
  expect(await phone.ops.uninstallApp({ app: 'dev.sample.demo' })).toEqual({
    wasInstalled: true,
    bundleId: 'dev.sample.demo',
  });
  await expect(phone.ops.uninstallApp({ app: 'Demo' })).rejects.toMatchObject({ code: 'INVALID_ARGS' });
  await phone.ops.sendPushNotification({ appId: 'dev.sample.demo', payload: { aps: { alert: 'Hi' } } });
  expect(phone.tools().map(([tool, body]) => `${tool} ${(body as { action?: string }).action ?? ''}`)).toEqual([
    'app_control uninstall',
    'app_control install',
    'app_control uninstall',
    'app_control install',
    'app_control uninstall',
    'app_control push',
  ]);
});

test('an app from a link is fetched by agent-device for the platform of the phone', async () => {
  prepared.length = 0;
  await (await bound('ios')).ops.materializeAppSource({ source: { kind: 'url', url: 'https://x.test/a.zip' } });
  await (await bound('android')).ops.materializeAppSource({ source: { kind: 'url', url: 'https://x.test/a.apk' } });
  expect(prepared).toEqual(['apple', 'android']);
});
