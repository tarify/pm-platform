/**
 * D14 — Git association layer removal (D095, B067).
 *
 * The runtime no longer models repositories, bindings, changes, change links,
 * webhook receipts, sync state or release bindings: PM does not integrate with
 * an external Git provider. Versions 1-13 keep creating those tables so an
 * existing database can still upgrade through the recorded history; this
 * migration removes them child-before-parent.
 *
 * Every statement is `IF EXISTS`, so the migration is re-entrant on a database
 * whose tables were already removed out of band.
 */
import type { Migration } from "./schema.js";

const REMOVE_GIT_ASSOCIATION_STATEMENTS: readonly string[] = Object.freeze([
  `DROP TABLE IF EXISTS change_links`,
  `DROP TABLE IF EXISTS github_change_sync`,
  `DROP TABLE IF EXISTS github_webhook_receipts`,
  `DROP TABLE IF EXISTS release_bindings`,
  `DROP TABLE IF EXISTS workspace_credentials`,
  `DROP TABLE IF EXISTS changes`,
  `DROP TABLE IF EXISTS repository_bindings`,
  `DROP TABLE IF EXISTS repositories`,
]);

export const REMOVE_GIT_ASSOCIATION_MIGRATION: Migration = Object.freeze({
  version: 14,
  name: "remove-git-association",
  statements: REMOVE_GIT_ASSOCIATION_STATEMENTS,
});
