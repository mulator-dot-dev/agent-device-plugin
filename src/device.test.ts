import { expect, test } from 'vitest';
import {
  buildMulatorDevice,
  checkMulatorPhone,
  isSupportedMulatorDevice,
  mulatorPlatform,
  readMulatorDeviceId,
} from './device.ts';

test('a device id names the platform and the lease, and nothing else parses', () => {
  expect(readMulatorDeviceId('mulator:ios:lease-1')).toEqual({ platform: 'ios', leaseId: 'lease-1' });
  expect(readMulatorDeviceId('mulator:android:l')).toEqual({ platform: 'android', leaseId: 'l' });
  for (const id of ['mulator:ios', 'mulator:macos:l', 'other:ios:l', 'mulator:ios:l:x', 'mulator:ios:']) {
    expect(readMulatorDeviceId(id), id).toBeUndefined();
  }
});

test('an iPhone is an iOS Simulator and an Android phone an Android emulator to agent-device, both booted', () => {
  const iphone = buildMulatorDevice({ leaseId: 'a' } as never, 'ios');
  expect(iphone).toMatchObject({ id: 'mulator:ios:a', platform: 'apple', appleOs: 'ios', kind: 'simulator', target: 'mobile', booted: true });
  const android = buildMulatorDevice({ leaseId: 'b' } as never, 'android');
  expect(android).toMatchObject({ id: 'mulator:android:b', platform: 'android', kind: 'emulator', target: 'mobile', booted: true });
  expect(isSupportedMulatorDevice(iphone)).toBe(true);
  expect(isSupportedMulatorDevice(android)).toBe(true);
  expect(isSupportedMulatorDevice({ ...android, id: 'limrun:android:b' })).toBe(false);
  expect(isSupportedMulatorDevice({ ...iphone, platform: 'android' })).toBe(false);
});

test('the platform defaults to iOS; a device or OS version Mulator does not have is refused', () => {
  expect(mulatorPlatform({})).toBe('ios');
  expect(mulatorPlatform({ platform: 'apple' })).toBe('ios');
  expect(mulatorPlatform({ platform: 'android' })).toBe('android');
  expect(() => mulatorPlatform({ platform: 'macos' })).toThrow();
  expect(() => checkMulatorPhone('ios', { device: 'iPhone 17 Pro', providerOsVersion: '27' })).not.toThrow();
  expect(() => checkMulatorPhone('android', { device: 'pixel', providerOsVersion: '14' })).toThrow();
  expect(() => checkMulatorPhone('ios', { providerOsVersion: '26.4' })).toThrow();
});
