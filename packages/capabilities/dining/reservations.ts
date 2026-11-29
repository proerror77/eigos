import { z } from 'zod';
import { Conflict, digest } from '../../core/identity.js';
import { readPrivateSourceFile } from '../../core/private-source.js';
import {
  diningBookingReceipt, diningMiniProgramCapabilities, diningMiniProgramSource, diningMiniProgramTerms,
  diningMiniProgramTestAttempt, diningMiniProgramTestLookup, diningMiniProgramTestRequest,
  diningReservationCancelInput, diningReservationConfirmInput,
  diningReservationData, diningReservationLegacyData, diningReservationRef, diningReservationType,
  diningWebQuery, diningWebSource, diningWebTerms,
  readDiningReservationV2Definition, submitDiningTestReservationV2Definition,
} from '../../ontology/dining-reservations.js';
import { canonicalTermsDigest } from '../../ontology/network-federation.js';
import type { Database, Sql } from '../../runtime/database.js';
import { ExternalOperations, UnknownExternalOperation } from '../../runtime/external-operations.js';
import type { FunctionContext, FunctionHandler, VersionedFunction } from '../../runtime/functions.js';
import { Metadata } from '../../runtime/metadata.js';
import { Objects } from '../../runtime/objects.js';
import { diningSandbox, diningSandboxOrigin } from './sandbox.js';
import { checkPublicDiningPage } from './public-booking.js';
import { askDiningPA, matchesMiniProgram, readDiningMiniProgramAvailability, resolveDiningMiniProgram } from './mini-program.js';

const MAX_APPROVAL_AGE_MS = 24 * 60 * 60 * 1000;
const MAX_APPROVAL_FUTURE_SKEW_MS = 60 * 1000;

function assertFreshApproval(approvedAtIso: string, nowMs = Date.now()) {
  const approvedMs = Date.parse(approvedAtIso);
  if (!Number.isFinite(approvedMs)) throw new Conflict('Approval approvedAt timestamp is invalid');
  if (approvedMs > nowMs + MAX_APPROVAL_FUTURE_SKEW_MS || nowMs - approvedMs > MAX_APPROVAL_AGE_MS) {
    throw new Conflict('Approval timestamp is stale or outside the permitted clock skew window');
  }
}

const timeZone = z.string().max(100).refine(zone => {
  try { new Intl.DateTimeFormat('en', { timeZone: zone }); return true; }
  catch { return false; }
});
const connection = z.strictObject({
  owner: z.string().min(1).max(200),
  restaurant: diningWebQuery.shape.restaurant,
  city: diningWebQuery.shape.city,
  timeZone,
  officialPage: z.url({ protocol: /^https$/ }).max(1000).optional(),
  sandboxOrigin: diningSandboxOrigin.optional(),
});
const normalize = (value: string) => value.normalize('NFKC').trim().toLowerCase();
const dayIn = (zone: string) => new Intl.DateTimeFormat('sv-SE', { timeZone: zone, dateStyle: 'short' }).format();

function match(terms: { restaurant: string; city: string }, binding: z.infer<typeof connection>) {
  return normalize(terms.restaurant) === normalize(binding.restaurant) && normalize(terms.city) === normalize(binding.city);
}

function createDiningReservationCore(db: Database, path?: string, miniPath?: string) {
  const effects = new ExternalOperations(db);
  async function resolve(owner: string) {
    if (!path) return;
    const read = async () => connection.parse(JSON.parse(await readPrivateSourceFile(path)));
    const binding = await read();
    if (binding.owner !== owner) return;
    const identity = digest(binding);
    return {
      ...binding, identity, channel: 'web' as const,
      async assertCurrent() {
        if (digest(await read()) !== identity) throw new Conflict('The original dining connection changed');
      },
    };
  }
  const resolveChannel = (owner: string, channel: 'web' | 'miniprogram') =>
    channel === 'miniprogram' ? resolveDiningMiniProgram(miniPath, owner) : resolve(owner);
  const sourceFor = (channel: 'web' | 'miniprogram') => channel === 'miniprogram' ? diningMiniProgramSource : diningWebSource;

  async function update(raw: Record<string, unknown>, context: FunctionContext, submit: boolean, legacy = false) {
    if (!context.edit || !context.assertDispatch || context.objects.model.scenario)
      throw new Conflict('Apply a formal test reservation Action');
    const parsedInput = submit && !legacy ? diningReservationConfirmInput.parse(raw) : diningReservationRef.parse(raw);
    const { reservation } = parsedInput, owner = context.principal.owner;
    if (reservation.type !== diningReservationType) throw new Conflict('Reference the original reservation');
    const read = async (objects: Pick<Objects, 'read'>) => {
      const props = (await objects.read(reservation)).properties;
      return legacy ? diningReservationLegacyData.parse(props) : diningReservationData.parse(props);
    };
    const record = await read(context.objects), binding = await resolveChannel(owner, record.channel);
    if (!legacy) {
      const v2Record = record as z.infer<typeof diningReservationData>;
      if (v2Record.state === 'canceled') throw new Conflict('Canceled dining reservations cannot be submitted or refreshed');
      if (canonicalTermsDigest(v2Record.terms) !== v2Record.termsDigest) {
        throw new Conflict('Stored dining reservation termsDigest does not match terms');
      }
      if (submit) {
        const { approval } = parsedInput as z.infer<typeof diningReservationConfirmInput>;
        if (approval.termsDigest !== v2Record.termsDigest) {
          throw new Conflict('Approval termsDigest does not match the prepared dining reservation terms');
        }
        assertFreshApproval(approval.approvedAt);
      }
    }
    context.objects.access.source(context.objects.model, sourceFor(record.channel));
    if (!binding || record.binding !== binding.identity || !match(record.terms, binding))
      throw new Conflict('The original test merchant connection is unavailable');

    const scope = { binding: binding.identity, reservation, terms: record.terms, channel: record.channel };
    const original = new Objects(db, context.objects.model, context.objects.access);
    const guard = async (client: Sql) => {
      await context.assertDispatch!(client);
      context.objects.access.source(context.objects.model, sourceFor(record.channel));
      await binding.assertCurrent();
      const current = await read(new Objects(db, original.model, original.access, client));
      if (current.state === 'canceled') throw new Conflict('Canceled dining reservations cannot be submitted or refreshed');
      if (current.binding !== record.binding || digest(current.terms) !== digest(record.terms))
        throw new Conflict('The original reservation terms changed');
    };
    const origin = { taskId: context.taskId, requestId: context.operationId };
    const checkDate = () => {
      if (record.terms.date < dayIn(binding.timeZone)) throw new Conflict('The requested date has passed');
    };
    type Receipt = z.infer<typeof diningBookingReceipt>;

    const originalReceipt = async () => {
      try {
        return await effects.recover<Receipt>(owner, reservation.id, scope, original);
      } catch (error) {
        if (!(error instanceof UnknownExternalOperation)) throw error;
        return undefined;
      }
    };
    let receipt = record.receipt ?? await originalReceipt();
    if (!receipt && !submit && !await effects.inspect(owner, reservation.id))
      throw new Conflict('The reservation has no original submission to look up');

    if (!receipt && binding.channel === 'web') {
      if (!binding.sandboxOrigin) throw new Conflict('A loopback test merchant is required');
      const sandbox = diningSandbox(binding.sandboxOrigin, binding.timeZone);
      if (submit && !await effects.inspect(owner, reservation.id)) {
        try {
          receipt = await sandbox.submit(record.terms, reservation.id, context.signal, send => effects.run(
            owner, reservation.id, scope, async client => { await guard(client); checkDate(); },
            async () => { await context.assertCurrent?.(); await binding.assertCurrent(); return send(); },
            original, origin,
          ));
        } catch (error) {
          if (!(error instanceof UnknownExternalOperation)) throw error;
        }
      }
      receipt ??= await effects.reconcile(owner, reservation.id, scope, guard, async () => {
        try { return await sandbox.lookup(record.terms, reservation.id, context.signal); }
        catch { context.signal.throwIfAborted(); return undefined; }
      }, original);
    }

    if (!receipt && binding.channel === 'miniprogram') {
      const terms = diningMiniProgramTerms.parse(record.terms);
      if (!binding.testId || !matchesMiniProgram(terms, binding)) throw new Conflict('A matching PA test merchant is required');
      const input = diningMiniProgramTestRequest.parse({
        environment: 'synthetic', testId: binding.testId, reference: reservation.id, terms,
      });
      if (submit) {
        try {
          // An existing PA request on this task resumes; a second task cannot publish a second submit request.
          await askDiningPA(context, diningMiniProgramCapabilities.submitTest, input, diningMiniProgramTestAttempt,
            reservation.id, async client => {
              await guard(client);
              checkDate();
              await effects.claimDispatch(client, owner, reservation.id, scope, original, origin);
            });
        } catch (error) {
          if (!(error instanceof UnknownExternalOperation)) throw error;
        }
      }
      receipt = await effects.reconcile(owner, reservation.id, scope, guard, async () => {
        const reply = await askDiningPA(context, diningMiniProgramCapabilities.lookupTest, input, diningMiniProgramTestLookup, context.operationId);
        const result = diningMiniProgramTestLookup.parse(reply.response);
        if (result.status === 'unresolved') return;
        const { bookingId: _bookingId, reference, observedAt, verifiedBy, evidence: _evidence, ...observed } = result.receipt;
        const timestamp = Date.parse(observedAt), now = Date.now();
        if (reference === reservation.id && digest(observed) === digest(terms) && verifiedBy === 'original-order-lookup'
          && timestamp >= reply.requestedAt.getTime() - 5000 && timestamp <= now + 5000 && now - timestamp <= 300000)
          return result.receipt;
      }, original);
    }

    return context.edit(reservation, async graph => {
      const latest = await graph.read(reservation);
      if (legacy) {
        const current = diningReservationLegacyData.parse(latest.properties);
        if (current.binding !== record.binding || digest(current.terms) !== digest(record.terms))
          throw new Conflict('The original reservation terms changed');
        if (current.state === 'confirmed' || (!receipt && current.state === 'unknown')) return;
        await graph.edit(reservation, latest.revision, {
          state: receipt ? 'confirmed' : 'unknown',
          receipt: receipt ?? null,
        });
        return;
      }
      const current = diningReservationData.parse(latest.properties);
      if (current.binding !== record.binding || digest(current.terms) !== digest(record.terms))
        throw new Conflict('The original reservation terms changed');
      if (current.state === 'confirmed' || current.state === 'canceled' || (!receipt && current.state === 'unknown')) return;
      const nextReceipts = receipt
        ? [
            ...current.receipts,
            {
              step: 'confirm' as const,
              merchantRef: receipt.bookingId,
              termsDigest: current.termsDigest,
              observedAt: receipt.observedAt,
              evidence: 'synthetic' as const,
            },
          ]
        : current.receipts;
      await graph.edit(reservation, latest.revision, {
        state: receipt ? 'confirmed' : 'unknown',
        receipt: receipt ?? null,
        receipts: nextReceipts,
      });
    });
  }

  async function cancel(raw: Record<string, unknown>, context: FunctionContext) {
    if (!context.edit || !context.assertDispatch || context.objects.model.scenario)
      throw new Conflict('Apply a formal test reservation cancellation Action');
    const { reservation } = diningReservationCancelInput.parse(raw);
    const owner = context.principal.owner;
    if (reservation.type !== diningReservationType) throw new Conflict('Reference the original reservation');
    const preRead = diningReservationData.parse((await context.objects.read(reservation)).properties);
    context.objects.access.source(context.objects.model, sourceFor(preRead.channel));
    const binding = await resolveChannel(owner, preRead.channel);
    if (!binding || preRead.binding !== binding.identity || !match(preRead.terms, binding))
      throw new Conflict('The original test merchant connection is unavailable');
    if (preRead.state === 'offered' && await effects.inspect(owner, reservation.id)) {
      throw new Conflict('Reconcile an in-flight dining reservation before canceling');
    }
    return context.edit(reservation, async graph => {
      await context.assertDispatch!(graph.client);
      context.objects.access.source(context.objects.model, sourceFor(preRead.channel));
      await binding.assertCurrent();
      const latest = await graph.read(reservation), current = diningReservationData.parse(latest.properties);
      if (current.state === 'canceled') return;
      if (current.state === 'unknown') throw new Conflict('Reconcile an unknown reservation before canceling');
      if (current.state === 'offered' && await effects.inspect(owner, reservation.id)) {
        throw new Conflict('Reconcile an in-flight dining reservation before canceling');
      }
      await graph.edit(reservation, latest.revision, {
        state: 'canceled',
        receipts: [
          ...current.receipts,
          {
            step: 'cancel' as const,
            merchantRef: current.receipt?.bookingId ?? reservation.id,
            termsDigest: current.termsDigest,
            observedAt: new Date().toISOString(),
            evidence: 'synthetic' as const,
          },
        ],
      });
    });
  }

  const prepare = (channel: 'web' | 'miniprogram'): FunctionHandler => async (raw, context) => {
    if (!context.edit || context.objects.model.scenario || !context.operationId)
      throw new Conflict('Apply a formal test reservation Action');
    const binding = await resolveChannel(context.principal.owner, channel);
    const terms = (channel === 'web' ? diningWebTerms : diningMiniProgramTerms).parse(raw);
    if (!binding || !match(terms, binding) || (binding.channel === 'web' ? !binding.sandboxOrigin :
      !binding.testId || !matchesMiniProgram(diningMiniProgramTerms.parse(terms), binding)))
      throw new Conflict('A matching test merchant is required');
    if (terms.date < dayIn(binding.timeZone)) throw new Conflict('Choose a current or future test date');
    const reservation = { type: diningReservationType, id: digest([context.principal.owner, context.operationId, diningReservationType]) };
    const tDigest = canonicalTermsDigest(terms);
    return context.edit(reservation, async graph => {
      await binding.assertCurrent();
      await graph.create(reservation, diningReservationData.parse({
        id: reservation.id, name: terms.restaurant, terms,
        restaurant: terms.restaurant, city: terms.city,
        ...('branch' in terms && terms.branch ? { branch: terms.branch } : {}),
        date: terms.date, time: terms.time, partySize: terms.partySize,
        termsDigest: tDigest, receipts: [],
        environment: 'synthetic', channel, binding: binding.identity,
        state: 'offered', receipt: null,
      }));
    });
  };

  const readV2: FunctionHandler = async (raw, context) => {
    const { reservation } = diningReservationRef.parse(raw);
    if (reservation.type !== diningReservationType) throw new Conflict('Reference a dining reservation');
    const { binding: _binding, ...record } = diningReservationData.parse((await context.objects.read(reservation)).properties);
    return record;
  };

  const readLegacy: FunctionHandler = async (raw, context) => {
    const { reservation } = diningReservationRef.parse(raw);
    if (reservation.type !== diningReservationType) throw new Conflict('Reference a dining reservation');
    const { binding: _binding, ...record } = diningReservationLegacyData.parse((await context.objects.read(reservation)).properties);
    return record;
  };

  return {
    functions: new Map<string, FunctionHandler>([
      ['readDiningWebAvailability', async (raw, context) => {
        const query = diningWebQuery.parse(raw), binding = await resolve(context.principal.owner);
        if (!binding?.officialPage || !match(query, binding)) return { status: 'unavailable', reason: 'venue-not-connected' };
        const today = dayIn(binding.timeZone);
        const days = (Date.parse(query.date) - Date.parse(today)) / 86400000;
        if (days < 0 || days > 60) return { status: 'unavailable', reason: 'date-out-of-range' };
        try {
          const observed = await checkPublicDiningPage(binding.officialPage, binding.timeZone, query, context.signal);
          await binding.assertCurrent();
          return { ...query, ...observed, status: 'observed', evidence: 'live', timeZone: binding.timeZone, observedAt: new Date().toISOString() };
        } catch {
          context.signal.throwIfAborted();
          return { status: 'unavailable', reason: 'page-unavailable' };
        }
      }],
      ['readDiningMiniProgramAvailability', (raw, context) => readDiningMiniProgramAvailability(miniPath, raw, context)],
      ['prepareDiningTestReservation', prepare('web')],
      ['prepareDiningMiniProgramTestReservation', prepare('miniprogram')],
      ['submitDiningTestReservation', (raw, context) => update(raw, context, true, true)],
      ['cancelDiningTestReservation', (raw, context) => cancel(raw, context)],
      ['refreshDiningTestReservation', (raw, context) => update(raw, context, false)],
      ['readDiningReservation', readLegacy],
    ]),
    v2Submit: ((raw, context) => update(raw, context, true, false)) as FunctionHandler,
    v2Read: readV2,
  };
}

export function diningReservationFunctions(db: Database, path?: string, miniPath?: string): ReadonlyMap<string, FunctionHandler> {
  return createDiningReservationCore(db, path, miniPath).functions;
}

/** Versioned v2.0.0 NetTableReservation dining handlers (coexists with historical v50 unversioned contracts). */
export function diningReservationV2Versions(db: Database, path?: string, miniPath?: string): VersionedFunction[] {
  const core = createDiningReservationCore(db, path, miniPath);
  return [
    {
      definition: submitDiningTestReservationV2Definition,
      implementationId: 'eigos.dining.submitDiningTestReservation@2.0.0',
      handler: core.v2Submit,
    },
    {
      definition: readDiningReservationV2Definition,
      implementationId: 'eigos.dining.readDiningReservation@2.0.0',
      handler: core.v2Read,
    },
  ];
}

/**
 * Idempotent v53 -> v54 DiningReservation data upgrade:
 * migrates legacy `state: 'prepared'` rows to `'offered'` and backfills top-level NetTableReservation
 * fields (`restaurant`, `city`, `branch`, `date`, `time`, `partySize`, `termsDigest`, `receipts`).
 */
export async function upgradeDiningReservations(db: Database, ontology: string): Promise<number> {
  const s = db.schema;
  return db.transaction(async client => {
    await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [db.lockKey('publication', ontology)], client);
    if (!(await db.query(`SELECT 1 FROM ${s}.ontology WHERE id=$1`, [ontology], client)).rowCount) return 0;
    const model = await new Metadata(db, ontology).active(ontology, client);
    if (!model.objects.has(diningReservationType)) return 0;
    const legacy = await db.query<{ owner: string; id: string; properties: Record<string, unknown> }>(
      `SELECT owner, id, properties FROM ${s}.objects
        WHERE projection=$1 AND type=$2
          AND (properties->>'state'='prepared' OR NOT (properties ? 'termsDigest') OR NOT (properties ? 'receipts'))
        ORDER BY owner, id`,
      [model.projection, diningReservationType],
      client,
    );
    let upgraded = 0;
    for (const row of legacy.rows) {
      const props = { ...row.properties };
      const terms = props.terms as Record<string, unknown> | undefined;
      if (!terms || typeof terms !== 'object') continue;
      const tDigest = typeof props.termsDigest === 'string' && /^[a-f0-9]{64}$/.test(props.termsDigest)
        ? props.termsDigest
        : canonicalTermsDigest(terms);
      if (props.state === 'prepared') props.state = 'offered';
      props.termsDigest = tDigest;
      if (props.restaurant === undefined && terms.restaurant !== undefined) props.restaurant = terms.restaurant;
      if (props.city === undefined && terms.city !== undefined) props.city = terms.city;
      if (props.branch === undefined && terms.branch !== undefined) props.branch = terms.branch;
      if (props.date === undefined && terms.date !== undefined) props.date = terms.date;
      if (props.time === undefined && terms.time !== undefined) props.time = terms.time;
      if (props.partySize === undefined && terms.partySize !== undefined) props.partySize = terms.partySize;
      if (!Array.isArray(props.receipts)) {
        const existingReceipt = props.receipt as { bookingId?: string; observedAt?: string } | null | undefined;
        props.receipts = existingReceipt?.bookingId && existingReceipt?.observedAt
          ? [{
              step: 'confirm',
              merchantRef: existingReceipt.bookingId,
              termsDigest: tDigest,
              observedAt: existingReceipt.observedAt,
              evidence: 'synthetic',
            }]
          : [];
      }
      await db.setOwner(client, row.owner);
      await db.query(
        `UPDATE ${s}.objects SET properties=$4::jsonb WHERE projection=$1 AND owner=$2 AND type=$3 AND id=$5`,
        [model.projection, row.owner, diningReservationType, JSON.stringify(props), row.id],
        client,
      );
      upgraded++;
    }
    return upgraded;
  });
}
