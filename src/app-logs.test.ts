import { expect, test } from 'vitest';
import { openMulatorAppLogReader, formatLine, mulatorAppLogDescriptorCodec } from './app-logs.ts';
import { MulatorClient } from './client.ts';
import { mockMulator } from './fake-mulator.fixtures.ts';

const line = (t: string, text: string, level = 'default') => ({ t, level, process: 'Demo', text, source: 'stdout' });

test('the reader appends only new lines, spaces its reads, and starts over for another app', async () => {
  const answers = [
    [line('03:00:00', 'a')],
    [line('03:00:00', 'a'), line('03:00:01', 'b'), line('03:00:02', 'c', 'error')],
    [line('03:00:05', 'x')],
  ];
  const mulator = mockMulator({
    toolAnswers: { app_logs: () => ({ text: 'Logs', structured: { ok: true, lines: answers.shift()! } }) },
  });
  const client = new MulatorClient({ apiKey: 'mul_test', baseUrl: 'https://api.mulator.test', clientVersion: '1', fetch: mulator.fetch });
  const phoneId = mulator.readyPhone();
  let clock = 0;
  const reader = openMulatorAppLogReader({ client, leaseId: 'l', phoneId, now: () => clock, pollMs: 1000 });
  const signal = new AbortController().signal;
  expect(await reader.readLogs('dev.sample.demo', 100, signal)).toBe('03:00:00 Demo: a');
  // Within the poll interval nothing is asked.
  expect(await reader.readLogs('dev.sample.demo', 100, signal)).toBe('03:00:00 Demo: a');
  clock = 1000;
  expect(await reader.readLogs('dev.sample.demo', 2, signal)).toBe('03:00:01 Demo: b\n03:00:02 error Demo: c');
  clock = 2000;
  expect(await reader.readLogs('dev.sample.other', 100, signal)).toBe('03:00:05 Demo: x');
  const asked = mulator.seen.filter((r) => r.path.endsWith('/tools/app_logs')).map((r) => r.body);
  expect(asked).toEqual([
    { app: 'dev.sample.demo', since: '60s' },
    { app: 'dev.sample.demo', since: '60s' },
    { app: 'dev.sample.other', since: '60s' },
  ]);
});

test("a refused read fails with Mulator's first line", async () => {
  const mulator = mockMulator({
    toolAnswers: { app_logs: () => ({ text: 'dev.sample.gone is not installed on iPhone 17 Pro.\nNext: ...', isError: true }) },
  });
  const client = new MulatorClient({ apiKey: 'mul_test', baseUrl: 'https://api.mulator.test', clientVersion: '1', fetch: mulator.fetch });
  const reader = openMulatorAppLogReader({ client, leaseId: 'l', phoneId: mulator.readyPhone() });
  await expect(reader.readLogs('dev.sample.gone', 10, new AbortController().signal)).rejects.toThrow(
    'dev.sample.gone is not installed on iPhone 17 Pro.',
  );
});

test('a descriptor round-trips, and one of another transport is refused', () => {
  const body = {
    transport: 'mulator-log-poller',
    leaseId: 'l',
    phoneId: 'ses_1',
    appBundleId: 'dev.sample.demo',
    outputPath: '/tmp/app.log',
    lifetimeId: '00000000-0000-4000-8000-000000000000',
  };
  const decoded = mulatorAppLogDescriptorCodec.decode(body as never);
  expect(decoded.status).toBe('decoded');
  expect(mulatorAppLogDescriptorCodec.decode({ ...body, transport: 'other' } as never)).toMatchObject({ status: 'invalid' });
  expect(formatLine({ text: 'bare' })).toBe('app: bare');
});
