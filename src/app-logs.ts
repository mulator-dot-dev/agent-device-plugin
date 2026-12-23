import { decodeAppLogLifetimeId } from '@agent-device/capture-kit/app-log-lifetime-id';
import type { ProviderAppLogReader } from '@agent-device/capture-kit/provider-app-log';
import { APP_LOG_RESOURCE_KIND } from '@agent-device/contracts/app-log-runtime';
import type { DurableDescriptorCodec } from '@agent-device/contracts/durable-resource-envelope';
import type { MulatorClient } from './client.ts';

/**
 * `logs start` on a Mulator phone: its `app_logs` read every few seconds, and only the lines not seen
 * before appended to the session's app.log. Each read looks back further than the time between two
 * reads, so no line falls between them.
 */
export const MULATOR_LOG_POLL_MS = 3_000;
/** How far back each read looks; far more than the time between two reads. */
const READ_WINDOW = '60s';
/** The tail this reader hands the poller, and the lines it remembers to tell new from seen. */
const MAX_LINES = 2_000;

export type MulatorAppLogDescriptor = Readonly<{
  transport: 'mulator-log-poller';
  leaseId: string;
  phoneId: string;
  appBundleId: string;
  outputPath: string;
  lifetimeId?: string;
}>;

export const mulatorAppLogDescriptorCodec: DurableDescriptorCodec<
  MulatorAppLogDescriptor,
  typeof APP_LOG_RESOURCE_KIND
> = Object.freeze({
  resourceKind: APP_LOG_RESOURCE_KIND,
  version: 1,
  encode: (descriptor) => ({ ...descriptor }),
  decode: (body) => {
    const lifetime = decodeAppLogLifetimeId(body.lifetimeId);
    if (
      !lifetime ||
      body.transport !== 'mulator-log-poller' ||
      !isNonEmptyString(body.leaseId) ||
      !isNonEmptyString(body.phoneId) ||
      !isNonEmptyString(body.appBundleId) ||
      !isNonEmptyString(body.outputPath)
    ) {
      return { status: 'invalid', message: 'Invalid Mulator app-log descriptor' };
    }
    return {
      status: 'decoded',
      descriptor: Object.freeze({
        transport: 'mulator-log-poller',
        leaseId: body.leaseId,
        phoneId: body.phoneId,
        appBundleId: body.appBundleId,
        outputPath: body.outputPath,
        ...lifetime,
      }),
    };
  },
});

export type MulatorAppLogReader = ProviderAppLogReader &
  Readonly<{ leaseId: string; phoneId: string }>;

/** One line of `app_logs`' structured answer. */
export type MulatorLogLine = Readonly<{
  t?: string;
  level?: string;
  process?: string;
  text?: string;
  source?: string;
}>;

/**
 * A reader of one phone's app logs. `app_logs` answers the app's lines of the window (its own
 * output and its system log lines, the last 400), each stamped with its time; the reader keeps one
 * growing tail of the lines it has not seen.
 */
export function openMulatorAppLogReader(
  input: Readonly<{
    client: MulatorClient;
    leaseId: string;
    phoneId: string;
    now?: () => number;
    pollMs?: number;
  }>,
): MulatorAppLogReader {
  const now = input.now ?? Date.now;
  const pollMs = input.pollMs ?? MULATOR_LOG_POLL_MS;
  let lines: string[] = [];
  let seen = new Set<string>();
  let lastRead = Number.NEGATIVE_INFINITY;
  let app: string | undefined;
  const tail = (limit: number) => lines.slice(-limit).join('\n');
  return Object.freeze({
    leaseId: input.leaseId,
    phoneId: input.phoneId,
    readLogs: async (appBundleId: string, lineLimit: number, signal: AbortSignal) => {
      if (app !== appBundleId) {
        app = appBundleId;
        lines = [];
        seen = new Set();
        lastRead = Number.NEGATIVE_INFINITY;
      }
      if (now() - lastRead < pollMs) return tail(lineLimit);
      lastRead = now();
      const answer = await input.client.tool(
        input.phoneId,
        'app_logs',
        { app: appBundleId, since: READ_WINDOW },
        signal,
      );
      if (answer.isError) throw new Error(answer.text.split('\n')[0] || 'app_logs failed');
      const read = Array.isArray(answer.structured.lines)
        ? (answer.structured.lines as MulatorLogLine[])
        : [];
      for (const line of read) {
        const key = `${line.t ?? ''}\u0000${line.process ?? ''}\u0000${line.text ?? ''}`;
        if (seen.has(key)) continue;
        seen.add(key);
        lines.push(formatLine(line));
      }
      if (lines.length > MAX_LINES * 2) {
        lines = lines.slice(-MAX_LINES);
        // The keys of lines dropped from the tail are older than any read's window.
        if (seen.size > MAX_LINES * 4) seen = new Set([...seen].slice(-MAX_LINES * 2));
      }
      return tail(lineLimit);
    },
    [Symbol.asyncDispose]: async () => {},
  });
}

/** One line as app.log carries it: its time, level and process, then its text. */
export function formatLine(line: MulatorLogLine): string {
  const level = line.level && line.level !== 'default' ? ` ${line.level}` : '';
  return `${line.t ?? ''}${level} ${line.process ?? 'app'}: ${line.text ?? ''}`.trim();
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}
