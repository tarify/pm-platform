/** I015 administrator-only, user-granular audit queries. */
import { createAuditContext } from "@pm-platform/core";
import type { EntityId } from "@pm-platform/core";
import type {
  AuditEventDetailsList,
  ListAuditEventDetailsInput,
} from "@pm-platform/storage";
import type { PmRequestContext } from "./application.js";

export interface AuditDetailStorage {
  listAuditEventDetails(
    input: ListAuditEventDetailsInput,
  ): Promise<AuditEventDetailsList>;
}

export interface AuditDetailQuery {
  readonly actorId?: EntityId;
  readonly onBehalfOf?: EntityId;
  readonly clientId?: string;
  readonly requestId?: string;
  readonly limit?: number;
  readonly cursor?: string;
}

export class AuditApplication {
  readonly #storage: AuditDetailStorage;

  constructor(storage: AuditDetailStorage) {
    this.#storage = storage;
  }

  listDetails(
    projectId: EntityId,
    context: PmRequestContext,
    query: AuditDetailQuery,
  ): Promise<AuditEventDetailsList> {
    const audit = createAuditContext({
      actor: context.actor,
      clientId: context.clientId,
      requestId: context.requestId,
      correlationId: context.correlationId,
      onBehalfOf: null,
    });
    return this.#storage.listAuditEventDetails({
      projectId,
      audit,
      ...(query.actorId === undefined ? {} : { actorId: query.actorId }),
      ...(query.onBehalfOf === undefined
        ? {}
        : { onBehalfOf: query.onBehalfOf }),
      ...(query.clientId === undefined ? {} : { clientId: query.clientId }),
      ...(query.requestId === undefined ? {} : { requestId: query.requestId }),
      ...(query.limit === undefined ? {} : { limit: query.limit }),
      ...(query.cursor === undefined ? {} : { cursor: query.cursor }),
    });
  }
}
