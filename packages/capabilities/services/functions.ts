import { z } from 'zod';
import { Conflict, InvalidInput, NotFound, SourceReadFailure, digest } from '../../core/identity.js';
import { objectRefSchema, type ObjectRef } from '../../ontology/schema.js';
import { marketplaceComparisonType, marketplaceOfferType, marketplaceServiceCatalog, searchLinkRole, serviceCatalog, travelOfferSearchType, travelOfferSources } from '../../ontology/services.js';
import {
  attachServiceInput,
  marketplaceComparisonInput,
  marketplaceComparisonOutcomes,
  marketplaceObservation,
  readMarketplaceComparisonInput,
  readServiceInput,
  readServiceSearchPagesInput,
  readTravelOfferSearchInput,
  travelOfferSearchInput,
  travelOfferSearchOutcomes,
  serviceObservation,
  lumaPAResponse,
  json,
  type ServiceName,
} from '../../ontology/service-contracts.js';
import type { FunctionHandler, FunctionContext } from '../../runtime/functions.js';
import type { SourceProjection, Sources } from '../../runtime/sources.js';
import { ServiceAuthorizationRequired, type ServiceResolver } from './sources.js';
import { PARequests } from '../../runtime/pa.js';
import { PermissionDenied } from '../../runtime/access.js';
import type { Database } from '../../runtime/database.js';
import { Objects } from '../../runtime/objects.js';
import { compareMarketplacePrices } from '../marketplace/comparison.js';

function marketplaceSourceFailure(error: unknown, signal: AbortSignal) {
  signal.throwIfAborted();
  return error instanceof PermissionDenied || error instanceof ServiceAuthorizationRequired
    ? 'authorization_required' as const : 'unavailable' as const;
}

async function currentSource(resolve: ServiceResolver, owner: string, provider: ServiceName) {
  try {
    return await resolve(owner, provider);
  } catch (error) {
    if (error instanceof ServiceAuthorizationRequired) {
      if (provider === 'Luma') return;
      if (provider === 'Taobao' || provider === 'JD') throw new PermissionDenied(error.message);
    }
    throw error;
  }
}
export async function assertServiceAuthority(
  resolve: ServiceResolver,
  owner: string,
  provider: ServiceName,
  bindingId?: string,
) {
  const source = await currentSource(resolve, owner, provider);
  if (source && bindingId && source.bindingId !== bindingId) throw new Conflict('Service source account changed');
  if (!source && bindingId && !/^pa-[a-f0-9]{64}$/.test(bindingId))
    throw new Conflict('The previous service connection is unavailable; obtain a new PA observation');
  await source?.assertCurrent();
}

export async function currentService(objects: FunctionContext['objects'], ref: ObjectRef, expectedSource?: ObjectRef, now = Date.now()) {
  if (!objects.model.implements(ref.type, 'ServiceOffering')) throw new Conflict('A ServiceOffering is required');
  const item = await objects.read(ref),
    p = item.properties;
  if (
    ['nativeId', 'bindingId', 'provider', 'observedAt', 'expiresAt', 'evidence'].some(
      (field) => typeof p[field] !== 'string',
    )
  )
    throw new Conflict('Required service provenance is unavailable');
  objects.access.source(objects.model, String(p.provider));
  const source = await objects.follow(ref, 'source', 'ServiceOffering');
  const mapping = [...objects.model.sources.values()].filter((item) => item.objectType === ref.type);
  if (mapping.length !== 1 || !(await objects.matchesSource(ref, mapping[0]!.apiName)))
    throw new Conflict('Service source fields are missing or locally overridden');
  if (expectedSource && (source.length !== 1 || digest(source[0]!.ref) !== digest(expectedSource)))
    throw new Conflict('Search page was superseded; read the current service or refresh this query');
  if (
    source.length !== 1 ||
    source[0]!.properties.bindingId !== p.bindingId ||
    source[0]!.properties.observedAt !== p.observedAt ||
    !Number.isFinite(Date.parse(String(p.observedAt))) ||
    !Number.isFinite(Date.parse(String(p.expiresAt))) ||
    Date.parse(String(p.expiresAt)) <= now ||
    Date.parse(String(p.observedAt)) > now + 5000
  )
    throw new Conflict('Service observation is stale or lacks source evidence');
  return item;
}
export function serviceFunctions(db: Database, resolve: ServiceResolver, getSources: () => Sources) {
  const handlers = new Map<string, FunctionHandler>();
  for (const service of serviceCatalog) {
    const provider = service.provider;
    handlers.set(service.read, async (input, context) => {
      const source = await currentSource(resolve, context.principal.owner, provider);
      if (!source) {
        const execution = context.execution;
        if (!execution) throw new Conflict('Luma MCP access requires the original PA task');
        const response = lumaPAResponse.parse(
          await new PARequests(execution.tasks).request(
            execution.task,
            `luma-read:${digest(input)}:${execution.task.execution_step ?? 0}`,
            'luma.events.read',
            {
              ...input,
              fields: ['identity', 'name', 'times', 'location', 'registrationTerms', 'activeOrCanceledStatus'],
              instruction:
                'Use the PA-connected Luma MCP. Preserve native event identity and hidden/coarse locations. Report unknown when current active/canceled status cannot be established. Return only current source facts, and retain pagination; do not call organizer write tools.',
            },
            json(lumaPAResponse),
          ),
        );
        if (response.status !== 'available') throw new Conflict(`Luma PA source is ${response.status}`);
        if (response.items.length > Number(input.limit))
          throw new Conflict('PA result exceeds the requested page limit');
        if (input.eventId && (response.items.length !== 1 || response.items[0]!.nativeId !== input.eventId))
          throw new Conflict('PA returned a different Luma event');
        const result = { items: response.items, complete: response.complete, cursor: response.cursor };
        return serviceObservation.parse({
          provider: 'Luma',
          bindingId: `pa-${digest([context.principal.owner, response.accountRef])}`,
          observedAt: response.observedAt,
          expiresAt: response.expiresAt,
          evidence: 'pa_reported',
          proofDigest: response.proofDigest,
          ...result,
          inputDigest: digest(input),
          contentDigest: digest(result),
        });
      }
      await source.assertCurrent();
      const response = await source.read(input, context.signal).catch((error: unknown) => {
        if (error instanceof SourceReadFailure || error instanceof InvalidInput || error instanceof z.ZodError) throw error;
        if (context.execution && (provider === 'RollingGo' || provider === 'Fliggy' || provider === 'Taobao' || provider === 'JD')) {
          context.signal.throwIfAborted();
          throw new SourceReadFailure('Supplier search failed', { cause: error });
        }
        throw error;
      });
      const result = service.observation.parse(response);
      await source.assertCurrent();
      if (result.provider !== provider || result.bindingId !== source.bindingId || result.inputDigest !== digest(input))
        throw new Conflict('Source result identity mismatch');
      return result;
    });
    handlers.set(service.search, async (input, context) => {
      if (!context.edit || context.objects.model.scenario)
        throw new Conflict('Read services into live Ontology before scenario planning');
      const source = service.source,
        execution = context.execution;
      const result = service.observation.parse(
        await getSources().read(
          context.objects.model,
          source,
          input,
          context.objects.access,
          execution?.task,
          execution?.tasks,
          context.signal,
        ),
      );
      const root = { type: service.result, id: digest(result) };
      return context.edit(root, async (graph) => {
        const projected = await getSources().project(graph, source, input, result, context.signal);
        if (digest(projected.receipt) !== digest(root)) throw new Conflict('Service projection identity changed');
      });
    });
  }
  handlers.set('readServiceOffering', async (input, context) => {
    const item = await currentService(context.objects, readServiceInput.parse(input).service);
    await assertServiceAuthority(
      resolve,
      context.principal.owner,
      item.properties.provider as ServiceName,
      String(item.properties.bindingId),
    );
    return item;
  });
  const readSearch = async (ref: ObjectRef, context: FunctionContext) => {
    if (!context.objects.model.implements(ref.type, 'ServiceSearchResult'))
      throw new Conflict('Expected ServiceSearchResult');
    const search = await context.objects.read(ref),
      provider = search.properties.provider as ServiceName;
    context.objects.access.source(context.objects.model, provider);
    await assertServiceAuthority(resolve, context.principal.owner, provider, String(search.properties.bindingId));
    if (ms(search.properties.expiresAt) <= Date.now()) throw new Conflict('Service result page expired');
    const items = await context.objects.follow(ref, 'results', 'ServiceSearchResult');
    for (const item of items) await currentService(context.objects, item.ref, ref);
    return {
      search,
      items,
      complete: search.properties.complete,
      cursor: search.properties.cursor,
      evidence: search.properties.evidence,
    };
  };
  handlers.set('readServiceSearch', (input, context) => readSearch(objectRefSchema.parse(input.search), context));
  handlers.set('readServiceSearchPages', async (input, context) => {
    const { searches } = readServiceSearchPagesInput.parse(input);
    return { pages: await Promise.all(searches.map(search => readSearch(search, context))) };
  });
  handlers.set('compareMarketplaceProducts', async (input, context) => {
    const { model, access } = context.objects;
    if (!context.edit || model.scenario || !context.operationId)
      throw new Conflict('Compare marketplace products through the live Ontology Action');
    const query = { ...marketplaceComparisonInput.parse(input), country: 'CN' };
    const sources = getSources();
    const results = await Promise.all(marketplaceServiceCatalog.map(async service => {
      try {
        const supplierAccess = await access.fork();
        supplierAccess.action(model, service.action);
        const result = marketplaceObservation.parse(await sources.read(model, service.source, query, supplierAccess,
          context.execution?.task, context.execution?.tasks, context.signal));
        return { service, result } as const;
      } catch (error) {
        return { service, status: marketplaceSourceFailure(error, context.signal) } as const;
      }
    }));
    const search = { type: marketplaceComparisonType, id: digest([context.principal.owner, context.operationId]) };
    return context.edit(search, async graph => {
      const outcomes: ReturnType<typeof marketplaceComparisonOutcomes.parse> = [];
      const pages: { type: string; ref: ObjectRef }[] = [];
      await graph.lockWrites();
      for (const job of results) {
        const { service } = job;
        if (!job.result) {
          outcomes.push({ provider: service.provider, status: job.status });
          continue;
        }
        // A source whose evidence expires or fails projection must not roll back its peer.
        await graph.db.query('SAVEPOINT marketplace_comparison_source', [], graph.client);
        try {
          const supplierAccess = await graph.access.fork(graph.client);
          supplierAccess.action(graph.model, service.action);
          supplierAccess.definition(graph.model, 'link', marketplaceComparisonType + service.result);
          sources.checkReadAccess(graph.model, service.source, supplierAccess);
          const supplierGraph = new Objects(graph.db, graph.model, supplierAccess, graph.client, graph.change);
          const page = await sources.project(supplierGraph, service.source, query, job.result, context.signal);
          supplierAccess.read(graph.model, service.result);
          await supplierAccess.refresh(graph.client);
          graph.access.adoptReads(supplierAccess);
          pages.push({ type: marketplaceComparisonType + service.result, ref: page.receipt });
          outcomes.push({ provider: service.provider, status: page.objects.length ? 'searched' : 'no_results' });
        } catch (error) {
          await graph.db.query('ROLLBACK TO SAVEPOINT marketplace_comparison_source', [], graph.client);
          outcomes.push({ provider: service.provider, status: marketplaceSourceFailure(error, context.signal) });
        }
        await graph.db.query('RELEASE SAVEPOINT marketplace_comparison_source', [], graph.client);
      }
      await graph.create(search, { id: search.id, name: 'Taobao and JD product comparison', outcomes });
      await graph.linkBatch(pages.map(page => ({ type: page.type, from: search, to: page.ref })));
    });
  });
  handlers.set('readMarketplaceProductComparison', async (input, context) => {
    const { search } = readMarketplaceComparisonInput.parse(input);
    if (search.type !== marketplaceComparisonType) throw new Conflict('Expected a MarketplaceProductComparison');
    const record = await context.objects.read(search);
    const outcomes = marketplaceComparisonOutcomes.parse(record.properties.outcomes);
    const results = await Promise.all(outcomes.map(async outcome => {
      if (outcome.status !== 'searched' && outcome.status !== 'no_results') return { outcome };
      const service = marketplaceServiceCatalog.find(service => service.provider === outcome.provider)!;
      try {
        const supplierAccess = await context.objects.access.fork();
        const objects = new Objects(db, context.objects.model, supplierAccess);
        const link = context.objects.model.links.get(marketplaceComparisonType + service.result);
        const [page] = await objects.follow(search, link?.from.name ?? searchLinkRole(service.result));
        if (!page) throw new Conflict('Marketplace result page is unavailable');
        const result = await readSearch(page.ref, { ...context, objects });
        await supplierAccess.refresh();
        return { outcome, result, supplierAccess };
      } catch (error) {
        return { outcome: { ...outcome, status: marketplaceSourceFailure(error, context.signal) } };
      }
    }));
    const pages = results.flatMap(({ result, supplierAccess }) => {
      if (!result || !supplierAccess) return [];
      context.objects.access.adoptReads(supplierAccess);
      return [result];
    });
    return { search, outcomes: results.map(({ outcome }) => outcome), pages,
      ...compareMarketplacePrices(pages.flatMap(page => page.items)) };
  });
  handlers.set('searchTravelOffers', async (input, context) => {
    const { model, access } = context.objects;
    if (!context.edit || model.scenario || !context.operationId)
      throw new Conflict('Search travel offers through a formal Action before planning in a Scenario');
    const { hotel, flight } = travelOfferSearchInput.parse(input);
    if (!hotel && !flight) throw new Conflict('Hotel or flight search criteria are required');
    const sources = getSources();
    const jobs = travelOfferSources.flatMap(service => {
      const query = service.searchInterface === 'HotelSearch' ? hotel : flight;
      return query ? [{ service, query }] : [];
    });
    const results = await Promise.all(jobs.map(async ({ service, query }) => {
      if (service.source === 'FliggyHotels' && 'currency' in query && query.currency !== 'CNY')
        return { service, status: 'unsupported_currency' as const };
      try {
        access.action(model, service.action);
        const result = await sources.read(model, service.source, query, access,
          context.execution?.task, context.execution?.tasks, context.signal);
        return { service, status: 'searched' as const, query, result };
      } catch (error) {
        context.signal.throwIfAborted();
        const status = error instanceof PermissionDenied || error instanceof ServiceAuthorizationRequired
          ? 'authorization_required' : 'unavailable';
        return { service, status } as const;
      }
    }));
    const search = { type: travelOfferSearchType, id: digest([context.principal.owner, context.operationId]) };
    const outcomes = results.map(({ service, status }) => ({ source: service.source, status }));
    return context.edit(search, async graph => {
      await graph.create(search, { id: search.id, name: 'Travel offer search', outcomes });
      for (const job of results) {
        if (job.status !== 'searched') continue;
        const { service } = job;
        graph.access.action(graph.model, service.action);
        sources.checkReadAccess(graph.model, service.source, graph.access);
        const { receipt } = await sources.project(graph, service.source, job.query, job.result, context.signal);
        await graph.link({ type: travelOfferSearchType + service.result, from: search, to: receipt });
      }
    });
  });
  handlers.set('readTravelOfferSearch', async (input, context) => {
    const { search } = readTravelOfferSearchInput.parse(input);
    if (search.type !== travelOfferSearchType) throw new Conflict('Expected a TravelOfferSearch');
    const record = await context.objects.read(search);
    const outcomes = travelOfferSearchOutcomes.parse(record.properties.outcomes);
    const pages = await Promise.all(outcomes.filter(outcome => outcome.status === 'searched').map(async ({ source }) => {
      const service = travelOfferSources.find(item => item.source === source)!;
      const link = context.objects.model.links.get(travelOfferSearchType + service.result);
      const [page] = await context.objects.follow(search, link?.from.name ?? searchLinkRole(service.result));
      if (!page) throw new Conflict('Travel search result page is unavailable');
      return readSearch(page.ref, context);
    }));
    return { search, outcomes, pages };
  });
  handlers.set('evaluateServiceOffering', async (input, context) => {
    const item = await currentService(context.objects, readServiceInput.parse(input).service),
      p = item.properties;
    await assertServiceAuthority(resolve, context.principal.owner, p.provider as ServiceName, String(p.bindingId));
    let planning: 'available' | 'unavailable' | 'unknown' = 'available',
      commitment: 'requires_authorization' | 'unavailable' | 'unknown' = 'unknown';
    const reasons: string[] = [];
    if (context.objects.model.implements(item.ref.type, 'AttendableEvent')) {
      if (p.status === 'canceled' || ms(p.end) <= Date.now()) planning = 'unavailable';
      else if (p.status !== 'active') planning = 'unknown';
      if (p.locationPrecision !== 'exact') reasons.push('exact_venue_required_for_travel');
      commitment =
        p.registrationOpen === true && planning === 'available'
          ? 'requires_authorization'
          : planning === 'unknown'
            ? 'unknown'
            : 'unavailable';
      if (p.approvalRequired) reasons.push('host_approval_required');
      reasons.push('exact_ticket_and_participant_terms_required');
    } else if (context.objects.model.implements(item.ref.type, 'HotelOffer')) {
      reasons.push(
        'reference_price_only',
        'room_inventory_and_rate_terms_not_observed',
        'reservation_connector_not_configured',
      );
    } else if (context.objects.model.implements(item.ref.type, 'FlightOffer')) {
      reasons.push('displayed_fare_only', 'seat_inventory_and_fare_terms_not_observed', 'booking_connector_not_configured');
    } else if (context.objects.model.implements(item.ref.type, 'ProductOffer') ||
      context.objects.model.implements(item.ref.type, marketplaceOfferType)) {
      planning = p.available === false ? 'unavailable' : p.available === true ? 'available' : 'unknown';
      reasons.push('delivery_time_unknown', 'merchant_checkout_required');
      if (p.available === false) commitment = 'unavailable';
    }
    return { service: item.ref, planning, commitment, reasons, externalEffect: false };
  });
  handlers.set('attachPlanService', async (raw, context) => {
    const input = attachServiceInput.parse(raw);
    if (!context.edit) throw new Conflict('Use an Action');
    if (context.execution && !context.objects.model.scenario)
      throw new Conflict('Propose service selections in a scenario');
    return context.edit(input.plan, async (graph) => {
      await graph.read(input.plan);
      const service = await currentService(graph, input.service);
      await assertServiceAuthority(
        resolve,
        graph.owner,
        service.properties.provider as ServiceName,
        String(service.properties.bindingId),
      );
      await graph.link({
        type: graph.model.navigation(input.service.type, 'plans', 'ServiceOffering').link,
        from: input.service,
        to: input.plan,
      });
    });
  });
  return handlers;
}
const ms = (value: unknown) => Date.parse(String(value));
export function serviceProjections(resolve: ServiceResolver): ReadonlyMap<string, SourceProjection> {
  return new Map(
    serviceCatalog.map((service) => [
      service.source,
      {
        async assertCurrent(owner: string) {
          await (await currentSource(resolve, owner, service.provider))?.assertCurrent();
        },
        async apply(graph, source, input, raw) {
          const result = service.observation.parse(raw),
            { items, ...fields } = result;
          const provider = service.provider;
          await assertServiceAuthority(resolve, graph.owner, provider, result.bindingId);
          if (
            result.provider !== provider ||
            source !== service.source ||
            result.inputDigest !== digest(input) ||
            result.contentDigest !== digest({ items, complete: result.complete, cursor: result.cursor })
          )
            throw new Conflict('Source content changed');
          const observed = Date.parse(result.observedAt),
            expires = Date.parse(result.expiresAt);
          if (
            observed > Date.now() + 5000 ||
            observed < Date.now() - 300000 ||
            expires <= Date.now() ||
            expires > observed + 300000
          )
            throw new Conflict('Service observation expired');
          const receipt = { type: service.result, id: digest(result) };
          const observedAt = new Date(observed).toISOString(),
            expiresAt = new Date(expires).toISOString();
          await graph.create(receipt, {
            id: receipt.id,
            name: `${provider} result page`,
            ...fields,
            observedAt,
            expiresAt,
          });
          const refs = items.map((item) => ({
            type: service.object,
            id: digest([
              provider,
              result.bindingId,
              item.nativeId,
              ...('checkIn' in item ? [item.checkIn, item.nights, item.adults, item.currency] : []),
            ]),
          }));
          if (new Set(items.map((item) => item.nativeId)).size !== items.length)
            throw new Conflict('Duplicate service identity in provider page');
          const batch = items.map((item, i) => ({
            ref: refs[i]!,
            properties: {
              ...item,
              id: refs[i]!.id,
              provider,
              bindingId: result.bindingId,
              observedAt,
              expiresAt,
              evidence: result.evidence,
            },
          }));
          for (const item of batch) {
            const previous = await graph.read(item.ref).catch((error) => {
              if (error instanceof NotFound) return;
              throw error;
            });
            if (previous) {
              for (const old of await graph.follow(item.ref, 'source', 'ServiceOffering'))
                if (digest(old.ref) !== digest(receipt))
                  await graph.unlink({ type: `${item.ref.type}Source`, from: item.ref, to: old.ref });
            }
          }
          await graph.ingestBatch(batch, service.source, observedAt);
          for (const item of batch) {
            const current = await graph.read(item.ref);
            if (current.properties.observedAt !== observedAt || !(await graph.matchesSource(item.ref, service.source)))
              throw new Conflict('Source observation is older, conflicting or locally overridden');
          }
          await graph.linkBatch(refs.map((ref) => ({ type: `${ref.type}Source`, from: ref, to: receipt })));
          await graph.linkBatch(refs.map((ref) => ({ type: `${ref.type}SearchResult`, from: receipt, to: ref })));
          return { receipt, objects: refs };
        },
      },
    ]),
  );
}
