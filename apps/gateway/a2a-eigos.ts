import { inquiryServices } from './service-discovery.js';
import { AgentCard } from '@a2a-js/sdk';
import { businessAgentProfiles, type AgentProfile } from '../../packages/ontology/agent-profiles.js';
import type { InstalledRuntime } from '../../packages/runtime/installation.js';

export const SKILL_DISPLAY: Record<string, { name: string; summary: string }> = {
  MapsAndWeather: {
    name: 'Maps & Weather',
    summary: 'Query live weather, forecasts, places, geocoding, and driving routes via Amap.',
  },
  Dining: {
    name: 'Restaurants & Dining',
    summary: 'Search restaurant listings, reviews, and table availability.',
  },
  TravelOffers: {
    name: 'Flights & Hotels',
    summary: 'Search flight offers, hotel rates, and travel handoffs across connected suppliers.',
  },
  RideQuote: {
    name: 'Ride Estimate',
    summary: 'Resolve route endpoints and return provider fare estimates and ride links.',
  },
  AmapRideQuote: {
    name: 'Amap Ride Estimate',
    summary: 'Resolve route endpoints and return observed Amap Ride fare ranges without placing an order.',
  },
  PartnerRideQuote: {
    name: 'Partner Ride Estimate',
    summary: 'Estimate Uber and Grab fares on confirmed coordinates and prepare user-confirmed app handoffs.',
  },
  SchedulePlanning: {
    name: 'Calendar Planning',
    summary: 'Request calendar availability from the original PA and compare scheduling scenarios without external calendar writes.',
  },
  MultiLegTripPlanning: {
    name: 'Multi-Leg Trip Planner',
    summary: 'Plan multi-day, multi-city itineraries across flights, hotels, ground transfers, and Peer A2A dinners with cascading delay replanning, RFC 5545 .ics export, and Route 1 handoffs.',
  },
  AmapTransport: {
    name: 'Transit & Traffic',
    summary: 'Plan transit, cycling, and driving routes, measure distances, and inspect live traffic.',
  },
  TravelMonitoring: {
    name: 'Travel & Flight Monitoring',
    summary: 'Read calendar journey reminders, flight watches, and ride tracking status.',
  },
  BookedFlightMonitoring: {
    name: 'Booked Flight Alerts',
    summary: 'Monitor booked flights for schedule changes and status updates.',
  },
  TravelOrderProgress: {
    name: 'Travel Order Progress',
    summary: 'Check supplier-verified hotel cancellation, refund, and flight ticket issuance status.',
  },
  PersonalPlaces: {
    name: 'Personal Places',
    summary: 'Manage saved personal addresses (such as home and work) and search nearby places.',
  },
  DidiImmediateBooking: {
    name: 'Ride Booking',
    summary: 'Coordinate immediate ride booking with explicit PA fare confirmation.',
  },
  DidiOrderManagement: {
    name: 'Ride Order Management',
    summary: 'Track active ride orders, driver position, reconciliation, and cancellation.',
  },
  DidiMaps: {
    name: 'DiDi Maps',
    summary: 'Reverse geocode locations, search nearby places, and estimate routes via DiDi Maps.',
  },
  MarketplaceSearch: {
    name: 'Marketplace Price Comparison',
    summary: 'Search Taobao and JD product catalogs concurrently to compare reference offers and prepare buyer review links.',
  },
  TaobaoInstantDelivery: {
    name: 'Taobao Instant Delivery',
    summary: 'Search local instant-delivery stores and menus, manage carts, and preview or track orders with explicit PA approval.',
  },
  Hema: {
    name: 'Hema Fresh Delivery',
    summary: 'Search Hema Fresh catalogs and stock, select delivery windows, and prepare official-app payment handoffs with PA confirmation.',
  },
  CoffeePickup: {
    name: 'Coffee Pickup',
    summary: 'Preview and track coffee pickup orders with PA confirmation.',
  },
  McDonalds: {
    name: 'McDonald’s McDelivery',
    summary: 'Browse McDelivery menus, stores, and coupons, preview order totals, and track approved delivery orders via the authenticated PA.',
  },
  Events: {
    name: 'Events & Meetups',
    summary: 'Search events and prepare event registrations with supplier verification.',
  },
  PetRideTrial: {
    name: 'Pet-Friendly Ride',
    summary: 'Prepare and record pet-friendly ride handoffs.',
  },
  PeerCoordination: {
    name: 'Peer Agent Coordination',
    summary: 'Discover consented peer agents, exchange privacy-bounded free/busy windows and dietary preferences, compute Top-3 dinner proposals, and lock mutual confirmation with RFC 5545 .ics and Route 1 handoffs.',
  },
};

function humanizeApiName(apiName: string): string {
  return apiName.replace(/([a-z0-9])([A-Z])/g, '$1 $2').trim();
}

function summarizeProfile(profile: AgentProfile): { id: string; name: string; description: string; tags: string[] } {
  const preset = SKILL_DISPLAY[profile.apiName];
  const firstInstruction = profile.instructions?.[0]?.text ?? '';
  const description = preset?.summary
    ?? (firstInstruction.length > 200 ? firstInstruction.slice(0, 197) + '...' : firstInstruction)
    ?? `Published EIGOS capability for ${humanizeApiName(profile.apiName)}.`;
  return {
    id: profile.apiName.charAt(0).toLowerCase() + profile.apiName.slice(1),
    name: preset?.name ?? humanizeApiName(profile.apiName),
    description,
    tags: profile.terms.slice(0, 12),
  };
}

/**
 * Builds the EIGOS A2A AgentCard with dynamic skills derived from published EIGOS
 * `agentProfiles` (plus any runtime `publicSkills`) and the `bearer` security scheme
 * accepted by the A2A gateway (`eigos_agent_*` PA tokens and first-party OAuth 2.0 JWTs).
 */
export function eigosAgentCard(publicUrl: string, capabilities?: InstalledRuntime): AgentCard {
  const skillsById = new Map<string, { id: string; name: string; description: string; tags: string[] }>();

  for (const profile of businessAgentProfiles) {
    const skill = summarizeProfile(profile);
    skillsById.set(skill.id, skill);
  }
  for (const { id, name, description, tags } of inquiryServices) {
    skillsById.set(id, { id, name, description, tags });
  }
  for (const extra of capabilities?.publicSkills ?? []) {
    if (!skillsById.has(extra.id)) {
      skillsById.set(extra.id, {
        id: extra.id,
        name: extra.name,
        description: extra.description,
        tags: [...extra.tags],
      });
    }
  }

  const securitySchemes: Record<string, unknown> = {
    bearer: {
      httpAuthSecurityScheme: {
        scheme: 'Bearer',
        bearerFormat: 'eigos_agent token or JWT',
        description: 'Bearer authentication using an EIGOS persistent PA token (eigos_agent_*) or a first-party OAuth 2.0 JWT.',
      },
    },
  };

  const securityRequirements: Array<{ schemes: Record<string, { list: string[] }> }> = [
    { schemes: { bearer: { list: [] } } },
  ];

  return AgentCard.fromJSON({
    name: 'EIGOS',
    description: 'Source-backed inquiries, travel and dining research, and calendar-backed scenario scheduling through published Ontology queries, functions, and actions.',
    version: '0.2.0',
    supportedInterfaces: [{ url: `${publicUrl}/a2a`, protocolBinding: 'JSONRPC', protocolVersion: '1.0' }],
    capabilities: { streaming: false, pushNotifications: false },
    defaultInputModes: ['text/plain', 'application/json'],
    defaultOutputModes: ['application/json'],
    skills: [...skillsById.values()],
    securitySchemes,
    securityRequirements,
  });
}
