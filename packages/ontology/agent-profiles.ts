import {
  deliveryAddressNames, deliveryAddressType, localDeliverySearchAddressLink, personalDeliveryAddressLink,
} from './delivery-addresses.js';
import { personalPlaceType, savePersonalPlace } from './personal-places.js';
import {
  localDeliveryAddressedSearchAction, localDeliveryAddressedSearchRead, localDeliveryInquiryInterface,
  localDeliveryProviders, localDeliverySearchAction, localDeliverySearchRead, localDeliverySearchType,
} from './local-delivery.js';
import {
  deliveryTradeServices, localDeliveryCartChangeType, localDeliveryCartCheckoutLink,
  localDeliveryCartEditingInterface, localDeliveryCheckoutOrderLink, localDeliveryCheckoutType,
  localDeliveryOrderType, localDeliveryOrderingInterface, localDeliverySearchCartLink,
  localDeliveryTradeActions, localDeliveryTradeReads,
} from './local-delivery-trade.js';
import { bookWithEndpoints, estimateWithEndpoints, immediateRideRouteLink } from './didi-ride-endpoints.js';
import { bookImmediateRideAction, immediateRideInterface, immediateRideType, reconcileImmediateRideAction } from './didi-immediate-ride.js';
import { amapRide } from './amap-ride.js';
import {
  amapDrivingEstimateType, amapObservations, amapPointType, observeAmapDrivingAction,
} from './amap-observations.js';
import { partnerRideServices } from './partner-rides.js';
import {
  multiLegTripActions,
  multiLegTripFunctionNames,
  multiLegTripStatusLogType,
  multiLegTripType,
} from './multi-leg-trip.js';
import {
  coordinationParticipantType,
  coordinationSessionParticipantsLink,
  coordinationSessionStateLogType,
  coordinationSessionType,
  peerConnectionType,
  peerCoordinationActions,
  peerCoordinationFunctionNames,
  peerProfileType,
} from './peer-a2a.js';
import type { OntologyDocument } from './schema.js';

export { sandboxAgentCapability, historicalAgentSandboxResources } from './sandbox.js';
export type AgentProfile = NonNullable<OntologyDocument['agentProfiles']>[number];

/** Tool discovery profiles shipped in the EIGOS definition. Terms only preload definitions. */
export const businessAgentProfiles: AgentProfile[] = [
  {
    apiName: 'AmapTransport',
    terms: ['高德路线', '公交', '地铁', '骑行', '测距', '距离测量', '路况', '地理编码', '地址转坐标',
      'cycling route', 'transit route', 'traffic conditions', 'measure distance', 'geocode'],
    objects: [...Object.values(amapObservations).map(item => item.type), amapPointType, amapDrivingEstimateType],
    interfaces: [...Object.values(amapObservations).map(item => item.iface), 'Location', 'DrivingEstimate'],
    actions: [...Object.values(amapObservations).map(item => item.action), observeAmapDrivingAction],
    functions: ['readAmapObservation'],
    instructions: [
      { action: 'ResolveAmapAddress', function: 'readAmapObservation',
        text: 'Resolve named endpoints with MapAddressResolution.geocode. When ambiguous, show the candidates and use only the user’s chosen AmapQueryPoint.' },
      { action: 'PlanAmapRoute', function: 'readAmapObservation',
        text: 'Use MapRoutePlanning.plan for a known mode and the confirmed AmapQueryPoint references or explicit GCJ-02 coordinates. Transit requires Amap city codes such as 021 for Shanghai, distinct from optional administrative codes. Read the same result with resultParameter observation.' },
      { action: 'MeasureAmapDistances', function: 'readAmapObservation',
        text: 'Use MapDistanceMeasurement.measure for multiple origin points and one chosen destination. Report the requested distance mode.' },
      { action: 'InspectAmapTraffic', function: 'readAmapObservation',
        text: 'Use MapTrafficInspection.inspect for a known geographic rectangle. Preserve the observation time and unknown traffic status.' },
      { action: observeAmapDrivingAction, function: 'readAmapObservation',
        text: 'Use DrivingEstimate.observe on AmapDrivingEstimate for driving duration and distance between verified Location endpoints with explicit GCJ-02 or WGS-84 coordinates.' },
    ],
  },
  {
    apiName: 'AmapRideQuote',
    terms: ['高德打车', '高德叫车', '高德车费', '高德估价', 'amap ride', 'amap taxi', 'gaode taxi'],
    objects: [amapRide.object], interfaces: [amapRide.interface], actions: [amapRide.action], functions: [amapRide.read],
    instructions: [{ action: amapRide.action, function: amapRide.read, text:
      'When the user requests an Amap fare or wants to see Amap options, use complete_with_action with RidePlanInquiry.estimate on AmapRidePlan and readAmapRideEstimate (resultParameter: plan). Pass both named places and their full administrative city names. For place_required, show the candidates and request a specific address before asking Amap again. Report observed fare ranges and their source time. This Action only quotes and never places an order.' }],
  },
  {
    apiName: 'RideQuote',
    terms: ['打车', '滴滴', '估价', '车费', '车价', '询价', '出租车', 'didi', 'taxi', 'ride quote', 'fare only', 'fare estimate', '打车链接', '滴滴跳转', '滴滴小程序', 'ride link',
      '叫个车', '打个车', '叫车估价', '叫车多少钱', '叫车费用', '网约车', '专车', '快车', '用车'],
    objects: ['RideRequest', 'Route', 'Place', 'RideEstimate', personalPlaceType],
    interfaces: ['RideInquiry', 'RideInquiryWithPlaceClues', 'RideEstimatable'],
    actions: ['EstimateRide', 'EstimateRideWithPlaceClues', estimateWithEndpoints],
    functions: ['readRideEstimates', 'readInteractiveRideEstimate', 'generateDidiRideAppLink'],
    instructions: [
      { function: 'generateDidiRideAppLink', text: 'When asked for an App or mini-program link, use complete_with_action with the ride estimate Interface Action and generateDidiRideAppLink as the result Function (resultParameter: request). Pass serviceClass only for a vehicle the user selected. For an existing quote, pass its RideRequest reference and, when applicable, the selected RideEstimate (estimate) or multiple RideEstimate references (estimates). The user completes the booking on DiDi.' },
      { action: 'EstimateRide', function: 'readRideEstimates', text: 'When the user provides the city, pickup and destination for a DiDi or provider-unspecified fare inquiry, use complete_with_action with RideInquiry.estimate on RideRequest and readRideEstimates (resultParameter: request). Include serviceClass only for a specified vehicle class.' },
      { action: estimateWithEndpoints, function: 'readInteractiveRideEstimate',
        text: 'For a saved endpoint such as home or work, query PersonalPlace by role with select [id, name, role]. Use RideInquiryWithPlaceClues.estimateWithEndpoints and pass originPersonalPlace or destinationPersonalPlace as {place: reference, revision}. Omit origin for the original PA’s current device pickup when that is the requested origin. Keep the exact confirmed endpoint and use readInteractiveRideEstimate (resultParameter: request). Ask for an exact endpoint if the personal place is unavailable or permission is missing.' },
      { action: 'EstimateRideWithPlaceClues', function: 'readInteractiveRideEstimate', text: 'For DiDi or provider-unspecified read-only inquiries, use RideInquiryWithPlaceClues.estimate on RideRequest with readInteractiveRideEstimate when the user also requests driving time, provides landmark clues, or the named ride inquiry cannot be used. Pass a given pickup or itinerary point as origin. With authorized device location, omit origin to ask the original PA for fresh phone location and verify its coordinate system. Omit a missing destination so the Action asks for it. Pass only a city established by the user. Keep nearby landmarks separate and preserve ambiguous names for the Action to resolve.' },
    ],
  },
  {
    apiName: 'PartnerRideQuote',
    terms: ['Uber', '优步', 'Grab'],
    objects: ['PartnerRideQuote', 'PartnerRideHandoff'],
    interfaces: ['PartnerRideQuoting'],
    actions: ['PreparePartnerRideQuote', 'PreparePartnerRideHandoff'],
    functions: [...Object.values(partnerRideServices).map(service => service.function), 'readPartnerRideQuote', 'readPartnerRideHandoff'],
    instructions: [
      { function: partnerRideServices.Uber.function, text: 'For an explicit Uber request use estimateUberRide. Use only confirmed WGS84 endpoints and addresses. Ask for missing or ambiguous locations. Return the Uber handoff for the user to confirm in the App.' },
      { function: partnerRideServices.Grab.function, text: 'For an explicit Grab request use estimateGrabRide. Use only confirmed WGS84 endpoints and addresses. Ask for missing or ambiguous locations. Return the Grab handoff for the user to confirm in the App.' },
      { action: 'PreparePartnerRideQuote', function: 'readPartnerRideQuote', text: 'When a user requests a recorded partner ride quote, call complete_with_action with PartnerRideQuoting.estimate using implementation PartnerRideQuote and bind its returned quote to readPartnerRideQuote. Confirm WGS84 endpoints first.' },
      { action: 'PreparePartnerRideHandoff', function: 'readPartnerRideHandoff', text: 'For a user-selected vehicle from a recorded partner quote, call PartnerRideQuoting.handoff with the original quote reference as both the target and quote input, plus the exact vehicle id. The user confirms the order in the App.' },
    ],
  },
  {
    apiName: 'DidiImmediateBooking',
    terms: ['帮我叫车', '立即叫车', '马上叫车', '现在叫车', '下单叫车', '叫一辆车', '叫辆车', '打一辆车', '打辆车', '现在打车', '现在下单', 'book a ride', 'call a taxi'],
    objects: [immediateRideType, 'DidiRideOrder', 'Route', personalPlaceType],
    interfaces: [immediateRideInterface],
    actions: [bookImmediateRideAction, bookWithEndpoints],
    links: [immediateRideRouteLink],
    functions: ['readDidiImmediateRide'],
    instructions: [{
      action: bookImmediateRideAction, function: 'readDidiImmediateRide',
      text: 'For clients using the legacy booking contract on DiDi or with no named provider, use complete_with_action with ImmediateRideBooking.book on DidiImmediateRide and readDidiImmediateRide (resultParameter: ride). Pass only known endpoints and an explicitly requested vehicle and let the Action ask for missing inputs and obtain authenticated PA approval. If the request is only a quote, an App link or a future ride, use the corresponding inquiry or planning capability.',
    }, {
      action: bookWithEndpoints, function: 'readDidiImmediateRide',
      text: 'For an explicit order now on DiDi or with no named provider, prefer ImmediateRideBooking.bookWithEndpoints on DidiImmediateRide. For home or work, query PersonalPlace by role and send the reference and revision on the correct side. Omit origin only for current pickup from the original PA. The Action asks for missing information and requires exact fare approval. The result is linked to its confirmed route and original order. For a quote only, use the ride inquiry capability.',
    }],
  },
  {
    apiName: 'DidiOrderManagement',
    terms: ['取消滴滴', '取消订单', '取消打车', '取消叫车', '滴滴订单', '滴滴司机', 'cancel ride', 'cancel taxi', 'didi order'],
    objects: ['DidiRideOrder', 'DidiRideWatch', 'EventTrip', immediateRideType],
    interfaces: ['RideOrder', 'CancelableRideOrder'],
    actions: [reconcileImmediateRideAction, 'RefreshDidiRideOrderStatus', 'CancelDidiRideOrder', 'RefreshDidiRideOrder', 'StartDidiRideWatch', 'StopDidiRideWatch'],
    functions: ['readDidiImmediateRide', 'readDidiRideOrder', 'readDidiRideWatch', 'readDidiDriverPosition', 'reverseGeocodeDidi'],
    instructions: [
      { action: reconcileImmediateRideAction, function: 'readDidiImmediateRide',
        text: 'For an immediate booking marked submitted or unknown, read the original ride and apply ReconcileDidiImmediateRide with that ride reference, then readDidiImmediateRide (resultParameter: ride). Report unknown if the original order cannot be identified.' },
      { action: 'RefreshDidiRideOrderStatus', function: 'readDidiRideOrder',
        text: 'For a one-shot status refresh on any existing linked DidiRideOrder (immediate ride or timed trip), use RideOrder.refresh (RefreshDidiRideOrderStatus) with that order reference and readDidiRideOrder (resultParameter: order).' },
      { function: 'readDidiRideWatch', text: 'For pickup and journey progress follow the original DidiRideOrder.watches link and read the matching watch. Report its observedAt and reason. Stopped or expired tracking does not establish ride completion or settlement.' },
      { action: 'CancelDidiRideOrder', function: 'readDidiRideOrder', text: 'Identify the exact linked original DiDi order. Cancellation is submitted directly by the authenticated PA through CancelableRideOrder.cancel with confirmCancellation=true after user approval. Read the original cancellation outcome before reporting success. An unresolved attempt permits readback only.' },
    ],
  },
  {
    apiName: 'DidiMaps',
    terms: ['滴滴地图', '滴滴路线', '滴滴周边', '滴滴地址', '滴滴公交', '滴滴步行', '滴滴骑行', 'didi maps'],
    functions: ['searchDidiPlaces', 'reverseGeocodeDidi', 'searchDidiNearbyPlaces', 'estimateDidiMapRoute'],
  },
  {
    apiName: 'PetRideTrial',
    terms: ['宠物', '携宠', '带狗', '带猫', '带着狗', '带着猫', '狗狗', '猫咪', 'pet ride', 'pet-friendly ride'],
    objects: ['PetRideHandoff'],
    interfaces: ['PetRide'],
    actions: ['PreparePetRideHandoff', 'RecordPetRideReceipt'],
    functions: ['readPetRideHandoff'],
    instructions: [
      { action: 'PreparePetRideHandoff', function: 'readPetRideHandoff', text: 'For an explicitly requested synthetic pet ride trial, apply PreparePetRideHandoff with the exact pickup, destination, pet details and requested pet vehicle. Then use complete_with_action for the returned object’s PetRide.recordReceipt with readPetRideHandoff (resultParameter: handoff). The original PA provides the test quote, approval and original-order readback. Ordinary DiDi quotes do not establish that a car accepts pets.' },
    ],
  },
  {
    apiName: 'SchedulePlanning',
    terms: ['日历', '排程', '行程', '安排', '时段', 'schedule', 'calendar', 'planning', 'itinerary', 'time slot',
      '日程', '有空吗', '有没有空', '什么时候有空', '哪天有空', '空闲时间', '有没有时间'],
    objects: ['SchedulePlan', 'ScheduledActivity', 'ScheduleResource', 'CalendarAvailability', 'SchedulePlanStateLog',
      'CalendarJourney', 'ItineraryContinuity', 'ItineraryContinuityStateLog'],
    interfaces: ['SchedulablePlan'],
    actions: ['PrepareSchedulePlan', 'SaveScheduleActivity', 'StageScheduleRecommendation',
      'AttachCalendarJourneyToPlan', 'StartItineraryContinuity', 'BindItinerarySource', 'EnableItineraryAutomation',
      'ApplyItineraryTransferProposal', 'AcknowledgeItineraryHandoff', 'StopItineraryContinuity'],
    functions: ['findScheduleSlots', 'readSchedulePlan', 'validateSchedule', 'recommendSchedule', 'readScheduleJourney'],
    instructions: [
      { action: 'PrepareSchedulePlan', text: 'Obtain calendar availability through the published planning capability. It requests authorized data from the original PA and resumes this same task. For replanning an existing SchedulePlan, create a Scenario first, call its live PrepareSchedulePlan Action with input.plan and input.scenarioId, then read and edit that same Scenario. Keep proposed fields staged and validate the returned plan. The PA explicitly applies a reviewed merge.' },
      { function: 'readScheduleJourney', text: 'After a calendar receipt, keep the returned SchedulePlan reference for activity edits and review. Use complete_with_function with that reference for a requested itinerary readback. If a required source, choice or approval is missing, use request_clarification on this same task and state what is missing.' },
      { action: 'StartItineraryContinuity', function: 'readScheduleJourney', text: 'Keep the original SchedulePlan. Read its linked calendar evidence, orders and follow-up before proposing a change. Ask the PA to explicitly start follow-up of the selected flight, transfer and hotel activities on that plan. Provide any verified original orders and the selected calendar monitor and revision to this Action for automatic reassessment.' },
      { action: 'ApplyItineraryTransferProposal', text: 'Apply only the exact internal transfer proposal reviewed by the owner after confirming there is no active ride to change. A real booking, modification or cancellation requires authorization for the original supplier Action.' },
    ],
  },
  {
    apiName: 'BookedFlightMonitoring',
    terms: ['行程监测','跟踪我的航班','关注航变','航班变动提醒','monitor my booked flight','flight change alert'],
    objects: ['FliggyFlightBooking','FlightWatch'], links: ['FliggyFlightBookingWatch'],
    functions: ['prepareBookedFlightWatch','readFliggyFlightBooking','readFlightWatch'],
    actions: ['StartBookedFlightWatch','CancelFlightWatch'],
    instructions: [
      { function:'prepareBookedFlightWatch', text:'Use the original booking to prepare a monitoring proposal. Present the chosen sources, maximum checks and deadline to the owner. A booking or payment approval applies only to that transaction.' },
      { action:'StartBookedFlightWatch', text:'Use monitoring settings explicitly authorized for this booking and leg. Read the linked watch for the latest provider evidence and changes.' },
    ],
  },
  {
    apiName: 'TravelOrderProgress',
    terms: ['酒店取消进度', '酒店退款进度', '机票出票', '出票了吗', 'hotel cancellation status', 'ticket issuance'],
    objects: ['FliggyHotelBooking','FliggyFlightBooking'],
    functions: ['readFliggyHotelBooking','readFliggyFlightBooking'],
    instructions: [
      { function: 'readFliggyHotelBooking', text: 'Identify the original booking and read its last verified supplier state and observation time. Distinguish cancellation from refund settlement. Query the booking for cancellationObservation when present.' },
      { function: 'readFliggyFlightBooking', text: 'Identify the original flight order. Report payment and ticket issuance separately using independent supplier evidence. Query issuanceState and issuanceObservation when present.' },
    ],
  },
  {
    apiName: 'TravelOffers',
    terms: ['酒店', '机票', '航班', 'hotel', 'flight', 'travel offer', 'rollinggo', 'fliggy', '飞猪',
      '住哪', '住宿', '订房', '宾馆', '民宿', '飞机'],
    objects: ['TravelOfferSearch','FliggyTravelOfferHandoff'],
    interfaces: ['TravelOfferSelection','TravelOfferInquiry', 'FlightSearch', 'HotelSearch', 'HotelOffer'],
    actions: ['PrepareFliggyTravelHandoff','SearchTravelOffers', 'SearchRollingGoHotels', 'PrepareFliggyHotelBooking', 'PrepareFliggyFlightBooking'],
    functions: ['readFliggyTravelHandoff','readTravelOfferSearch', 'readServiceSearchPages', 'readServiceSearch', 'readServiceOffering'],
    instructions: [
      { action: 'PrepareFliggyTravelHandoff', function:'readFliggyTravelHandoff', text:'When the user selects a FlyAI trial or keyed hotel or flight offer, call TravelOfferSelection.prepare on FliggyTravelOfferHandoff with the selected offer and its search page references. Return the verified supplier review link using readFliggyTravelHandoff bound to handoff. Keep the displayed fare and access mode. A handoff creates no supplier order.' },
      { action: 'SearchTravelOffers', function: 'readTravelOfferSearch', text: 'For a multi-supplier query, use the TravelOfferInquiry.search Interface Action on TravelOfferSearch so the supplier reads run concurrently. Default to it for hotel searches unless the user explicitly chooses one provider. Apply it once for RollingGo and Fliggy. Use the same user criteria for participating suppliers. For direct results use complete_with_action and bind readTravelOfferSearch to search. For a coordinated itinerary search before opening a Scenario. Preserve supplier outcomes, access mode and display prices.' },
      { action: 'PrepareFliggyHotelBooking', text: 'For a booking proposal use the installed partner hotel rate and a private profile reference supplied by the owner. Present the preview terms and digest. Report payment and hotel confirmation only with independent evidence.' },
      { action: 'PrepareFliggyFlightBooking', text: 'For a booking proposal use the installed partner fare and a private profile reference supplied by the owner. Present the preview terms and digest. Report payment and ticket issuance only with independent evidence.' },
    ],
  },
  {
    apiName: 'MarketplaceSearch',
    terms: ['淘宝', '京东', '比价', '商品价格', '网购', '哪里买', '哪里便宜', '搜商品', 'taobao', 'jd.com', 'product search', 'price comparison'],
    objects: ['MarketplaceProductComparison'],
    interfaces: ['MarketplaceComparisonInquiry'],
    actions: ['CompareMarketplaceProducts'],
    functions: ['readMarketplaceProductComparison'],
    instructions: [{
      action: 'CompareMarketplaceProducts', function: 'readMarketplaceProductComparison',
      text: 'For marketplace catalogue searches across stores, use complete_with_action with MarketplaceComparisonInquiry.search on MarketplaceProductComparison, binding the result to search. The Action queries Taobao and JD concurrently with the same criteria. Preserve each source outcome and unmatched offers. If the user explicitly requests only one platform, use its dedicated search.',
    }],
  },
  {
    apiName: 'PersonalPlaces',
    terms: ['家里', '我家', '到家', '回家', '家附近', '家地址', '家的地址', '公司附近', '常用地址', '记住地址', 'home address'],
    objects: [personalPlaceType],
    actions: [savePersonalPlace],
    functions: ['searchNearbyPersonalPlace'],
    instructions: [
      { action: savePersonalPlace, text: 'Save or replace a PersonalPlace only when the user has explicitly requested and confirmed the address and its role. Query PersonalPlace by role first and use the current revision when replacing it. Preserve device location for the original task only.' },
      { function: 'searchNearbyPersonalPlace', text: 'For nearby map results around home or work, query PersonalPlace by role with select [id, name, role] and pass that object reference to searchNearbyPersonalPlace. For nearby maps around the user now, omit location in searchNearbyPlaces so the original PA can provide a fresh device position.' },
    ],
  },
  ...localDeliveryProviders.map(provider => {
    const service = deliveryTradeServices[provider], { read } = service;
    const taobao = provider === 'TaobaoInstantDelivery', address = deliveryAddressNames(provider);
    return {
      apiName: provider,
      terms: taobao ? ['淘宝闪购', '闪购', '淘宝外卖', 'taobao instant delivery'] : ['盒马', '盒马鲜生', 'hema', 'freshippo'],
      objects: [
        localDeliverySearchType, localDeliveryCartChangeType, localDeliveryCheckoutType, localDeliveryOrderType,
        deliveryAddressType, personalPlaceType,
      ],
      interfaces: [localDeliveryInquiryInterface, localDeliveryCartEditingInterface, localDeliveryOrderingInterface],
      actions: [
        localDeliverySearchAction, localDeliveryAddressedSearchAction, address.bind,
        localDeliveryTradeActions.change, localDeliveryTradeActions.preview, localDeliveryTradeActions.submit,
        localDeliveryTradeActions.preparePayment, localDeliveryTradeActions.refresh,
        localDeliveryTradeActions.stopObservation,
        taobao ? localDeliveryTradeActions.pay : localDeliveryTradeActions.selectWindow,
      ],
      links: [
        localDeliverySearchCartLink, localDeliveryCartCheckoutLink, localDeliveryCheckoutOrderLink,
        localDeliverySearchAddressLink, personalDeliveryAddressLink,
      ],
      functions: [
        localDeliverySearchRead, localDeliveryAddressedSearchRead, address.list,
        localDeliveryTradeReads.cartChange, localDeliveryTradeReads.checkout, ...Object.values(read),
      ],
      instructions: [
        { action: localDeliveryAddressedSearchAction, function: localDeliveryAddressedSearchRead, text:
          'Use complete_with_action with ' + localDeliveryInquiryInterface + '.searchAt on ' + localDeliverySearchType + ' (provider: ' + provider + ') and ' + localDeliveryAddressedSearchRead + ' (resultParameter: search). For delivery to home or work, query PersonalPlace by role with select [id, name, role] and supply destination source personal with its reference. Use source selected only when the account’s selected address is appropriate for the request. For a request to deliver to the user here, ask them to confirm the actual delivery address in the supplier account before using the selected address. An unlinked or changed address requires review. Preserve the resulting deliveryAddress reference and original search for later operations.' },
        { action: address.bind, function: address.list, text:
          'Read this supplier account’s delivery addresses. Bind an address to a PersonalPlace only after the user reviews and confirms that exact address and role. Use its addressKey and the current PersonalPlace revision.' },
        { action: localDeliverySearchAction, function: localDeliverySearchRead, text: taobao
          ? 'For an account-selected legacy search, use provider TaobaoInstantDelivery for dishes, nearby stores or menus. A Hema merchant returned by this source is a Taobao Instant Delivery observation.'
          : 'For an account-selected legacy search, use provider Hema for the direct Hema account and its selected delivery groups. Report listed prices, checked SKU stock, unknown quantities and verification requirements.' },
        { action: localDeliveryTradeActions.submit, function: localDeliveryTradeReads.checkout,
          text: 'Use ' + localDeliveryCartEditingInterface + '.change on ' + localDeliveryCartChangeType + ' and ' + localDeliveryOrderingInterface +
            '.submit on ' + localDeliveryCheckoutType + ' with complete_with_action. Pass the original search reference when changing the cart. Preserve the original checkout and PA approval from this provider.' },
        taobao
          ? { action: localDeliveryTradeActions.pay, text: 'Use LocalDeliveryOrdering.pay to obtain separate approval for the original Taobao Instant Delivery amount, then refresh its independent payment state.' }
          : { action: localDeliveryTradeActions.preparePayment, text: 'Use LocalDeliveryOrdering.selectWindow when a Hema delivery window is required, and hand off only the original Hema order to the Hema official app for payment.' },
      ],
    };
  }),
  {
    apiName: 'Dining',
    terms: ['餐厅', '订位', '约饭', '吃饭', '菜单', '大众点评', 'dianping', 'restaurant', 'dining', 'table availability',
      '订座', '位子', '好吃', '餐馆', '吃什么', '订餐', '午饭', '晚饭'],
    actions: ['StageDiningActivity'],
    functions: ['readDiningAvailability', 'readDiningWebAvailability', 'readDiningMiniProgramAvailability',
      'searchDianpingRestaurants', 'readDianpingRestaurant'],
    instructions: [
      { action: 'StageDiningActivity', function: 'readDiningAvailability', text: 'For a dining day trip, verify the exact dish and meal window independently, check driving legs and weather as needed, and stage the meal with its original PA evidence request ID. Confirm that the full trip fits the original PA calendar.' },
    ],
  },
  {
    apiName: 'MapsAndWeather',
    terms: ['高德', '地图', '天气', '驾车', '导航', '路线', 'weather', 'forecast', 'map', 'driving',
      '下雨', '下雪', '气温', '温度', '刮风', '怎么走', '多远', '堵车'],
    functions: ['readMapPlace', 'geocodeAddress', 'reverseGeocode', 'searchMapPlaces', 'searchNearbyPlaces', 'estimateMapRoute', 'readComparedWeather', 'readWeather'],
    instructions: [
      { function: 'readComparedWeather', text: 'For weather in a named city or district in China, make one readComparedWeather call. For an answer consisting only of the weather, use complete_with_function. Select current for conditions now and forecast for a future date. Report both sources and their available dates, preserve disagreements and source failures, and retain QWeather attribution. Compare comparable fields when locationAgreement is same. If it is different or unconfirmed, report the locations separately. Do not average conditions or temperatures.' },
      { function: 'readWeather', text: 'Use the single Amap source when specifically requested, or for exact coordinates, a planned place or the original PA location when a named city is unavailable. Do not use it to silently replace a multi-source result.' },
    ],
  },
  {
    apiName: 'CoffeePickup',
    terms: ['瑞幸', '咖啡', 'luckin', 'coffee', '拿铁', '美式', '生椰', '卡布奇诺'],
    actions: ['PreviewLuckinPickup', 'SubmitLuckinPickup', 'RefreshLuckinPickupStatus'],
    functions: ['readLuckinPickup'],
    instructions: [
      { action: 'PreviewLuckinPickup', text: 'For explicitly requested pickup terms, have the original PA confirm the store, exact SKUs and quantities. Present the preview in the original task and preserve its confirmation and supplier receipt.' },
      { action: 'RefreshLuckinPickupStatus', function: 'readLuckinPickup', text: 'For pickup follow-up, refresh and read the original pickup order under its authorized PA connection.' },
      { action: 'SubmitLuckinPickup', text: 'Recover an uncertain submission by reading the original order. Report payment only when the provider confirms it.' },
    ],
  },
  {
    apiName: 'McDonalds',
    terms: ['麦当劳', '麦乐送', '金拱门', '麦麦省', '巨无霸', '麦辣鸡腿堡', '麦旋风', '薯条',
      'mcdonalds', 'mcdonald', 'mcdelivery', 'big mac'],
    objects: ['McDonaldsDeliveryOrder', 'McDonaldsStore', 'McDonaldsCouponClaim'],
    actions: ['ClaimMcDonaldsCoupons', 'PreviewMcDonaldsDelivery', 'SubmitMcDonaldsDelivery', 'RefreshMcDonaldsDeliveryStatus'],
    functions: [
      'readMcDonaldsCampaigns', 'listMcDonaldsAvailableCoupons', 'listMcDonaldsMyCoupons',
      'listMcDonaldsStoreCoupons', 'listMcDonaldsNutritionFoods', 'listMcDonaldsDeliveryAddresses',
      'listMcDonaldsDeliveryStores', 'listMcDonaldsMeals', 'readMcDonaldsMealDetail',
      'listMcDonaldsOrders', 'readMcDonaldsDeliveryStatus', 'readMcDonaldsDelivery', 'readMcDonaldsCouponClaim',
    ],
    instructions: [
      { action: 'PreviewMcDonaldsDelivery', text: 'Read saved McDelivery addresses, resolve deliverable stores with listMcDonaldsDeliveryStores, and read menu items from the original PA before previewing. Never invent storeCode, beCode, addressId or productCode. Present the calculated total, delivery fee and packing fee on the original task.' },
      { action: 'SubmitMcDonaldsDelivery', function: 'readMcDonaldsDelivery', text: 'Only submit an approved preview on the same authenticated PA task. Payment URLs stay on the PA. Recover uncertain submissions by reading the original order.' },
      { action: 'RefreshMcDonaldsDeliveryStatus', function: 'readMcDonaldsDelivery', text: 'Refresh and read the original McDelivery order under its authorized PA connection.' },
      { action: 'ClaimMcDonaldsCoupons', function: 'readMcDonaldsCouponClaim', text: 'Claiming coupons mutates the owner’s McDonald’s account and requires explicit PA confirmation.' },
    ],
  },
  {
    apiName: 'Events',
    terms: ['luma', '报名', '活动', 'event registration', '讲座', '聚会', 'meetup'],
    actions: ['SearchLumaEvents', 'PrepareEventRegistration'],
    functions: ['readServiceSearch', 'readServiceOffering'],
    instructions: [
      { action: 'SearchLumaEvents', text: 'Use the original PA-connected account when no server connection is available. A provider information request pauses this exact task. Preserve its request ID and source identity.' },
      { action: 'PrepareEventRegistration', text: 'Report the state evidenced by the workflow. A proposed registration awaits approval, and accepted registration requires independently observed supplier evidence.' },
    ],
  },
  {
    apiName: 'TravelMonitoring',
    terms: ['行程提醒', '追踪航班', '航班提醒', '航班监控', 'travel reminder', 'flight watch', 'flight tracking',
      '延误', '航班动态', '航班状态', '起飞时间', '到达时间'],
    functions: ['readCalendarJourney', 'readFlightWatch', 'readDidiRideWatch'],
    instructions: [
      { function: 'readCalendarJourney', text: 'Use the original journey reference to read the current reminder. Starting or stopping monitoring requires the PA to explicitly submit the corresponding Action with the selected event identities.' },
    ],
  },
  {
    apiName: 'MultiLegTripPlanning',
    terms: [
      '多段行程', '多城行程', '多日行程', '跨城旅行', '出差行程', '联程行程', '延误联动',
      'multi-leg trip', 'multi-city trip', 'multi-day trip', 'trip planner', 'cascading delay',
    ],
    objects: [multiLegTripType, multiLegTripStatusLogType],
    actions: Object.values(multiLegTripActions),
    functions: [
      multiLegTripFunctionNames.validate,
      multiLegTripFunctionNames.simulateDelay,
      multiLegTripFunctionNames.rankReplans,
      multiLegTripFunctionNames.exportIcs,
      multiLegTripFunctionNames.buildHandoffs,
    ],
    instructions: [
      {
        action: multiLegTripActions.create,
        function: multiLegTripFunctionNames.validate,
        text: 'Create an owner-isolated MultiLegTrip with flights, hotels, ground transfers, confirmed Peer A2A dinners, and activities. Validate continuity, post-flight buffers, overlaps, city transitions, and hotel check-in/check-out gaps without making external bookings or calendar writes.',
      },
      {
        action: multiLegTripActions.applyReplanProposal,
        function: multiLegTripFunctionNames.simulateDelay,
        text: 'Simulate cascading delay or cancellation impacts first with simulateMultiLegTripDelay (or rank multi-strategy candidates with rankMultiLegTripReplans) to obtain the canonical SHA-256 termsDigest. Present per-leg remediations to the user and apply only the exact verified termsDigest and revision through ApplyTripReplanProposal.',
      },
      {
        action: multiLegTripActions.recordReplanOutcome,
        function: multiLegTripFunctionNames.rankReplans,
        text: 'Use rankMultiLegTripReplans to generate and ML-rank up to 5 feasible replanning strategies with full model provenance, and record post-trip actual outcomes via RecordTripReplanOutcome to support closed-loop model evaluation.',
      },
      {
        function: multiLegTripFunctionNames.exportIcs,
        text: 'Export a unified RFC 5545 .ics calendar bundle covering all non-canceled legs with deterministic UIDs and zero external calendar writes.',
      },
      {
        function: multiLegTripFunctionNames.buildHandoffs,
        text: 'Generate structured Route 1 FlyAI flight/hotel search queries and DiDi ride estimate parameters per leg so the PA can execute supplier handoffs without re-typing details.',
      },
    ],
  },
  {
    apiName: 'PeerCoordination',
    terms: [
      'peer a2a', 'peer agent', 'peer coordination', 'dinner coordination', 'peer dinner', 'peer invite',
      'friend dinner', 'agent互联', '好友聚餐', '多人聚餐', '聚餐协调', '好友约饭', '邀请好友',
    ],
    objects: [
      peerProfileType,
      peerConnectionType,
      coordinationSessionType,
      coordinationParticipantType,
      coordinationSessionStateLogType,
    ],
    interfaces: ['NetCommitment'],
    links: [coordinationSessionParticipantsLink],
    actions: Object.values(peerCoordinationActions),
    functions: [peerCoordinationFunctionNames.rankDinnerProposals],
    instructions: [
      {
        action: peerCoordinationActions.upsertProfile,
        text: 'Use peer_register_profile (or action_UpsertPeerProfile) to register or update the owner’s PeerProfile handle, discoverability, and coarse privacy defaults before exchanging Peer A2A invitations.',
      },
      {
        action: peerCoordinationActions.requestConnection,
        text: 'Consumer PAs must call the peer_* MCP tools (peer_create_invite, peer_accept_invite, peer_request_connection, peer_respond_connection, peer_discover_agents) to establish bilateral consent inside pair_<hash> Organizations.',
      },
      {
        action: peerCoordinationActions.proposeDinner,
        function: peerCoordinationFunctionNames.rankDinnerProposals,
        text: 'Consumer PAs must call peer_propose_dinner, peer_list_coordinations, peer_respond_coordination, and peer_compute_proposals to manage multi-party CoordinationSession workflows inside coord_<sessionId> Organizations under Foundry Property Security Policies (PSP). When eigos-peer-dinner-ranker is active, ranking flows through rankCoordinationDinnerProposals using strictly 10 anonymized aggregate features.',
      },
      {
        action: peerCoordinationActions.confirmProposal,
        text: 'Consumer PAs must call peer_confirm_coordination with the exact canonical SHA-256 proposal termsDigest (or peer_cancel_coordination for organizer cancellation). Unanimous confirmation from at least two active participants locks the session, emits RFC 5545 .ics, and derives per-viewer Route 1 handoffs.',
      },
    ],
  },
];
