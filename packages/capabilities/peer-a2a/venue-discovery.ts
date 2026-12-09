import { createHash } from 'node:crypto';
import { z } from 'zod';
import { readPrivateSourceFile } from '../../core/private-source.js';
import { AmapClient } from '../amap/client.js';
import { venueCandidateSchema, type VenueCandidate } from './types.js';

export const LIVE_VENUE_TIMEOUT_MS = 5_000;
export const LIVE_VENUE_MIN_TIMEOUT_MS = 250;
export const LIVE_VENUE_MAX_TIMEOUT_MS = 10_000;
export const LIVE_VENUE_DEFAULT_LIMIT = 12;
export const LIVE_VENUE_MAX_LIMIT = 12;
export const LIVE_VENUE_DEFAULT_RADIUS_METERS = 5_000;

export interface VenueDiscoveryQuery {
  city: string;
  district?: string;
  centerLat?: number;
  centerLng?: number;
  preferredCuisines: string[];
  hardExclusions: string[];
  maxBudgetMinor?: number;
  currency: string;
  limit?: number;
}

export interface VenueDiscoveryProvider {
  discoverVenues(query: VenueDiscoveryQuery): Promise<VenueCandidate[]>;
}

export type VenueDiscoverySource = 'amap' | 'curated_fallback' | 'empty';

export type VenueDiscoveryFallbackReason =
  | 'amap_unconfigured'
  | 'amap_offline_or_timeout'
  | 'amap_no_matching_pois';

export interface VenueDiscoveryResult {
  venues: VenueCandidate[];
  source: VenueDiscoverySource;
  reason?: VenueDiscoveryFallbackReason;
}

export interface LiveVenueDiscoveryProvider extends VenueDiscoveryProvider {
  discoverVenuesWithMeta(query: VenueDiscoveryQuery): Promise<VenueDiscoveryResult>;
}

export interface LiveVenueDiscoveryOptions {
  /** Direct Amap Web Services key (e.g., for testing or explicit wiring). */
  apiKey?: string;
  /** Shared platform Amap connection JSON file (`EIGOS_BETA_AMAP_CONNECTION_FILE`). */
  betaConnectionFile?: string;
  /** Owner-scoped Amap connection JSON file (`EIGOS_AMAP_CONNECTION_FILE`). */
  connectionFile?: string;
  /** Owner ID required to authorize reading an owner-scoped `connectionFile`. */
  connectionOwner?: string;
  /** Injectable fetch implementation (defaults to global `fetch`). */
  fetcher?: typeof fetch;
  /** Per-discovery timeout in ms (default 5,000 ms, capped at 10,000 ms). */
  timeoutMs?: number;
  /** Search radius in meters for `/v3/place/around` (default 5,000 m). */
  radiusMeters?: number;
  /** Fallback strategy when Amap is unconfigured, offline, or returns no usable POIs. Defaults to `'curated'`. */
  fallbackMode?: 'curated' | 'empty';
}

const amapKeyPattern = /^[A-Za-z0-9_-]{16,128}$/;
const amapPoiIdPattern = /^[A-Za-z0-9_-]{4,64}$/;
const amapLocationPattern = /^(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)$/;

const ownerAmapSetupSchema = z.strictObject({
  owner: z.string().min(1),
  active: z.boolean(),
  expiresAt: z.iso.datetime(),
  keyFile: z.string().min(1),
  keySha256: z.string().regex(/^[a-f0-9]{64}$/),
});

const sharedAmapSetupSchema = ownerAmapSetupSchema.omit({ owner: true });

const CUISINE_KEYWORDS_ZH: Readonly<Record<string, string>> = {
  cantonese: '粤菜',
  'dim sum': '早茶',
  sichuan: '川菜',
  hunan: '湘菜',
  shanghainese: '本帮菜',
  yunnan: '云南菜',
  japanese: '日料',
  sushi: '寿司',
  ramen: '拉面',
  izakaya: '居酒屋',
  korean: '韩餐',
  bbq: '烧烤',
  hotpot: '火锅',
  'hot pot': '火锅',
  seafood: '海鲜',
  italian: '意大利菜',
  french: '法餐',
  western: '西餐',
  thai: '泰国菜',
  vietnamese: '越南菜',
  indian: '印度菜',
  vegetarian: '素食',
  vegan: '素食',
  noodles: '面馆',
  bistro: '餐酒馆',
  steak: '牛排',
};

const EXCLUSION_SYNONYMS: Readonly<Record<string, readonly string[]>> = {
  peanut: ['peanut', 'peanuts', '花生'],
  peanuts: ['peanut', 'peanuts', '花生'],
  '花生': ['花生', 'peanut', 'peanuts'],
  nut: ['nut', 'nuts', 'peanut', 'peanuts', '坚果', '花生', '核桃', '杏仁'],
  nuts: ['nut', 'nuts', 'peanut', 'peanuts', '坚果', '花生', '核桃', '杏仁'],
  '坚果': ['坚果', '花生', '核桃', '杏仁', 'nut', 'nuts', 'peanut', 'peanuts'],
  seafood: ['seafood', 'shellfish', 'shrimp', 'crab', 'oyster', 'fish', '海鲜', '水产', '鱼', '虾', '蟹', '贝'],
  '海鲜': ['海鲜', '水产', '虾', '蟹', '贝', 'seafood', 'shellfish'],
  shellfish: ['shellfish', 'shrimp', 'crab', 'oyster', 'seafood', '贝类', '海鲜', '虾', '蟹', '生蚝'],
  '贝类': ['贝类', '海鲜', '生蚝', '扇贝', '蛤蜊', 'shellfish', 'seafood'],
  spicy: ['spicy', 'sichuan', 'hunan', 'chili', 'mala', '辣', '麻辣', '川菜', '湘菜', '火锅'],
  '辣': ['辣', '麻辣', '川菜', '湘菜', 'spicy', 'sichuan', 'hunan'],
  '辛辣': ['辣', '麻辣', '川菜', '湘菜', 'spicy', 'sichuan', 'hunan'],
  pork: ['pork', 'bacon', 'ham', '猪', '猪肉', '烤乳猪', '排骨'],
  '猪肉': ['猪', '猪肉', 'pork'],
  beef: ['beef', 'steak', '牛', '牛肉', '牛排'],
  '牛肉': ['牛', '牛肉', '牛排', 'beef', 'steak'],
  cilantro: ['cilantro', 'coriander', '香菜'],
  '香菜': ['香菜', 'cilantro', 'coriander'],
  gluten: ['gluten', 'noodle', 'noodles', 'ramen', 'pasta', 'pizza', '面', '面馆', '拉面', '披萨'],
  '麸质': ['麸质', '面', '面馆', '拉面', '披萨', 'gluten', 'noodles'],
  alcohol: ['alcohol', 'bar', 'pub', 'izakaya', 'wine', '酒吧', '居酒屋', '酒馆'],
  '酒精': ['酒', '酒吧', '居酒屋', 'alcohol', 'bar', 'pub'],
};

const GENERIC_AMAP_TYPES = new Set(['餐饮服务', '中餐厅', '外国餐厅', '快餐厅', '休闲餐饮场所', '相关场所']);

function normalizeToken(value: string): string {
  return value.normalize('NFKC').trim().toLowerCase();
}

function sanitizeText(raw: unknown, maxLen: number): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!cleaned) return undefined;
  return cleaned.slice(0, maxLen);
}

function parseFiniteNumber(raw: unknown): number | undefined {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : undefined;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

function expandExclusions(hardExclusions: readonly string[]): string[] {
  const expanded = new Set<string>();
  for (const raw of hardExclusions) {
    const norm = normalizeToken(raw);
    if (!norm) continue;
    expanded.add(norm);
    const synonyms = EXCLUSION_SYNONYMS[norm];
    if (synonyms) {
      for (const s of synonyms) expanded.add(normalizeToken(s));
    }
  }
  return [...expanded];
}

function matchesAnyExclusion(texts: readonly string[], expandedExclusions: readonly string[]): boolean {
  if (expandedExclusions.length === 0) return false;
  const haystacks = texts.map(normalizeToken).filter(Boolean);
  for (const exclusion of expandedExclusions) {
    for (const hay of haystacks) {
      if (hay === exclusion || hay.includes(exclusion)) {
        return true;
      }
    }
  }
  return false;
}

function buildSearchKeywords(query: VenueDiscoveryQuery, expandedExclusions: readonly string[]): string {
  const safePreferred: string[] = [];
  for (const raw of query.preferredCuisines) {
    const cleaned = sanitizeText(raw, 40);
    if (!cleaned) continue;
    const norm = normalizeToken(cleaned);
    const mapped = CUISINE_KEYWORDS_ZH[norm] ?? cleaned;
    if (matchesAnyExclusion([cleaned, mapped], expandedExclusions)) continue;
    if (!safePreferred.includes(mapped)) safePreferred.push(mapped);
    if (safePreferred.length >= 2) break;
  }

  const district = sanitizeText(query.district, 40);
  if (safePreferred.length > 0) {
    return `${safePreferred.join(' ')} 餐厅`.slice(0, 80);
  }
  if (district && (query.centerLat === undefined || query.centerLng === undefined)) {
    return `${district} 餐厅`.slice(0, 80);
  }
  return '餐厅';
}

function extractPoiCuisinesAndTags(rawType: unknown, rawTag: unknown): { cuisines: string[]; tags: string[] } {
  const cuisines: string[] = [];
  const tags: string[] = [];
  const seenCuisines = new Set<string>();
  const seenTags = new Set<string>();

  const pushCuisine = (item: string) => {
    const cleaned = sanitizeText(item, 40);
    if (!cleaned) return;
    const norm = normalizeToken(cleaned);
    if (seenCuisines.has(norm)) return;
    seenCuisines.add(norm);
    cuisines.push(cleaned);
  };

  const pushTag = (item: string) => {
    const cleaned = sanitizeText(item, 40);
    if (!cleaned) return;
    const norm = normalizeToken(cleaned);
    if (seenTags.has(norm)) return;
    seenTags.add(norm);
    tags.push(cleaned);
  };

  const typeStr = sanitizeText(rawType, 200);
  if (typeStr) {
    const segments = typeStr
      .split(/[;|,/]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    const specific = segments.filter((s) => !GENERIC_AMAP_TYPES.has(s));
    const chosen = specific.length > 0 ? specific : segments.slice(-1);
    for (const seg of chosen) {
      pushCuisine(seg);
      pushTag(seg);
      if (cuisines.length >= 6) break;
    }
    for (const seg of segments) {
      pushTag(seg);
      if (tags.length >= 12) break;
    }
  }

  const tagStr = sanitizeText(rawTag, 300);
  if (tagStr) {
    for (const part of tagStr.split(/[,，;；、|]+/)) {
      pushTag(part);
      if (tags.length >= 20) break;
    }
  }

  // Enrich with English cuisine aliases when Chinese Amap categories match known cuisines
  // so bilingual preferredCuisines matching in solveDinnerProposals works seamlessly.
  const combinedNorm = normalizeToken([...cuisines, ...tags].join(' '));
  if (combinedNorm) {
    for (const [enKey, zhVal] of Object.entries(CUISINE_KEYWORDS_ZH)) {
      if (tags.length >= 20) break;
      if (combinedNorm.includes(normalizeToken(zhVal))) {
        pushTag(enKey);
      }
    }
  }

  return { cuisines: cuisines.slice(0, 12), tags: tags.slice(0, 20) };
}

function buildAmapPlaceUrl(poiId: string | undefined, name: string, lat?: number, lng?: number): string | undefined {
  if (poiId && amapPoiIdPattern.test(poiId)) {
    return `https://ditu.amap.com/place/${encodeURIComponent(poiId)}`;
  }
  if (lat !== undefined && lng !== undefined) {
    const url = `https://uri.amap.com/marker?position=${lng.toFixed(6)},${lat.toFixed(6)}&name=${encodeURIComponent(name.slice(0, 80))}&coordinate=gaode&callnative=0`;
    return url.length <= 2000 ? url : undefined;
  }
  return undefined;
}

function buildAmapSearchUrl(city: string, name: string): string | undefined {
  const q = `${city} ${name}`.trim().slice(0, 100);
  if (!q) return undefined;
  const url = `https://ditu.amap.com/search?query=${encodeURIComponent(q)}`;
  return url.length <= 2000 ? url : undefined;
}

function parseAmapPois(
  rawPois: unknown,
  query: VenueDiscoveryQuery,
  expandedExclusions: readonly string[],
  limit: number,
  secretKey: string,
): VenueCandidate[] {
  if (!Array.isArray(rawPois)) return [];

  const fallbackCity = sanitizeText(query.city, 80) ?? 'Shanghai';
  const fallbackDistrict = sanitizeText(query.district, 80);
  const currency = sanitizeText(query.currency, 8) ?? 'CNY';
  const defaultEstimateMinor =
    query.maxBudgetMinor !== undefined ? Math.min(18_000, query.maxBudgetMinor) : 18_000;

  const results: VenueCandidate[] = [];
  const seenKeys = new Set<string>();

  for (let i = 0; i < Math.min(rawPois.length, 30) && results.length < limit; i++) {
    const entry = rawPois[i];
    if (!entry || typeof entry !== 'object') continue;
    const poi = entry as Record<string, unknown>;

    const rawId = sanitizeText(poi.id, 64);
    const name = sanitizeText(poi.name, 120);
    if (!name || name.includes(secretKey)) continue;

    const city = sanitizeText(poi.cityname, 80) ?? sanitizeText(poi.pname, 80) ?? fallbackCity;
    const district = sanitizeText(poi.adname, 80) ?? fallbackDistrict;
    const address = sanitizeText(poi.address, 200);
    if (address?.includes(secretKey)) continue;

    let lat: number | undefined;
    let lng: number | undefined;
    const loc = sanitizeText(poi.location, 64);
    if (loc) {
      const match = amapLocationPattern.exec(loc);
      if (match) {
        const parsedLng = Number(match[1]);
        const parsedLat = Number(match[2]);
        if (
          Number.isFinite(parsedLat) &&
          Number.isFinite(parsedLng) &&
          parsedLat >= -90 &&
          parsedLat <= 90 &&
          parsedLng >= -180 &&
          parsedLng <= 180
        ) {
          lat = Number(parsedLat.toFixed(6));
          lng = Number(parsedLng.toFixed(6));
        }
      }
    }

    const { cuisines, tags } = extractPoiCuisinesAndTags(poi.type, poi.tag);
    const exclusionTexts = [
      name,
      sanitizeText(poi.type, 200) ?? '',
      sanitizeText(poi.tag, 300) ?? '',
      ...cuisines,
      ...tags,
    ];
    if (matchesAnyExclusion(exclusionTexts, expandedExclusions)) {
      continue;
    }

    const bizExt =
      poi.biz_ext && typeof poi.biz_ext === 'object' ? (poi.biz_ext as Record<string, unknown>) : undefined;
    const parsedRating = parseFiniteNumber(bizExt?.rating);
    const rating =
      parsedRating !== undefined && parsedRating >= 0 && parsedRating <= 5
        ? Math.round(parsedRating * 10) / 10
        : undefined;

    const parsedCostMajor = parseFiniteNumber(bizExt?.cost);
    const estimatedPerPersonMinor =
      parsedCostMajor !== undefined && parsedCostMajor > 0 && parsedCostMajor <= 100_000
        ? Math.round(parsedCostMajor * 100)
        : defaultEstimateMinor;

    if (query.maxBudgetMinor !== undefined && estimatedPerPersonMinor > query.maxBudgetMinor) {
      continue;
    }

    const dedupeKey = `${normalizeToken(name)}|${normalizeToken(address ?? district ?? city)}`;
    if (seenKeys.has(dedupeKey)) continue;
    seenKeys.add(dedupeKey);

    const safeId = rawId && amapPoiIdPattern.test(rawId) ? `amap:${rawId}` : `amap:poi-${i + 1}`;
    const bookingUrl = buildAmapPlaceUrl(rawId, name, lat, lng);

    const candidate = venueCandidateSchema.safeParse({
      id: safeId,
      name,
      city,
      ...(district ? { district } : {}),
      ...(address ? { address } : {}),
      cuisines,
      allergens: [],
      tags,
      estimatedPerPersonMinor,
      currency,
      ...(rating !== undefined ? { rating } : {}),
      ...(lat !== undefined ? { lat } : {}),
      ...(lng !== undefined ? { lng } : {}),
      provider: 'Amap',
      ...(bookingUrl ? { bookingUrl } : {}),
    });

    if (candidate.success) {
      results.push(candidate.data);
    }
  }

  return results;
}

async function resolveKeyFromFile(
  filePath: string,
  expectedOwner?: string,
): Promise<string | null> {
  try {
    const rawConfig = await readPrivateSourceFile(filePath);
    const parsedJson = JSON.parse(rawConfig);
    const parsed = expectedOwner
      ? ownerAmapSetupSchema.parse(parsedJson)
      : sharedAmapSetupSchema.parse(parsedJson);
    if (expectedOwner && 'owner' in parsed && parsed.owner !== expectedOwner) {
      return null;
    }
    if (!parsed.active || Date.parse(parsed.expiresAt) <= Date.now()) {
      return null;
    }
    const rawKey = (await readPrivateSourceFile(parsed.keyFile)).trim();
    if (!amapKeyPattern.test(rawKey)) return null;
    if (createHash('sha256').update(rawKey).digest('hex') !== parsed.keySha256) return null;
    return rawKey;
  } catch {
    return null;
  }
}

async function resolveConfiguredAmapKey(options: LiveVenueDiscoveryOptions): Promise<string | null> {
  if (options.apiKey) {
    const trimmed = options.apiKey.trim();
    return amapKeyPattern.test(trimmed) ? trimmed : null;
  }
  if (options.connectionFile && options.connectionOwner) {
    const ownKey = await resolveKeyFromFile(options.connectionFile, options.connectionOwner);
    if (ownKey) return ownKey;
  }
  if (options.betaConnectionFile) {
    const betaKey = await resolveKeyFromFile(options.betaConnectionFile);
    if (betaKey) return betaKey;
  }
  return null;
}

interface CuratedTemplate {
  slug: string;
  labelSuffix: string;
  cuisines: string[];
  tags: string[];
  allergens: string[];
  priceRatio: number;
  baseMinor: number;
  rating: number;
  latOffset: number;
  lngOffset: number;
}

const CURATED_TEMPLATES: readonly CuratedTemplate[] = [
  {
    slug: 'cantonese-bistro',
    labelSuffix: '粤味雅厨',
    cuisines: ['粤菜', 'Cantonese'],
    tags: ['清淡', '包间', '聚餐'],
    allergens: [],
    priceRatio: 0.85,
    baseMinor: 18_000,
    rating: 4.7,
    latOffset: 0.002,
    lngOffset: 0.002,
  },
  {
    slug: 'seasonal-kitchen',
    labelSuffix: '时令小馆',
    cuisines: ['融合菜', 'Bistro'],
    tags: ['时令', '安静', '聚餐'],
    allergens: [],
    priceRatio: 0.78,
    baseMinor: 16_000,
    rating: 4.6,
    latOffset: -0.002,
    lngOffset: 0.003,
  },
  {
    slug: 'japanese-dining',
    labelSuffix: '和风料理',
    cuisines: ['日料', 'Japanese'],
    tags: ['精致', '聚餐'],
    allergens: ['seafood'],
    priceRatio: 0.92,
    baseMinor: 22_000,
    rating: 4.8,
    latOffset: 0.003,
    lngOffset: -0.002,
  },
  {
    slug: 'sichuan-courtyard',
    labelSuffix: '蜀韵小院',
    cuisines: ['川菜', 'Sichuan'],
    tags: ['辣', '聚餐'],
    allergens: ['spicy'],
    priceRatio: 0.72,
    baseMinor: 14_000,
    rating: 4.6,
    latOffset: -0.003,
    lngOffset: -0.002,
  },
  {
    slug: 'garden-tea-table',
    labelSuffix: '素雅茶膳',
    cuisines: ['本帮菜', 'Vegetarian'],
    tags: ['清淡', '健康', '聚餐'],
    allergens: [],
    priceRatio: 0.68,
    baseMinor: 13_000,
    rating: 4.5,
    latOffset: 0.001,
    lngOffset: -0.003,
  },
];

/**
 * Deterministic curated fallback candidates anchored at the session's city/district/midpoint
 * when Amap is unconfigured, offline, or returns zero matching POIs.
 * Strictly honors `hardExclusions` and `maxBudgetMinor`.
 */
export function buildCuratedFallbackVenues(query: VenueDiscoveryQuery): VenueCandidate[] {
  const city = sanitizeText(query.city, 80) ?? 'Shanghai';
  const district = sanitizeText(query.district, 80);
  const areaPrefix = district ? `${city}${district}` : city;
  const currency = sanitizeText(query.currency, 8) ?? 'CNY';
  const expandedExclusions = expandExclusions(query.hardExclusions);
  const limit = Math.max(1, Math.min(LIVE_VENUE_MAX_LIMIT, Math.trunc(query.limit ?? 3)));

  const results: VenueCandidate[] = [];

  // If the group expressed a non-excluded preferred cuisine, include a tailored curated option first.
  const firstPreferred = query.preferredCuisines
    .map((c) => sanitizeText(c, 40))
    .find((c): c is string => {
      if (!c) return false;
      const mapped = CUISINE_KEYWORDS_ZH[normalizeToken(c)] ?? c;
      return !matchesAnyExclusion([c, mapped], expandedExclusions);
    });

  let preferredMapped: string | undefined;
  if (firstPreferred) {
    const mapped = CUISINE_KEYWORDS_ZH[normalizeToken(firstPreferred)] ?? firstPreferred;
    preferredMapped = mapped;
    const est =
      query.maxBudgetMinor !== undefined
        ? Math.min(18_000, Math.round(query.maxBudgetMinor * 0.85))
        : 18_000;
    const name = `${areaPrefix}·${mapped}优选餐厅`.slice(0, 120);
    const lat =
      query.centerLat !== undefined ? Number(Math.max(-90, Math.min(90, query.centerLat)).toFixed(6)) : undefined;
    const lng =
      query.centerLng !== undefined ? Number(Math.max(-180, Math.min(180, query.centerLng)).toFixed(6)) : undefined;
    const bookingUrl = buildAmapSearchUrl(city, name);
    const parsed = venueCandidateSchema.safeParse({
      id: `curated:${normalizeToken(city).slice(0, 20)}-preferred`,
      name,
      city,
      ...(district ? { district } : {}),
      cuisines: [...new Set([firstPreferred, mapped])].slice(0, 4),
      allergens: [],
      tags: ['聚餐', '推荐'],
      estimatedPerPersonMinor: Math.max(0, est),
      currency,
      rating: 4.7,
      ...(lat !== undefined ? { lat } : {}),
      ...(lng !== undefined ? { lng } : {}),
      provider: 'curated_fallback',
      ...(bookingUrl ? { bookingUrl } : {}),
    });
    if (parsed.success) results.push(parsed.data);
  }

  for (const tpl of CURATED_TEMPLATES) {
    if (results.length >= Math.min(limit, 3)) break;
    if (
      preferredMapped &&
      tpl.cuisines.some((c) => normalizeToken(c) === normalizeToken(preferredMapped!))
    ) {
      continue;
    }
    const name = `${areaPrefix}·${tpl.labelSuffix}`.slice(0, 120);
    if (matchesAnyExclusion([name, ...tpl.cuisines, ...tpl.tags, ...tpl.allergens], expandedExclusions)) {
      continue;
    }
    const est =
      query.maxBudgetMinor !== undefined
        ? Math.min(tpl.baseMinor, Math.round(query.maxBudgetMinor * tpl.priceRatio))
        : tpl.baseMinor;
    if (query.maxBudgetMinor !== undefined && est > query.maxBudgetMinor) {
      continue;
    }
    const lat =
      query.centerLat !== undefined
        ? Number(Math.max(-90, Math.min(90, query.centerLat + tpl.latOffset)).toFixed(6))
        : undefined;
    const lng =
      query.centerLng !== undefined
        ? Number(Math.max(-180, Math.min(180, query.centerLng + tpl.lngOffset)).toFixed(6))
        : undefined;
    const bookingUrl = buildAmapSearchUrl(city, name);
    const parsed = venueCandidateSchema.safeParse({
      id: `curated:${tpl.slug}`,
      name,
      city,
      ...(district ? { district } : {}),
      cuisines: tpl.cuisines,
      allergens: tpl.allergens,
      tags: tpl.tags,
      estimatedPerPersonMinor: Math.max(0, est),
      currency,
      rating: tpl.rating,
      ...(lat !== undefined ? { lat } : {}),
      ...(lng !== undefined ? { lng } : {}),
      provider: 'curated_fallback',
      ...(bookingUrl ? { bookingUrl } : {}),
    });
    if (parsed.success) results.push(parsed.data);
  }

  return results;
}

/**
 * Creates a strictly bounded, SSRF-safe live venue discovery provider backed by Amap Web Services
 * (`/v3/place/around` around multi-party midpoint, with `/v3/place/text` city search fallback).
 *
 * Security & resilience invariants:
 * - Reuses `AmapClient` (origin pinned to `https://restapi.amap.com`, `redirect: 'error'`,
 *   bounded response stream, key-echo rejection).
 * - Strict timeout (default 5s) and candidate cap (max 12).
 * - Filters out POIs matching any participant `hardExclusions` (including bilingual allergy tokens)
 *   or exceeding `maxBudgetMinor`.
 * - Never throws or leaks API keys when unconfigured, offline, or timed out; gracefully degrades
 *   to deterministic curated candidates (or empty when `fallbackMode: 'empty'`).
 */
export function createLiveVenueDiscoveryProvider(
  options: LiveVenueDiscoveryOptions = {},
): LiveVenueDiscoveryProvider {
  const fetcher = options.fetcher ?? fetch;
  const timeoutMs = Math.max(
    LIVE_VENUE_MIN_TIMEOUT_MS,
    Math.min(LIVE_VENUE_MAX_TIMEOUT_MS, Math.trunc(options.timeoutMs ?? LIVE_VENUE_TIMEOUT_MS)),
  );
  const radiusMeters = Math.max(
    500,
    Math.min(50_000, Math.trunc(options.radiusMeters ?? LIVE_VENUE_DEFAULT_RADIUS_METERS)),
  );
  const fallbackMode = options.fallbackMode ?? 'curated';

  const fallback = (
    query: VenueDiscoveryQuery,
    reason: VenueDiscoveryFallbackReason,
  ): VenueDiscoveryResult => {
    if (fallbackMode === 'empty') {
      return { venues: [], source: 'empty', reason };
    }
    const curated = buildCuratedFallbackVenues(query);
    return curated.length > 0
      ? { venues: curated, source: 'curated_fallback', reason }
      : { venues: [], source: 'empty', reason };
  };

  async function discoverVenuesWithMeta(query: VenueDiscoveryQuery): Promise<VenueDiscoveryResult> {
    const city = sanitizeText(query.city, 80);
    if (!city) {
      return { venues: [], source: 'empty', reason: 'amap_no_matching_pois' };
    }

    const limit = Math.max(
      1,
      Math.min(LIVE_VENUE_MAX_LIMIT, Math.trunc(query.limit ?? LIVE_VENUE_DEFAULT_LIMIT)),
    );
    const expandedExclusions = expandExclusions(query.hardExclusions);

    const apiKey = await resolveConfiguredAmapKey(options);
    if (!apiKey) {
      return fallback({ ...query, city, limit }, 'amap_unconfigured');
    }

    const client = new AmapClient(apiKey, fetcher, async () => {});
    const keywords = buildSearchKeywords(query, expandedExclusions);
    const fetchOffset = String(Math.min(20, Math.max(limit * 2, 12)));
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort(new DOMException('Venue discovery timed out', 'TimeoutError'));
    }, timeoutMs);
    const { signal } = controller;

    const hasMidpoint =
      typeof query.centerLat === 'number' &&
      typeof query.centerLng === 'number' &&
      Number.isFinite(query.centerLat) &&
      Number.isFinite(query.centerLng) &&
      query.centerLat >= -90 &&
      query.centerLat <= 90 &&
      query.centerLng >= -180 &&
      query.centerLng <= 180;

    try {
      let candidates: VenueCandidate[] = [];

      if (hasMidpoint) {
        const aroundResult = await client.web(
          '/v3/place/around',
          {
            location: `${query.centerLng!.toFixed(6)},${query.centerLat!.toFixed(6)}`,
            radius: String(radiusMeters),
            types: '050000',
            keywords,
            extensions: 'all',
            offset: fetchOffset,
            page: '1',
          },
          signal,
          { prechecked: true },
        );
        candidates = parseAmapPois(aroundResult.pois, { ...query, city }, expandedExclusions, limit, apiKey);
      }

      if (candidates.length === 0 && !signal.aborted) {
        const textResult = await client.web(
          '/v3/place/text',
          {
            city,
            citylimit: 'true',
            types: '050000',
            keywords,
            extensions: 'all',
            offset: fetchOffset,
            page: '1',
          },
          signal,
          { prechecked: true },
        );
        candidates = parseAmapPois(textResult.pois, { ...query, city }, expandedExclusions, limit, apiKey);
      }

      if (candidates.length > 0) {
        return { venues: candidates, source: 'amap' };
      }

      return fallback({ ...query, city, limit }, 'amap_no_matching_pois');
    } catch {
      return fallback({ ...query, city, limit }, 'amap_offline_or_timeout');
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    discoverVenuesWithMeta,
    async discoverVenues(query: VenueDiscoveryQuery): Promise<VenueCandidate[]> {
      const result = await discoverVenuesWithMeta(query);
      return result.venues;
    },
  };
}
