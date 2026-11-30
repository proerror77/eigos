import { reconcileImmediateRideAction, reconcileImmediateRideFunction } from './didi-immediate-ride.js';
import { refreshDidiRideOrderStatusAction, refreshDidiRideOrderStatusFunction } from './travel.js';

/** Explicit DiDi pilot grants. PA quotation and tracking are read-only at the supplier. */
export const didiPAAccountResources = new Set([
  'Eigos/source/Didi', 'Eigos/source/Amap', 'Eigos/source/PALocation',
  ...['Place', 'Route', 'RideRequest', 'RideEstimate', 'SourceReceipt', 'PersonalPlace',
    'PersonalPlaceVersion', 'DidiRideOrder', 'DidiRideWatch', 'DidiRideOrderStateLog',
    'DidiRideWatchStateLog', 'ActionConfirmation', 'ActionConfirmationStateLog'].map(name => 'Eigos/object/' + name),
  ...['searchPlaces', 'locationsReady', 'resolveRideLocations', 'estimateLocations', 'prepareRideInquiry',
    'readRideEstimates', 'resolveRidePickup', 'resolveTaskLocation', 'prepareRideInquiryWithPlaceClues',
    'prepareRideInquiryWithEndpoints', 'readInteractiveRideEstimate', 'savePersonalPlace', 'readDidiRideOrder',
    refreshDidiRideOrderStatusFunction, 'startDidiRideWatch', 'checkDidiRideWatch', 'stopDidiRideWatch',
    'readDidiRideWatch', 'readDidiDriverPosition', 'generateDidiRideAppLink', 'reverseGeocodeDidi',
    'searchDidiPlaces', 'searchDidiNearbyPlaces', 'estimateDidiMapRoute']
    .map(name => 'Eigos/function/' + name),
  ...['EstimateRide', 'EstimateRideWithPlaceClues', 'EstimateRideWithEndpoints', 'SavePersonalPlace',
    refreshDidiRideOrderStatusAction, 'StartDidiRideWatch', 'CheckDidiRideWatch', 'StopDidiRideWatch']
    .map(name => 'Eigos/action/' + name),
]);

export const didiPAOrderAccountResources = new Set([
  ...didiPAAccountResources,
  'Eigos/object/DidiImmediateRide',
  'Eigos/object/DidiImmediateRideStateLog',
  'Eigos/function/' + reconcileImmediateRideFunction,
  'Eigos/action/' + reconcileImmediateRideAction,
  'Eigos/function/bookDidiImmediateRide',
  'Eigos/function/bookDidiRideWithEndpoints',
  'Eigos/function/readDidiImmediateRide',
  'Eigos/function/cancelDidiRideOrder',
  'Eigos/action/BookDidiImmediateRide',
  'Eigos/action/BookDidiRideWithEndpoints',
  'Eigos/action/CancelDidiRideOrder',
]);
