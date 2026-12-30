import type { ConnectorId } from "../../shared/types";

/** Card projection shared by the timeline, point lookups and legacy repairs. */
export const ENTRY_SELECT = `SELECT id, source_id, canonical_url, original_url, title, author, published_at, summary,
  image_url, content_hash, is_read, is_favorite, created_at, observed_at, provider_id, provider_label, external_id,
  canonical_identity, ingestion_kind FROM entries`;

export type EntryRow = {
  ingestion_kind: "current" | "history";
  id: string;
  source_id: string;
  canonical_url: string;
  original_url: string;
  title: string;
  author: string | null;
  published_at: number | null;
  summary: string | null;
  image_url: string | null;
  content_hash: string;
  is_read: number;
  is_favorite: number;
  created_at: number;
  observed_at: number | null;
  provider_id: ConnectorId | null;
  external_id: string | null;
  canonical_identity: string | null;
  provider_label: string | null;
};
