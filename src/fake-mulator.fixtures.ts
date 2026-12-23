import { crc32, deflateSync } from 'node:zlib';
import type { ArchiveSender, MulatorUploadLink } from './client.ts';
import type { MulatorLook } from './snapshot.ts';

/** One request the fake Mulator took, as a test reads it back. */
export type SeenRequest = {
  method: string;
  path: string;
  body?: any;
  key?: string | null;
  auth?: string | null;
  userAgent?: string | null;
};

/**
 * A valid blank PNG (each chunk with its CRC), 1x1 unless sized, so the screenshot path needs no JPEG
 * decoder. Mulator sizes its screenshots to the screen's points, which a sized one stands for.
 */
export function tinyPng(width = 1, height = 1): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(data.length, 0);
    head.write(type, 4, 'ascii');
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
    return Buffer.concat([head, data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr.set([8, 6, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(Buffer.alloc(height * (1 + width * 4)))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** A sign-in screen as Mulator's `ui_look` answers it (structured), in an iPhone's points. */
export const SIGN_IN_LOOK: MulatorLook = {
  app: { name: 'Demo', bundle_id: 'dev.sample.demo' },
  title: 'Sign In',
  elements: [
    { ref: 'e1', kind: 'heading', label: 'Sign In', id: null, value: null, state: [], x: 70, y: 140, frame: { x: 16, y: 120, width: 108, height: 40 } },
    { ref: 'e2', kind: 'textfield', label: 'Email', id: 'email', value: null, state: [], x: 201, y: 194, frame: { x: 32, y: 183, width: 338, height: 22 } },
    { ref: 'e3', kind: 'securefield', label: 'Password', id: 'password', value: null, state: [], x: 201, y: 246, frame: { x: 32, y: 236, width: 338, height: 21 } },
    { ref: 'e4', kind: 'switch', label: 'Remember me', id: 'remember', value: null, state: ['off'], x: 201, y: 298, frame: { x: 16, y: 272, width: 370, height: 52 } },
    { ref: 'e5', kind: 'button', label: 'Sign In', id: 'signIn', value: null, state: [], x: 201, y: 350, frame: { x: 16, y: 324, width: 370, height: 52 } },
    { ref: 'e6', kind: 'button', label: 'Help', id: null, value: null, state: ['disabled'], x: 201, y: 402, frame: { x: 16, y: 376, width: 370, height: 52 } },
  ],
};

type FakePhone = {
  state: string;
  label?: string;
  platform: 'ios' | 'android';
  reads: number;
  failure_code?: string | null;
  apps: Set<string>;
};

type ToolAnswer = {
  text: string;
  structured?: Record<string, unknown>;
  isError?: boolean;
  image?: string;
};

/**
 * Mulator's REST API for phones, in memory: a phone that is ready after `readyAfter` reads, tools that
 * answer as Mulator's do (text and structured), an upload link, an install that may run as a job.
 */
export function mockMulator(
  options: {
    readyAfter?: number;
    failStart?: string;
    /** The start is refused with this status and code. */
    refuseStart?: { status: number; code: string };
    look?: MulatorLook;
    /** The look's first line, as a turned phone's says "· landscape left (874x402 points)". */
    lookHeader?: string;
    toolAnswers?: Record<string, (args: any) => ToolAnswer>;
    /** An install that answers as a job, done after this many job_status reads. */
    installJobReads?: number;
    /** The first call of this tool is answered 409 phone_busy. */
    busyOnce?: string;
    /** The first call of this tool is answered 429 rate_limited. */
    rateLimitedOnce?: string;
    /** The first call of this tool answers running; its call is read once before it is done. */
    runningOnce?: string;
    /** Every phone token is answered 401 token_expired. */
    rejectToken?: boolean;
    /** The phones' screen in points: an iPhone's 402 x 874 unless set. */
    screen?: [number, number];
    /** The upload link names headers (a link with a signed content type) or parts. */
    uploadHeaders?: Record<string, string>;
    uploadParts?: { part_bytes: number; parts: number };
  } = {},
) {
  const seen: SeenRequest[] = [];
  const phones = new Map<string, FakePhone>();
  const keys = new Map<string, string>();
  const once = new Set<string>();
  const jobs = new Map<string, number>();
  const calls = new Map<string, number>();
  let next = 0;
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const errorAnswer = (status: number, code: string, message: string, extra = {}) =>
    json({ error: { code, message, ...extra } }, status);
  const done = (answer: ToolAnswer, id = `call_${String(++next)}`) =>
    json({
      state: 'done',
      id,
      result: {
        content: [
          { type: 'text', text: answer.text },
          ...(answer.image ? [{ type: 'image', data: answer.image, mimeType: 'image/jpeg' }] : []),
        ],
        isError: Boolean(answer.isError),
        structured: answer.structured ?? { ok: !answer.isError },
      },
      request_key: 'k',
    });
  const view = (id: string, p: FakePhone) => ({
    id,
    state: p.state,
    label: p.label ?? null,
    ...(p.platform === 'android' ? { platform: 'android' } : {}),
    model: p.platform === 'android' ? 'Android 14 emulator' : 'iPhone 17 Pro',
    failure_code: p.failure_code ?? null,
    end_reason: p.state === 'failed' ? (p.failure_code ?? null) : null,
  });
  const startPhone = (body: Record<string, any>, key: string | null) => {
    if (options.refuseStart)
      return errorAnswer(options.refuseStart.status, options.refuseStart.code, 'Refused.');
    const known = key ? keys.get(key) : undefined;
    if (known) return json({ session: view(known, phones.get(known)!), replayed: true }, 200);
    const id = `ses_${String(++next).padStart(24, '0')}`;
    phones.set(id, {
      state: 'queued',
      label: body.label,
      platform: body.platform === 'android' ? 'android' : 'ios',
      reads: 0,
      ...(options.failStart ? { failure_code: options.failStart } : {}),
      apps: new Set(),
    });
    if (key) keys.set(key, id);
    return json({ session: view(id, phones.get(id)!), replayed: false }, 202);
  };
  const readPhone = (id: string, phone: FakePhone) => {
    phone.reads++;
    if (phone.state === 'queued' && phone.reads >= (options.readyAfter ?? 1))
      phone.state = options.failStart ? 'failed' : 'ready';
    return json({ session: view(id, phone) });
  };
  const screen = () => options.screen ?? [402, 874];
  const lookAnswer = (body: Record<string, unknown>, phone: FakePhone): ToolAnswer => {
    const look = options.look ?? SIGN_IN_LOOK;
    const header = options.lookHeader ?? `Demo · Sign In · ${phone.platform === 'android' ? 'Android 14 emulator' : 'iPhone 17 Pro'} · screen 3`;
    const [w, h] = screen();
    return {
      text: `${header}\n@e1 heading "Sign In"`,
      structured: {
        ok: true,
        screen_version: 3,
        ...look,
        screenshot: body.screenshot ? { width: w, height: h, moving: false } : null,
      },
      ...(body.screenshot ? { image: tinyPng(w, h).toString('base64') } : {}),
    };
  };
  const installAnswer: ToolAnswer = {
    text: 'Installed Demo (dev.sample.demo) on iPhone 17 Pro (iOS 27.2). Next: app_control {action: "launch"}.',
    structured: { ok: true, action: 'install', bundle_id: 'dev.sample.demo', notes: [] },
  };
  const toolAnswer = (tool: string, body: Record<string, any>, phone: FakePhone): ToolAnswer => {
    const custom = options.toolAnswers?.[tool];
    if (custom) return custom(body);
    if (tool === 'ui_look') return lookAnswer(body, phone);
    if (tool === 'devices') {
      const [w, h] = screen();
      return { text: 'Using iPhone 17 Pro (iOS 27.2).', structured: { ok: true, screen: { points: [w, h], scale: 2 } } };
    }
    if (tool === 'app_control' && body.action === 'install') {
      phone.apps.add('dev.sample.demo');
      if (options.installJobReads) {
        const job = `job_${String(++next)}`;
        jobs.set(job, options.installJobReads);
        return {
          text: `Install the upload is still installing after 40 s: job ${job}.\nNext: phone_job_status {job_id: "${job}"}; it waits up to 40 s for the result.`,
          structured: { ok: true, job: { job_id: job, state: 'running', step: 'installing', title: 'Install the upload' } },
        };
      }
      return installAnswer;
    }
    if (tool === 'job_status') {
      const left = jobs.get(body.job_id) ?? 0;
      if (left > 1) {
        jobs.set(body.job_id, left - 1);
        return {
          text: `Install the upload: installing, 41 s so far (${body.job_id}).\nNext: phone_job_status again, or phone_job_cancel.`,
          structured: { ok: true, job: { job_id: body.job_id, state: 'running', step: 'installing' } },
        };
      }
      return installAnswer;
    }
    if (tool === 'app_control' && body.action === 'uninstall') {
      if (!phone.apps.delete(body.app)) {
        return {
          text: `${body.app} is not installed on iPhone 17 Pro.\nNext: Send it with phone_upload_link, then call phone_app_run with upload.`,
          structured: { ok: false, error: { code: 'app_not_installed' } },
          isError: true,
        };
      }
      return { text: `Removed ${body.app} and its data.`, structured: { ok: true, action: 'uninstall' } };
    }
    if (tool === 'device_use' && body.rotate) {
      const [w, h] = screen();
      const [tw, th] = body.rotate === 'portrait' ? [w, h] : [h, w];
      return {
        text: `Using iPhone 17 Pro (iOS 27.2).\niPhone 17 Pro (iOS 27.2) is in ${String(body.rotate).replace('_', ' ')}: its screen is ${tw}x${th} points, and phone_ui_look and phone_ui_act use those points.`,
        structured: { ok: true, orientation: body.rotate },
      };
    }
    if (tool === 'app_logs') {
      return {
        text: 'Logs of Demo',
        structured: {
          ok: true,
          lines: [
            { t: '2026-12-23T03:00:00.000Z', level: 'default', process: 'Demo', text: 'started', subsystem: null, category: null, source: 'stdout' },
            { t: '2026-12-23T03:00:01.000Z', level: 'error', process: 'Demo', text: 'sign in failed', subsystem: null, category: null, source: 'os_log' },
          ],
          truncated: 0,
        },
      };
    }
    return { text: `${tool} done`, structured: { ok: true } };
  };
  const phoneRoute = (
    method: string,
    rest: string,
    id: string,
    phone: FakePhone,
    body: Record<string, any>,
  ) => {
    if (rest === '' && method === 'GET') return readPhone(id, phone);
    if (rest === '' && method === 'DELETE') {
      if (phone.state !== 'ended') phone.state = 'stopping';
      return json({ session: view(id, phone) }, 202);
    }
    if (rest === '/sync/upload' && method === 'POST')
      return json({
        upload: body.sha256,
        upload_url: 'https://files.test/up/abc?sig=1',
        ...(options.uploadHeaders ? { upload_headers: options.uploadHeaders } : {}),
        ...(options.uploadParts ? { upload_parts: options.uploadParts } : {}),
        expires_at: '2026-12-23T04:00:00Z',
      });
    const call = /^\/calls\/([A-Za-z0-9_]+)$/.exec(rest)?.[1];
    if (call && method === 'GET') {
      const reads = (calls.get(call) ?? 0) + 1;
      calls.set(call, reads);
      return reads < 2
        ? json({ state: 'running', id: call, request_key: 'k' }, 202)
        : done({ text: 'finished later', structured: { ok: true } }, call);
    }
    const tool = /^\/tools\/([a-z_]+)$/.exec(rest)?.[1];
    if (tool && method === 'POST') {
      if (phone.state !== 'ready')
        return errorAnswer(409, 'session_not_ready', 'This phone has ended.');
      if (options.busyOnce === tool && !once.has(`busy:${tool}`)) {
        once.add(`busy:${tool}`);
        return errorAnswer(409, 'phone_busy', 'Another call is still acting on this phone.');
      }
      if (options.rateLimitedOnce === tool && !once.has(`rate:${tool}`)) {
        once.add(`rate:${tool}`);
        return errorAnswer(429, 'rate_limited', 'Too many calls at once.', { retry_after_seconds: 0.01 });
      }
      if (options.runningOnce === tool && !once.has(`run:${tool}`)) {
        once.add(`run:${tool}`);
        return json({ state: 'running', id: `call_run_${tool}`, request_key: 'k' }, 202);
      }
      return done(toolAnswer(tool, body, phone));
    }
    return errorAnswer(404, 'not_found', `No route ${method} ${rest}`);
  };
  const fakeFetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const headers = new Headers(init.headers);
    const method = init.method ?? 'GET';
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
    seen.push({
      method,
      path: `${url.pathname}${url.search}`,
      body,
      key: headers.get('idempotency-key'),
      auth: headers.get('authorization'),
      userAgent: headers.get('user-agent'),
    });
    const auth = headers.get('authorization') ?? '';
    if (!/^Bearer (mul_|mpt_)/.test(auth))
      return errorAnswer(401, 'unauthorized', 'Sign in again: the API key is missing, wrong or revoked.');
    // A phone token reaches its own phone's tools, calls, uploads and view; nothing else.
    if (auth.startsWith('Bearer mpt_')) {
      if (options.rejectToken)
        return errorAnswer(401, 'token_expired', "This phone's token has expired; ask for a new one.");
      const m = /^\/api\/v1\/simulator\/sessions\/(ses_[A-Za-z0-9_-]+)(\/(?:tools|calls|sync)(?:\/.*)?)?$/.exec(url.pathname);
      if (!m || (!m[2] && method !== 'GET'))
        return errorAnswer(403, 'token_scope', "This token reaches one phone's tools, calls, uploads and view only.");
    }
    if (url.pathname === '/api/v1/simulator/sessions') {
      if (method === 'POST') return startPhone(body ?? {}, headers.get('idempotency-key'));
      const label = url.searchParams.get('label');
      return json({
        sessions: [...phones]
          .filter(([, p]) => !label || p.label === label)
          .map(([id, p]) => view(id, p)),
        next_before: null,
      });
    }
    const m = /^\/api\/v1\/simulator\/sessions\/(ses_\d+)(\/.*)?$/.exec(url.pathname);
    const phone = m ? phones.get(m[1]!) : undefined;
    if (!m || !phone) return errorAnswer(404, 'session_not_found', 'No phone with that id.');
    return phoneRoute(method, m[2] ?? '', m[1]!, phone, body ?? {});
  }) as typeof globalThis.fetch;
  /** The bytes sent to upload links, by link; a stand-in for the store. */
  const uploads: { link: MulatorUploadLink; file: string; size: number }[] = [];
  const putArchive: ArchiveSender = async (link, file, size) => {
    uploads.push({ link, file, size });
    return 200;
  };
  /** Makes a phone ready at once, for a test that starts from a running phone. */
  const readyPhone = (platform: 'ios' | 'android' = 'ios') => {
    const id = `ses_${String(++next).padStart(24, '0')}`;
    phones.set(id, { state: 'ready', platform, reads: 0, apps: new Set() });
    return id;
  };
  return { fetch: fakeFetch, seen, phones, uploads, putArchive, readyPhone };
}

/** A Mulator phone token, shaped as Mulator makes them (opaque: it names no phone). */
export const PHONE_TOKEN = `mpt_abcd1234${'A'.repeat(32)}`;
