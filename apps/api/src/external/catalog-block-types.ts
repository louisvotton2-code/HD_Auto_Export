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
  overviewByte?: number;
};
// Owned by one queued read. Counts and membership occupy two bytes per bucket
// plus one bit per source row, indexed against the worker's exact fact generation.
export type BlockMatchWitness = { generation:number; predicate:string; data:Uint8Array };
export type BlockQueryContext = {
  captureMatches?:true;
  reuseMatches?:BlockMatchWitness;
  /** Bound by PG normalization of the validated request in this read snapshot. */
  needle: string;
  fx: BlockFx;
  /** Supplier slice after the existing staff-first calculation. */
  /** Internal candidate prefix before the transaction determines the staff share. */
  prefix?: true;
  overview?: true;
  offset: number;
  limit: number;
  deadlineMs: number;
  /** This RR transaction proved these are all changed identities since its loaded block versions. */
  overlay?: { ids: readonly string[]; rows: readonly BlockSourceRow[] };
};
export type BlockFallback = { status: 'fallback'; reason: string };
export type BlockOverviewCount = {id:string; count:number};
export type BlockOverviewCounts = {
  makes:(BlockOverviewCount & {winner:string;publishedUs:string})[];
  years:BlockOverviewCount[]; powertrains:BlockOverviewCount[]; drivetrains:BlockOverviewCount[];
  hasTrims:boolean; hasGenerations:boolean;
};
export type BlockQueryResult = { status: 'hit'; total: number; ids: string[]; overview?:BlockOverviewCounts; matches?:BlockMatchWitness } | BlockFallback;
export type BlockPutResult = { status: 'stored'; bytes: number } | BlockFallback;
export type BlockBudget = { maxBytes?: number; maxBuildBytes?: number };
