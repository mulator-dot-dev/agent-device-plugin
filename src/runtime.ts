import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import type {
  DeviceInventoryProvider,
  DeviceLease,
  LeaseLifecycleContext,
  LeaseLifecycleProvider,
  ProviderDeviceInstallOptions,
  ProviderDeviceInstallResult,
  ProviderDeviceRuntime,
  ProviderExpiredLeaseRecovery,
  ProviderRentalIdentity,
} from '@agent-device/contracts/device';
import type { Interactor, RunnerContext } from '@agent-device/contracts/interactor-types';
import {
  providerRuntimeInstance,
  providerRuntimeOwner,
} from '@agent-device/contracts/platform-runtime';
import type {
  PlatformRuntimeHost,
  PlatformRuntimeProviderModule,
} from '@agent-device/contracts/platform-runtime-operations';
import { rejectRefusedProviderProfileFields } from '@agent-device/contracts/provider-profile-fields';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { AppError, CLOUD_ATTACHMENT_REASONS } from '@agent-device/kernel/errors';
import { type MulatorAttachedPhone, mulatorAssignment } from './attachment.ts';
import { MULATOR_DEFAULT_BASE_URL, MulatorClient, type MulatorPhone } from './client.ts';
import {
  buildMulatorDevice,
  checkMulatorPhone,
  MULATOR_PROFILE_FIELDS,
  MULATOR_PROVIDER,
  type MulatorPlatform,
  mulatorLeasePlatform,
  readMulatorDeviceId,
} from './device.ts';
import { mulatorInteractor, failure } from './interactor.ts';
import { MulatorPhoneState } from './phone-state.ts';

export type MulatorRuntimeOptions = Readonly<{
  /** The Mulator account's API key (mul_...); a lease refuses without one. */
  apiKey?: string;
  /** https://api.mulator.dev unless set (tests, a local api). */
  baseUrl?: string;
  /**
   * A phone another owner booked: the runtime drives it with its token and never starts or stops a
   * phone. Its address is always https://api.mulator.dev.
   */
  attached?: MulatorAttachment;
  clientVersion: string;
  fetch?: typeof fetch;
  /** Mulator's client for tests: a fake upload, short pauses. */
  client?: MulatorClient;
  /** How long one read of a phone that is not ready waits for it, in seconds (25). */
  readyWaitSeconds?: number;
  /** How long a lost start waits before its phone is looked up by label a second time (2 s). */
  labelRetryMs?: number;
  /** How often a lease's beat asks Mulator whether its phone still runs (10 s). */
  beatReadMs?: number;
  /** The host's environment, for the tar that packs an app to install (its PATH and locale). */
  env?: Readonly<Record<string, string | undefined>>;
}>;

export type MulatorAttachment = Readonly<{
  phone: MulatorAttachedPhone;
  /** Epoch ms: the booking's end, after which nothing is sent with the token. */
  endsAt: number;
}>;

type MulatorSession = Readonly<{
  lease: DeviceLease;
  phoneId: string;
  platform: MulatorPlatform;
  device: DeviceInfo;
  state: MulatorPhoneState;
}>;

/** What the platform runtime needs to reach one phone outside the interactor. */
export type MulatorPhoneHandle = Readonly<{
  client: MulatorClient;
  phoneId: string;
  platform: MulatorPlatform;
  state: MulatorPhoneState;
}>;

export type MulatorRuntime = ProviderDeviceRuntime & {
  recoverExpiredLease: ProviderExpiredLeaseRecovery;
  hasLiveSession(device: DeviceInfo): boolean;
  phoneFor(device: DeviceInfo): MulatorPhoneHandle | undefined;
};

export type MulatorRuntimeRegistration = Readonly<{
  runtime: MulatorRuntime;
  platformModule: PlatformRuntimeProviderModule;
}>;

// A free phone is ready in seconds; one that waits in line waits up to 5 minutes, then fails.
const READY_WAIT_MS = 6 * 60_000;
const READY_WAIT_SECONDS = 25;
const LABEL_RETRY_MS = 2_000;
// The client beats as often as every second during an upload: Mulator is asked about a phone at most this often.
const BEAT_READ_MS = 10_000;
const LIVE_STATES = new Set(['queued', 'provisioning', 'ready']);
const ENDED_STATES = new Set(['failed', 'ended', 'stopping']);

export function startMulatorRuntime(options: MulatorRuntimeOptions): MulatorRuntimeRegistration {
  const runtime = new MulatorRuntimeImplementation(options);
  const owner = providerRuntimeOwner(MULATOR_PROVIDER, runtime.rentalRecoveryPrincipal);
  if (owner.kind !== 'provider-runtime') throw new TypeError('Invalid Mulator runtime owner');
  return Object.freeze({
    runtime,
    platformModule: Object.freeze({
      owner,
      loadRuntime: async (host: PlatformRuntimeHost) => {
        const { mulatorPlatformRuntimeOwner } = await import('./platform-runtime.ts');
        return mulatorPlatformRuntimeOwner({
          host,
          runtimeInstance: owner.instance,
          ownsDevice: (device) => runtime.ownsDevice(device),
          hasLiveSession: (device) => runtime.hasLiveSession(device),
          getInteractor: (device, runner) => runtime.getInteractor(device, runner),
          phoneFor: (device) => runtime.phoneFor(device),
          installApp: async (device, appPath, appHint, signal) =>
            await runtime.installInstallablePath(
              device,
              appPath,
              { appIdentifierHint: appHint },
              signal,
            ),
        });
      },
    }),
  });
}

class MulatorRuntimeImplementation implements MulatorRuntime {
  readonly provider = MULATOR_PROVIDER;
  /** A digest of the account and Mulator's address, or of the attached phone: never the key itself. */
  readonly rentalRecoveryPrincipal: string;
  private readonly options: MulatorRuntimeOptions;
  /** Mulator's client: a daemon without a key still starts, and only its requests (a lease's) refuse. */
  private readonly client: MulatorClient;
  private readonly sessions = new Map<string, MulatorSession>();
  private readonly readyWaitSeconds: number;
  private readonly labelRetryMs: number;
  private readonly beatReadMs: number;
  private readonly attached: MulatorAttachment | undefined;
  /** When a beat last asked Mulator about each lease's phone (epoch ms). */
  private readonly beatReadAt = new Map<string, number>();
  /** Allocations still starting their phone: a shutdown waits for each, which stops what it started. */
  private readonly allocations = new Set<Promise<unknown>>();
  /** Aborted by shutdown, so a phone still starting stops waiting and is stopped by its allocation. */
  private readonly closing = new AbortController();
  private shutDown = false;

  readonly leaseLifecycle: LeaseLifecycleProvider = {
    allocate: async (lease, context) =>
      this.attached
        ? await this.attach(lease, this.attached, context)
        : await this.allocate(lease, context),
    recoverRental: async (lease, identity, recordInstance) =>
      await this.recoverRental(lease, identity, recordInstance),
    heartbeat: async (lease, context) => await this.heartbeat(lease, context),
    release: async (lease) => {
      if (lease.leaseProvider !== this.provider) return undefined;
      try {
        return { release: 'confirmed', provider: await this.release(lease) };
      } catch (error) {
        return { release: 'unknown', error };
      }
    },
  };

  readonly recoverExpiredLease: ProviderExpiredLeaseRecovery = async (lease) => {
    checkMulatorLease(lease, 'recover');
    await this.release(lease);
  };

  readonly deviceInventoryProvider: DeviceInventoryProvider = async (request) => {
    if (request.leaseProvider !== this.provider || !request.leaseId) return null;
    const session = this.liveSession(request.leaseId);
    if (!session) return null;
    if (request.platform) {
      const wanted = request.platform === 'apple' ? 'ios' : request.platform;
      if (wanted !== session.platform) return [];
    }
    return [session.device];
  };

  constructor(options: MulatorRuntimeOptions) {
    this.options = options;
    this.attached = options.attached;
    this.readyWaitSeconds = options.readyWaitSeconds ?? READY_WAIT_SECONDS;
    this.labelRetryMs = options.labelRetryMs ?? LABEL_RETRY_MS;
    this.beatReadMs = options.beatReadMs ?? BEAT_READ_MS;
    if (options.attached) {
      const { phone, endsAt } = options.attached;
      this.client =
        options.client ??
        new MulatorClient({
          phoneToken: { token: phone.token, endsAt },
          baseUrl: phone.apiUrl,
          clientVersion: options.clientVersion,
          fetch: options.fetch,
        });
      this.rentalRecoveryPrincipal = providerRuntimeInstance(MULATOR_PROVIDER, [
        ['attachedPhone', mulatorAssignment(phone)],
      ]);
      return;
    }
    this.client = options.client ?? new MulatorClient(options);
    this.rentalRecoveryPrincipal = providerRuntimeInstance(MULATOR_PROVIDER, [
      // The address the client calls: a trailing slash names the same account.
      ['apiUrl', (options.baseUrl ?? MULATOR_DEFAULT_BASE_URL).replace(/\/+$/, '')],
      ['apiKey', options.apiKey],
    ]);
  }

  ownsDevice(device: DeviceInfo): boolean {
    return readMulatorDeviceId(device.id) !== undefined;
  }

  hasLiveSession(device: DeviceInfo): boolean {
    return this.sessionFor(device) !== undefined;
  }

  getInteractor(device: DeviceInfo, runner?: RunnerContext): Interactor | undefined {
    const session = this.sessionFor(device);
    return session
      ? mulatorInteractor({
          client: this.client,
          phoneId: session.phoneId,
          platform: session.platform,
          state: session.state,
          ...(runner?.signal ? { signal: runner.signal } : {}),
        })
      : undefined;
  }

  phoneFor(device: DeviceInfo): MulatorPhoneHandle | undefined {
    const session = this.sessionFor(device);
    return session
      ? {
          client: this.client,
          phoneId: session.phoneId,
          platform: session.platform,
          state: session.state,
        }
      : undefined;
  }

  async installApp(
    device: DeviceInfo,
    app: string,
    appPath: string,
    options?: ProviderDeviceInstallOptions,
  ): Promise<ProviderDeviceInstallResult | undefined> {
    return await this.installInstallablePath(device, appPath, {
      ...options,
      appIdentifierHint: options?.appIdentifierHint ?? app,
    });
  }

  /**
   * An app onto the phone: packed if it is a .app folder, uploaded to Mulator by its own link, then
   * installed by `app_control install`, which follows the install to its end.
   */
  async installInstallablePath(
    device: DeviceInfo,
    installablePath: string,
    options?: ProviderDeviceInstallOptions,
    signal?: AbortSignal,
  ): Promise<ProviderDeviceInstallResult | undefined> {
    const session = this.sessionFor(device);
    if (!session) return undefined;
    const archive = await packApp(session.platform, installablePath, this.options.env ?? {});
    try {
      const upload = await this.client.uploadArchive(session.phoneId, archive.file, signal);
      const installed = await this.client.tool(
        session.phoneId,
        'app_control',
        { action: 'install', upload },
        signal,
      );
      if (installed.isError) throw failure('install the app', installed);
      // "Installed Demo (dev.sample.demo) on iPhone 17 Pro (iOS 27.2)."
      const named = /Installed (.+) \(([A-Za-z0-9._-]+)\) on /.exec(installed.text);
      const bundleId =
        (typeof installed.structured.bundle_id === 'string'
          ? installed.structured.bundle_id
          : named?.[2]) ?? options?.appIdentifierHint;
      return {
        ...(bundleId ? { bundleId, launchTarget: bundleId } : {}),
        ...(named?.[1] ? { appName: named[1] } : {}),
      };
    } finally {
      await archive.cleanup();
    }
  }

  /**
   * Stops every phone this runtime started, those still starting too, and refuses any later
   * allocation. A phone that could not be stopped is billed until its idle timeout, so each one is
   * named in the error. An attached runtime started none: it only lets go of the phone it drove.
   */
  async shutdown(): Promise<void> {
    this.shutDown = true;
    // A phone still starting stops waiting; its allocation then stops it, or names it if it cannot.
    this.closing.abort();
    const starting = await Promise.allSettled(this.allocations);
    const sessions = [...this.sessions.values()];
    this.sessions.clear();
    this.beatReadAt.clear();
    if (this.attached) return;
    const stops = await Promise.allSettled(
      sessions.map(async (session) => await this.stopIfLive(session.phoneId)),
    );
    const left: string[] = [];
    const causes: unknown[] = [];
    stops.forEach((stop, i) => {
      if (stop.status === 'rejected') {
        left.push(sessions[i]!.phoneId);
        causes.push(stop.reason);
      }
    });
    for (const allocation of starting) {
      if (allocation.status !== 'rejected' || !(allocation.reason instanceof AppError)) continue;
      const phone = allocation.reason.details?.mulatorPhoneNotStopped;
      if (typeof phone !== 'string') continue;
      left.push(phone);
      causes.push(allocation.reason);
    }
    if (left.length === 0) return;
    throw new AppError(
      'COMMAND_FAILED',
      `Mulator could not stop ${left.length === 1 ? 'a phone' : `${String(left.length)} phones`} this daemon started: ${left.join(', ')}.`,
      {
        mulatorPhonesNotStopped: left,
        hint: 'Each stops by itself after 10 idle minutes; to stop one now: curl -X DELETE https://api.mulator.dev/api/v1/simulator/sessions/<id> -H "Authorization: Bearer $MULATOR_API_KEY"',
      },
      new AggregateError(causes, 'Mulator phones not stopped'),
    );
  }

  /**
   * A lease's beat: a phone that ended outside the daemon (its time limit, idle timeout, the account's
   * credit, a stop elsewhere, an attached phone's owner) ends its lease, with the reason the daemon
   * ends a lease on. Mulator is asked at most every beatReadMs per lease, and a read that fails (the
   * network, a busy Mulator) says nothing, so only Mulator's own answer ends a lease.
   */
  private async heartbeat(
    lease: DeviceLease,
    context?: LeaseLifecycleContext,
  ): Promise<Record<string, unknown> | undefined> {
    if (lease.leaseProvider !== this.provider) return undefined;
    const session = this.sessions.get(lease.leaseId);
    if (!session) return undefined;
    const now = Date.now();
    let phone: MulatorPhone | undefined;
    if (!this.attached || now < this.attached.endsAt) {
      if (now < (this.beatReadAt.get(lease.leaseId) ?? 0) + this.beatReadMs) return undefined;
      this.beatReadAt.set(lease.leaseId, now);
      try {
        phone = await this.client.readPhone(session.phoneId, context?.signal);
      } catch (error) {
        // A phone Mulator no longer has has ended; any other failure says nothing.
        if (!(error instanceof AppError && error.code === 'DEVICE_NOT_FOUND')) return undefined;
      }
      if (phone && !ENDED_STATES.has(phone.state)) return undefined;
    }
    // A release that ran during the read already took the lease.
    if (this.sessions.get(lease.leaseId) !== session) return undefined;
    this.sessions.delete(lease.leaseId);
    this.beatReadAt.delete(lease.leaseId);
    const why = phone
      ? (phone.end_reason ?? phone.failure_code ?? phone.state)
      : this.attached && now >= this.attached.endsAt
        ? 'its booking ended'
        : 'gone';
    const { LEASE_REASONS } = await import('@agent-device/contracts/lease-scope');
    throw new AppError('COMMAND_FAILED', `The Mulator phone has ended (${why}).`, {
      reason: LEASE_REASONS.instanceEnded.reason,
      mulatorPhoneId: session.phoneId,
      ...(phone?.end_reason ? { endReason: phone.end_reason } : {}),
      ...(phone?.failure_code ? { failureCode: phone.failure_code } : {}),
      hint: this.attached
        ? 'Run agent-device disconnect, then connect again for a new phone.'
        : 'A new lease starts a new phone.',
    });
  }

  /**
   * Binds a lease to the phone another owner booked: a read of the phone, waiting while Mulator still
   * prepares it. One lease holds it at a time; a release only lets go of it.
   */
  private async attach(
    lease: DeviceLease,
    attached: MulatorAttachment,
    context?: LeaseLifecycleContext,
  ): Promise<Record<string, unknown> | undefined> {
    const platform = mulatorLeasePlatform(lease.backend);
    if (lease.leaseProvider !== this.provider || !platform) return undefined;
    const existing = this.liveSession(lease.leaseId);
    if (existing) return allocationResult(existing);
    if (this.shutDown) throw runtimeShutDown(lease);
    const holder = [...this.sessions.values()].find((s) => s.lease.leaseId !== lease.leaseId);
    if (holder) {
      throw new AppError('DEVICE_IN_USE', 'Another lease holds this attached Mulator phone.', {
        leaseId: lease.leaseId,
      });
    }
    context?.signal?.throwIfAborted();
    const deadline = Math.min(attached.endsAt, context?.deadline ?? Number.POSITIVE_INFINITY);
    const phone = await this.untilReady(
      await this.client.readPhone(attached.phone.phoneId, context?.signal),
      context,
      deadline,
    );
    context?.signal?.throwIfAborted();
    const phonePlatform: MulatorPlatform = phone.platform === 'android' ? 'android' : 'ios';
    if (phonePlatform !== platform) {
      throw new AppError(
        'INVALID_ARGS',
        `The booked Mulator phone is ${phonePlatform === 'ios' ? 'an iPhone' : 'an Android phone'}; connect with --platform ${phonePlatform}.`,
      );
    }
    const session: MulatorSession = {
      lease,
      phoneId: phone.id,
      platform,
      device: buildMulatorDevice(lease, platform),
      state: new MulatorPhoneState(),
    };
    this.sessions.set(lease.leaseId, session);
    return allocationResult(session);
  }

  private async allocate(
    lease: DeviceLease,
    context?: LeaseLifecycleContext,
  ): Promise<Record<string, unknown> | undefined> {
    const platform = mulatorLeasePlatform(lease.backend);
    if (lease.leaseProvider !== this.provider || !platform) return undefined;
    rejectRefusedProviderProfileFields(context?.flags, MULATOR_PROFILE_FIELDS);
    const existing = this.sessions.get(lease.leaseId);
    if (existing) return allocationResult(existing);
    if (this.shutDown) throw runtimeShutDown(lease);
    // Counted before anything is awaited, so a shutdown from here on waits for it and its cleanup.
    const allocation = this.startLease(lease, platform, context);
    this.allocations.add(allocation);
    try {
      return await allocation;
    } finally {
      this.allocations.delete(allocation);
    }
  }

  private async startLease(
    lease: DeviceLease,
    platform: MulatorPlatform,
    leaseContext?: LeaseLifecycleContext,
  ): Promise<Record<string, unknown>> {
    // The request's own cancellation, or the runtime's shutdown, whichever comes first.
    const signal = leaseContext?.signal
      ? AbortSignal.any([leaseContext.signal, this.closing.signal])
      : this.closing.signal;
    const context: LeaseLifecycleContext = { ...leaseContext, signal };
    checkMulatorPhone(platform, context.flags);
    // An allocation cancelled before its start is sent starts nothing, so there is nothing to stop.
    context.signal?.throwIfAborted();
    let phoneId: string | undefined;
    // The lease's own request key: an allocation retried after a lost answer reaches the same phone.
    const requestKey = leaseRequestKey(lease.leaseId);
    try {
      // Journaled before the start, so a daemon that dies mid-start finds the phone again by label.
      context.rental?.beforeCreate(requestKey);
      const started = await this.client.startPhone(
        requestKey,
        { platform, label: leaseLabel(lease.leaseId) },
        context.signal,
      );
      phoneId = started.id;
      context.rental?.rented(started.id);
      const phone = await this.untilReady(started, context);
      context.signal?.throwIfAborted();
      const session: MulatorSession = {
        lease,
        phoneId: phone.id,
        platform,
        device: buildMulatorDevice(lease, platform),
        state: new MulatorPhoneState(),
      };
      this.sessions.set(lease.leaseId, session);
      return allocationResult(session);
    } catch (error) {
      // No exit but success keeps a phone: the daemon drops a lease that failed to allocate without
      // asking the provider to release it, so whatever this allocation started stops here.
      const failed = leaseContext?.signal?.aborted
        ? leaseContext.signal.reason
        : this.closing.signal.aborted
          ? runtimeShutDown(lease)
          : error;
      throw await this.stopUnallocated(lease, phoneId, failed, error);
    }
  }

  /**
   * Ends a rental a previous daemon journaled: the phone it named, or the phones carrying the lease's
   * label when it never learned the id. True only once Mulator confirmed each is stopping or gone.
   * An attached runtime rents nothing, so it has nothing to end.
   */
  private async recoverRental(
    lease: DeviceLease,
    identity: ProviderRentalIdentity,
    recordInstance: (instanceId: string) => void,
  ): Promise<boolean> {
    checkMulatorLease(lease, 'recover');
    if (this.attached) return true;
    if (identity.instanceId) {
      await this.stopIfLive(identity.instanceId);
      return true;
    }
    const phones = await this.phonesLabelled(leaseLabel(lease.leaseId));
    for (const phone of phones) {
      if (!LIVE_STATES.has(phone.state)) continue;
      recordInstance(phone.id);
      await this.stopIfLive(phone.id);
    }
    return true;
  }

  /** A stop of a phone Mulator no longer has is a confirmed stop. */
  private async stopIfLive(phoneId: string): Promise<void> {
    try {
      await this.client.stopPhone(phoneId);
    } catch (error) {
      if (error instanceof AppError && error.code === 'DEVICE_NOT_FOUND') return;
      throw error;
    }
  }

  /**
   * Stops the phone a failed or abandoned allocation started, with no signal, so the abort that ended
   * the allocation cannot stop the cleanup too. When the start's answer never came or was a 5xx, the
   * phone Mulator may have made carries the lease's label and is found by it; a start Mulator refused
   * with a 4xx started nothing. A phone that cannot be stopped, or one the label lookup never found,
   * is named in the error, so it is never left unmentioned.
   */
  private async stopUnallocated(
    lease: DeviceLease,
    phoneId: string | undefined,
    error: unknown,
    cause: unknown = error,
  ): Promise<unknown> {
    const refusedStart =
      phoneId === undefined &&
      cause instanceof AppError &&
      typeof cause.details?.status === 'number' &&
      cause.details.status < 500;
    if (refusedStart) return error;
    const label = leaseLabel(lease.leaseId);
    try {
      if (phoneId) {
        await this.stopIfLive(phoneId);
        return error;
      }
      const phones = await this.phonesLabelled(label);
      for (const phone of phones) {
        if (LIVE_STATES.has(phone.state)) await this.stopIfLive(phone.id);
      }
      return phones.length > 0
        ? error
        : phoneNotStopped(error, `the phone labelled ${label}, if Mulator made one`);
    } catch (stopError) {
      return phoneNotStopped(error, phoneId ?? `the phone labelled ${label}`, stopError);
    }
  }

  /**
   * The phones a lost start may have made. Mulator may not have recorded a start that was still in
   * flight when the allocation ended, so an empty answer is asked again once, after a short wait.
   */
  private async phonesLabelled(label: string): Promise<MulatorPhone[]> {
    const phones = await this.client.phonesWithLabel(label);
    if (phones.length > 0) return phones;
    await sleep(this.labelRetryMs);
    return await this.client.phonesWithLabel(label);
  }

  /** Reads the phone until it is ready: each read waits on Mulator until it is, up to readyWaitSeconds. */
  private async untilReady(
    phone: MulatorPhone,
    context?: LeaseLifecycleContext,
    deadline = Number.POSITIVE_INFINITY,
  ): Promise<MulatorPhone> {
    const by = Math.min(
      Date.now() + READY_WAIT_MS,
      context?.deadline ?? Number.POSITIVE_INFINITY,
      deadline,
    );
    let current = phone;
    for (;;) {
      if (current.state === 'ready') return current;
      if (ENDED_STATES.has(current.state)) {
        const why = current.failure_code ?? current.end_reason ?? current.state;
        throw new AppError(
          'COMMAND_FAILED',
          this.attached
            ? `The Mulator phone has ended (${why}).`
            : `Mulator's phone did not start (${why}).`,
          {
            mulatorPhoneId: current.id,
            ...(this.attached
              ? {
                  reason: CLOUD_ATTACHMENT_REASONS.sessionEnded.reason,
                  hint: 'Run agent-device disconnect, then connect again for a new phone.',
                }
              : current.failure_code === 'capacity_unavailable'
                ? { hint: 'No Mulator phone was free within 5 minutes, and nothing was charged; try again in a few minutes.' }
                : {}),
          },
        );
      }
      const left = by - Date.now();
      if (left <= 0) {
        throw new AppError(
          'COMMAND_FAILED',
          `Mulator's phone was not ready in time (${current.state}).`,
          { mulatorPhoneId: current.id },
        );
      }
      const wait = Math.max(1, Math.min(this.readyWaitSeconds, Math.floor(left / 1000)));
      current = await this.client.readPhone(current.id, context?.signal, wait);
    }
  }

  /**
   * Ends the lease's phone, or throws so the daemon keeps the release pending and retries it. An
   * attached phone is only let go of: its owner ends it.
   */
  private async release(lease: DeviceLease): Promise<Record<string, unknown> | undefined> {
    const session = this.sessions.get(lease.leaseId);
    this.beatReadAt.delete(lease.leaseId);
    if (this.attached) {
      this.sessions.delete(lease.leaseId);
      return session ? { mulatorPhoneId: session.phoneId } : undefined;
    }
    if (session) {
      await this.stopIfLive(session.phoneId);
      this.sessions.delete(lease.leaseId);
      return { mulatorPhoneId: session.phoneId };
    }
    // A lease this daemon lost track of (a restart): its phones carry the lease's label.
    if (lease.leaseProvider !== this.provider || !mulatorLeasePlatform(lease.backend))
      return undefined;
    const phones = (await this.client.phonesWithLabel(leaseLabel(lease.leaseId))).filter((p) =>
      LIVE_STATES.has(p.state),
    );
    for (const phone of phones) await this.stopIfLive(phone.id);
    return phones.length
      ? { mulatorPhoneId: phones[0]!.id, mulatorPhoneCount: phones.length }
      : undefined;
  }

  /** A lease's phone while it may be driven: an attached one only until its booking ends. */
  private liveSession(leaseId: string): MulatorSession | undefined {
    if (this.attached && Date.now() >= this.attached.endsAt) return undefined;
    return this.sessions.get(leaseId);
  }

  private sessionFor(device: DeviceInfo): MulatorSession | undefined {
    const parsed = readMulatorDeviceId(device.id);
    const session = parsed ? this.liveSession(parsed.leaseId) : undefined;
    return session && session.platform === parsed?.platform ? session : undefined;
  }
}

/** What the lease lifecycle reports: the phone, as Mulator names it, and the device it is. */
function allocationResult(session: MulatorSession): Record<string, unknown> {
  return {
    mulatorPhoneId: session.phoneId,
    providerSessionId: session.phoneId,
    device: session.device,
  };
}

/** Recovery and lifecycle calls arrive for one provider's lease; anything else is a routing bug. */
function checkMulatorLease(lease: DeviceLease, operation: 'recover' | 'release'): void {
  if (lease.leaseProvider === MULATOR_PROVIDER && mulatorLeasePlatform(lease.backend)) return;
  throw new AppError('UNSUPPORTED_OPERATION', `Mulator cannot ${operation} this lease.`, {
    leaseId: lease.leaseId,
    leaseProvider: lease.leaseProvider,
    leaseBackend: lease.backend,
  });
}

/** A lease asked of a runtime that is shutting down, or one the shutdown ended while its phone started. */
function runtimeShutDown(lease: DeviceLease): AppError {
  return new AppError(
    'SESSION_NOT_FOUND',
    `Cannot allocate Mulator lease '${lease.leaseId}': this runtime is shut down.`,
    { hint: 'Start the daemon again to allocate a Mulator phone.' },
  );
}

/** The allocation's error, naming the phone it may have left running. */
function phoneNotStopped(error: unknown, phone: string, stopError?: unknown): unknown {
  const details = {
    mulatorPhoneNotStopped: phone,
    ...(stopError === undefined
      ? {}
      : { stopError: stopError instanceof Error ? stopError.message : String(stopError) }),
  };
  if (error instanceof AppError) {
    error.details = { ...error.details, ...details };
    return error;
  }
  return new AppError(
    'COMMAND_FAILED',
    `The Mulator allocation failed and ${phone} could not be stopped; it stops by itself after 10 idle minutes.`,
    details,
    error,
  );
}

/** Mulator's request keys take [A-Za-z0-9_.:-]{8,128}; a lease id that does not fit is hashed. */
export function leaseRequestKey(leaseId: string): string {
  const key = `agent-device-lease-${leaseId}`;
  return /^[A-Za-z0-9_.:-]{8,128}$/.test(key) ? key : `agent-device-lease-${hash(leaseId)}`;
}

/** Mulator's labels take up to 64 of [A-Za-z0-9 ._:@-]. */
export function leaseLabel(leaseId: string): string {
  const label = `agent-device-${leaseId}`;
  return /^[A-Za-z0-9._:@-]{1,64}$/.test(label) ? label : `agent-device-${hash(leaseId)}`;
}

const hash = (value: string) => createHash('sha256').update(value).digest('hex').slice(0, 32);

const execFileAsync = promisify(execFile);

const IOS_ARCHIVES = /\.(zip|tar\.gz|tgz|ipa)$/i;
const ANDROID_ARCHIVES = /\.(apk|aab|zip)$/i;

/**
 * The file Mulator installs: on iOS a .zip, .tar.gz or .ipa as it is and a .app folder packed into a
 * .tar.gz; on Android an .apk, .aab or .zip as it is.
 */
async function packApp(
  platform: MulatorPlatform,
  installablePath: string,
  env: Readonly<Record<string, string | undefined>>,
): Promise<{ file: string; cleanup(): Promise<void> }> {
  const stat = await fs.promises.stat(installablePath).catch(() => undefined);
  if (!stat) throw new AppError('INVALID_ARGS', `No app at ${installablePath}.`);
  const name = path.basename(installablePath.replace(/\/$/, ''));
  if (platform === 'android') {
    if (stat.isFile() && ANDROID_ARCHIVES.test(installablePath))
      return { file: installablePath, cleanup: async () => {} };
    throw new AppError(
      'INVALID_ARGS',
      `${name} is not an .apk, .aab or .zip; Mulator's Android phones install those.`,
    );
  }
  if (stat.isFile()) {
    if (IOS_ARCHIVES.test(installablePath))
      return { file: installablePath, cleanup: async () => {} };
    throw new AppError(
      'INVALID_ARGS',
      `${name} is not a .app, .zip, .tar.gz or .ipa; Mulator's iPhones install a Simulator build.`,
    );
  }
  if (!/\.app$/.test(name)) throw new AppError('INVALID_ARGS', `${name} is not a .app.`);
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'agent-device-mulator-'));
  const cleanup = async () => await fs.promises.rm(dir, { recursive: true, force: true });
  const file = path.join(dir, 'app.tar.gz');
  const resolved = path.resolve(installablePath.replace(/\/$/, ''));
  try {
    await execFileAsync(
      'tar',
      ['-czf', file, '-C', path.dirname(resolved), path.basename(resolved)],
      { env: { ...env, COPYFILE_DISABLE: '1' } },
    );
  } catch (error) {
    await cleanup();
    throw new AppError(
      'COMMAND_FAILED',
      `Could not pack ${path.basename(resolved)} for Mulator.`,
      undefined,
      error,
    );
  }
  return { file, cleanup };
}
