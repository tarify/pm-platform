/**
 * Migration 11: per-entity version for read-set concurrency (entity-version).
 *
 * `version` is storage metadata and is never part of the entity JSON. Existing
 * rows backfill to 1 so the first later write increments from a known base.
 */
export const ENTITY_VERSION_MIGRATION = Object.freeze({
  version: 11,
  name: "entity-version",
  statements: Object.freeze([
    `ALTER TABLE entities
     ADD COLUMN version BIGINT NOT NULL DEFAULT 1`,
    `ALTER TABLE entities
     ADD CONSTRAINT entities_version_check CHECK (version >= 1)`,
  ]),
}) as Readonly<{
  version: number;
  name: string;
  statements: readonly string[];
}>;

export const ENTITY_VERSION_SCHEMA_VERSION = 11;
