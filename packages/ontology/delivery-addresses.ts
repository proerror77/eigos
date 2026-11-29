import { z } from 'zod';
import { personalPlaceRef, personalPlaceVersionType, placeKey } from './personal-places.js';
import { defineLink, positiveInt, trimmedText } from './primitives.js';

export const deliveryAddressType = 'ProviderDeliveryAddress';
export const personalDeliveryAddressLink = 'PersonalDeliveryAddress';
export const personalDeliveryAddressesRole = 'deliveryAddresses';
export const localDeliverySearchAddressLink = 'LocalDeliverySearchDeliveryAddress';
export const localDeliverySearchVersionLink = 'LocalDeliverySearchPersonalPlaceVersion';
export const localDeliveryCheckoutAddressLink = 'LocalDeliveryCheckoutDeliveryAddress';
export const localDeliveryCheckoutVersionLink = 'LocalDeliveryCheckoutPersonalPlaceVersion';

export const deliveryAddressRef = z.strictObject({ type: z.literal(deliveryAddressType), id: placeKey });
export const deliveryAddressRecord = z.strictObject({
  id: placeKey,
  name: z.string().min(1).max(80),
  provider: z.enum(['TaobaoInstantDelivery', 'Hema']),
  address: trimmedText(1100),
});
export const deliveryAddressChoice = z.strictObject({
  addressKey: placeKey,
  label: z.string().max(100),
  address: z.string().min(1).max(1100),
  selected: z.boolean(),
});
export const deliveryAddressList = z.strictObject({ addresses: z.array(deliveryAddressChoice).max(100) });
export const bindDeliveryAddressInput = z.strictObject({
  place: personalPlaceRef,
  expectedRevision: positiveInt,
  addressKey: placeKey,
  confirmed: z.literal(true),
});
export const deliveryDestination = z.discriminatedUnion('source', [
  z.strictObject({ source: z.literal('selected') }),
  z.strictObject({ source: z.literal('personal'), place: personalPlaceRef }),
]);

export function deliveryAddressNames(provider: string) {
  const delivery = provider === 'Hema' ? 'HemaDelivery' : provider;
  return {
    list: 'list' + delivery + 'Addresses',
    bind: 'Bind' + delivery + 'Address',
    editBinding: 'bind' + delivery + 'Address',
  };
}

export const personalDeliveryLink = defineLink({
  apiName: personalDeliveryAddressLink,
  description: 'Supplier delivery addresses the owner confirmed for this personal place version.',
  from: { type: personalPlaceVersionType, name: personalDeliveryAddressesRole, cardinality: 'many' },
  to: { type: deliveryAddressType, name: 'personalPlaceVersions', cardinality: 'many' },
});
