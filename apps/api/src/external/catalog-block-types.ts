import type { PublicVehicleQuery } from '@hd/contracts/public';

export type BlockLocale = PublicVehicleQuery['locale'];
export type BlockFx = { version: string; rateCnyPerUsd: string } | null;
export type BlockHeader = { locale: BlockLocale; epoch: string; policy: string };
export type BlockRef = { key: string; version: string; rows: number };
export type BlockMeta = BlockHeader & BlockRef;
export type BlockManifest = BlockHeader & { blocks: readonly BlockRef[] };
export type BlockSourceRow = {
  id: string;
  searchDocument: string;
  publishedUs: string;
  priceCny: string | null;
  modelYear: number | null;
  mileageKm: number | null;
  makeId: string | null;
  modelId: string | null;
};
export type BlockQueryContext = {
  /** Bound by PG normalization of the validated request in this read snapshot. */
  needle: string;
  fx: BlockFx;
  /** Supplier slice after the existing staff-first calculation. */
  offset: number;
  limit: number;
  deadlineMs: number;
  /** This RR transaction proved these are all changed identities since its loaded block versions. */
  overlay?: { ids: readonly string[]; rows: readonly BlockSourceRow[] };
};
export type BlockFallback = { status: 'fallback'; reason: string };
export type BlockQueryResult = { status: 'hit'; total: number; ids: string[] } | BlockFallback;
export type BlockPutResult = { status: 'stored'; bytes: number } | BlockFallback;
export type BlockBudget = { maxBytes?: number; maxBuildBytes?: number };
