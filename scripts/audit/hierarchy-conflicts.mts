/**
 * Read-only Brief-based release partitions migration audit.
 *
 * Lists historical conflicts without writing to the database or mutating
 * entities. Run with PM_DATABASE_URL set:
 *
 *   node --experimental-strip-types scripts/audit/hierarchy-conflicts.mts \
 *     --project prj_xxx
 *
 * Exit code is always 0 after a successful scan; conflicts are reported in JSON.
 */
// The storage package is built before this audit runs (`pnpm --filter
// @pm-platform/storage build`); scripts have no workspace package link.
import { PgRunner } from "../../packages/storage/dist/index.js";

interface EntityRow {
  readonly project_id: string;
  readonly entity_id: string;
  readonly data: {
    readonly id?: string;
    readonly originBriefId?: string | null;
    readonly milestoneId?: string | null;
    readonly itemIds?: readonly string[];
  };
}

interface BriefRow {
  readonly project_id: string;
  readonly entity_id: string;
  readonly data: {
    readonly milestoneId?: string | null;
    readonly itemIds?: readonly string[];
  };
}

function projectFilter(args: readonly string[]): string | null {
  const index = args.indexOf("--project");
  if (index === -1) {
    return null;
  }
  const value = args[index + 1]?.trim() ?? "";
  return value.length === 0 ? null : value;
}

function connectionString(): string {
  const value = process.env["PM_DATABASE_URL"]?.trim() ?? "";
  if (value.length === 0) {
    console.error(
      "PM_DATABASE_URL is required. This audit never prints the connection string.",
    );
    process.exit(2);
  }
  return value;
}

async function main(): Promise<void> {
  const projectId = projectFilter(process.argv.slice(2));
  const runner = PgRunner.fromConfig({
    connectionString: connectionString(),
    max: 1,
    idleTimeoutMillis: 5_000,
    connectionTimeoutMillis: 5_000,
    applicationName: "pm-platform-hierarchy-audit",
  });

  try {
    const params = projectId === null ? [] : [projectId];
    const scope =
      projectId === null
        ? "WHERE entity_type = $TYPE"
        : "WHERE project_id = $1 AND entity_type = $TYPE";
    const sqlFor = (entityType: "brief" | "item"): string =>
      `SELECT project_id, entity_id, data
         FROM entities
        ${scope}`.replace("$TYPE", `'${entityType}'`);
    const { briefs, items } = await runner.transaction(async (tx) => {
      const briefResult = await tx.query(sqlFor("brief"), params);
      const itemResult = await tx.query(sqlFor("item"), params);
      return {
        briefs: briefResult.rows as unknown as readonly BriefRow[],
        items: itemResult.rows as unknown as readonly EntityRow[],
      };
    });

    const briefsByProject = new Map<string, Map<string, BriefRow["data"]>>();
    for (const row of briefs) {
      const scoped =
        briefsByProject.get(row.project_id) ??
        new Map<string, BriefRow["data"]>();
      scoped.set(row.entity_id, row.data);
      briefsByProject.set(row.project_id, scoped);
    }

    const itemsWithoutOriginBrief: Array<{
      projectId: string;
      itemId: string;
      legacyMilestoneId: string | null;
    }> = [];
    const itemsCrossingHistoricalMilestone: Array<{
      projectId: string;
      itemId: string;
      briefId: string;
      briefMilestoneId: string | null;
      legacyItemMilestoneId: string;
    }> = [];
    const briefsWithOrphanItemIds: Array<{
      projectId: string;
      briefId: string;
      missingItemIds: readonly string[];
    }> = [];

    const itemIdsByProject = new Map<string, Set<string>>();
    for (const row of items) {
      const ids = itemIdsByProject.get(row.project_id) ?? new Set<string>();
      ids.add(row.entity_id);
      itemIdsByProject.set(row.project_id, ids);
    }

    for (const row of items) {
      const originBriefId = row.data.originBriefId ?? null;
      if (originBriefId === null) {
        itemsWithoutOriginBrief.push({
          projectId: row.project_id,
          itemId: row.entity_id,
          legacyMilestoneId: row.data.milestoneId ?? null,
        });
        continue;
      }
      const brief = briefsByProject.get(row.project_id)?.get(originBriefId);
      const legacyMilestoneId = row.data.milestoneId ?? null;
      if (
        brief !== undefined &&
        legacyMilestoneId !== null &&
        (brief.milestoneId ?? null) !== legacyMilestoneId
      ) {
        itemsCrossingHistoricalMilestone.push({
          projectId: row.project_id,
          itemId: row.entity_id,
          briefId: originBriefId,
          briefMilestoneId: brief.milestoneId ?? null,
          legacyItemMilestoneId: legacyMilestoneId,
        });
      }
    }

    for (const [projectIdKey, scoped] of briefsByProject) {
      const known = itemIdsByProject.get(projectIdKey) ?? new Set<string>();
      for (const [briefId, brief] of scoped) {
        const missing = (brief.itemIds ?? []).filter((id) => !known.has(id));
        if (missing.length > 0) {
          briefsWithOrphanItemIds.push({
            projectId: projectIdKey,
            briefId,
            missingItemIds: missing,
          });
        }
      }
    }

    const report = {
      kind: "hierarchy-conflicts",
      projectId,
      generatedAt: new Date().toISOString(),
      readOnly: true,
      counts: {
        itemsWithoutOriginBrief: itemsWithoutOriginBrief.length,
        itemsCrossingHistoricalMilestone:
          itemsCrossingHistoricalMilestone.length,
        briefsWithOrphanItemIds: briefsWithOrphanItemIds.length,
      },
      conflicts: {
        itemsWithoutOriginBrief,
        itemsCrossingHistoricalMilestone,
        briefsWithOrphanItemIds,
      },
    };
    console.log(JSON.stringify(report, null, 2));
  } finally {
    await runner.close();
  }
}

await main();
