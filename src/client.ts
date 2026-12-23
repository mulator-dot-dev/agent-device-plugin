import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { setTimeout as sleep } from 'node:timers/promises';
import { isLoopbackHostname } from '@agent-device/contracts/loopback-host';
import { AppError, CLOUD_ATTACHMENT_REASONS } from '@agent-device/kernel/errors';
import {
  MULATOR_BASE_URL_VARIABLE,
  MULATOR_CREDENTIAL_VARIABLE,
  MULATOR_DEFAULT_BASE_URL,
  MULATOR_KEY_URL,
} from './variables.ts';

/** Mulator's REST API for phones (https://mulator.dev/docs). */
export { MULATOR_DEFAULT_BASE_URL };
const SESSIONS = '/api/v1/simulator/sessions';
// Mulator or the line to it busy for a moment: a request that may be sent again is sent again.
const PASSING = new Set([502, 503, 504]);
/** 429s that pass in seconds; a daily or start limit does not, so it is answered at once. */
const PASSING_429 = new Set([undefined, 'rate_limited']);
/** Parts of a large upload sent at once, as Mulator's own CLI sends them. */
const PARTS_AT_ONCE = 8;

/**
 * How long a call waits on Mulator at most: a tool call it answers as running (`callMs`), a job such
 * as an install (`jobMs`; each job_status waits up to 40 s).
 */
export type MulatorBudgets = Readonly<{ callMs: number; jobMs: number }>;
const DEFAULT_BUDGETS: MulatorBudgets = { callMs: 10 * 60_000, jobMs: 30 * 60_000 };

/**
 * A phone another owner booked: its own token (`mpt_...`), good until `endsAt` (epoch ms). The token
 * reaches that phone's tools, calls and uploads only; Mulator refuses it anything else.
 */
export type MulatorPhoneToken = Readonly<{ token: string; endsAt: number }>;

export type MulatorClientOptions = Readonly<{
  /** Without a key or a phone token, every request refuses with UNAUTHORIZED (the daemon still starts). */
  apiKey?: string;
  /** Used instead of the key: an attached phone's token. */
  phoneToken?: MulatorPhoneToken;
  baseUrl?: string;
  clientVersion: string;
  fetch?: typeof fetch;
  budgets?: Partial<MulatorBudgets>;
  /** Sends an upload's bytes (tests); Mulator's own link otherwise. */
  putArchive?: ArchiveSender;
  /** The pause before a request is sent again (tests make it short). */
  retryPauseMs?: number;
}>;

export type MulatorPhone = {
  id: string;
  state: 'queued' | 'provisioning' | 'ready' | 'stopping' | 'ended' | 'failed';
  failure_code?: string | null;
  end_reason?: string | null;
  label?: string | null;
  platform?: string;
  [field: string]: unknown;
};

export type MulatorToolContent = { type: string; text?: string; data?: string; mimeType?: string };

export type MulatorToolResult = {
  text: string;
  content: MulatorToolContent[];
  structured: Record<string, any>;
  isError: boolean;
};

/** One upload link as Mulator answers it. */
export type MulatorUploadLink = Readonly<{
  upload?: string;
  upload_url: string;
  upload_headers?: Record<string, string>;
  upload_parts?: { part_bytes: number; parts: number };
}>;

/** Sends one archive to its link; answers the status of the last request it made. */
export type ArchiveSender = (
  link: MulatorUploadLink,
  file: string,
  size: number,
  userAgent: string,
  signal?: AbortSignal,
) => Promise<number>;

type RequestOptions = {
  body?: unknown;
  idempotencyKey?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
};

/** A request key for one operation: the same key makes a retry the same operation on Mulator. */
const requestKey = (prefix: string) => `agent-device-${prefix}-${randomUUID()}`;

export class MulatorClient {
  private readonly auth: string;
  private readonly base: string;
  /** An address that is not https (or plain http to this machine): every request refuses. */
  private readonly baseRefused: boolean;
  private readonly userAgent: string;
  private readonly send: typeof fetch;
  private readonly budgets: MulatorBudgets;
  private readonly putArchive: ArchiveSender;
  private readonly retryPauseMs: number;
  /** Set for an attached phone: the moment its token ends, after which nothing is sent. */
  private readonly endsAt: number | undefined;

  constructor(options: MulatorClientOptions) {
    this.budgets = { ...DEFAULT_BUDGETS, ...options.budgets };
    this.endsAt = options.phoneToken?.endsAt;
    this.auth = options.phoneToken
      ? `Bearer ${options.phoneToken.token}`
      : options.apiKey
        ? `Bearer ${options.apiKey}`
        : '';
    this.base = (options.baseUrl ?? MULATOR_DEFAULT_BASE_URL).trim().replace(/\/+$/, '');
    this.baseRefused = !isSecureBase(this.base);
    // agent-device-cli/<version>, as every provider attributes agent-device's traffic.
    this.userAgent = `agent-device-cli/${options.clientVersion}`;
    this.send = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.putArchive = options.putArchive ?? sendArchive;
    this.retryPauseMs = options.retryPauseMs ?? 1000;
  }

  /**
   * One call: JSON in and out, Mulator's refusal as an AppError. A read, a stop and a request with a
   * key are sent again up to three times while Mulator is busy or silent; with the same key, Mulator
   * answers a repeat with the first one's result.
   */
  async request<T = Record<string, unknown>>(
    method: string,
    path: string,
    options: RequestOptions = {},
  ): Promise<T> {
    this.assertTokenCurrent();
    if (this.baseRefused) {
      throw new AppError(
        'INVALID_ARGS',
        `${MULATOR_BASE_URL_VARIABLE} must be an https address; plain http reaches only this machine.`,
        {
          variables: [MULATOR_BASE_URL_VARIABLE],
          hint: `Leave ${MULATOR_BASE_URL_VARIABLE} unset for ${MULATOR_DEFAULT_BASE_URL}, then restart the daemon: agent-device daemon stop`,
        },
      );
    }
    if (!this.auth) {
      throw new AppError(
        'UNAUTHORIZED',
        `The Mulator provider needs ${MULATOR_CREDENTIAL_VARIABLE}, a Mulator account's API key.`,
        {
          hint: `Create an API key at ${MULATOR_KEY_URL} and set it as ${MULATOR_CREDENTIAL_VARIABLE}, then restart the daemon: agent-device daemon stop`,
        },
      );
    }
    const repeatable = method === 'GET' || method === 'DELETE' || Boolean(options.idempotencyKey);
    for (let attempt = 1; ; attempt++) {
      options.signal?.throwIfAborted();
      if (attempt > 1) this.assertTokenCurrent();
      const outcome = await this.attempt<T>(method, path, options, repeatable && attempt < 4);
      if ('value' in outcome) return outcome.value;
      await sleep(outcome.retryAfterMs ?? attempt * this.retryPauseMs, undefined, {
        signal: options.signal,
      });
    }
  }

  /**
   * One try: Mulator's answer, or a wait before the next try (a lost answer, a busy Mulator, a phone
   * still busy with another call), or the error that ends the request.
   */
  private async attempt<T>(
    method: string,
    path: string,
    options: RequestOptions,
    retry: boolean,
  ): Promise<{ value: T } | { retryAfterMs?: number }> {
    let response: Response;
    try {
      response = await this.send(`${this.base}${path}`, {
        method,
        headers: this.headers(options),
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
        // The credential goes to Mulator and nowhere else: a redirect is refused, not followed.
        redirect: 'manual',
        signal: anySignal(options.signal, AbortSignal.timeout(options.timeoutMs ?? 90_000)),
      });
    } catch (error) {
      if (options.signal?.aborted) throw error;
      if (retry) return {};
      throw new AppError(
        'COMMAND_FAILED',
        'Mulator did not answer.',
        { hint: 'Check the network, then retry.' },
        error,
      );
    }
    if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
      await response.body?.cancel().catch(() => {});
      throw new AppError(
        'COMMAND_FAILED',
        'Mulator answered with a redirect, which this plugin does not follow with a credential.',
        { status: response.status },
      );
    }
    const payload = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    if (response.ok) return { value: payload as T };
    const error = (payload.error ?? {}) as { code?: string; retry_after_seconds?: number };
    if (retry) {
      if (PASSING.has(response.status)) return { retryAfterMs: retryAfter(response, error) };
      if (response.status === 429 && PASSING_429.has(error.code))
        return { retryAfterMs: retryAfter(response, error) };
      // Another call still acts on the phone: Mulator asks for the same call again, same key.
      if (response.status === 409 && error.code === 'phone_busy')
        return { retryAfterMs: retryAfter(response, error) };
    }
    throw this.endsAt === undefined
      ? mulatorError(response.status, payload)
      : attachedPhoneError(response.status, payload);
  }

  /** Whether this client drives a phone another owner booked, by that phone's token. */
  get attached(): boolean {
    return this.endsAt !== undefined;
  }

  /** An attached phone's token is not sent past its end: the booking is over by then. */
  private assertTokenCurrent(): void {
    if (this.endsAt !== undefined && Date.now() >= this.endsAt) {
      throw new AppError('COMMAND_FAILED', "The Mulator phone's token expired.", {
        reason: CLOUD_ATTACHMENT_REASONS.tokenRejected.reason,
        hint: 'Run agent-device connect again to renew it, or disconnect to end the session.',
      });
    }
  }

  /** Starting, stopping and listing phones need the account's key; a phone token never does them. */
  private assertAccount(what: string): void {
    if (this.attached) {
      throw new AppError('UNSUPPORTED_OPERATION', `An attached Mulator phone cannot ${what}.`, {
        hint: 'The service that booked the phone starts and stops it.',
      });
    }
  }

  private headers(options: RequestOptions): Record<string, string> {
    return {
      authorization: this.auth,
      'user-agent': this.userAgent,
      ...(options.idempotencyKey ? { 'idempotency-key': options.idempotencyKey } : {}),
      ...(options.body !== undefined ? { 'content-type': 'application/json' } : {}),
    };
  }

  async startPhone(
    key: string,
    body: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<MulatorPhone> {
    this.assertAccount('start a phone');
    return (
      await this.request<{ session: MulatorPhone }>('POST', SESSIONS, {
        body,
        idempotencyKey: key,
        signal,
      })
    ).session;
  }

  /** The phone's state; while it is not ready yet, Mulator answers as soon as it is, or after `waitSeconds`. */
  async readPhone(id: string, signal?: AbortSignal, waitSeconds = 0): Promise<MulatorPhone> {
    const wait = waitSeconds > 0 ? `?wait=${String(waitSeconds)}` : '';
    return (
      await this.request<{ session: MulatorPhone }>(
        'GET',
        `${SESSIONS}/${encodeURIComponent(id)}${wait}`,
        { signal, timeoutMs: (waitSeconds + 30) * 1000 },
      )
    ).session;
  }

  async stopPhone(id: string, signal?: AbortSignal): Promise<MulatorPhone> {
    this.assertAccount('stop a phone');
    return (
      await this.request<{ session: MulatorPhone }>(
        'DELETE',
        `${SESSIONS}/${encodeURIComponent(id)}`,
        { signal },
      )
    ).session;
  }

  /** The phones with a label: a lease's own, to find after the daemon lost track of it. */
  async phonesWithLabel(label: string, signal?: AbortSignal): Promise<MulatorPhone[]> {
    this.assertAccount('list phones');
    return (
      await this.request<{ sessions: MulatorPhone[] }>(
        'GET',
        `${SESSIONS}?label=${encodeURIComponent(label)}&limit=20`,
        { signal },
      )
    ).sessions;
  }

  /**
   * Runs one of the phone's tools and waits for its result. A job (an install that takes longer than
   * 40 s) is followed with job_status until it ends; one still running past the budget fails instead
   * of passing for a finished one.
   */
  async tool(
    id: string,
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<MulatorToolResult> {
    let result = await this.call(id, name, args, signal);
    const job = runningJob(result);
    if (!job) return result;
    const by = Date.now() + this.budgets.jobMs;
    for (let round = 1; ; round++) {
      result = await this.call(id, 'job_status', { job_id: job }, signal);
      if (result.isError || runningJob(result) !== job) return result;
      if (Date.now() >= by) {
        throw new AppError(
          'COMMAND_FAILED',
          `Mulator's phone was still running ${name} (job ${job}) after ${Math.round(this.budgets.jobMs / 1000)} s.`,
          { tool: name, mulatorJob: job },
        );
      }
      // job_status itself waits up to 40 s; a quick answer still leaves a little room between reads.
      await sleep(Math.min(round, 4) * 250, undefined, { signal });
    }
  }

  private async call(
    id: string,
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<MulatorToolResult> {
    const path = `${SESSIONS}/${encodeURIComponent(id)}`;
    let answer = await this.request<Record<string, any>>(
      'POST',
      `${path}/tools/${encodeURIComponent(name)}`,
      { body: args, idempotencyKey: requestKey(name), signal },
    );
    const by = Date.now() + this.budgets.callMs;
    while (answer.state === 'running' && typeof answer.id === 'string') {
      if (Date.now() >= by) {
        throw new AppError(
          'COMMAND_FAILED',
          `Mulator's phone was still running ${name} after ${Math.round(this.budgets.callMs / 1000)} s.`,
          { tool: name, mulatorCall: answer.id },
        );
      }
      await sleep(400, undefined, { signal });
      answer = await this.request<Record<string, any>>(
        'GET',
        `${path}/calls/${encodeURIComponent(answer.id)}`,
        { signal },
      );
    }
    if (!answer.result || typeof answer.result !== 'object') {
      throw new AppError(
        'COMMAND_FAILED',
        `Mulator's phone could not run ${name}: ${String(answer.state ?? 'no answer')}.`,
        { tool: name },
      );
    }
    const content = (
      Array.isArray(answer.result.content) ? answer.result.content : []
    ) as MulatorToolContent[];
    const text = content
      .filter((c) => c.type === 'text')
      .map((c) => c.text ?? '')
      .join('\n');
    const structured =
      answer.result.structured && typeof answer.result.structured === 'object'
        ? (answer.result.structured as Record<string, any>)
        : {};
    return { text, content, structured, isError: Boolean(answer.result.isError) };
  }

  /**
   * One archive from this machine to the phone's uploads: a link for its size and sha256, then its
   * bytes to that link (no credential: the link carries its own signature). Answers the upload, which
   * `app_control install` takes.
   */
  async uploadArchive(id: string, file: string, signal?: AbortSignal): Promise<string> {
    const { size } = await fs.stat(file);
    if (size === 0) throw new AppError('INVALID_ARGS', `${file} is empty.`);
    const sha256 = await fileSha256(file, signal);
    const link = await this.request<MulatorUploadLink>(
      'POST',
      `${SESSIONS}/${encodeURIComponent(id)}/sync/upload`,
      { body: { size, sha256 }, idempotencyKey: requestKey('upload'), signal },
    );
    if (typeof link.upload_url !== 'string' || !/^https?:\/\//.test(link.upload_url))
      throw new AppError('COMMAND_FAILED', 'Mulator answered no upload link.');
    let status: number;
    try {
      status = await this.putArchive(link, file, size, this.userAgent, signal);
    } catch (error) {
      if (signal?.aborted) throw error;
      throw new AppError(
        'COMMAND_FAILED',
        'The upload to Mulator was cut off.',
        { hint: 'Check the network, then install again.' },
        error,
      );
    }
    if (status !== 200)
      throw new AppError('COMMAND_FAILED', `Mulator's storage refused the upload (${status}).`);
    return link.upload ?? sha256;
  }
}

/** The job a tool answered with while it still runs, by its structured answer. */
function runningJob(result: MulatorToolResult): string | undefined {
  const job = result.structured.job as { job_id?: unknown; state?: unknown } | undefined;
  return !result.isError && job?.state === 'running' && typeof job.job_id === 'string'
    ? job.job_id
    : undefined;
}

/**
 * An attached phone's refusal: a token Mulator no longer takes is the booking's to renew, and a phone
 * that is gone ended the session. Nothing here names the token.
 */
function attachedPhoneError(status: number, payload: Record<string, unknown>): AppError {
  const error = (payload.error ?? {}) as { code?: string; message?: string };
  const details = { mulatorCode: error.code, status };
  if (status === 401 || error.code === 'link_revoked') {
    return new AppError('COMMAND_FAILED', error.message ?? "Mulator refused the phone's token.", {
      ...details,
      reason: CLOUD_ATTACHMENT_REASONS.tokenRejected.reason,
      hint: 'Run agent-device connect again to renew it, or disconnect to end the session.',
    });
  }
  if (
    error.code === 'session_not_found' ||
    error.code === 'session_not_ready' ||
    error.code === 'phone_lost'
  ) {
    return new AppError('COMMAND_FAILED', error.message ?? 'The Mulator phone has ended.', {
      ...details,
      reason: CLOUD_ATTACHMENT_REASONS.sessionEnded.reason,
      hint: 'Run agent-device disconnect, then connect again for a new phone.',
    });
  }
  return mulatorError(status, payload, false);
}

/** Mulator's refusal in agent-device's terms, Mulator's own code, words and hint kept. */
function mulatorError(status: number, payload: Record<string, unknown>, account = true): AppError {
  const error = (payload.error ?? {}) as { code?: string; message?: string; hint?: string };
  const message = error.message ?? `Mulator answered ${status}.`;
  const details = {
    mulatorCode: error.code,
    status,
    ...(typeof error.hint === 'string' ? { hint: error.hint } : {}),
  };
  if (status === 401 || status === 403) {
    return new AppError('UNAUTHORIZED', message, {
      ...details,
      ...(account && !error.hint
        ? { hint: `Set ${MULATOR_CREDENTIAL_VARIABLE} to an API key from ${MULATOR_KEY_URL}` }
        : {}),
    });
  }
  // A phone Mulator no longer has, or one it lost: either way it is gone.
  if (status === 404 || status === 410) return new AppError('DEVICE_NOT_FOUND', message, details);
  if (status === 422 && error.code === 'not_supported')
    return new AppError('UNSUPPORTED_OPERATION', message, details);
  if (status === 400 || status === 422) return new AppError('INVALID_ARGS', message, details);
  return new AppError('COMMAND_FAILED', message, details);
}

function retryAfter(response: Response, error: { retry_after_seconds?: number }): number | undefined {
  const seconds = Number(response.headers.get('retry-after') ?? error.retry_after_seconds);
  return Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds, 30) * 1000 : undefined;
}

function anySignal(...signals: (AbortSignal | undefined)[]): AbortSignal {
  return AbortSignal.any(signals.filter((s): s is AbortSignal => s !== undefined));
}

/**
 * Every request carries the account's key or the phone's token, so it goes over TLS. Plain http is
 * only for a Mulator api running on this machine (local testing), and an address never carries a user
 * name or password.
 */
function isSecureBase(value: string): boolean {
  const url = URL.parse(value);
  if (!url || url.username || url.password) return false;
  return url.protocol === 'https:' || (url.protocol === 'http:' && isLoopbackHostname(url.hostname));
}

async function fileSha256(file: string, signal?: AbortSignal): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file, { signal })) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

type Reply = { status: number; body: any };

/** One request to an upload link: a part of the file, a text, or nothing. */
function put(
  method: string,
  url: string,
  body: { file: string; start: number; end: number } | string | null,
  headers: Record<string, string>,
  userAgent: string,
  signal?: AbortSignal,
): Promise<Reply> {
  const u = new URL(url);
  const send = u.protocol === 'https:' ? httpsRequest : httpRequest;
  const length =
    body === null ? 0 : typeof body === 'string' ? Buffer.byteLength(body) : body.end - body.start + 1;
  return new Promise((resolve, reject) => {
    const req = send(
      u,
      {
        method,
        signal,
        headers: {
          ...headers,
          'content-length': String(length),
          'content-type': 'application/octet-stream',
          'user-agent': userAgent,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          let parsed: unknown = null;
          try {
            parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          } catch {
            parsed = null;
          }
          resolve({ status: res.statusCode ?? 0, body: parsed });
        });
        res.on('error', reject);
      },
    );
    req.on('error', reject);
    if (body === null) req.end();
    else if (typeof body === 'string') req.end(body);
    else
      createReadStream(body.file, { start: body.start, end: body.end })
        .on('error', reject)
        .pipe(req);
  });
}

/** What a link refused is not sent again; what the network or a server lost is, three times. */
const refused = (r: Reply) =>
  r.status >= 400 && r.status < 500 && r.status !== 408 && r.status !== 429;

async function withRetries(send: () => Promise<Reply>, signal?: AbortSignal): Promise<Reply> {
  for (let attempt = 0; ; attempt++) {
    try {
      const reply = await send();
      if (reply.status === 200 || refused(reply) || attempt === 3) return reply;
    } catch (error) {
      if (signal?.aborted || attempt === 3) throw error;
    }
    await sleep(1000 * (attempt + 1), undefined, { signal });
  }
}

/**
 * Mulator's upload link takes the archive in one PUT, with the headers it names; a link made for a
 * large archive takes it in parts, eight at a time, then the list that completes it.
 */
export async function sendArchive(
  link: MulatorUploadLink,
  file: string,
  size: number,
  userAgent: string,
  signal?: AbortSignal,
): Promise<number> {
  const url = link.upload_url;
  const headers = link.upload_headers && typeof link.upload_headers === 'object' ? link.upload_headers : {};
  if (!link.upload_parts) {
    const reply = await withRetries(
      () => put('PUT', url, { file, start: 0, end: size - 1 }, headers, userAgent, signal),
      signal,
    );
    return reply.status;
  }
  const created = await withRetries(
    () => put('POST', `${url}&mp=create`, null, {}, userAgent, signal),
    signal,
  );
  if (created.status !== 200 || typeof created.body?.upload_id !== 'string') return created.status;
  const uploadId = encodeURIComponent(created.body.upload_id);
  const partBytes = Number(created.body.part_bytes ?? link.upload_parts.part_bytes);
  const count = Math.ceil(size / partBytes);
  const lines: string[] = Array.from({ length: count });
  let next = 1;
  let failed: Reply | undefined;
  await Promise.all(
    Array.from({ length: Math.min(PARTS_AT_ONCE, count) }, async () => {
      while (next <= count && !failed) {
        const part = next++;
        const start = (part - 1) * partBytes;
        const end = Math.min(size, part * partBytes) - 1;
        const reply = await withRetries(
          () =>
            put(
              'PUT',
              `${url}&mp=part&id=${uploadId}&part=${String(part)}`,
              { file, start, end },
              {},
              userAgent,
              signal,
            ),
          signal,
        );
        if (reply.status !== 200 || typeof reply.body?.etag !== 'string') {
          failed = reply;
          return;
        }
        lines[part - 1] = `${String(part)} ${String(reply.body.etag)}`;
      }
    }),
  );
  if (failed) return failed.status;
  const list = lines.join('\n');
  const completed = await withRetries(
    () => put('POST', `${url}&mp=complete&id=${uploadId}`, list, {}, userAgent, signal),
    signal,
  );
  return completed.status;
}
