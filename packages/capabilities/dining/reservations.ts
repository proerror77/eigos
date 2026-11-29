import { z } from 'zod';
import { Conflict, digest } from '../../core/identity.js';
import { readPrivateSourceFile } from '../../core/private-source.js';
import {
  diningBookingReceipt, diningCommitmentReceipt, diningMiniProgramCapabilities, diningMiniProgramSource,
  diningMiniProgramTerms, diningMiniProgramTestAttempt, diningMiniProgramTestCancelRequest,
  diningMiniProgramTestLookup, diningMiniProgramTestRequest, diningPrepareMiniProgramInput,
  diningPrepareWebInput, diningReservationCancelInput, diningReservationData, diningReservationReadResult,
  diningReservationRef, diningReservationSubmitInput, diningReservationTerms, diningReservationType,
  diningReservationVenueLink, diningReservationVisitLink, diningWebQuery, diningWebSource, diningWebTerms,
} from '../../ontology/dining-reservations.js';
import {
  restaurantVenueRecord, restaurantVenueType, restaurantVisitRecord, restaurantVisitType,
} from '../../ontology/restaurant-services.js';
import type { ObjectRef } from '../../ontology/schema.js';
import type { Database, Sql } from '../../runtime/database.js';
import { ExternalOperations, UnknownExternalOperation } from '../../runtime/external-operations.js';
import type { FunctionContext, FunctionHandler } from '../../runtime/functions.js';
import { Objects } from '../../runtime/objects.js';
import { diningSandbox, diningSandboxOrigin, type DiningTerms } from './sandbox.js';
import { checkPublicDiningPage } from './public-booking.js';
import { askDiningPA, matchesMiniProgram, readDiningMiniProgramAvailability, resolveDiningMiniProgram } from './mini-program.js';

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

type Reservation = z.infer<typeof diningReservationData>;
type Receipt = z.infer<typeof diningBookingReceipt>;

function match(terms: { restaurant: string; city: string }, binding: z.infer<typeof connection>) {
  return normalize(terms.restaurant) === normalize(binding.restaurant) && normalize(terms.city) === normalize(binding.city);
}

function extractTerms(record: Reservation): DiningTerms {
  return diningReservationTerms.parse({
    restaurant: record.restaurant,
    city: record.city,
    ...(record.branch ? { branch: record.branch } : {}),
    date: record.date,
    time: record.time,
    partySize: record.partySize,
    ...(record.seating ? { seating: record.seating } : {}),
  });
}

function computeTermsDigest(terms: DiningTerms, channel: 'web' | 'miniprogram', bindingIdentity: string) {
  return digest([terms, channel, bindingIdentity]);
}

const confirmKey = (reservationId: string) => reservationId;
const cancelKey = (reservationId: string) => digest([diningReservationType, reservationId, 'cancel']);

export function diningReservationFunctions(db: Database, path?: string, miniPath?: string): ReadonlyMap<string, FunctionHandler> {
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

  async function runStep(raw: Record<string, unknown>, context: FunctionContext, mode: 'confirm' | 'cancel' | 'reconcile') {
    if (!context.edit || !context.assertDispatch || context.objects.model.scenario)
      throw new Conflict('Apply a formal test reservation Action');
    const confirmInput = mode === 'confirm' ? diningReservationSubmitInput.parse(raw) : undefined;
    const cancelInput = mode === 'cancel' ? diningReservationCancelInput.parse(raw) : undefined;
    const reservation = confirmInput?.reservation ?? cancelInput?.reservation ?? diningReservationRef.parse(raw).reservation;
    const owner = context.principal.owner;
    if (reservation.type !== diningReservationType) throw new Conflict('Reference the original reservation');
    const read = async (objects: Pick<Objects, 'read'>) => diningReservationData.parse((await objects.read(reservation)).properties);
    const record = await read(context.objects);
    const terms = extractTerms(record);
    if (record.termsDigest !== computeTermsDigest(terms, record.channel, record.binding))
      throw new Conflict('The original reservation terms digest does not match');
    const binding = await resolveChannel(owner, record.channel);
    context.objects.access.source(context.objects.model, sourceFor(record.channel));
    if (!binding || record.binding !== binding.identity || !match(terms, binding))
      throw new Conflict('The original test merchant connection is unavailable');

    const cKey = confirmKey(reservation.id), xKey = cancelKey(reservation.id);
    const hasCancelAttempt = Boolean(await effects.inspect(owner, xKey));
    const hasConfirmAttempt = Boolean(await effects.inspect(owner, cKey));
    const step: 'confirm' | 'cancel' = mode === 'reconcile' ? (hasCancelAttempt ? 'cancel' : 'confirm') : mode;
    const opKey = step === 'confirm' ? cKey : xKey;
    const expectedStatus: 'confirmed' | 'canceled' = step === 'confirm' ? 'confirmed' : 'canceled';

    if (step === 'confirm') {
      if (record.state === 'canceled' || hasCancelAttempt)
        throw new Conflict('The original reservation was canceled');
      if (confirmInput) {
        const approvedAt = Date.parse(confirmInput.approval.approvedAt);
        if (confirmInput.approval.termsDigest !== record.termsDigest ||
            approvedAt > Date.now() + 5000 || Date.now() - approvedAt > 5 * 60 * 1000)
          throw new Conflict('Confirm the current exact dining reservation terms');
        if (!hasConfirmAttempt && (record.state === 'expired' ||
            (record.expiresAt !== undefined && Date.parse(record.expiresAt) <= Date.now())))
          throw new Conflict('The reservation offer has expired');
      }
    } else if (mode === 'cancel' && record.state !== 'canceled' && !hasCancelAttempt &&
        (record.state !== 'confirmed' || !record.bookingId)) {
      throw new Conflict('Confirm or reconcile the original reservation before cancellation');
    }

    const scope = step === 'confirm'
      ? { binding: binding.identity, reservation, terms, channel: record.channel }
      : { step: 'cancel', binding: binding.identity, reservation, terms, channel: record.channel, bookingId: record.bookingId };
    const original = new Objects(db, context.objects.model, context.objects.access);
    const guard = async (client: Sql) => {
      await context.assertDispatch!(client);
      context.objects.access.source(context.objects.model, sourceFor(record.channel));
      await binding.assertCurrent();
      const current = await read(new Objects(db, original.model, original.access, client));
      if (current.binding !== record.binding || current.termsDigest !== record.termsDigest)
        throw new Conflict('The original reservation terms changed');
      if (step === 'cancel' && mode === 'cancel' && !hasCancelAttempt &&
          (current.state !== 'confirmed' || current.bookingId !== record.bookingId))
        throw new Conflict('The original reservation state changed before cancellation');
    };
    const origin = { taskId: context.taskId, requestId: context.operationId };
    const checkDate = () => {
      if (terms.date < dayIn(binding.timeZone)) throw new Conflict('The requested date has passed');
    };

    const originalReceipt = async () => {
      try {
        return await effects.recover<Receipt>(owner, opKey, scope, original);
      } catch (error) {
        if (!(error instanceof UnknownExternalOperation)) throw error;
        return undefined;
      }
    };
    const alreadySettled = step === 'confirm' ? record.state === 'confirmed' : record.state === 'canceled';
    let receipt: Receipt | undefined = alreadySettled ? undefined : await originalReceipt();
    if (!alreadySettled && !receipt && mode === 'reconcile' && !await effects.inspect(owner, opKey))
      throw new Conflict('The reservation has no original submission to look up');

    if (!alreadySettled && !receipt && binding.channel === 'web') {
      if (!binding.sandboxOrigin) throw new Conflict('A loopback test merchant is required');
      const sandbox = diningSandbox(binding.sandboxOrigin, binding.timeZone);
      if (mode === 'confirm' && !await effects.inspect(owner, opKey)) {
        try {
          receipt = await sandbox.submit(terms, reservation.id, context.signal, send => effects.run(
            owner, opKey, scope, async client => { await guard(client); checkDate(); },
            async () => { await context.assertCurrent?.(); await binding.assertCurrent(); return send(); },
            original, origin,
          ));
        } catch (error) {
          if (!(error instanceof UnknownExternalOperation)) throw error;
        }
      } else if (mode === 'cancel' && !await effects.inspect(owner, opKey)) {
        try {
          receipt = await sandbox.cancel(terms, reservation.id, cancelInput!.reason, context.signal, send => effects.run(
            owner, opKey, scope, guard,
            async () => { await context.assertCurrent?.(); await binding.assertCurrent(); return send(); },
            original, origin,
          ));
        } catch (error) {
          if (!(error instanceof UnknownExternalOperation)) throw error;
        }
      }
      receipt ??= await effects.reconcile(owner, opKey, scope, guard, async () => {
        try { return await sandbox.lookup(terms, reservation.id, context.signal, expectedStatus); }
        catch { context.signal.throwIfAborted(); return undefined; }
      }, original);
    }

    if (!alreadySettled && !receipt && binding.channel === 'miniprogram') {
      const miniTerms = diningMiniProgramTerms.parse(terms);
      if (!binding.testId || !matchesMiniProgram(miniTerms, binding)) throw new Conflict('A matching PA test merchant is required');
      const input = diningMiniProgramTestRequest.parse({
        environment: 'synthetic', testId: binding.testId, reference: reservation.id, terms: miniTerms,
      });
      if (mode === 'confirm') {
        try {
          // An existing PA request on this task resumes; a second task cannot publish a second submit request.
          await askDiningPA(context, diningMiniProgramCapabilities.submitTest, input, diningMiniProgramTestAttempt,
            opKey, async client => {
              await guard(client);
              checkDate();
              await effects.claimDispatch(client, owner, opKey, scope, original, origin);
            });
        } catch (error) {
          if (!(error instanceof UnknownExternalOperation)) throw error;
        }
      } else if (mode === 'cancel') {
        const cancelPayload = diningMiniProgramTestCancelRequest.parse({ ...input, reason: cancelInput!.reason });
        try {
          await askDiningPA(context, diningMiniProgramCapabilities.cancelTest, cancelPayload, diningMiniProgramTestAttempt,
            opKey, async client => {
              await guard(client);
              await effects.claimDispatch(client, owner, opKey, scope, original, origin);
            });
        } catch (error) {
          if (!(error instanceof UnknownExternalOperation)) throw error;
        }
      }
      receipt = await effects.reconcile(owner, opKey, scope, guard, async () => {
        const reply = await askDiningPA(context, diningMiniProgramCapabilities.lookupTest, input, diningMiniProgramTestLookup, context.operationId);
        const result = diningMiniProgramTestLookup.parse(reply.response);
        if (result.status === 'unresolved') return;
        const { bookingId: _bookingId, reference, status, observedAt, verifiedBy, evidence: _evidence, ...observed } = result.receipt;
        const timestamp = Date.parse(observedAt), now = Date.now();
        if (reference === reservation.id && (status ?? 'confirmed') === expectedStatus &&
            digest(observed) === digest(miniTerms) && verifiedBy === 'original-order-lookup' &&
            timestamp >= reply.requestedAt.getTime() - 5000 && timestamp <= now + 5000 && now - timestamp <= 300000)
          return result.receipt;
      }, original);
    }

    return context.edit(reservation, async graph => {
      const latest = await graph.read(reservation), current = diningReservationData.parse(latest.properties);
      if (current.binding !== record.binding || current.termsDigest !== record.termsDigest)
        throw new Conflict('The original reservation terms changed');
      if (step === 'confirm') {
        if (current.state === 'confirmed' || current.state === 'canceled' || (!receipt && current.state === 'unknown')) return;
        if (receipt) {
          const entry = diningCommitmentReceipt.parse({
            step: 'confirm', merchantRef: receipt.bookingId, termsDigest: current.termsDigest,
            observedAt: receipt.observedAt, evidence: 'synthetic',
          });
          await graph.edit(reservation, latest.revision, {
            state: 'confirmed', bookingId: receipt.bookingId, verifiedBy: receipt.verifiedBy,
            receipts: [...current.receipts, entry],
          });
        } else {
          await graph.edit(reservation, latest.revision, { state: 'unknown' });
        }
      } else {
        if (current.state === 'canceled' || (!receipt && current.state === 'unknown')) return;
        if (receipt) {
          const entry = diningCommitmentReceipt.parse({
            step: 'cancel', merchantRef: receipt.bookingId, termsDigest: current.termsDigest,
            observedAt: receipt.observedAt, evidence: 'synthetic',
          });
          await graph.edit(reservation, latest.revision, {
            state: 'canceled', receipts: [...current.receipts, entry],
          });
        } else {
          await graph.edit(reservation, latest.revision, { state: 'unknown' });
        }
      }
    });
  }

  const prepare = (channel: 'web' | 'miniprogram'): FunctionHandler => async (raw, context) => {
    if (!context.edit || context.objects.model.scenario || !context.operationId)
      throw new Conflict('Apply a formal test reservation Action');
    const binding = await resolveChannel(context.principal.owner, channel);
    const parsed = (channel === 'web' ? diningPrepareWebInput : diningPrepareMiniProgramInput).parse(raw);
    const { venue: requestedVenue, visit: requestedVisit, ...rawTerms } = parsed;
    const terms = (channel === 'web' ? diningWebTerms : diningMiniProgramTerms).parse(rawTerms);
    if (!binding || !match(terms, binding) || (binding.channel === 'web' ? !binding.sandboxOrigin :
      !binding.testId || !matchesMiniProgram(diningMiniProgramTerms.parse(terms), binding)))
      throw new Conflict('A matching test merchant is required');
    if (terms.date < dayIn(binding.timeZone)) throw new Conflict('Choose a current or future test date');

    let linkedVisit: { ref: ObjectRef; revision: number } | undefined;
    let linkedVenue: { ref: ObjectRef; revision: number } | undefined;
    if (requestedVisit) {
      if (requestedVisit.type !== restaurantVisitType) throw new Conflict('Reference a RestaurantVisitOption');
      const visitRow = await context.objects.read(requestedVisit);
      const visit = restaurantVisitRecord.parse(visitRow.properties);
      if (visit.date !== terms.date || visit.partySize !== terms.partySize)
        throw new Conflict('The selected visit option does not match the requested reservation terms');
      const [visitVenue] = await context.objects.follow(requestedVisit, 'venue');
      if (!visitVenue) throw new Conflict('The selected visit option has no linked venue');
      if (requestedVenue && (requestedVenue.type !== visitVenue.ref.type || requestedVenue.id !== visitVenue.ref.id))
        throw new Conflict('The selected venue differs from the visit option venue');
      linkedVisit = { ref: visitRow.ref, revision: visitRow.revision };
      linkedVenue = { ref: visitVenue.ref, revision: visitVenue.revision };
    } else if (requestedVenue) {
      if (requestedVenue.type !== restaurantVenueType) throw new Conflict('Reference a RestaurantSourceVenue');
      const venueRow = await context.objects.read(requestedVenue);
      linkedVenue = { ref: venueRow.ref, revision: venueRow.revision };
    }
    if (linkedVenue) {
      const venue = restaurantVenueRecord.parse((await context.objects.read(linkedVenue.ref)).properties);
      const termsBranch = 'branch' in terms && typeof terms.branch === 'string' ? terms.branch : undefined;
      if (normalize(venue.name) !== normalize(terms.restaurant) || normalize(venue.city) !== normalize(terms.city) ||
          (termsBranch && venue.branch && normalize(venue.branch) !== normalize(termsBranch)))
        throw new Conflict('The selected venue does not match the requested reservation terms');
    }

    const reservation = { type: diningReservationType, id: digest([context.principal.owner, context.operationId, diningReservationType]) };
    const termsDigest = computeTermsDigest(terms, channel, binding.identity);
    const expiresAt = new Date(Date.now() + 15 * 60 * 1000).toISOString();
    return context.edit(reservation, async graph => {
      await binding.assertCurrent();
      if (linkedVisit && (await graph.read(linkedVisit.ref)).revision !== linkedVisit.revision)
        throw new Conflict('The selected visit option changed during preparation');
      if (linkedVenue && (await graph.read(linkedVenue.ref)).revision !== linkedVenue.revision)
        throw new Conflict('The selected venue changed during preparation');
      await graph.create(reservation, diningReservationData.parse({
        id: reservation.id, name: terms.restaurant, ...terms, termsDigest, expiresAt,
        environment: 'synthetic', channel, binding: binding.identity, state: 'offered', receipts: [],
      }));
      const links = [
        ...(linkedVenue ? [{ type: diningReservationVenueLink, from: reservation, to: linkedVenue.ref }] : []),
        ...(linkedVisit ? [{ type: diningReservationVisitLink, from: reservation, to: linkedVisit.ref }] : []),
      ];
      if (links.length) await graph.linkBatch(links);
    });
  };
  return new Map<string, FunctionHandler>([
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
    ['submitDiningTestReservation', (raw, context) => runStep(raw, context, 'confirm')],
    ['cancelDiningTestReservation', (raw, context) => runStep(raw, context, 'cancel')],
    ['refreshDiningTestReservation', (raw, context) => runStep(raw, context, 'reconcile')],
    ['readDiningReservation', async (raw, context) => {
      const { reservation } = diningReservationRef.parse(raw);
      if (reservation.type !== diningReservationType) throw new Conflict('Reference a dining reservation');
      const { binding: _binding, ...record } = diningReservationData.parse((await context.objects.read(reservation)).properties);
      const [venues, visits] = await Promise.all([
        context.objects.follow(reservation, 'venue'),
        context.objects.follow(reservation, 'visit'),
      ]);
      return diningReservationReadResult.parse({
        ...record,
        ...(venues[0] ? { venue: venues[0].ref } : {}),
        ...(visits[0] ? { visit: visits[0].ref } : {}),
      });
    }],
  ]);
}
