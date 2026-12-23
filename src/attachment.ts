import { AppError, type ReasonTable } from '@agent-device/kernel/errors';
import type { AttachmentInput } from 'agent-device/plugins';
import { MULATOR_DEFAULT_BASE_URL } from './variables.ts';

/** Why a booked phone's attachment is refused before any request. */
export const MULATOR_ATTACHMENT_REASONS = {
  // The booked phone's attachment has a shape this plugin cannot drive.
  invalid: { reason: 'provider-attachment-invalid' },
  // The attachment names an API address other than https://api.mulator.dev.
  originRefused: { reason: 'provider-attachment-origin-refused' },
} as const satisfies ReasonTable<'mulator provider'>;

/**
 * One phone a cloud service booked on Mulator and handed over: its id, Mulator's address and the
 * phone's own token (`mpt_...`), which reaches that phone's tools, calls and uploads and nothing else:
 * it cannot list, start or stop phones.
 */
export type MulatorAttachedPhone = Readonly<{
  apiUrl: string;
  phoneId: string;
  token: string;
}>;

const PHONE_ID = /^ses_[A-Za-z0-9_-]{1,80}$/;
// The token Mulator makes for one phone: `mpt_`, an 8-character prefix, then 32 characters.
const PHONE_TOKEN = /^mpt_[0-9a-z]{8}[0-9A-Za-z]{32}$/;
const SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/;
const DATA_KEYS = new Set(['apiUrl', 'phoneId']);

/**
 * Checks a booked phone's input without I/O. The phone's address is the assignment: Mulator's origin
 * and the phone id, which a renewal keeps.
 */
export function inspectMulatorAttachment(input: AttachmentInput): {
  target: 'mobile';
  assignment: string;
} {
  return { target: 'mobile', assignment: mulatorAssignment(readMulatorAttachment(input)) };
}

export function mulatorAssignment(phone: Pick<MulatorAttachedPhone, 'apiUrl' | 'phoneId'>): string {
  return `${phone.apiUrl}/api/v1/simulator/sessions/${phone.phoneId}`;
}

/**
 * Reads the booked phone from `data`: `apiUrl`, which must be https://api.mulator.dev exactly, and
 * `phoneId`. The token must be a Mulator phone token, and nothing in `data` may carry it.
 */
export function readMulatorAttachment(input: AttachmentInput): MulatorAttachedPhone {
  if (input.platform !== 'ios' && input.platform !== 'android')
    throw invalidAttachment('Mulator books iOS and Android phones only.');
  if (typeof input.sessionId !== 'string' || !SESSION_ID.test(input.sessionId))
    throw invalidAttachment();
  const data = input.data as Record<string, unknown>;
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw invalidAttachment();
  for (const key of Object.keys(data)) if (!DATA_KEYS.has(key)) throw invalidAttachment();
  const apiUrl = readApiUrl(data.apiUrl);
  const phoneId = data.phoneId;
  if (typeof phoneId !== 'string' || !PHONE_ID.test(phoneId)) throw invalidAttachment();
  const token = input.token;
  if (typeof token !== 'string' || !PHONE_TOKEN.test(token))
    throw invalidAttachment('The attachment carries no Mulator phone token.');
  return { apiUrl, phoneId, token };
}

/** The origin is compared after URL parsing, and the URL must be the bare origin, as Mulator's own. */
function readApiUrl(raw: unknown): string {
  if (typeof raw !== 'string') throw invalidAttachment();
  const url = URL.parse(raw);
  if (!url || url.username || url.password) throw invalidAttachment();
  if (url.origin !== MULATOR_DEFAULT_BASE_URL) {
    throw new AppError(
      'COMMAND_FAILED',
      'The Mulator attachment names an address other than Mulator.',
      {
        reason: MULATOR_ATTACHMENT_REASONS.originRefused.reason,
        hint: 'Run agent-device disconnect in this session, then connect again.',
      },
    );
  }
  if (url.pathname !== '/' || url.search || url.hash || (raw !== url.origin && raw !== url.href))
    throw invalidAttachment();
  return url.origin;
}

function invalidAttachment(message = 'Invalid Mulator attachment.'): AppError {
  return new AppError('COMMAND_FAILED', message, {
    reason: MULATOR_ATTACHMENT_REASONS.invalid.reason,
    hint: 'Run agent-device disconnect in this session, then connect again.',
  });
}
