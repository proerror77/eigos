import { readFileSync } from 'node:fs';
import { Ontology } from '../../ontology/model.js';
import { geopointJsonSchema, geoshapeJsonSchema } from '../../ontology/geospatial.js';
import { commitmentState, networkContract } from '../../ontology/network-contract.js';
import { tableCheckReservations, tableCheckReservationType } from '../../ontology/tablecheck-reservations.js';
import { merchantAgentBookingType, merchantAgentDefinition, merchantAgentStatus, merchantAgentType } from '../../ontology/merchant-agents.js';
import { scheduleJourneyDefinition } from '../../ontology/schedule-journey.js';
import { itineraryDefinition, itineraryType } from '../../ontology/itinerary-continuity.js';
import {
  multiLegTripActions,
  multiLegTripDefinition,
  multiLegTripStatusLogType,
  multiLegTripStatusSchema,
  multiLegTripType,
} from '../../ontology/multi-leg-trip.js';
import {
  coordinationParticipantType,
  coordinationSessionStateLogType,
  coordinationSessionType,
  peerConnectionType,
  peerCoordinationActions,
  peerCoordinationDefinition,
  peerProfileType,
} from '../../ontology/peer-a2a.js';
import { coordinationStatusSchema } from '../../capabilities/peer-a2a/types.js';
import { executeHotelDependentTrip, hotelDependencyCriterion, tripHotelDependencyDefinition } from '../../ontology/trip-hotel-dependency.js';
import { travelHandoffDefinition } from '../../ontology/travel-handoff.js';
import { calendarJourneyDefinition as journey, calendarJourneyState, journeyType } from '../../ontology/calendar-journey.js';
import {
  approveHotelSimulationAction,
  hotelSimulationApprovalDefinition,
  hotelSimulationApprovalType,
} from '../../ontology/hotel-simulation-approval.js';
import { hotelTransferDefinition } from '../../ontology/hotel-transfer-decisions.js';
import { decisionInterfaces } from '../../ontology/decision-definition.js';
import { itineraryDecisionDefinition, itineraryDecisionType } from '../../ontology/itinerary-decisions.js';
import { eventTripDecisionDefinition, eventTripDecisionType } from '../../ontology/event-trip-decisions.js';
import { spatialSearchDefinition } from '../../ontology/spatial-search.js';
import { listenerDefinition } from '../../ontology/listeners.js';
import { documentDefinition as documents } from '../../ontology/documents.js';
import { flightPositionFunction } from '../../ontology/flight-position.js';
import { flightDefinition as flight, flightWatchState, flightWatchType } from '../../ontology/flight.js';
import { mapFunctions } from '../../ontology/maps.js';
import { weatherFunctions } from '../../ontology/weather.js';
import { locationFunctions, taskLocationValueType } from '../../ontology/location.js';
import { luckinDefinition as luckin, pickupOrderType, pickupState, pickupStatusTransitions } from '../../ontology/luckin.js';
import {
  mcdonaldsDefinition as mcdonalds, mcdonaldsDeliveryState, mcdonaldsOrderType, mcdonaldsStatusTransitions,
} from '../../ontology/mcdonalds.js';
import { deliveryFunctions } from '../../ontology/delivery.js';
import { personalPlaceDefinition, personalPlaceType, personalPlaceVersionType } from '../../ontology/personal-places.js';
import { bookWithEndpoints, buildDidiInteractiveComposition } from '../../ontology/didi-ride-endpoints.js';
import { localDeliveryDefinition, localDeliverySearchType } from '../../ontology/local-delivery.js';
import {
  localDeliveryCartChangeType, localDeliveryCheckoutObservationLogType, localDeliveryCheckoutStateLogType,
  localDeliveryCheckoutStates, localDeliveryCheckoutType, localDeliveryOrderFulfillmentLogType,
  localDeliveryOrderType, localDeliveryTradeActions, localDeliveryTradeDefinition,
} from '../../ontology/local-delivery-trade.js';
import { localEmbeddingDefinition } from '../../ontology/embedding-definition.js';
import { applicationDefinition as applications, geometryUploadCriterion } from '../../ontology/applications.js';
import { scenarioInterface, scenarioObjectType, scenarioReviewDefinitions } from '../../ontology/scenario-definition.js';
import { rideWatchDefinition, rideWatchState, rideWatchClosed, rideWatchType } from '../../ontology/ride-watch.js';
import { petRideDefinition, petRideState, petRideType } from '../../ontology/pet-ride.js';
import { continuousObservationInterface } from '../../ontology/watch-contract.js';
import { orderContractsSlice } from '../../ontology/order-contracts.js';
import { addProcessLogs } from '../../ontology/process-definition.js';
import {
  canonicalEvidenceValues,
  identityMap,
  type OntologySlice,
} from '../../ontology/primitives.js';
import { objectRefSchema, type OntologyDocument } from '../../ontology/schema.js';
import { fliggyServicesDefinition as fliggy, marketplaceDefinition as marketplace, servicesDefinition as services } from '../../ontology/services.js';
import { fliggyFlightBookingDefinition } from '../../ontology/fliggy-flight-booking.js';
import { fliggyHotelDefinition } from '../../ontology/fliggy-hotel.js';
import { bookImmediateRideAction, immediateRideState, immediateRideType, reconcileImmediateRideAction } from '../../ontology/didi-immediate-ride.js';
import { amapObservationDefinition, amapTypeGroup } from '../../ontology/amap-observations.js';
import { amapRide, amapRideDefinition } from '../../ontology/amap-ride.js';
import { didiReadDefinitions } from '../../ontology/didi-reads.js';
import { partnerRideDefinitions } from '../../ontology/partner-rides.js';
import { partnerRideLifecycle, partnerRideTypes, syntheticPartnerRideProcesses } from '../../ontology/partner-ride-lifecycle.js';
import {
  cancelDidiRideCommitmentAction,
  confirmDidiRideCommitmentAction,
  didiOrderDefinitions,
  travelDefinition as travel,
} from '../../ontology/travel.js';
import { paymentsDefinition as payments } from '../../ontology/payments.js';
import { diningEvidence, diningResearchFunctions } from '../../ontology/dining.js';
import { dianpingResearchFunctions } from '../../ontology/dianping.js';
import { restaurantServices } from '../../ontology/restaurant-services.js';
import { diningReservationMachinery, diningReservations, diningReservationType } from '../../ontology/dining-reservations.js';
import { scenarioMetricsDefinition } from '../../ontology/scenario-metrics.js';
import { diningActivityInputSchema, jsonSchema, recommendScheduleSchema, scheduleRecommendationSchema, stageScheduleSchema } from '../../capabilities/scheduling/contracts.js';
import { businessAgentProfiles, sandboxAgentCapability } from '../../ontology/agent-profiles.js';

const ride = JSON.parse(readFileSync(new URL('../../ontology/definitions/ride.json', import.meta.url), 'utf8')) as OntologyDocument;
const scheduling = JSON.parse(readFileSync(new URL('../../ontology/definitions/scheduling.json', import.meta.url), 'utf8')) as OntologyDocument;

const schedulingDependencies = {
  objectTypes: ['SchedulePlan', 'ScheduledActivity', 'CalendarAvailability', 'ScheduleResource'],
  linkTypes: ['ActivityPlan', 'ActivityResource', 'ActivityDependency', 'PlanResource', 'PlanAvailability', 'ResourceAvailability'],
};

const diningActivityFunction: OntologyDocument['functionTypes'][number] = {
  apiName: 'stageDiningActivity',
  description: 'Stage a meal using the original task’s current dining availability evidence.',
  parameters: jsonSchema(diningActivityInputSchema),
  returns: jsonSchema(objectRefSchema),
  edits: true,
  dependencies: { ...schedulingDependencies, functions: ['readDiningAvailability'] },
};

const scheduleRecommendationSlice: OntologySlice = {
  functionTypes: [
    {
      apiName: 'recommendSchedule',
      description: 'Search jointly for feasible activity times across the plan resources and dependencies.',
      parameters: jsonSchema(recommendScheduleSchema),
      returns: jsonSchema(scheduleRecommendationSchema),
      dependencies: schedulingDependencies,
    },
    {
      apiName: 'stageScheduleRecommendation',
      description: 'Stage a validated schedule adjustment in a Scenario.',
      parameters: jsonSchema(stageScheduleSchema),
      returns: jsonSchema(objectRefSchema),
      edits: true,
      dependencies: schedulingDependencies,
    },
  ],
  actionTypes: [
    {
      apiName: 'StageScheduleRecommendation',
      description: 'Propose a schedule adjustment using current activity revisions and constraints.',
      parameters: jsonSchema(stageScheduleSchema),
      objectParameters: { plan: 'SchedulePlan' },
      submissionCriteria: [],
      function: 'stageScheduleRecommendation',
    },
    {
      apiName: 'StageDiningActivity',
      description: 'Propose an internal meal activity with current PA evidence. Make no restaurant reservation.',
      parameters: diningActivityFunction.parameters,
      objectParameters: { plan: 'SchedulePlan' },
      submissionCriteria: [],
      function: diningActivityFunction.apiName,
    },
  ],
};

function withLegacyDependencies(
  slice: OntologyDocument,
  scope: readonly OntologyDocument[],
): OntologyDocument {
  const copy = structuredClone(slice);
  for (const fn of copy.functionTypes) {
    if (fn.dependencies !== undefined) continue;
    fn.dependencies = {
      objectTypes: [...new Set(scope.flatMap(domain => domain.objectTypes.map(type => type.apiName)))],
      interfaceTypes: [...new Set(scope.flatMap(domain => domain.interfaceTypes.map(type => type.apiName))
        .filter(name => name !== 'RideInquiryBase'))],
      linkTypes: [...new Set(scope.flatMap(domain => domain.linkTypes.map(link => link.apiName)))],
      dataSources: [...new Set(scope.flatMap(domain => domain.dataSources.map(source => source.apiName)))],
      functions: [...new Set(scope.flatMap(domain => domain.functionTypes.filter(item => item.apiName !== fn.apiName).map(item => item.apiName)))],
    };
  }
  return copy;
}

const rideWithDeps = withLegacyDependencies(ride, [ride]);
const coreScope = [ride, scheduling, services, travel] as const;
const schedulingWithDeps = withLegacyDependencies(scheduling, coreScope);
const servicesWithDeps = withLegacyDependencies(services, coreScope);
const travelWithDeps = withLegacyDependencies(travel, coreScope);
const applicationsWithDeps: OntologySlice = {
  ...structuredClone(applications),
  functionTypes: structuredClone(applications).functionTypes.map(fn => ({
    ...fn,
    dependencies: fn.apiName === geometryUploadCriterion
      ? {}
      : fn.dependencies ?? {
          objectTypes: applications.objectTypes.map(type => type.apiName),
          linkTypes: applications.linkTypes.map(link => link.apiName),
        },
  })),
};

const didiInteractive = buildDidiInteractiveComposition(rideWithDeps);

const standaloneFunctionsSlice: OntologySlice = {
  interfaceTypes: [continuousObservationInterface, ...decisionInterfaces],
  functionTypes: [
    flightPositionFunction,
    ...deliveryFunctions,
    ...locationFunctions,
    ...mapFunctions,
    ...weatherFunctions,
    { ...localEmbeddingDefinition, dependencies: {} },
    diningActivityFunction,
    ...diningResearchFunctions,
    ...dianpingResearchFunctions,
    ...didiReadDefinitions,
    ...partnerRideDefinitions,
  ],
};

const scenarioSlice: OntologySlice = {
  objectTypes: [scenarioObjectType],
  interfaceTypes: [scenarioInterface],
  actionTypes: scenarioReviewDefinitions,
};

function composeDocument(
  meta: Pick<OntologyDocument, 'id' | 'version' | 'agentProfiles' | 'imports' | 'decisionPolicies'>,
  slices: readonly OntologySlice[],
): OntologyDocument {
  const cloned = slices.map(slice => structuredClone(slice));
  return {
    ...meta,
    objectTypes: cloned.flatMap(slice => slice.objectTypes ?? []),
    interfaceTypes: cloned.flatMap(slice => slice.interfaceTypes ?? []),
    linkTypes: cloned.flatMap(slice => slice.linkTypes ?? []),
    functionTypes: cloned.flatMap(slice => slice.functionTypes ?? []),
    actionTypes: cloned.flatMap(slice => slice.actionTypes ?? []),
    dataSources: cloned.flatMap(slice => slice.dataSources ?? []),
  };
}

/** Domain packages compose into one published authority, never independent task stores. */
export const businessDefinition: OntologyDocument = composeDocument(
  {
    id: ride.id,
    version: '69',
    agentProfiles: structuredClone(businessAgentProfiles),
    decisionPolicies: structuredClone([
      ...(itineraryDecisionDefinition.decisionPolicies ?? []),
      ...(eventTripDecisionDefinition.decisionPolicies ?? []),
    ]),
    imports: [{
      ontology: networkContract.id,
      version: networkContract.version,
      digest: new Ontology(networkContract).digest,
      namespace: 'Net',
      document: networkContract,
    }],
  },
  [
    rideWithDeps,
    schedulingWithDeps,
    servicesWithDeps,
    travelWithDeps,
    journey,
    flight,
    payments,
    orderContractsSlice,
    luckin,
    mcdonalds,
    applicationsWithDeps,
    documents,
    scenarioSlice,
    standaloneFunctionsSlice,
    scenarioMetricsDefinition,
    amapObservationDefinition,
    amapRideDefinition,
    scheduleJourneyDefinition,
    itineraryDefinition,
    multiLegTripDefinition,
    itineraryDecisionDefinition,
    eventTripDecisionDefinition,
    spatialSearchDefinition,
    listenerDefinition,
    scheduleRecommendationSlice,
    fliggy,
    marketplace,
    personalPlaceDefinition,
    localDeliveryDefinition,
    localDeliveryTradeDefinition,
    travelHandoffDefinition,
    fliggyHotelDefinition,
    tripHotelDependencyDefinition,
    fliggyFlightBookingDefinition,
    diningReservations,
    restaurantServices,
    tableCheckReservations,
    merchantAgentDefinition,
    petRideDefinition,
    hotelSimulationApprovalDefinition,
    hotelTransferDefinition,
    didiOrderDefinitions,
    didiInteractive.slice,
    rideWatchDefinition,
    partnerRideLifecycle,
    peerCoordinationDefinition,
  ],
);

// Cross-domain enrichments on core objects & actions.
const objectByName = (name: string) => {
  const found = businessDefinition.objectTypes.find(type => type.apiName === name);
  if (!found) throw new Error(`Missing ObjectType ${name} in businessDefinition`);
  return found;
};
const actionByName = (name: string) => {
  const found = businessDefinition.actionTypes.find(action => action.apiName === name);
  if (!found) throw new Error(`Missing ActionType ${name} in businessDefinition`);
  return found;
};

actionByName('AuthorizeEventTrip').submissionCriteria.push(hotelDependencyCriterion);
// Preserve the stored contract of ordinary timed rides planned before this publication.
const executeEventTrip = actionByName('ExecuteEventTrip');
businessDefinition.actionTypes.push({
  ...structuredClone(executeEventTrip),
  apiName: executeHotelDependentTrip,
  description: 'Execute a timed trip only while its original hotel dependency is current.',
  submissionCriteria: [hotelDependencyCriterion],
});

objectByName('ScheduledActivity').properties.dining = {
  description: 'Verified planning evidence from the original PA for a specified dish and meal window',
  required: false,
  schema: jsonSchema(diningEvidence),
};

objectByName('LumaEvent').interfaces.AttendableEvent = {
  properties: identityMap(['name', 'start', 'end', 'timeZone', 'status', 'locationPrecision', 'registrationOpen', 'approvalRequired']),
  links: { registrations: 'registrations', trips: 'trips' },
  actions: { register: { action: 'PrepareEventRegistration', parameters: { event: 'event', ticketId: 'ticketId', sourceTaskId: 'sourceTaskId' } } },
};

const placeType = objectByName('Place');
placeType.classificationProperty = 'locationClassification';
Object.assign(placeType.properties, didiInteractive.placeExtraProperties);
placeType.properties.location = {
  description: 'Native geospatial point with explicit coordinate reference system (WGS84 or GCJ-02)',
  schema: geopointJsonSchema,
  required: false,
};
placeType.properties.serviceArea = {
  description: 'Optional native geospatial polygon/multipolygon/linestring with explicit CRS',
  schema: geoshapeJsonSchema,
  required: false,
};

const routeType = objectByName('Route');
routeType.classificationProperty = 'locationClassification';
Object.assign(routeType.properties, didiInteractive.routeExtraProperties);

const rideRequestType = objectByName('RideRequest');
rideRequestType.interfaces.RideInquiryWithPlaceClues = didiInteractive.clueInquiryMapping;
rideRequestType.properties.estimateCount = {
  description: 'Number of currently visible linked estimates',
  schema: { type: 'integer', minimum: 0 },
  required: false,
  derived: { op: 'linked', path: [{ link: 'estimates' }], aggregate: 'count' },
};

objectByName('SchedulePlan').properties.state = {
  description: 'Internal plan review state; confirmation does not write an external calendar',
  schema: { type: 'string', enum: ['prepared', 'confirmed'] },
  required: false,
};

// Process logs and complete Machinery transition models.
addProcessLogs(businessDefinition, [
  ...[partnerRideTypes.trialQuote, partnerRideTypes.order, partnerRideTypes.payment].map(type => ({ type, property: 'state' })),
  { type: itineraryType, property: 'state' },
  { type: multiLegTripType, property: 'status' },
  { type: itineraryDecisionType, property: 'state' },
  { type: eventTripDecisionType, property: 'state' },
  { type: rideWatchType, property: 'state' },
  { type: immediateRideType, property: 'state' },
  { type: 'DidiRideOrder', property: 'state' },
  { type: 'FliggyHotelBooking', property: 'state' },
  { type: 'FliggyFlightBooking', property: 'issuanceState' },
  { type: petRideType, property: 'state' },
  { type: 'ActionConfirmation', property: 'state' },
  { type: 'EventRegistration', property: 'state' },
  { type: 'EventTrip', property: 'state' },
  { type: 'StripeLinkPaymentRequest', property: 'status' },
  { type: 'SchedulePlan', property: 'state' },
  { type: journeyType, property: 'state' },
  { type: flightWatchType, property: 'state' },
  { type: diningReservationType, property: 'state' },
  { type: tableCheckReservationType, property: 'state' },
  { type: merchantAgentType, property: 'status' },
  { type: merchantAgentBookingType, property: 'state' },
  { type: pickupOrderType, property: 'state' },
  { type: mcdonaldsOrderType, property: 'state' },
  { type: localDeliveryCheckoutType, property: 'state' },
  { type: localDeliveryCheckoutType, property: 'observation' },
  { type: localDeliveryOrderType, property: 'fulfillment' },
  { type: coordinationSessionType, property: 'state' },
]);

for (const name of Object.values(syntheticPartnerRideProcesses)) {
  objectByName(name).typeClasses!.push(sandboxAgentCapability);
}
objectByName(syntheticPartnerRideProcesses.quote).machinery = {
  states: [{ name: 'available', dwellSeconds: 300 }, { name: 'expired', terminal: true }],
  transitions: [
    { from: null, to: 'available', action: 'CreateSyntheticPartnerRideQuote' },
    { from: 'available', to: 'expired', action: 'ExpireSyntheticPartnerRideQuote' },
  ],
  subprocesses: [{ link: 'order', process: syntheticPartnerRideProcesses.order }],
};
objectByName(syntheticPartnerRideProcesses.order).machinery = {
  states: [{ name: 'ordered', dwellSeconds: 1800 }, { name: 'canceled', terminal: true }],
  transitions: [
    { from: null, to: 'ordered', action: 'BookSyntheticPartnerRide' },
    {
      from: 'ordered',
      to: 'canceled',
      action: 'CancelSyntheticPartnerRide',
      execution: {
        subject: 'order',
        requires: [{ process: syntheticPartnerRideProcesses.quote, link: 'quote', states: ['available', 'expired'], match: 'all' }],
      },
    },
  ],
  subprocesses: [{ link: 'payment', process: syntheticPartnerRideProcesses.payment }],
};
objectByName(syntheticPartnerRideProcesses.payment).machinery = {
  states: [{ name: 'paid', terminal: true }],
  transitions: [{ from: null, to: 'paid', action: 'PaySyntheticPartnerRide' }],
};

objectByName('LuckinPickupOrderStateLog').machinery = {
  states: pickupState.options.map(name => ({ name, terminal: name === 'completed' || name === 'canceled' })),
  transitions: [
    { from: null, to: 'previewed', action: 'PreviewLuckinPickup' },
    ...['awaiting_payment', 'placed', 'price_changed'].map(to => ({
      from: 'previewed', to, action: 'SubmitLuckinPickup', execution: { subject: 'order' },
    })),
    ...pickupStatusTransitions.map(edge => ({ ...edge, action: 'RefreshLuckinPickupStatus' })),
  ],
};

objectByName('McDonaldsDeliveryOrderStateLog').machinery = {
  states: mcdonaldsDeliveryState.options.map(name => ({ name, terminal: name === 'completed' || name === 'canceled' })),
  transitions: [
    { from: null, to: 'previewed', action: 'PreviewMcDonaldsDelivery' },
    ...['awaiting_payment', 'placed', 'price_changed'].map(to => ({
      from: 'previewed', to, action: 'SubmitMcDonaldsDelivery', execution: { subject: 'order' },
    })),
    ...mcdonaldsStatusTransitions.map(edge => ({ ...edge, action: 'RefreshMcDonaldsDeliveryStatus' })),
  ],
};

objectByName('TableCheckReservationStateLog').machinery = {
  states: commitmentState.options.map(name => ({ name, terminal: name === 'canceled' || name === 'fulfilled' })),
  transitions: [
    { from: null, to: 'offered', action: 'PrepareTableCheckReservation' },
    { from: 'expired', to: 'offered', action: 'PrepareTableCheckReservation' },
    { from: 'offered', to: 'held', action: 'ConfirmTableCheckReservation' },
    { from: 'held', to: 'confirmed', action: 'ConfirmTableCheckReservation' },
    { from: 'held', to: 'unknown', action: 'ConfirmTableCheckReservation' },
    // Before the hold was projected, existing reservations went directly from offer to result.
    { from: 'offered', to: 'confirmed', action: 'ConfirmTableCheckReservation' },
    { from: 'offered', to: 'unknown', action: 'ConfirmTableCheckReservation' },
    { from: 'confirmed', to: 'canceled', action: 'CancelTableCheckReservation' },
    { from: 'confirmed', to: 'unknown', action: 'CancelTableCheckReservation' },
    { from: 'unknown', to: 'confirmed', action: 'ReconcileTableCheckReservation' },
    { from: 'unknown', to: 'canceled', action: 'ReconcileTableCheckReservation' },
    ...['offered', 'held'].map(from => ({ from, to: 'expired', action: 'ExpireTableCheckReservation' })),
  ],
};

objectByName('DiningReservationStateLog').machinery = diningReservationMachinery;

objectByName('ActionConfirmationStateLog').machinery = {
  states: [
    { name: 'awaiting-input' },
    { name: 'confirmed' },
    ...['completed', 'failed', 'canceled'].map(name => ({ name, terminal: true })),
  ],
  transitions: [
    { from: null, to: 'awaiting-input' },
    { from: 'awaiting-input', to: 'confirmed' },
    { from: 'confirmed', to: 'awaiting-input' },
    { from: 'awaiting-input', to: 'canceled' },
    ...['completed', 'failed', 'canceled'].map(to => ({ from: 'confirmed', to })),
  ],
};

objectByName('DidiImmediateRideStateLog').machinery = {
  states: immediateRideState.options.map(name => ({ name, terminal: name !== 'unknown' && name !== 'submitted' })),
  transitions: [
    ...[bookImmediateRideAction, bookWithEndpoints].flatMap(action =>
      immediateRideState.options.map(to => ({ from: null, to, action })),
    ),
    { from: 'unknown', to: 'submitted', action: reconcileImmediateRideAction },
    ...['submitted', 'unknown'].map(from => ({ from, to: 'ordered', action: reconcileImmediateRideAction })),
  ],
  subprocesses: [
    { link: 'approval', process: 'ActionConfirmationStateLog' },
    { link: 'order', process: 'DidiRideOrderStateLog' },
  ],
};

objectByName('DidiRideOrderStateLog').machinery = {
  states: ['created', 'reported', 'unknown'].map(name => ({ name })),
  transitions: [
    ...['created', 'reported', 'unknown'].map(to => ({ from: null, to })),
    ...['RefreshDidiRideOrder', 'RefreshDidiRideOrderStatus'].flatMap(action => [
      { from: 'created', to: 'reported', action },
      { from: 'unknown', to: 'reported', action },
    ]),
  ],
  subprocesses: [{ link: 'watches', process: 'DidiRideWatchStateLog' }],
};

const watchPhases = rideWatchState.options.filter(state => !rideWatchClosed.has(state));
objectByName('DidiRideWatchStateLog').machinery = {
  states: rideWatchState.options.map(name => ({ name, terminal: rideWatchClosed.has(name) })),
  transitions: [
    { from: null, to: 'watching', action: 'StartDidiRideWatch' },
    ...watchPhases.flatMap((from, index) =>
      [...watchPhases.slice(index + 1), ...rideWatchClosed].map(to => ({ from, to, action: 'CheckDidiRideWatch' })),
    ),
    ...watchPhases.map(from => ({
      from,
      to: 'stopped',
      action: 'StopDidiRideWatch',
      execution: {
        subject: 'watch',
        requires: [{ process: 'DidiRideOrderStateLog', link: 'order', states: ['created', 'reported', 'unknown'], match: 'all' as const }],
      },
    })),
  ],
};

objectByName(localDeliveryCheckoutStateLogType).machinery = {
  states: localDeliveryCheckoutStates.map(name => ({ name, ...(name === 'declined' || name === 'paid' ? { terminal: true } : {}) })),
  transitions: [
    { from: null, to: 'quoted', action: localDeliveryTradeActions.preview },
    { from: 'quoted', to: 'declined', action: localDeliveryTradeActions.submit },
    { from: 'quoted', to: 'order_unknown', action: localDeliveryTradeActions.submit },
    { from: 'quoted', to: 'awaiting_payment', action: localDeliveryTradeActions.submit },
    { from: 'order_unknown', to: 'awaiting_payment', action: localDeliveryTradeActions.refresh },
    { from: 'awaiting_payment', to: 'payment_handoff', action: localDeliveryTradeActions.preparePayment },
    ...['awaiting_payment', 'payment_handoff'].flatMap(from => ['payment_unknown', 'payment_verification', 'payment_failed']
      .map(to => ({ from, to, action: localDeliveryTradeActions.pay }))),
    ...['quoted', 'awaiting_payment', 'payment_handoff', 'payment_unknown', 'payment_verification', 'payment_failed', 'order_unknown']
      .map(from => ({ from, to: 'paid', action: localDeliveryTradeActions.refresh })),
    ...['quoted', 'order_unknown', 'payment_unknown', 'payment_verification', 'payment_failed'].flatMap(from =>
      ['payment_unknown', 'payment_verification', 'payment_failed'].filter(to => to !== from)
        .map(to => ({ from, to, action: localDeliveryTradeActions.refresh }))),
  ],
  subprocesses: [{ link: 'orders', process: localDeliveryOrderFulfillmentLogType }],
  parallel: [localDeliveryCheckoutObservationLogType],
};

objectByName(localDeliveryCheckoutObservationLogType).machinery = {
  states: [
    { name: 'idle', dwellSeconds: 300 },
    { name: 'watching', dwellSeconds: 1800 },
    ...['finished', 'timed_out', 'source_unavailable', 'stopped'].map(name => ({ name, terminal: true })),
  ],
  transitions: [
    { from: null, to: 'idle', action: localDeliveryTradeActions.preview },
    { from: 'idle', to: 'watching', action: localDeliveryTradeActions.submit },
    ...['finished', 'timed_out', 'source_unavailable'].map(to => ({ from: 'watching', to, action: localDeliveryTradeActions.refresh })),
    {
      from: 'watching',
      to: 'stopped',
      action: localDeliveryTradeActions.stopObservation,
      execution: {
        subject: 'checkout',
        requires: [{
          process: localDeliveryCheckoutStateLogType,
          states: ['quoted', 'awaiting_payment', 'payment_handoff', 'order_unknown', 'payment_unknown', 'payment_verification', 'payment_failed', 'paid'],
          match: 'all',
        }],
      },
    },
  ],
};

objectByName(localDeliveryOrderFulfillmentLogType).machinery = {
  states: ['unknown', 'in_progress', 'completed', 'canceled'].map(name => ({
    name,
    ...(name === 'completed' || name === 'canceled' ? { terminal: true } : {}),
  })),
  transitions: [
    { from: null, to: 'unknown', action: localDeliveryTradeActions.submit },
    ...[null, 'unknown'].flatMap(from => ['in_progress', 'completed', 'canceled'].map(to => ({ from, to, action: localDeliveryTradeActions.refresh }))),
    ...['completed', 'canceled'].map(to => ({ from: 'in_progress', to, action: localDeliveryTradeActions.refresh })),
  ],
};

objectByName('ItineraryContinuityDecisionStateLog').machinery = {
  states: [
    { name: 'pending_observation' },
    { name: 'ready_for_review' },
    { name: 'verified', terminal: true },
    { name: 'expired', terminal: true },
  ],
  transitions: [
    { from: null, to: 'pending_observation' },
    { from: 'pending_observation', to: 'ready_for_review' },
    { from: 'pending_observation', to: 'verified' },
    { from: 'ready_for_review', to: 'verified' },
    { from: 'pending_observation', to: 'expired' },
    { from: 'ready_for_review', to: 'expired' },
  ],
};

objectByName('EventTripDecisionStateLog').machinery = {
  states: [
    { name: 'pending_observation' },
    { name: 'ready_for_review' },
    { name: 'verified', terminal: true },
    { name: 'expired', terminal: true },
  ],
  transitions: [
    { from: null, to: 'pending_observation' },
    { from: 'pending_observation', to: 'ready_for_review' },
    { from: 'pending_observation', to: 'verified' },
    { from: 'ready_for_review', to: 'verified' },
    { from: 'pending_observation', to: 'expired' },
    { from: 'ready_for_review', to: 'expired' },
  ],
};

objectByName('MerchantAgentStatusLog').machinery = {
  states: merchantAgentStatus.options.map(name => ({ name, terminal: name === 'suspended' })),
  transitions: [
    { from: null, to: 'pending_verification', action: 'RegisterMerchantAgent' },
    { from: 'pending_verification', to: 'verified', action: 'VerifyMerchantAgentAdmission' },
    { from: 'pending_verification', to: 'rejected', action: 'VerifyMerchantAgentAdmission' },
    { from: 'rejected', to: 'verified', action: 'VerifyMerchantAgentAdmission' },
    { from: 'verified', to: 'rejected', action: 'VerifyMerchantAgentAdmission' },
    { from: 'verified', to: 'suspended' },
  ],
  subprocesses: [{ link: 'bookings', process: 'MerchantAgentBookingStateLog' }],
};

objectByName('MerchantAgentBookingStateLog').machinery = {
  states: commitmentState.options.map(name => ({ name, terminal: name === 'canceled' || name === 'fulfilled' })),
  transitions: [
    { from: null, to: 'offered', action: 'PrepareMerchantAgentBooking' },
    {
      from: 'offered',
      to: 'held',
      action: 'HoldMerchantAgentBooking',
      execution: {
        subject: 'booking',
        requires: [{ process: 'MerchantAgentStatusLog', link: 'agent', states: ['verified'], match: 'all' }],
      },
    },
    { from: 'held', to: 'confirmed', action: 'ConfirmMerchantAgentBooking' },
    { from: 'offered', to: 'confirmed', action: 'ConfirmMerchantAgentBooking' },
    { from: 'held', to: 'canceled', action: 'CancelMerchantAgentBooking' },
    { from: 'confirmed', to: 'canceled', action: 'CancelMerchantAgentBooking' },
    { from: 'offered', to: 'canceled', action: 'CancelMerchantAgentBooking' },
    { from: 'unknown', to: 'confirmed', action: 'ReconcileMerchantAgentBooking' },
    { from: 'unknown', to: 'canceled', action: 'ReconcileMerchantAgentBooking' },
  ],
};

objectByName(multiLegTripStatusLogType).machinery = {
  states: multiLegTripStatusSchema.options.map(name => ({
    name,
    ...(name === 'completed' || name === 'canceled' ? { terminal: true } : {}),
  })),
  transitions: [
    ...(['draft', 'active'] as const).map(to => ({ from: null, to, action: multiLegTripActions.create })),
    ...(['draft', 'active', 'disrupted'] as const).flatMap(from => [
      { from, to: 'disrupted', action: multiLegTripActions.upsertLeg },
      ...(from === 'disrupted' ? [{ from, to: 'active', action: multiLegTripActions.upsertLeg }] : []),
      { from, to: 'active', action: multiLegTripActions.applyReplanProposal },
      { from, to: 'disrupted', action: multiLegTripActions.applyReplanProposal },
      { from, to: 'canceled', action: multiLegTripActions.cancel },
    ]),
    { from: 'active', to: 'completed' },
  ],
};

objectByName(coordinationSessionStateLogType).machinery = {
  states: coordinationStatusSchema.options.map(name => ({
    name,
    ...(name === 'confirmed' || name === 'canceled' || name === 'expired'
      ? { terminal: true }
      : { dwellSeconds: 3600 }),
  })),
  transitions: [
    { from: null, to: 'collecting', action: peerCoordinationActions.proposeDinner },
    { from: 'collecting', to: 'proposed', action: peerCoordinationActions.computeProposals },
    { from: 'proposed', to: 'proposed', action: peerCoordinationActions.computeProposals },
    { from: 'proposed', to: 'collecting', action: peerCoordinationActions.respondCoordination },
    { from: 'proposed', to: 'confirmed', action: peerCoordinationActions.confirmProposal },
    { from: 'confirmed', to: 'canceled', action: peerCoordinationActions.cancelSession },
    ...(['collecting', 'proposed'] as const).flatMap(from => [
      { from, to: 'canceled', action: peerCoordinationActions.cancelSession },
      { from, to: 'expired', action: peerCoordinationActions.expireSession },
    ]),
  ],
};

objectByName('ItineraryContinuityStateLog').machinery = {
  states: [{ name: 'watching', dwellSeconds: 3600 }, { name: 'attention', dwellSeconds: 900 }, { name: 'expired', terminal: true }, { name: 'stopped', terminal: true }],
  transitions: [
    { from: null, to: 'watching', action: 'StartItineraryContinuity' },
    ...['CheckItineraryContinuity', 'ReportItineraryObservations', 'SetItineraryTransferRoute', 'BindItinerarySource'].map(
      action => ({ from: 'watching', to: 'attention', action }),
    ),
    ...[
      'CheckItineraryContinuity',
      'ReportItineraryObservations',
      'ApplyItineraryTransferProposal',
      'SetItineraryTransferRoute',
      'BindItinerarySource',
      'AcknowledgeItineraryHandoff',
    ].map(action => ({ from: 'attention', to: 'watching', action })),
    ...['watching', 'attention'].flatMap(from => [
      { from, to: 'expired', action: 'CheckItineraryContinuity' },
      { from, to: 'stopped', action: 'StopItineraryContinuity' },
    ]),
  ],
  subprocesses: [
    { link: 'flightBooking', process: 'FliggyFlightBookingIssuanceStateLog' },
    { link: 'hotelBooking', process: 'FliggyHotelBookingStateLog' },
  ],
};

objectByName('EventTripStateLog').machinery = {
  states: [
    { name: 'proposed', dwellSeconds: 1800 },
    { name: 'authorized', dwellSeconds: 7200 },
    { name: 'dispatched', terminal: true },
    { name: 'canceled', terminal: true },
  ],
  transitions: [
    { from: null, to: 'proposed', action: 'CommitSchedulePlan' },
    {
      from: 'proposed',
      to: 'authorized',
      action: 'AuthorizeEventTrip',
      execution: {
        subject: 'trip',
        requires: [{ process: 'SchedulePlanStateLog', link: 'plan', states: ['confirmed'], match: 'all' }],
      },
    },
    {
      from: 'authorized',
      to: 'authorized',
      action: 'ExecuteEventTrip',
      execution: {
        subject: 'trip',
        requires: [{ process: 'SchedulePlanStateLog', link: 'plan', states: ['confirmed'], match: 'all' }],
      },
    },
    {
      from: 'authorized',
      to: 'dispatched',
      action: 'ExecuteEventTrip',
      execution: {
        subject: 'trip',
        requires: [{ process: 'SchedulePlanStateLog', link: 'plan', states: ['confirmed'], match: 'all' }],
      },
    },
    {
      from: 'authorized',
      to: 'authorized',
      action: executeHotelDependentTrip,
      execution: {
        subject: 'trip',
        requires: [{ process: 'SchedulePlanStateLog', link: 'plan', states: ['confirmed'], match: 'all' }],
      },
    },
    {
      from: 'authorized',
      to: 'dispatched',
      action: executeHotelDependentTrip,
      execution: {
        subject: 'trip',
        requires: [{ process: 'SchedulePlanStateLog', link: 'plan', states: ['confirmed'], match: 'all' }],
      },
    },
    { from: 'authorized', to: 'canceled', action: 'CancelEventTrip' },
    { from: 'authorized', to: 'proposed', action: 'ReviewTripHotelDependency' },
  ],
  subprocesses: [
    { link: 'plan', process: 'SchedulePlanStateLog' },
    { link: 'registration', process: 'EventRegistrationStateLog' },
  ],
};

objectByName('EventRegistrationStateLog').machinery = {
  states: [
    { name: 'proposed' },
    { name: 'authorized' },
    { name: 'confirmed', terminal: true },
    { name: 'pending_approval' },
    { name: 'waitlisted' },
    { name: 'rejected', terminal: true },
    { name: 'unknown' },
  ],
  transitions: [
    { from: null, to: 'proposed', action: 'PrepareEventRegistration' },
    { from: 'proposed', to: 'authorized', action: 'AuthorizeEventRegistration', execution: { subject: 'registration' } },
    ...['confirmed', 'pending_approval', 'waitlisted', 'rejected', 'unknown'].map(to => ({
      from: 'authorized', to, action: 'ExecuteEventRegistration', execution: { subject: 'registration' },
    })),
    ...['pending_approval', 'waitlisted', 'unknown'].flatMap(from =>
      ['confirmed', 'pending_approval', 'waitlisted', 'rejected', 'unknown']
        .filter(to => to !== from)
        .map(to => ({ from, to, action: 'RefreshEventRegistration' })),
    ),
  ],
};

objectByName('StripeLinkPaymentRequestStatusLog').machinery = {
  states: [
    { name: 'awaiting_payment' },
    { name: 'processing' },
    { name: 'paid', terminal: true },
    { name: 'paid_other_method', terminal: true },
    { name: 'expired', terminal: true },
  ],
  transitions: [
    { from: null, to: 'awaiting_payment', action: 'PrepareStripeLinkPayment' },
    ...['processing', 'paid', 'paid_other_method', 'expired'].map(to => ({
      from: 'awaiting_payment', to, action: 'RefreshStripeLinkPayment',
    })),
    ...['paid', 'paid_other_method', 'expired'].map(to => ({
      from: 'processing', to, action: 'RefreshStripeLinkPayment',
    })),
  ],
};

objectByName('SchedulePlanStateLog').machinery = {
  states: [{ name: 'prepared' }, { name: 'confirmed', terminal: true }],
  transitions: [
    { from: null, to: 'prepared', action: 'PrepareSchedulePlan' },
    { from: 'prepared', to: 'confirmed', action: 'CommitSchedulePlan' },
  ],
};

objectByName('PetRideHandoffStateLog').machinery = {
  states: petRideState.options.map(name => ({
    name,
    ...(name === 'unavailable' || name === 'declined' || name === 'expired' || name === 'recorded' ? { terminal: true } : {}),
  })),
  transitions: [
    { from: null, to: 'prepared', action: 'PreparePetRideHandoff' },
    ...['unavailable', 'declined', 'expired', 'unknown', 'recorded'].map(to => ({
      from: 'prepared', to, action: 'RecordPetRideReceipt',
    })),
    { from: 'unknown', to: 'recorded', action: 'RecordPetRideReceipt' },
  ],
};

const calendarJourneyActive = ['pending', 'scheduled', 'due', 'risk', 'unavailable'] as const;
const calendarJourneyChecked = ['scheduled', 'due', 'risk', 'unavailable'] as const;
objectByName('CalendarJourneyStateLog').machinery = {
  states: calendarJourneyState.options.map(name => ({
    name,
    ...(name === 'canceled' || name === 'ended' ? { terminal: true } : {}),
  })),
  transitions: [
    { from: null, to: 'pending', action: 'StartCalendarJourney' },
    ...calendarJourneyState.options.filter(state => state !== 'pending').map(from => ({
      from, to: 'pending', action: 'StartCalendarJourney',
    })),
    ...calendarJourneyActive.flatMap(from => [
      ...calendarJourneyChecked.filter(to => to !== from).map(to => ({ from, to, action: 'CheckCalendarJourney' })),
      { from, to: 'ended', action: 'CheckCalendarJourney' },
      { from, to: 'canceled', action: 'CancelCalendarJourney' },
    ]),
  ],
};

const flightWatchActive = ['pending', 'monitoring', 'unavailable'] as const;
const flightWatchChecked = ['monitoring', 'unavailable', 'completed', 'ended'] as const;
objectByName('FlightWatchStateLog').machinery = {
  states: flightWatchState.options.map(name => ({
    name,
    ...(name === 'canceled' || name === 'completed' || name === 'ended' ? { terminal: true } : {}),
  })),
  transitions: [
    ...['StartFlightWatch', 'StartBookedFlightWatch'].flatMap(action => [
      { from: null, to: 'pending', action },
      ...flightWatchState.options.filter(state => state !== 'pending').map(from => ({ from, to: 'pending', action })),
    ]),
    ...['CheckFlightWatch', 'RefreshFlightWatch'].flatMap(action =>
      flightWatchActive.flatMap(from =>
        flightWatchChecked.filter(to => to !== from).map(to => ({ from, to, action })),
      ),
    ),
    ...flightWatchState.options.filter(state => state !== 'canceled').map(from => ({
      from, to: 'canceled', action: 'CancelFlightWatch',
    })),
  ],
};

// Reference paths describe expected observations. Supplier status and independent readbacks
// determine the recorded state; a graph edge does not authorize a supplier mutation.
objectByName('FliggyHotelBookingStateLog').machinery = {
  states: [
    { name: 'previewed' }, { name: 'awaiting_payment' }, { name: 'pending_confirmation' },
    { name: 'confirmed' }, { name: 'completed', terminal: true }, { name: 'refund_pending' },
    { name: 'refund_rejected' }, { name: 'closed', terminal: true }, { name: 'canceled', terminal: true },
    { name: 'unknown' },
  ],
  transitions: [
    { from: null, to: 'previewed', action: 'PrepareFliggyHotelBooking' },
    { from: 'previewed', to: 'awaiting_payment', action: 'CreateFliggyHotelBooking' },
    { from: 'awaiting_payment', to: 'pending_confirmation', action: 'ConfirmFliggyHotelPayment' },
    { from: 'pending_confirmation', to: 'confirmed' }, { from: 'confirmed', to: 'completed' },
    ...['awaiting_payment', 'pending_confirmation', 'confirmed'].flatMap(from =>
      ['refund_pending', 'canceled', 'closed'].map(to => ({ from, to, action: 'CancelFliggyHotelBooking' }))),
    ...['canceled', 'closed', 'refund_rejected'].map(to => ({ from: 'refund_pending', to })),
  ],
};

objectByName('FliggyFlightBookingIssuanceStateLog').machinery = {
  states: [
    { name: 'unpaid', dwellSeconds: 900 },
    { name: 'payment_unverified', dwellSeconds: 300 },
    { name: 'awaiting_issuance', dwellSeconds: 1800 },
    { name: 'issued', terminal: true },
    { name: 'closed', terminal: true },
  ],
  transitions: [
    { from: null, to: 'unpaid', action: 'CreateFliggyFlightBooking' },
    { from: 'unpaid', to: 'closed', action: 'CloseFliggyFlightBooking' },
    { from: 'unpaid', to: 'payment_unverified', action: 'PayFliggyFlightBooking' },
    { from: 'unpaid', to: 'awaiting_issuance', action: 'PayFliggyFlightBooking' },
    { from: 'unpaid', to: 'issued', action: 'PayFliggyFlightBooking' },
    { from: 'payment_unverified', to: 'awaiting_issuance' },
    { from: 'payment_unverified', to: 'issued' },
    { from: 'payment_unverified', to: 'closed' },
    { from: 'awaiting_issuance', to: 'issued' },
  ],
  subprocesses: [{ link: 'itineraryWatches', process: 'FlightWatchStateLog' }],
};

// Palantir Machinery SLA dwell targets & conditional color metrics across all ProcessLogs.
type MachineryModel = NonNullable<OntologyDocument['objectTypes'][number]['machinery']>;
type MachineryMetrics = NonNullable<MachineryModel['metrics']>;

const defaultCountMetrics = (
  nodeLabel = 'In-state cases',
  edgeLabel = 'Transition volume',
  amberAt = 3,
  redAt = 10,
): MachineryMetrics => ({
  node: {
    label: nodeLabel,
    aggregation: { op: 'count' },
    colors: [
      { min: 0, color: 'green' },
      { min: amberAt, color: 'amber' },
      { min: redAt, color: 'red' },
    ],
  },
  edge: {
    label: edgeLabel,
    aggregation: { op: 'count' },
    colors: [
      { min: 0, color: 'green' },
      { min: amberAt, color: 'amber' },
      { min: redAt, color: 'red' },
    ],
  },
});

const domainMachineryMetrics: Record<string, MachineryMetrics> = {
  [syntheticPartnerRideProcesses.quote]: {
    node: {
      label: 'Quoted fare exposure',
      aggregation: { op: 'sum', property: 'amountMinor' },
      unit: 'minor',
      colors: [{ min: 0, color: 'green' }, { min: 10_000, color: 'amber' }, { min: 50_000, color: 'red' }],
    },
    edge: {
      label: 'Average quoted fare',
      aggregation: { op: 'avg', property: 'amountMinor' },
      decimals: 0,
      unit: 'minor',
      colors: [{ min: 0, color: 'green' }, { min: 5_000, color: 'amber' }, { min: 20_000, color: 'red' }],
    },
  },
  [syntheticPartnerRideProcesses.order]: {
    node: {
      label: 'Active order amount',
      aggregation: { op: 'sum', property: 'amountMinor' },
      unit: 'minor',
      colors: [{ min: 0, color: 'green' }, { min: 10_000, color: 'amber' }, { min: 50_000, color: 'red' }],
    },
    edge: {
      label: 'Order transitions',
      aggregation: { op: 'count' },
      colors: [{ min: 0, color: 'green' }, { min: 3, color: 'amber' }, { min: 10, color: 'red' }],
    },
  },
  [syntheticPartnerRideProcesses.payment]: {
    node: {
      label: 'Settled payment amount',
      aggregation: { op: 'sum', property: 'amountMinor' },
      unit: 'minor',
      colors: [{ min: 0, color: 'green' }, { min: 20_000, color: 'amber' }, { min: 100_000, color: 'red' }],
    },
    edge: {
      label: 'Payment settlements',
      aggregation: { op: 'count' },
      colors: [{ min: 0, color: 'green' }, { min: 5, color: 'amber' }, { min: 20, color: 'red' }],
    },
  },
  FliggyHotelBookingStateLog: {
    node: {
      label: 'Booking value at stage',
      aggregation: { op: 'sum', property: 'amountMinor' },
      unit: 'CNY_fen',
      colors: [{ min: 0, color: 'green' }, { min: 100_000, color: 'amber' }, { min: 300_000, color: 'red' }],
    },
    edge: {
      label: 'Average booking amount',
      aggregation: { op: 'avg', property: 'amountMinor' },
      decimals: 0,
      unit: 'CNY_fen',
      colors: [{ min: 0, color: 'green' }, { min: 80_000, color: 'amber' }, { min: 200_000, color: 'red' }],
    },
  },
  StripeLinkPaymentRequestStatusLog: {
    node: {
      label: 'Pending payment volume',
      aggregation: { op: 'sum', property: 'amountMinor' },
      unit: 'minor',
      colors: [{ min: 0, color: 'green' }, { min: 20_000, color: 'amber' }, { min: 100_000, color: 'red' }],
    },
    edge: {
      label: 'Payment state transitions',
      aggregation: { op: 'count' },
      colors: [{ min: 0, color: 'green' }, { min: 3, color: 'amber' }, { min: 10, color: 'red' }],
    },
  },
  [localDeliveryCheckoutStateLogType]: {
    node: {
      label: 'Checkout basket total',
      aggregation: { op: 'sum', property: 'totalMinor' },
      unit: 'CNY_fen',
      colors: [{ min: 0, color: 'green' }, { min: 10_000, color: 'amber' }, { min: 30_000, color: 'red' }],
    },
    edge: {
      label: 'Checkout transitions',
      aggregation: { op: 'count' },
      colors: [{ min: 0, color: 'green' }, { min: 3, color: 'amber' }, { min: 8, color: 'red' }],
    },
  },
  EventTripStateLog: {
    node: {
      label: 'Average pickup buffer',
      aggregation: { op: 'avg', property: 'waitMinutes' },
      decimals: 1,
      unit: 'min',
      colors: [{ min: 0, color: 'green' }, { min: 15, color: 'amber' }, { min: 30, color: 'red' }],
    },
    edge: {
      label: 'Trip lifecycle transitions',
      aggregation: { op: 'count' },
      colors: [{ min: 0, color: 'green' }, { min: 3, color: 'amber' }, { min: 10, color: 'red' }],
    },
  },
  SchedulePlanStateLog: {
    node: {
      label: 'Average planned duration',
      aggregation: { op: 'avg', property: 'durationMinutes' },
      decimals: 0,
      unit: 'min',
      colors: [{ min: 0, color: 'green' }, { min: 180, color: 'amber' }, { min: 360, color: 'red' }],
    },
    edge: {
      label: 'Plan commitments',
      aggregation: { op: 'count' },
      colors: [{ min: 0, color: 'green' }, { min: 3, color: 'amber' }, { min: 10, color: 'red' }],
    },
  },
  TableCheckReservationStateLog: {
    node: {
      label: 'Covers in reservation stage',
      aggregation: { op: 'sum', property: 'partySize' },
      unit: 'guests',
      colors: [{ min: 0, color: 'green' }, { min: 8, color: 'amber' }, { min: 20, color: 'red' }],
    },
    edge: {
      label: 'Reservation transitions',
      aggregation: { op: 'count' },
      colors: [{ min: 0, color: 'green' }, { min: 3, color: 'amber' }, { min: 10, color: 'red' }],
    },
  },
  DiningReservationStateLog: {
    node: {
      label: 'Covers in dining stage',
      aggregation: { op: 'sum', property: 'partySize' },
      unit: 'guests',
      colors: [{ min: 0, color: 'green' }, { min: 8, color: 'amber' }, { min: 20, color: 'red' }],
    },
    edge: {
      label: 'Dining reservation transitions',
      aggregation: { op: 'count' },
      colors: [{ min: 0, color: 'green' }, { min: 3, color: 'amber' }, { min: 10, color: 'red' }],
    },
  },
  MerchantAgentBookingStateLog: {
    node: {
      label: 'Booked covers via MerchantAgent',
      aggregation: { op: 'sum', property: 'partySize' },
      unit: 'guests',
      colors: [{ min: 0, color: 'green' }, { min: 8, color: 'amber' }, { min: 20, color: 'red' }],
    },
    edge: {
      label: 'MerchantAgent step transitions',
      aggregation: { op: 'count' },
      colors: [{ min: 0, color: 'green' }, { min: 2, color: 'amber' }, { min: 6, color: 'red' }],
    },
  },
  DidiRideWatchStateLog: {
    node: {
      label: 'Max poll failures in phase',
      aggregation: { op: 'max', property: 'failures' },
      colors: [{ min: 0, color: 'green' }, { min: 1, color: 'amber' }, { min: 3, color: 'red' }],
    },
    edge: {
      label: 'Phase transitions',
      aggregation: { op: 'count' },
      colors: [{ min: 0, color: 'green' }, { min: 3, color: 'amber' }, { min: 10, color: 'red' }],
    },
  },
  FlightWatchStateLog: {
    node: {
      label: 'Average flight checks',
      aggregation: { op: 'avg', property: 'checks' },
      decimals: 1,
      colors: [{ min: 0, color: 'green' }, { min: 6, color: 'amber' }, { min: 16, color: 'red' }],
    },
    edge: {
      label: 'Flight watch transitions',
      aggregation: { op: 'count' },
      colors: [{ min: 0, color: 'green' }, { min: 3, color: 'amber' }, { min: 10, color: 'red' }],
    },
  },
};

const stateDwellTargets: Record<string, number> = {
  unknown: 180,
  order_unknown: 300,
  payment_unknown: 300,
  payment_unverified: 300,
  payment_verification: 300,
  'awaiting-input': 300,
  previewed: 600,
  quoted: 600,
  offered: 900,
  held: 600,
  awaiting_payment: 900,
  payment_handoff: 600,
  pending_verification: 900,
  pending_confirmation: 1800,
  awaiting_issuance: 1800,
  pending_approval: 3600,
  pending_observation: 1800,
  ready_for_review: 900,
  submitted: 180,
  processing: 300,
  watching: 1800,
  monitoring: 3600,
  matching: 300,
  driver_assigned: 900,
  driver_arrived: 300,
  in_trip: 3600,
  in_progress: 1800,
  prepared: 1800,
  proposed: 1800,
  authorized: 7200,
  attention: 900,
  risk: 600,
  due: 600,
  draft: 3600,
  collecting: 3600,
  active: 86400,
  disrupted: 900,
  pending: 900,
};

for (const obj of businessDefinition.objectTypes) {
  if (!obj.machinery) continue;
  obj.machinery = {
    ...structuredClone(obj.machinery),
    states: obj.machinery.states.map(state => {
      if (state.terminal || state.dwellSeconds !== undefined) return { ...state };
      const target = stateDwellTargets[state.name] ?? 1800;
      return { ...state, dwellSeconds: target };
    }),
    metrics: obj.machinery.metrics ?? domainMachineryMetrics[obj.apiName] ?? defaultCountMetrics(),
  };
}

// Palantir semantic primitives & TypeClasses: SharedProperties, ValueTypes, StructTypes — applied AFTER ALL domains & ProcessLogs are composed.
type TypeClassTag = { kind: string; name: string };
const mergeTypeClasses = (
  existing: readonly TypeClassTag[] | undefined,
  additions: readonly TypeClassTag[],
): TypeClassTag[] => {
  const seen = new Set<string>();
  const out: TypeClassTag[] = [];
  for (const tag of [...(existing ?? []), ...additions]) {
    const key = `${tag.kind}:${tag.name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ kind: tag.kind, name: tag.name });
  }
  return out;
};

businessDefinition.sharedProperties = [
  {
    apiName: 'BusinessName',
    description: 'Human-readable business name',
    schema: { type: 'string' },
    required: false,
    typeClasses: [{ kind: 'hubble', name: 'title' }, { kind: 'semantic', name: 'display_name' }],
  },
  {
    apiName: 'ObservedAt',
    description: 'ISO-8601 instant when the source or PA observed this fact',
    schema: { type: 'string', format: 'date-time' },
    required: false,
    typeClasses: [{ kind: 'temporal', name: 'observed_at' }],
  },
  {
    apiName: 'ExpiresAt',
    description: 'ISO-8601 instant after which this observation or offer requires refresh',
    schema: { type: 'string', format: 'date-time' },
    required: false,
    typeClasses: [{ kind: 'temporal', name: 'expires_at' }],
  },
  {
    apiName: 'SourceProvider',
    description: 'Upstream supplier or provider name',
    schema: { type: 'string' },
    required: false,
    typeClasses: [{ kind: 'provenance', name: 'provider' }],
  },
  {
    apiName: 'SourceEvidence',
    description: 'Provenance classification of the recorded fact or receipt',
    schema: { type: 'string' },
    required: false,
    typeClasses: [{ kind: 'provenance', name: 'evidence' }],
  },
  {
    apiName: 'LifecycleState',
    description: 'Current business lifecycle state governed by Actions and Machinery',
    schema: { type: 'string' },
    required: false,
    typeClasses: [{ kind: 'hubble', name: 'badge' }, { kind: 'lifecycle', name: 'state' }],
  },
];

businessDefinition.valueTypes = [
  {
    apiName: 'Timestamp',
    version: '1',
    description: 'An ISO-8601 date-time instant',
    schema: { type: 'string', format: 'date-time' },
    typeClasses: [{ kind: 'temporal', name: 'instant' }],
  },
  {
    ...structuredClone(taskLocationValueType),
    typeClasses: [{ kind: 'geospatial', name: 'task_location' }],
  },
  {
    apiName: 'Sha256Digest',
    version: '1',
    description: 'Lowercase hexadecimal SHA-256 content or identity digest',
    schema: { type: 'string', pattern: '^[a-f0-9]{64}$' },
    typeClasses: [{ kind: 'provenance', name: 'digest' }],
  },
  {
    apiName: 'CurrencyCode',
    version: '1',
    description: 'ISO-4217 uppercase 3-letter currency code',
    schema: { type: 'string', pattern: '^[A-Z]{3}$' },
    typeClasses: [{ kind: 'financial', name: 'currency_code' }],
  },
  {
    apiName: 'IsoDate',
    version: '1',
    description: 'ISO-8601 calendar date (YYYY-MM-DD)',
    schema: { type: 'string', format: 'date' },
    typeClasses: [{ kind: 'temporal', name: 'calendar_date' }],
  },
  {
    apiName: 'LocalTime',
    version: '1',
    description: '24-hour wall-clock local time (HH:MM)',
    schema: { type: 'string', pattern: '^([01]\\d|2[0-3]):[0-5]\\d$' },
    typeClasses: [{ kind: 'temporal', name: 'wall_clock_time' }],
  },
  {
    apiName: 'EvidenceKind',
    version: '1',
    description: 'Canonical provenance/evidence kind across EIGOS observations',
    schema: { type: 'string', enum: [...canonicalEvidenceValues] },
    typeClasses: [{ kind: 'provenance', name: 'evidence_kind' }],
  },
];

const coordinatesFields = placeType.properties.coordinates!.schema.properties as Record<string, Record<string, unknown>>;
businessDefinition.structTypes = [
  {
    apiName: 'Coordinates',
    description: 'Geographic coordinates (`lat`, `lng`) paired with an explicit coordinate-system declaration on the object',
    fields: coordinatesFields,
    required: ['lat', 'lng'],
    typeClasses: [{ kind: 'geospatial', name: 'coordinates' }],
  },
  {
    apiName: 'GeoPoint',
    description: 'Geographic coordinates (`lat`, `lng`) with an inline coordinate reference system',
    fields: {
      ...coordinatesFields,
      coordinateSystem: { type: 'string', enum: ['wgs84', 'gcj02'] },
    },
    required: ['lat', 'lng', 'coordinateSystem'],
    typeClasses: [{ kind: 'geospatial', name: 'geopoint' }],
  },
  {
    apiName: 'Money',
    description: 'Exact monetary amount in minor currency units paired with an ISO-4217 currency code',
    fields: {
      amountMinor: { type: 'integer', minimum: 0 },
      currency: { type: 'string', pattern: '^[A-Z]{3}$' },
    },
    required: ['amountMinor', 'currency'],
    typeClasses: [{ kind: 'financial', name: 'monetary_amount' }],
  },
];

const canonicalEvidenceSet = new Set<string>(canonicalEvidenceValues);
const isNonNullStringSchema = (schema: Record<string, unknown>): boolean =>
  schema.type === 'string' && !Array.isArray(schema.anyOf) && !Array.isArray(schema.oneOf);
const isCanonicalEvidenceSchema = (schema: Record<string, unknown>): boolean => {
  if (!isNonNullStringSchema(schema)) return false;
  if (typeof schema.const === 'string') return canonicalEvidenceSet.has(schema.const);
  if (Array.isArray(schema.enum) && schema.enum.length > 0) {
    return schema.enum.every(value => typeof value === 'string' && canonicalEvidenceSet.has(value));
  }
  return false;
};
const structMatchKeys = (schema: Record<string, unknown>, expectedKeys: readonly string[]): boolean => {
  if (schema.type !== 'object' || !schema.properties || typeof schema.properties !== 'object' || Array.isArray(schema.properties)) {
    return false;
  }
  const keys = Object.keys(schema.properties).sort();
  return keys.length === expectedKeys.length && expectedKeys.every((key, index) => keys[index] === key);
};

const hiddenProvenanceProperties = new Set<string>([
  'bindingId',
  'binding',
  'connectionRef',
  'sourceTaskId',
  'sourceAuthority',
  'authority',
  'authorityId',
  'deliveryAddressKey',
  'quoteRef',
  'operationRef',
  'inputDigest',
  'contentDigest',
  'proofDigest',
  'quoteDigest',
  'couponDigest',
  'approvalDigest',
  'profileDigest',
  'addressDigest',
  'lastComputeInvocationId',
  'lastModelArtifactDigest',
  'lastModelName',
  'lastModelVersion',
  'lastModelBindingId',
]);

const inferSemanticPropertyTypeClasses = (
  propName: string,
  property: OntologyDocument['objectTypes'][number]['properties'][string],
): TypeClassTag[] => {
  const tags: TypeClassTag[] = [];
  if (hiddenProvenanceProperties.has(propName)) {
    tags.push({ kind: 'provenance', name: 'technical' });
  }
  if (
    !property.sharedProperty &&
    (propName === 'status' || propName === 'issuanceState' || propName === 'observation' || propName === 'fulfillment')
  ) {
    tags.push({ kind: 'hubble', name: 'badge' });
  }
  if (property.struct?.type === 'Money' || propName.endsWith('Minor') || propName === 'totalRoomPrice') {
    tags.push({ kind: 'financial', name: 'amount' });
  }
  if (property.struct?.type === 'Coordinates' || property.struct?.type === 'GeoPoint' || propName === 'location') {
    tags.push({ kind: 'geospatial', name: 'point' });
  }
  if (propName === 'bounds' || propName === 'serviceArea') {
    tags.push({ kind: 'geospatial', name: 'shape' });
  }
  if (property.derived) {
    tags.push({ kind: 'computation', name: 'derived_property' });
  }
  return tags;
};

for (const type of [...businessDefinition.objectTypes, ...businessDefinition.interfaceTypes]) {
  const isObjectType = 'primaryKey' in type;
  type.properties = Object.fromEntries(Object.entries(type.properties).map(([propName, rawProperty]) => {
    const property = structuredClone(rawProperty);
    const schema = property.schema;
    if (hiddenProvenanceProperties.has(propName)) {
      property.renderHints = { ...property.renderHints, visibility: 'hidden' };
      property.classification ??= { sensitivity: 'INTERNAL', compartments: [] };
    }
    if (isNonNullStringSchema(schema)) {
      if (!property.sharedProperty) {
        if (propName === 'name') property.sharedProperty = 'BusinessName';
        else if (propName === 'observedAt' && schema.format === 'date-time') property.sharedProperty = 'ObservedAt';
        else if (propName === 'expiresAt' && schema.format === 'date-time') property.sharedProperty = 'ExpiresAt';
        else if (propName === 'provider') property.sharedProperty = 'SourceProvider';
        else if (propName === 'evidence') property.sharedProperty = 'SourceEvidence';
        else if (propName === 'state') property.sharedProperty = 'LifecycleState';
      }
      if (!property.valueType) {
        if (schema.format === 'date-time') property.valueType = { name: 'Timestamp', version: '1' };
        else if (schema.format === 'date') property.valueType = { name: 'IsoDate', version: '1' };
        else if (schema.pattern === '^[a-f0-9]{64}$') property.valueType = { name: 'Sha256Digest', version: '1' };
        else if (schema.pattern === '^([01]\\d|2[0-3]):[0-5]\\d$') property.valueType = { name: 'LocalTime', version: '1' };
        else if (
          propName === 'currency' &&
          (schema.pattern === '^[A-Z]{3}$' || (typeof schema.const === 'string' && /^[A-Z]{3}$/.test(schema.const)))
        ) {
          property.valueType = { name: 'CurrencyCode', version: '1' };
        } else if (propName === 'evidence' && isCanonicalEvidenceSchema(schema)) {
          property.valueType = { name: 'EvidenceKind', version: '1' };
        }
      }
    } else if (!property.struct && schema.type === 'object') {
      if (structMatchKeys(schema, ['lat', 'lng'])) {
        property.struct = { type: 'Coordinates' };
      } else if (structMatchKeys(schema, ['coordinateSystem', 'lat', 'lng'])) {
        property.struct = { type: 'GeoPoint' };
      } else if (
        structMatchKeys(schema, ['amountMinor', 'currency']) &&
        (schema.properties as Record<string, { type?: unknown }>).amountMinor?.type === 'integer'
      ) {
        property.struct = { type: 'Money' };
      }
    }
    const inferredTags = inferSemanticPropertyTypeClasses(propName, property);
    if (isObjectType) {
      if (propName === type.primaryKey) inferredTags.unshift({ kind: 'identity', name: 'primary_key' });
      if (propName === type.titleProperty && property.sharedProperty !== 'BusinessName') {
        inferredTags.push({ kind: 'hubble', name: 'title' });
      }
    }
    const mergedTags = mergeTypeClasses(property.typeClasses, inferredTags);
    if (mergedTags.length) property.typeClasses = mergedTags;
    return [propName, property];
  }));
}

/**
 * 4 Palantir-grade privacy data compartments across EIGOS sensitive properties.
 * Direct owner / Beta member reads (without LLM modelClearance) retain full access to
 * their own records, while LLM egress (`Agent.run`) masks compartmented properties to
 * `null` unless the target model is explicitly cleared via `model_clearances`, and
 * non-local semantic embedders refuse protected data.
 */
export const EIGOS_PRIVACY_COMPARTMENTS = {
  PII_IDENTITY: 'PII_IDENTITY',
  PAYMENT_FINANCIAL: 'PAYMENT_FINANCIAL',
  PRIVATE_LOCATION: 'PRIVATE_LOCATION',
  CALENDAR_SCHEDULE: 'CALENDAR_SCHEDULE',
} as const;
export type EigosPrivacyCompartment =
  (typeof EIGOS_PRIVACY_COMPARTMENTS)[keyof typeof EIGOS_PRIVACY_COMPARTMENTS];

export const SENSITIVE_OBJECT_TYPES_REQUIRING_COMPARTMENTS: readonly string[] = [
  'FliggyFlightBooking',
  'FliggyHotelBooking',
  'StripeLinkPaymentRequest',
  'StripeSandboxOrder',
  'CalendarAvailability',
  'TableCheckReservation',
  'DiningReservation',
  'MerchantAgentBooking',
  'LocalDeliveryCheckout',
  'LocalDeliveryOrder',
  'DidiRideOrder',
  'DidiImmediateRide',
  'DidiRideWatch',
  'MultiLegTrip',
  peerProfileType,
  coordinationParticipantType,
];

type PropertyClassificationSpec = {
  sensitivity: 'INTERNAL' | 'CONFIDENTIAL' | 'RESTRICTED';
  compartments: readonly EigosPrivacyCompartment[];
};

const confidentialCompartment = (
  ...compartments: EigosPrivacyCompartment[]
): PropertyClassificationSpec => ({
  sensitivity: 'CONFIDENTIAL',
  compartments: [...compartments].sort(),
});
const internalOperational: PropertyClassificationSpec = {
  sensitivity: 'INTERNAL',
  compartments: [],
};

const PII = EIGOS_PRIVACY_COMPARTMENTS.PII_IDENTITY;
const PAY = EIGOS_PRIVACY_COMPARTMENTS.PAYMENT_FINANCIAL;
const LOC = EIGOS_PRIVACY_COMPARTMENTS.PRIVATE_LOCATION;
const CAL = EIGOS_PRIVACY_COMPARTMENTS.CALENDAR_SCHEDULE;

const domainPropertyClassifications: Record<string, Record<string, PropertyClassificationSpec>> = {
  FliggyFlightBooking: {
    profileId: confidentialCompartment(PII),
    profileDigest: confidentialCompartment(PII),
    search: confidentialCompartment(CAL),
    quote: confidentialCompartment(PAY),
    outOrderNo: confidentialCompartment(PAY),
    merchantOrderId: confidentialCompartment(PAY),
    paid: confidentialCompartment(PAY),
    approvalDigest: confidentialCompartment(PAY),
  },
  FliggyHotelBooking: {
    selection: confidentialCompartment(PII, CAL),
    profileDigest: confidentialCompartment(PII),
    outOrderId: confidentialCompartment(PAY),
    merchantOrderId: confidentialCompartment(PAY),
    totalRoomPrice: confidentialCompartment(PAY),
    amountMinor: confidentialCompartment(PAY),
    currency: confidentialCompartment(PAY),
    cancellation: confidentialCompartment(PAY),
    approvalDigest: confidentialCompartment(PAY),
    receipts: confidentialCompartment(PII),
    checkIn: confidentialCompartment(CAL),
    checkOut: confidentialCompartment(CAL),
  },
  StripeLinkPaymentRequest: {
    amountMinor: confidentialCompartment(PAY),
    currency: confidentialCompartment(PAY),
    merchantOrderId: confidentialCompartment(PAY),
    transactionId: confidentialCompartment(PAY),
  },
  StripeSandboxOrder: {
    amountMinor: confidentialCompartment(PAY),
    currency: confidentialCompartment(PAY),
    sessionId: internalOperational,
    merchantOrderId: internalOperational,
  },
  CalendarAvailability: {
    exclusions: confidentialCompartment(CAL),
    calendars: internalOperational,
    windows: internalOperational,
    busy: internalOperational,
    start: internalOperational,
    end: internalOperational,
    timeZone: internalOperational,
    sourceVersion: internalOperational,
  },
  TableCheckReservation: {
    bookingId: confidentialCompartment(PII),
    confirmationCode: confidentialCompartment(PII),
    manageUrl: confidentialCompartment(PII),
    receipts: confidentialCompartment(PII),
    date: confidentialCompartment(CAL),
    time: confidentialCompartment(CAL),
    startsAt: confidentialCompartment(CAL),
  },
  DiningReservation: {
    seating: confidentialCompartment(PII),
    expiresAt: internalOperational,
    bookingId: internalOperational,
    verifiedBy: internalOperational,
    receipts: internalOperational,
    date: internalOperational,
    time: internalOperational,
  },
  MerchantAgentBooking: {
    receipts: confidentialCompartment(PII),
    seating: confidentialCompartment(PII),
    date: confidentialCompartment(CAL),
    time: confidentialCompartment(CAL),
  },
  LocalDeliveryCheckout: {
    discountMinor: confidentialCompartment(PAY),
    deliveryTime: confidentialCompartment(CAL),
    maxAmountMinor: internalOperational,
    totalMinor: internalOperational,
    fees: internalOperational,
    orderIds: internalOperational,
    supplierOrders: internalOperational,
  },
  LocalDeliveryOrder: {
    amountMinor: confidentialCompartment(PAY),
    nativeOrderId: internalOperational,
  },
  DidiRideOrder: {
    cancellationReceipt: confidentialCompartment(PAY),
    receipts: confidentialCompartment(PII),
    originName: confidentialCompartment(LOC),
    destinationName: confidentialCompartment(LOC),
    city: confidentialCompartment(LOC),
    pickupAt: confidentialCompartment(CAL),
    estimatedAmountMinor: confidentialCompartment(PAY),
    currency: confidentialCompartment(PAY),
    orderId: internalOperational,
  },
  DidiImmediateRide: {
    pickup: confidentialCompartment(LOC),
    destination: confidentialCompartment(LOC),
    selectedFare: confidentialCompartment(PAY),
    updatedEstimateMinor: internalOperational,
    approvedQuote: internalOperational,
  },
  DidiRideWatch: {
    driver: confidentialCompartment(PII),
    trackSeries: confidentialCompartment(LOC),
    arrival: confidentialCompartment(LOC, CAL),
    arrivalAt: confidentialCompartment(CAL),
  },
  MultiLegTrip: {
    legs: confidentialCompartment(CAL, LOC),
    replanProposals: confidentialCompartment(CAL),
    homeTimeZone: confidentialCompartment(CAL),
    startDate: confidentialCompartment(CAL),
    endDate: confidentialCompartment(CAL),
  },
  [hotelSimulationApprovalType]: {
    approvedBy: confidentialCompartment(PII),
    checkIn: confidentialCompartment(CAL),
    estimatedArrival: confidentialCompartment(CAL),
  },
  [peerProfileType]: {
    defaultDietaryPrefs: confidentialCompartment(PII),
    defaultArea: confidentialCompartment(LOC),
  },
  [coordinationParticipantType]: {
    freeWindows: confidentialCompartment(CAL),
    dietaryPrefs: confidentialCompartment(PII),
    approxArea: confidentialCompartment(LOC),
  },
};

for (const [objectName, fields] of Object.entries(domainPropertyClassifications)) {
  const obj = objectByName(objectName);
  for (const [propName, label] of Object.entries(fields)) {
    const prop = obj.properties[propName];
    if (!prop) {
      throw new Error(`Unknown classified property ${objectName}.${propName}`);
    }
    prop.classification = {
      sensitivity: label.sensitivity,
      compartments: [...label.compartments],
    };
  }
}

// TypeGroups covering 100% of business ObjectTypes (assigned AFTER all domains are composed).
businessDefinition.typeGroups = [
  {
    apiName: 'Travel',
    displayName: '出行',
    description: 'Places, routes, immediate bookings, confirmations and source-backed price estimates',
    objectTypes: [
      ...ride.objectTypes.map(type => type.apiName),
      amapRide.object,
      ...partnerRideLifecycle.objectTypes.map(type => type.apiName),
      petRideType,
      immediateRideType,
      'ActionConfirmation',
    ],
  },
  structuredClone(amapTypeGroup),
  {
    apiName: 'Scheduling',
    displayName: '排程',
    description: 'Resources, calendar availability, schedule plans, simulation approvals and multi-leg trips',
    objectTypes: [...scheduling.objectTypes.map(type => type.apiName), multiLegTripType, hotelSimulationApprovalType],
  },
  {
    apiName: 'Services',
    displayName: '服务',
    description: 'Provider-neutral service offerings, bookings and restaurant reservations',
    objectTypes: [
      ...services.objectTypes,
      ...luckin.objectTypes,
      ...mcdonalds.objectTypes,
      ...fliggy.objectTypes,
      ...marketplace.objectTypes,
      ...travelHandoffDefinition.objectTypes,
      ...fliggyHotelDefinition.objectTypes,
      ...fliggyFlightBookingDefinition.objectTypes,
      ...diningReservations.objectTypes,
      ...restaurantServices.objectTypes,
      ...tableCheckReservations.objectTypes,
      ...merchantAgentDefinition.objectTypes,
    ].map(type => type.apiName),
  },
  {
    apiName: 'PersonalPlaces',
    displayName: '个人地点',
    description: 'Owner-confirmed locations',
    objectTypes: [personalPlaceType, personalPlaceVersionType, 'ProviderDeliveryAddress'],
  },
  {
    apiName: 'LocalDelivery',
    displayName: '即时配送',
    description: 'Account-scoped local delivery search, cart, checkout and order lifecycle',
    objectTypes: [localDeliverySearchType, localDeliveryCartChangeType, localDeliveryCheckoutType, localDeliveryOrderType],
  },
  {
    apiName: 'TimedTravel',
    displayName: '定时出行',
    description: 'Authorized event trips, itinerary continuity, dependency reviews and active travel watches',
    objectTypes: [
      ...travel.objectTypes,
      ...journey.objectTypes,
      ...flight.objectTypes,
      ...itineraryDefinition.objectTypes,
      ...tripHotelDependencyDefinition.objectTypes,
      ...rideWatchDefinition.objectTypes,
    ].map(type => type.apiName),
  },
  {
    apiName: 'Decisions',
    displayName: '决策复盘',
    description: 'Recorded scenario decisions and independent post-outcome observations',
    objectTypes: [
      ...hotelTransferDefinition.objectTypes,
      ...itineraryDecisionDefinition.objectTypes,
      ...eventTripDecisionDefinition.objectTypes,
    ].map(type => type.apiName),
  },
  {
    apiName: 'InboundListeners',
    displayName: '入站事件监听',
    description: 'Normalized provider webhook and callback events ingested through Inbound Listeners',
    objectTypes: listenerDefinition.objectTypes.map(type => type.apiName),
  },
  {
    apiName: 'Payments',
    displayName: '付款',
    description: 'Merchant order handoff and independently read payment status',
    objectTypes: payments.objectTypes.map(type => type.apiName),
  },
  {
    apiName: 'Models',
    displayName: '三维模型',
    description: 'Model assets and annotations',
    objectTypes: applications.objectTypes.map(type => type.apiName),
  },
  {
    apiName: 'Documents',
    displayName: '业务文档',
    description: 'Versioned documents linked to business objects',
    objectTypes: documents.objectTypes.map(type => type.apiName),
  },
  {
    apiName: 'Scenarios',
    displayName: '方案',
    description: 'Persisted scenario metadata',
    objectTypes: ['OntologyScenario'],
  },
  {
    apiName: 'PeerCoordination',
    displayName: 'Peer A2A 协同',
    description: 'Consented Peer A2A profiles, bilateral pair organizations, multi-party dinner coordination sessions, and PSP-protected participant responses',
    objectTypes: [
      peerProfileType,
      peerConnectionType,
      coordinationSessionType,
      coordinationParticipantType,
    ],
  },
];

for (const group of businessDefinition.typeGroups) {
  for (const name of group.objectTypes) {
    const type = objectByName(name);
    type.groups = [...new Set([...(type.groups ?? []), group.apiName])];
    type.status = 'active';
  }
}
for (const type of businessDefinition.objectTypes) {
  const isProcessLog = Boolean(type.typeClasses?.some(tag => tag.kind === 'machinery-log'));
  if (!type.status && isProcessLog) {
    type.status = 'active';
  }
  const objectTags: TypeClassTag[] = isProcessLog
    ? [{ kind: 'lifecycle', name: 'process_log' }]
    : [
        ...(type.groups ?? []).map(group => ({ kind: 'domain', name: group })),
        ...(type.bitemporal ? [{ kind: 'temporal', name: 'bitemporal' }] : []),
      ];
  type.typeClasses = mergeTypeClasses(type.typeClasses, objectTags);
}
for (const iface of businessDefinition.interfaceTypes) {
  const contractName = iface.apiName === 'ProcessLog'
    ? 'machinery'
    : iface.apiName === 'Scenario'
      ? 'scenario'
      : iface.apiName.includes('Decision')
        ? 'decision'
        : 'provider_neutral';
  iface.typeClasses = mergeTypeClasses(iface.typeClasses, [{ kind: 'contract', name: contractName }]);
}

export type ActionEffectClass =
  | 'payment'
  | 'cancellation'
  | 'external_mutation'
  | 'external_read'
  | 'irreversible_commit'
  | 'internal_destructive'
  | 'internal_state';

const actionEffectGroups: Record<ActionEffectClass, readonly string[]> = {
  payment: [
    'PayTaobaoInstantDeliveryOrder',
    'ConfirmFliggyHotelPayment',
    'PayFliggyFlightBooking',
    'PaySyntheticPartnerRide',
  ],
  cancellation: [
    'CancelFliggyHotelBooking',
    'CancelFliggyHotelStay',
    'CloseFliggyFlightBooking',
    'CancelDiningTestReservation',
    'CancelTableCheckReservation',
    'CancelMerchantAgentBooking',
    'CancelDidiRideOrder',
    cancelDidiRideCommitmentAction,
    'CancelSyntheticPartnerRide',
  ],
  external_mutation: [
    'ExecuteEventTrip',
    'ExecuteHotelDependentTrip',
    'ExecuteEventRegistration',
    'CreateStripeSandboxOrder',
    'SubmitLuckinPickup',
    'ClaimMcDonaldsCoupons',
    'SubmitMcDonaldsDelivery',
    'ChangeLocalDeliveryCart',
    'SubmitLocalDeliveryOrder',
    'SelectHemaDeliveryWindow',
    'CreateFliggyHotelBooking',
    'ConfirmFliggyHotelStay',
    'CreateFliggyFlightBooking',
    'SubmitDiningTestReservation',
    'ConfirmTableCheckReservation',
    'HoldMerchantAgentBooking',
    'ConfirmMerchantAgentBooking',
    'VerifyMerchantAgentAdmission',
    'RecordPetRideReceipt',
    'BookDidiImmediateRide',
    'BookDidiRideWithEndpoints',
    confirmDidiRideCommitmentAction,
    'BookSyntheticPartnerRide',
  ],
  external_read: [
    'EstimateRide',
    'EstimateRideWithPlaceClues',
    'EstimateRideWithEndpoints',
    'EstimateAmapRide',
    'PrepareSchedulePlan',
    'CheckCalendarJourney',
    'SearchLumaEvents',
    'SearchRollingGoHotels',
    'SearchShopifyProducts',
    'ObserveDidiDrivingTime',
    'RefreshEventRegistration',
    'RefreshDidiRideOrder',
    'RefreshDidiRideOrderStatus',
    'ReconcileDidiImmediateRide',
    'StartDidiRideWatch',
    'CheckDidiRideWatch',
    'RecordDidiDriverPosition',
    'StartBookedFlightWatch',
    'StartFlightWatch',
    'CheckFlightWatch',
    'RefreshFlightWatch',
    'RecoverStripeSandboxOrder',
    'PrepareStripeLinkPayment',
    'HandoffStripeLinkPayment',
    'RefreshStripeLinkPayment',
    'PreviewLuckinPickup',
    'RefreshLuckinPickupStatus',
    'PreviewMcDonaldsDelivery',
    'RefreshMcDonaldsDeliveryStatus',
    'PlanAmapRoute',
    'MeasureAmapDistances',
    'InspectAmapTraffic',
    'ResolveAmapAddress',
    'ObserveAmapDrivingTime',
    'SearchFliggyHotels',
    'SearchFliggyFlights',
    'SearchTravelOffers',
    'SearchTaobaoProducts',
    'SearchJdProducts',
    'PrepareTaobaoPurchase',
    'PrepareJdPurchase',
    'CompareMarketplaceProducts',
    'SearchLocalDelivery',
    'SearchLocalDeliveryAtAddress',
    'BindTaobaoInstantDeliveryAddress',
    'BindHemaDeliveryAddress',
    'PreviewLocalDeliveryCheckout',
    'PrepareLocalDeliveryPayment',
    'RefreshLocalDeliveryOrder',
    'PrepareFliggyTravelHandoff',
    'PrepareFliggyHotelBooking',
    'RefreshFliggyHotelBooking',
    'ReviewTripHotelDependency',
    'PrepareFliggyFlightBooking',
    'RefreshFliggyFlightBooking',
    'PrepareDiningTestReservation',
    'PrepareDiningMiniProgramTestReservation',
    'RefreshDiningTestReservation',
    'FindRestaurants',
    'ReviewRestaurantVisit',
    'PrepareTableCheckReservation',
    'ReconcileTableCheckReservation',
    'ReconcileMerchantAgentBooking',
    'PreparePetRideHandoff',
    'ReviewHotelTransferOutcome',
    'PreparePartnerRideQuote',
    'PreparePartnerRideHandoff',
    'CreateSyntheticPartnerRideQuote',
    'ObserveSyntheticPartnerRide',
    peerCoordinationActions.proposeDinner,
    peerCoordinationActions.computeProposals,
  ],
  irreversible_commit: [
    'CommitSchedulePlan',
    'ApproveAndMergeScenarioReview',
  ],
  internal_destructive: [
    'RemoveScheduleActivity',
    'CancelMultiLegTrip',
    'CancelEventTrip',
    'CancelCalendarJourney',
    'CancelFlightWatch',
    'StopDidiRideWatch',
    'StopItineraryContinuity',
    'StopLocalDeliveryOrderObservation',
    'ExpireTableCheckReservation',
    'ExpireSyntheticPartnerRideQuote',
    'RejectScenarioReview',
    peerCoordinationActions.cancelSession,
    peerCoordinationActions.expireSession,
  ],
  internal_state: [
    'SaveScheduleActivity',
    'AttachPlanService',
    'PlanEventTrip',
    'AuthorizeEventTrip',
    'PrepareEventRegistration',
    'AuthorizeEventRegistration',
    'StartCalendarJourney',
    'StageCalendarJourneyPolicyReview',
    'RegisterGeometry',
    'AnnotateGeometry',
    'RegisterSchedulePlanDocument',
    'SubmitScenarioReview',
    'ApproveScenarioReview',
    'SubmitScenarioReviewForMerge',
    'AttachCalendarJourneyToPlan',
    'StartItineraryContinuity',
    'CheckItineraryContinuity',
    'ReportItineraryObservations',
    'EnableItineraryAutomation',
    'ApplyItineraryTransferProposal',
    'BindItinerarySource',
    'SetItineraryTransferRoute',
    'AcknowledgeItineraryHandoff',
    'CreateMultiLegTrip',
    'UpsertTripLeg',
    'ApplyTripReplanProposal',
    'RecordTripReplanOutcome',
    'StageScheduleRecommendation',
    'StageDiningActivity',
    approveHotelSimulationAction,
    'SavePersonalPlace',
    'AttachPersonalPlaceLocation',
    'BindTripHotelBooking',
    'ReplanTripHotelDependency',
    'RegisterMerchantAgent',
    'PrepareMerchantAgentBooking',
    peerCoordinationActions.upsertProfile,
    peerCoordinationActions.requestConnection,
    peerCoordinationActions.respondConnection,
    peerCoordinationActions.respondCoordination,
    peerCoordinationActions.confirmProposal,
  ],
};

/**
 * Scheduled Actions whose serialized ActionType contract is hashed into in-flight
 * `scheduled_actions.body.contract` rows across Ontology releases (for example v15
 * `CheckFlightWatch`). Their ActionType JSON stays contract-pinned while their
 * effect classification lives in `ACTION_EFFECT_BY_NAME` for consumer MCP safety hints.
 */
export const CONTRACT_PINNED_SCHEDULED_ACTIONS: ReadonlySet<string> = new Set([
  'CheckFlightWatch',
  'CheckCalendarJourney',
  'CheckDidiRideWatch',
  'ExecuteEventTrip',
  'ExecuteHotelDependentTrip',
  'ExecuteEventRegistration',
  'CheckItineraryContinuity',
  'ExpireTableCheckReservation',
  'RefreshLocalDeliveryOrder',
  'RefreshFliggyHotelBooking',
  'RefreshFliggyFlightBooking',
  'ReconcileDidiImmediateRide',
]);

const actionEffectByApiName = new Map<string, ActionEffectClass>();
for (const [effectClass, apiNames] of Object.entries(actionEffectGroups) as [ActionEffectClass, readonly string[]][]) {
  for (const apiName of apiNames) {
    if (actionEffectByApiName.has(apiName)) {
      throw new Error(`Duplicate Action effect classification for ${apiName}`);
    }
    actionEffectByApiName.set(apiName, effectClass);
  }
}

export const ACTION_EFFECT_BY_NAME: ReadonlyMap<string, ActionEffectClass> = actionEffectByApiName;

for (const action of businessDefinition.actionTypes) {
  const effectClass = actionEffectByApiName.get(action.apiName);
  if (!effectClass) {
    throw new Error(`Missing explicit effect TypeClass classification for Action ${action.apiName}`);
  }
  if (!CONTRACT_PINNED_SCHEDULED_ACTIONS.has(action.apiName)) {
    action.typeClasses = mergeTypeClasses(action.typeClasses, [{ kind: 'effect', name: effectClass }]);
  }
}

const comparedWeatherFn = businessDefinition.functionTypes.find(fn => fn.apiName === 'readComparedWeather');
if (comparedWeatherFn) {
  comparedWeatherFn.typeClasses = mergeTypeClasses(comparedWeatherFn.typeClasses, [{ kind: 'effect', name: 'external_read' }]);
}

const diningProfile = businessDefinition.agentProfiles!.find(profile => profile.apiName === 'Dining')!;
diningProfile.actions = [
  ...(diningProfile.actions ?? []),
  'FindRestaurants',
  'ReviewRestaurantVisit',
  'PrepareTableCheckReservation',
  'ConfirmTableCheckReservation',
  'ReconcileTableCheckReservation',
  'CancelTableCheckReservation',
];
diningProfile.functions = [
  ...(diningProfile.functions ?? []),
  'readRestaurantSearch',
  'readRestaurantVisit',
  'readTableCheckReservation',
];
diningProfile.instructions = [
  ...(diningProfile.instructions ?? []),
  {
    action: 'FindRestaurants',
    function: 'readRestaurantSearch',
    text: 'Choose an exact venue from an authorized source. Keep distinct branch identities across suppliers. For Resy, specify the source explicitly and request the original PA’s official connector. For enterprise Meituan, supply a verified GCJ-02 point.',
  },
  {
    action: 'ReviewRestaurantVisit',
    function: 'readRestaurantVisit',
    text: 'Review current options for the exact date and party size. A link or booking-support flag is a handoff, never an available slot, held table or confirmed reservation.',
  },
  {
    action: 'ConfirmTableCheckReservation',
    function: 'readTableCheckReservation',
    text: 'Show exact offered terms and obtain the user’s approval on the original task. Read back the original reservation. If the supplier outcome is unknown, use reconciliation without resubmission.',
  },
];
