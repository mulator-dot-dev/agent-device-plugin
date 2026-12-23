import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from 'vitest';
import { MulatorClient } from './client.ts';
import { mockMulator } from './fake-mulator.fixtures.ts';
import { mulatorInteractor } from './interactor.ts';
import { MulatorPhoneState } from './phone-state.ts';
import { mkdtempForTestSync } from './tmp-dir.fixtures.ts';

function interactorFor(
  mulator: ReturnType<typeof mockMulator>,
  platform: 'ios' | 'android' = 'ios',
) {
  const client = new MulatorClient({
    apiKey: 'mul_test',
    baseUrl: 'https://api.mulator.test',
    clientVersion: '1',
    fetch: mulator.fetch,
    retryPauseMs: 1,
  });
  const state = new MulatorPhoneState();
  const phoneId = mulator.readyPhone(platform);
  return { interactor: mulatorInteractor({ client, phoneId, platform, state }), state };
}

const steps = (mulator: ReturnType<typeof mockMulator>) =>
  mulator.seen.filter((r) => r.path.endsWith('/tools/ui_act')).map((r) => r.body.steps);

test('touches and text are ui_act steps at points', async () => {
  const mulator = mockMulator();
  const { interactor } = interactorFor(mulator);
  await interactor.tap(201, 350);
  await interactor.doubleTap!(10.5, 20.25);
  await interactor.longPress(1, 2, 1500);
  await interactor.longPress(1, 2);
  await interactor.type('a "quoted"\nline');
  await interactor.scroll('down');
  await interactor.back();
  await interactor.home!();
  expect(steps(mulator)).toEqual([
    ['tap @201,350'],
    ['double tap @10.50,20.25'],
    ['hold @1,2 1.5'],
    ['hold @1,2 0.8'],
    [String.raw`type "a \"quoted\"\nline"`],
    ['scroll down'],
    ['back'],
    ['home'],
  ]);
  await expect(interactor.scroll('up', { pixels: 10 })).rejects.toMatchObject({ code: 'UNSUPPORTED_OPERATION' });
});

test('a fill names the field under the point by its ref; an empty text clears it; no field there is refused', async () => {
  const mulator = mockMulator();
  const { interactor } = interactorFor(mulator);
  expect(await interactor.fill(201, 194, 'ada@example.com')).toEqual({ textEntryReadiness: 'focused-element' });
  await interactor.fill(100, 246, '');
  expect(steps(mulator)).toEqual([['fill @e2 "ada@example.com"'], ['fill @e3 ""']]);
  await expect(interactor.fill(201, 350, 'x')).rejects.toMatchObject({ code: 'COMMAND_FAILED' });
  await expect(interactor.fill(201, 194, 'x', 50)).rejects.toMatchObject({ code: 'UNSUPPORTED_OPERATION' });
});

test('apps open by bundle id with their launch arguments, links open as links, and close terminates', async () => {
  const mulator = mockMulator();
  const { interactor } = interactorFor(mulator);
  await interactor.open('dev.sample.demo', { launchArgs: ['-Screen', 'two words'] });
  await interactor.open('myapp://settings');
  await interactor.close('dev.sample.demo');
  const controls = mulator.seen.filter((r) => r.path.endsWith('/tools/app_control')).map((r) => r.body);
  expect(controls).toEqual([
    { action: 'launch', app: 'dev.sample.demo', value: "-Screen 'two words'" },
    { action: 'open_url', value: 'myapp://settings' },
    { action: 'terminate', app: 'dev.sample.demo' },
  ]);
});

test("a screenshot is the look's image, written as a PNG; a clean status bar is set around it", async () => {
  const mulator = mockMulator();
  const { interactor } = interactorFor(mulator);
  const dir = mkdtempForTestSync('mulator-shot-');
  const out = path.join(dir, 'shot.png');
  await interactor.screenshot(out, { normalizeStatusBar: true });
  expect(fs.readFileSync(out).subarray(1, 4).toString()).toBe('PNG');
  expect(fs.readdirSync(dir)).toEqual(['shot.png']);
  const controls = mulator.seen.filter((r) => r.path.endsWith('/tools/app_control')).map((r) => r.body.value);
  expect(controls).toEqual(['clean', 'clear']);
  await expect(interactor.screenshot(out, { pixelDensity: 3 })).rejects.toMatchObject({ code: 'UNSUPPORTED_OPERATION' });
});

test("a snapshot places the look on the phone's screen, read once; a turn changes the screen", async () => {
  const mulator = mockMulator();
  const { interactor, state } = interactorFor(mulator);
  await interactor.snapshot();
  await interactor.snapshot();
  expect(mulator.seen.filter((r) => r.path.endsWith('/tools/devices'))).toHaveLength(1);
  expect(state.screen).toEqual({ width: 402, height: 874 });
  expect(await interactor.setOrientation('landscape-left')).toEqual({ orientation: 'landscape-left' });
  expect(mulator.seen.at(-1)!.body).toEqual({ rotate: 'landscape_left' });
  expect(state.screen).toEqual({ width: 874, height: 402 });
  await expect(interactor.setOrientation('portrait-upside-down')).rejects.toMatchObject({ code: 'UNSUPPORTED_OPERATION' });
});

test("a turned phone's look names its screen, which the snapshot uses", async () => {
  const mulator = mockMulator({ lookHeader: 'Demo · iPhone 17 Pro · landscape right (874x402 points) · screen 4' });
  const { interactor } = interactorFor(mulator);
  const snapshot = (await interactor.snapshot()) as unknown as Record<string, unknown>;
  expect(JSON.stringify(snapshot)).toContain('"width":874');
  expect(mulator.seen.some((r) => r.path.endsWith('/tools/devices'))).toBe(false);
});

test('settings go to app_control; what Mulator does not set is refused before anything is sent', async () => {
  const mulator = mockMulator();
  const { interactor } = interactorFor(mulator, 'android');
  await interactor.setSetting('appearance', 'dark');
  await interactor.setSetting('location', 'set', undefined, { latitude: 47.5, longitude: 19.04 });
  await interactor.setSetting('permission', 'grant', 'dev.sample.demo', { permissionTarget: 'notifications' });
  await interactor.setSetting('timezone', 'Europe/Budapest');
  await interactor.setSetting('text-size', 'large');
  const controls = mulator.seen.filter((r) => r.path.endsWith('/tools/app_control')).map((r) => r.body);
  expect(controls).toEqual([
    { action: 'appearance', value: 'dark' },
    { action: 'location', value: '47.5,19.04' },
    { action: 'grant', app: 'dev.sample.demo', value: 'notifications' },
    { action: 'timezone', value: 'Europe/Budapest' },
    { action: 'text_size', value: 'large' },
  ]);
  const sent = mulator.seen.length;
  await expect(interactor.setSetting('locale', 'fr_FR')).rejects.toMatchObject({ code: 'UNSUPPORTED_OPERATION' });
  await expect(interactor.setSetting('appearance', 'toggle')).rejects.toMatchObject({ code: 'UNSUPPORTED_OPERATION' });
  await expect(
    interactor.setSetting('permission', 'grant', 'dev.sample.demo', { permissionTarget: 'siri' }),
  ).rejects.toMatchObject({ code: 'UNSUPPORTED_OPERATION' });
  expect(mulator.seen.length).toBe(sent);
});

test("a step the phone refuses fails with Mulator's own words and code", async () => {
  const mulator = mockMulator({
    toolAnswers: {
      ui_act: () => ({
        text: 'Nothing on the screen is at @5,5.\nNext: phone_ui_look',
        structured: { ok: false, error: { code: 'target_not_found' } },
        isError: true,
      }),
    },
  });
  const { interactor } = interactorFor(mulator);
  await expect(interactor.tap(5, 5)).rejects.toMatchObject({
    code: 'COMMAND_FAILED',
    message: "Mulator's phone could not tap: Nothing on the screen is at @5,5.",
    details: { mulatorCode: 'target_not_found' },
  });
});
