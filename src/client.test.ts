import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { expect, test } from 'vitest';
import { MulatorClient, sendArchive } from './client.ts';
import { mockMulator, PHONE_TOKEN } from './fake-mulator.fixtures.ts';
import { mkdtempForTestSync } from './tmp-dir.fixtures.ts';

const clientFor = (mulator: ReturnType<typeof mockMulator>, more = {}) =>
  new MulatorClient({
    apiKey: 'mul_test',
    baseUrl: 'https://api.mulator.test',
    clientVersion: '0.22.10',
    fetch: mulator.fetch,
    putArchive: mulator.putArchive,
    retryPauseMs: 1,
    ...more,
  });

test('every call carries the key and agent-device as its client; a tool answers its text and structured result', async () => {
  const mulator = mockMulator();
  const client = clientFor(mulator);
  const id = mulator.readyPhone();
  const look = await client.tool(id, 'ui_look', {});
  expect(look.isError).toBe(false);
  expect(look.text).toMatch(/^Demo · Sign In/);
  expect(look.structured.elements).toHaveLength(6);
  const call = mulator.seen.at(-1)!;
  expect(call).toMatchObject({
    method: 'POST',
    path: `/api/v1/simulator/sessions/${id}/tools/ui_look`,
    auth: 'Bearer mul_test',
    userAgent: 'agent-device-cli/0.22.10',
  });
  expect(call.key).toMatch(/^agent-device-ui_look-/);
});

test('a phone busy with another call, and a rate limit, are waited out with the same request key', async () => {
  const mulator = mockMulator({ busyOnce: 'ui_act', rateLimitedOnce: 'ui_look' });
  const client = clientFor(mulator);
  const id = mulator.readyPhone();
  await client.tool(id, 'ui_act', { steps: ['tap @1,1'] });
  await client.tool(id, 'ui_look', {});
  const acts = mulator.seen.filter((r) => r.path.endsWith('/tools/ui_act'));
  const looks = mulator.seen.filter((r) => r.path.endsWith('/tools/ui_look'));
  expect(acts).toHaveLength(2);
  expect(acts[0]!.key).toBe(acts[1]!.key);
  expect(looks).toHaveLength(2);
  expect(looks[0]!.key).toBe(looks[1]!.key);
});

test('a call answered running is read until it is done; a job is followed with job_status', async () => {
  const mulator = mockMulator({ runningOnce: 'app_control', installJobReads: 2 });
  const client = clientFor(mulator);
  const id = mulator.readyPhone();
  const running = await client.tool(id, 'app_control', { action: 'launch', app: 'dev.sample.demo' });
  expect(running.text).toBe('finished later');
  const installed = await client.tool(id, 'app_control', { action: 'install', upload: 'a'.repeat(64) });
  expect(installed.structured).toMatchObject({ action: 'install', bundle_id: 'dev.sample.demo' });
  expect(mulator.seen.filter((r) => r.path.endsWith('/tools/job_status'))).toHaveLength(2);
});

test("Mulator's refusals keep its code and words in agent-device's terms", async () => {
  const mulator = mockMulator();
  const noKey = new MulatorClient({ baseUrl: 'https://api.mulator.test', clientVersion: '1', fetch: mulator.fetch });
  await expect(noKey.request('GET', '/api/v1/simulator/sessions')).rejects.toMatchObject({
    code: 'UNAUTHORIZED',
  });
  const wrong = clientFor(mulator, { apiKey: 'nope' });
  await expect(wrong.request('GET', '/api/v1/simulator/sessions')).rejects.toMatchObject({
    code: 'UNAUTHORIZED',
    details: { mulatorCode: 'unauthorized', hint: expect.stringContaining('mulator.dev/account') },
  });
  const client = clientFor(mulator);
  await expect(client.readPhone('ses_404')).rejects.toMatchObject({
    code: 'DEVICE_NOT_FOUND',
    details: { mulatorCode: 'session_not_found' },
  });
  const refused = mockMulator({ refuseStart: { status: 422, code: 'not_supported' } });
  await expect(clientFor(refused).startPhone('agent-device-lease-x', { platform: 'android' })).rejects.toMatchObject({
    code: 'UNSUPPORTED_OPERATION',
    details: { mulatorCode: 'not_supported', status: 422 },
  });
});

test('a key never goes over plain http to another machine, nor follows a redirect', async () => {
  const mulator = mockMulator();
  const remote = clientFor(mulator, { baseUrl: 'http://api.mulator.dev' });
  await expect(remote.request('GET', '/api/v1/simulator/sessions')).rejects.toMatchObject({
    code: 'INVALID_ARGS',
  });
  expect(mulator.seen).toHaveLength(0);
  const local = clientFor(mulator, { baseUrl: 'http://127.0.0.1:8080' });
  await local.request('GET', '/api/v1/simulator/sessions');
  const redirecting = new MulatorClient({
    apiKey: 'mul_test',
    clientVersion: '1',
    fetch: (async () => new Response(null, { status: 302, headers: { location: 'https://elsewhere.test' } })) as typeof fetch,
  });
  await expect(redirecting.request('GET', '/x')).rejects.toMatchObject({ code: 'COMMAND_FAILED' });
});

test("an attached phone's token is not sent past its booking, and a refused token says to renew it", async () => {
  const mulator = mockMulator({ rejectToken: true });
  const expired = new MulatorClient({
    phoneToken: { token: PHONE_TOKEN, endsAt: Date.now() - 1 },
    clientVersion: '1',
    fetch: mulator.fetch,
  });
  await expect(expired.readPhone('ses_1')).rejects.toMatchObject({ code: 'COMMAND_FAILED' });
  expect(mulator.seen).toHaveLength(0);
  const current = new MulatorClient({
    phoneToken: { token: PHONE_TOKEN, endsAt: Date.now() + 60_000 },
    baseUrl: 'https://api.mulator.test',
    clientVersion: '1',
    fetch: mulator.fetch,
  });
  await expect(current.readPhone('ses_1')).rejects.toMatchObject({
    details: { reason: expect.any(String), mulatorCode: 'token_expired' },
  });
  await expect(current.startPhone('k', {})).rejects.toMatchObject({ code: 'UNSUPPORTED_OPERATION' });
});

test('an upload asks for a link for its size and sha256, sends the file to it, and answers the upload', async () => {
  const mulator = mockMulator({ uploadHeaders: { 'x-amz-checksum-sha256': 'abc' } });
  const client = clientFor(mulator);
  const id = mulator.readyPhone();
  const dir = mkdtempForTestSync('mulator-upload-');
  const file = path.join(dir, 'Demo.zip');
  fs.writeFileSync(file, 'zip bytes');
  const upload = await client.uploadArchive(id, file);
  expect(upload).toBe(createHash('sha256').update('zip bytes').digest('hex'));
  const asked = mulator.seen.find((r) => r.path.endsWith('/sync/upload'))!;
  expect(asked.body).toEqual({ size: 9, sha256: upload });
  expect(asked.key).toMatch(/^agent-device-upload-/);
  expect(mulator.uploads[0]).toMatchObject({ file, size: 9, link: { upload_headers: { 'x-amz-checksum-sha256': 'abc' } } });
});

test('a link sends the archive in one PUT with its headers and no key; a large one goes in parts', async () => {
  const dir = mkdtempForTestSync('mulator-parts-');
  const file = path.join(dir, 'big.zip');
  fs.writeFileSync(file, Buffer.alloc(10, 7));
  const received: { method: string; url: string; headers: http.IncomingHttpHeaders; body: string }[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      received.push({ method: req.method!, url: req.url!, headers: req.headers, body: Buffer.concat(chunks).toString('latin1') });
      res.setHeader('content-type', 'application/json');
      if (req.url!.includes('mp=create')) return res.end(JSON.stringify({ upload_id: 'u1', part_bytes: 4 }));
      if (req.url!.includes('mp=part')) return res.end(JSON.stringify({ etag: `e${new URL(req.url!, 'http://x').searchParams.get('part')}` }));
      res.end('{}');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/up?sig=1`;
  try {
    expect(await sendArchive({ upload_url: base, upload_headers: { 'x-signed': '1' } }, file, 10, 'agent-device-cli/1')).toBe(200);
    expect(received[0]).toMatchObject({ method: 'PUT', headers: { 'x-signed': '1', 'content-length': '10' } });
    expect(received[0]!.headers.authorization).toBeUndefined();
    received.length = 0;
    expect(await sendArchive({ upload_url: base, upload_parts: { part_bytes: 4, parts: 3 } }, file, 10, 'agent-device-cli/1')).toBe(200);
    const parts = received.filter((r) => r.url.includes('mp=part'));
    expect(parts.map((p) => p.body.length).sort()).toEqual([2, 4, 4]);
    expect(received.at(-1)).toMatchObject({ method: 'POST', body: '1 e1\n2 e2\n3 e3' });
  } finally {
    server.close();
  }
});
