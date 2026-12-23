import { AppError, CLOUD_ATTACHMENT_REASONS } from '@agent-device/kernel/errors';
import type { AttachmentInput, ProviderPluginHost } from 'agent-device/plugins';
import { readMulatorAttachment } from './attachment.ts';
import type { MulatorRuntimeRegistration } from './runtime.ts';

/**
 * The runtime of a phone a cloud service booked on Mulator. It reads nothing from the environment and
 * sends nothing yet: its first request is the lease's read of the phone. It drives that phone with
 * the phone's own token until `expiresAt`, and never starts or stops a phone.
 */
export async function bindMulatorAttachment(
  host: ProviderPluginHost,
  input: AttachmentInput,
): Promise<MulatorRuntimeRegistration> {
  const phone = readMulatorAttachment(input);
  const endsAt = Date.parse(input.expiresAt);
  if (!(endsAt > Date.now())) {
    throw new AppError('COMMAND_FAILED', "The Mulator phone's token expired.", {
      reason: CLOUD_ATTACHMENT_REASONS.tokenRejected.reason,
      hint: 'Run agent-device connect again to renew it, or disconnect to end the session.',
    });
  }
  const { startMulatorRuntime } = await import('./runtime.ts');
  return startMulatorRuntime({ attached: { phone, endsAt }, clientVersion: host.clientVersion });
}
