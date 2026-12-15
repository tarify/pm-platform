/**
 * I012 vertical E2E: real PGlite storage + real `node:http` API + shared SDK +
 * the real Console mounted into happy-dom.
 *
 * Scope boundary: happy-dom is not a browser, PGlite is not a production
 * PostgreSQL daemon and the injected Bearer authenticator is not a production
 * identity provider. These tests prove source-level composition only.
 */
import { afterEach, describe, expect, it } from "vitest";
import { createPmClient, PmApiError } from "@pm-platform/sdk";
import type { ApiBrief } from "@pm-platform/sdk";
import {
  createConsoleFixture,
  createConsoleRoot,
  mountConsoleAt,
  OWNER_TOKEN,
} from "./helpers/console-fixture.js";
import type { ConsoleTestFixture } from "./helpers/console-fixture.js";
import {
  clickTestId,
  clickTestIdIfPresent,
  currentHash,
  fillField,
  isDisabled,
  queryTestId,
  requireTestId,
  setHash,
  submitForm,
  textOf,
  typePairingCode,
  waitFor,
  waitForTestId,
  browserStorageText,
  clearLocationHash,
} from "./helpers/dom.js";
import {
  completeItem,
  connectAndBootstrap,
  createBrief,
  createItem,
  createMilestone,
  expectDialogOpen,
  findReleaseReasonInput,
  formErrorText,
  gotoSection,
  isSubmitDisabled,
  linkBriefToItem,
  linkBriefToMilestone,
  prepareRelease,
  readBriefFields,
  setReleaseItemExcluded,
  startItem,
  transitionBrief,
  waitForFormClosed,
} from "./helpers/console-actions.js";
import {
  createIncompleteReleaseClient,
  MOCK_BRIEF_ID,
  MOCK_MILESTONE_ID,
} from "./helpers/incomplete-release-client.js";
import { createRealHttpFetch, withCookieJar } from "./helpers/http-fetch.js";
import type { CookieJar } from "./helpers/http-fetch.js";

const EVIDENCE = "tests/e2e/console-flow.test.ts";

let fixture: ConsoleTestFixture | undefined;

afterEach(async () => {
  const current = fixture;
  fixture = undefined;
  try {
    if (current !== undefined) {
      await current.close();
    }
  } finally {
    document.body.replaceChildren();
    window.localStorage.clear();
    window.sessionStorage.clear();
    clearLocationHash();
  }
});

function expectNoSecretLeak(
  testFixture: ConsoleTestFixture,
  projectId: string,
): void {
  const hash = currentHash();
  const storage = browserStorageText();
  const pageText = document.documentElement.textContent ?? "";
  for (const secret of [
    OWNER_TOKEN,
    testFixture.principal.id,
    testFixture.principal.tenantId,
    testFixture.principal.authSubject,
  ]) {
    expect(hash, `hash must not contain ${secret}`).not.toContain(secret);
    expect(storage, `storage must not contain ${secret}`).not.toContain(secret);
  }
  expect(pageText).not.toContain(OWNER_TOKEN);
  expect(pageText).not.toContain(testFixture.principal.authSubject);
  expect(pageText).not.toContain(testFixture.principal.tenantId);
  // Only stable project/entity identifiers may appear in the deep link.
  expect(hash).toContain(projectId);
}

function briefById(
  testFixture: ConsoleTestFixture,
  briefId: string,
): ApiBrief | undefined {
  return testFixture.handle
    .getModel()
    .briefs.records.find((record) => record.entityId === briefId)?.data;
}

describe("I012 Console vertical flow over real HTTP + PGlite", () => {
  it("exchanges a one-time pairing code from the DOM and shows the visible projects", async () => {
    const testFixture = await createConsoleFixture();
    fixture = testFixture;
    const { root, handle, ownerClient } = testFixture;
    const bootstrap = await ownerClient.bootstrapProject({
      name: "Pairing project",
      idempotencyKey: "e2e-pairing-bootstrap",
    });
    const pairing = await ownerClient.createPairing({ ttlSeconds: 300 });

    await waitForTestId(root, "api-base-url");
    fillField(root, "api-base-url", testFixture.baseUrl);
    clickTestId(root, "connect-continue");
    await waitForTestId(root, "connect-form");
    clickTestId(root, "other-methods-toggle");
    await waitForTestId(root, "pairing-mode-toggle");
    clickTestId(root, "pairing-mode-toggle");
    await waitForTestId(root, "pairing-code");
    typePairingCode(root, pairing.code.replace("-", ""));
    submitForm(root, "connect-form", "connect-submit");
    await waitFor("pairing console connection", () => {
      const current = handle.getModel();
      if (current.issue !== null) {
        throw new Error(`Pairing connection failed: ${current.issue.message}`);
      }
      return current.connected;
    });
    await waitForTestId(root, `project-option-${bootstrap.projectId}`);

    const identity = requireTestId(root, "session-identity");
    expect(identity.textContent).toContain("已连接");
    expect(identity.textContent).toContain("会话约");

    const pageText = document.documentElement.textContent ?? "";
    expect(pageText).not.toContain(pairing.code);
    expect(pageText).not.toContain("cs_");
    expect(browserStorageText()).not.toContain("cs_");
    expect(currentHash()).not.toContain("cs_");
    expect(currentHash()).not.toContain(pairing.code.replace("-", ""));
  });

  it("runs connect/bootstrap → Brief → Milestone → Item → link/adopt → complete → Release prepare from the DOM", async () => {
    const testFixture = await createConsoleFixture();
    fixture = testFixture;
    const { root, handle, ownerClient } = testFixture;
    const projectId = await connectAndBootstrap(testFixture);

    const briefTitle = "Unify release intent across console surfaces";
    const briefId = await createBrief(testFixture, projectId, {
      title: briefTitle,
      statement: "The console must drive the same command path as the SDK.",
      summary: "One DOM flow, one real API, one release partition.",
    });
    const milestoneId = await createMilestone(
      testFixture,
      projectId,
      "Console acceptance milestone",
    );
    await transitionBrief(testFixture, projectId, briefId, "discussing");
    await transitionBrief(testFixture, projectId, briefId, "shaped");
    await linkBriefToMilestone(testFixture, projectId, briefId, milestoneId);
    const itemId = await createItem(testFixture, projectId, {
      title: "Render the delivery thread",
      briefId,
      objective: "Exercise every form through DOM events.",
      acceptance: "Forms submit through the real HTTP API",
    });

    await linkBriefToItem(testFixture, projectId, briefId, itemId);
    await transitionBrief(testFixture, projectId, briefId, "adopted");

    await startItem(testFixture, projectId, itemId);
    await completeItem(testFixture, projectId, itemId, EVIDENCE);
    const releaseId = await prepareRelease(testFixture, projectId, {
      milestoneId,
      briefId,
      version: "1.0.0",
    });

    // Independent real client: read authoritative entities, not the Console UI.
    const brief = await ownerClient.getBrief(projectId, briefId);
    expect(brief.data.status).toBe("adopted");
    expect(brief.data.itemIds).toEqual([itemId]);
    const item = await ownerClient.getItem(projectId, itemId);
    expect(item.data.status).toBe("done");
    expect(item.data.milestoneId).toBeNull();
    const owningBrief = await ownerClient.getBrief(projectId, briefId);
    expect(owningBrief.data.milestoneId).toBe(milestoneId);
    expect(item.data.acceptance).toHaveLength(1);
    expect(item.data.acceptance[0]?.description).toBe(
      "Forms submit through the real HTTP API",
    );
    expect(item.data.completion?.resolution).toBe("completed");
    expect(item.data.completion?.evidenceRefs).toContain(EVIDENCE);
    const milestone = await ownerClient.getMilestone(projectId, milestoneId);
    expect(milestone.data.status).toBe("open");
    const release = await ownerClient.getRelease(projectId, releaseId);
    expect(release.data.status).toBe("prepared");
    expect(release.data.milestoneId).toBe(milestoneId);
    expect(release.data.version).toBe("1.0.0");
    expect(release.data.includedBriefIds).toEqual([briefId]);
    expect(release.data.excludedBriefs).toEqual([]);
    expect(release.data.includedItemIds).toEqual([]);
    expect(release.data.excludedItems).toEqual([]);

    const snapshot = await ownerClient.getProject(projectId);
    expect(snapshot.revision).toBeGreaterThan(1);
    await waitFor("Console snapshot revision sync", () => {
      const model = handle.getModel();
      return model.snapshot?.revision === snapshot.revision
        ? model.snapshot
        : false;
    });

    // Audit projection: expected actions, no authSubject/client/request IDs.
    const audit = await ownerClient.listAuditEvents(projectId, { limit: 100 });
    const actions = audit.items.map((event) => event.action);
    expect(actions).toEqual(
      expect.arrayContaining([
        "brief.write",
        "item.write",
        "milestone.write",
        "release.prepare",
      ]),
    );
    for (const event of audit.items) {
      expect(Object.keys(event.actor).sort()).toEqual([
        "actorId",
        "actorKind",
        "onBehalfOf",
      ]);
      expect(event.actor.actorId).toBe(testFixture.principal.id);
      expect(event.actor).not.toHaveProperty("authSubject");
      expect(event).not.toHaveProperty("details");
    }
    const auditText = JSON.stringify(audit);
    expect(auditText).not.toContain(testFixture.principal.authSubject);
    expect(auditText).not.toContain("client-console-e2e");
    expect(Math.max(...audit.items.map((event) => event.revision))).toBe(
      snapshot.revision,
    );

    // Page reflects entities and the latest authoritative revision.
    await gotoSection(testFixture, projectId, "overview");
    await waitFor("project-revision contains latest revision", () => {
      const revisionElement = queryTestId(root, "project-revision");
      return revisionElement?.textContent?.includes(String(snapshot.revision)) ===
        true
        ? true
        : false;
    });
    await gotoSection(testFixture, projectId, "briefs");
    await waitForTestId(root, `brief-row-${briefId}`);
    expect(requireTestId(root, `brief-row-${briefId}`).textContent).toContain(
      briefTitle,
    );
    await gotoSection(testFixture, projectId, "items");
    await waitForTestId(root, `item-row-${itemId}`);
    expect(requireTestId(root, `item-row-${itemId}`).textContent).toContain(
      "Render the delivery thread",
    );
    await gotoSection(testFixture, projectId, "milestones");
    await waitForTestId(root, `milestone-row-${milestoneId}`);
    expect(
      requireTestId(root, `milestone-row-${milestoneId}`).textContent,
    ).toContain("Console acceptance milestone");
    await gotoSection(testFixture, projectId, "releases");
    await waitForTestId(root, `release-row-${releaseId}`);

    // The independent project read still matches exactly one Release.
    const releases = await ownerClient.listReleases(projectId, { limit: 100 });
    expect(
      releases.items.filter((record) => record.entityId === releaseId),
    ).toHaveLength(1);

    // Refresh then follow the stable Item deep link.
    const snapshotBeforeRefresh = handle.getModel().snapshot;
    clickTestId(root, "global-refresh");
    await waitFor("global refresh settles", () => {
      const model = handle.getModel();
      return model.phase === "ready" &&
        model.busy === null &&
        model.snapshot !== null &&
        model.snapshot !== snapshotBeforeRefresh
        ? true
        : false;
    });
    setHash(`#/projects/${projectId}/items/${itemId}`);
    await waitFor("deep link route", () => {
      const route = handle.getModel().route;
      return route.section === "items" && route.itemId === itemId;
    });
    const itemDetail = await waitFor("item deep link opens the detail panel", () => {
      const detail = queryTestId(root, "item-detail");
      return detail === null ? false : detail;
    });
    expect(itemDetail.textContent ?? "").toContain(
      "Render the delivery thread",
    );
    expect(currentHash()).toBe(`#/projects/${projectId}/items/${itemId}`);
    expectNoSecretLeak(testFixture, projectId);
  }, 60_000);

  it("keeps every Brief draft field and the open dialog across REVISION_CONFLICT, then submits with a new key", async () => {
    const testFixture = await createConsoleFixture();
    fixture = testFixture;
    const { root, handle, ownerClient } = testFixture;
    const projectId = await connectAndBootstrap(testFixture);

    await gotoSection(testFixture, projectId, "overview");
    clickTestId(root, "new-brief");
    await waitForTestId(root, "brief-form");
    const draftId = await waitFor(
      "brief draft id",
      () => handle.getModel().drafts.brief.id,
    );
    const title = "Draft survives a concurrent revision";
    const statement = "The server moved while this dialog was open.";
    const summary = "Refresh must not discard this text.";
    fillField(root, "brief-title", title);
    fillField(root, "brief-statement", statement);
    fillField(root, "brief-summary", summary);

    const before = await ownerClient.getProject(projectId);
    const driftItemId = "item_revision_drift";
    await ownerClient.createItem(projectId, {
      expectedRevision: before.revision,
      idempotencyKey: "e2e-revision-drift-item",
      id: driftItemId,
      title: "Concurrent revision drift",
    });
    const drifted = await ownerClient.getProject(projectId);
    expect(drifted.revision).toBe(before.revision + 1);

    submitForm(root, "brief-form", "brief-submit");
    await waitForTestId(root, "draft-conflict");
    const conflictText = textOf(root, "draft-conflict");
    expect(conflictText).toContain(String(drifted.revision));
    expectDialogOpen(root, "brief-form");
    expect(handle.getModel().dialog?.type).toBe("brief-create");
    expect(handle.getModel().conflict?.code).toBe("REVISION_CONFLICT");
    expect(handle.getModel().conflict?.actualRevision).toBe(drifted.revision);
    expect(readBriefFields(root, draftId)).toEqual({
      id: draftId,
      title,
      statement,
      summary,
    });

    clickTestId(root, "refresh-keep-draft");
    await waitFor("refresh-keep-draft reloads latest revision", () => {
      const model = handle.getModel();
      return model.snapshot?.revision === drifted.revision
        ? model.snapshot
        : false;
    });
    expectDialogOpen(root, "brief-form");
    expect(handle.getModel().snapshot?.revision).toBe(drifted.revision);
    expect(readBriefFields(root, draftId)).toEqual({
      id: draftId,
      title,
      statement,
      summary,
    });
    expect(handle.getModel().drafts.brief.id).toBe(draftId);

    submitForm(root, "brief-form", "brief-submit");
    await waitForFormClosed(root, "brief-form");
    await waitFor("brief created after refresh", () =>
      briefById(testFixture, draftId),
    );

    const after = await ownerClient.getProject(projectId);
    expect(after.revision).toBe(drifted.revision + 1);
    const briefs = await ownerClient.listBriefs(projectId, { limit: 100 });
    expect(
      briefs.items.filter((record) => record.entityId === draftId),
    ).toHaveLength(1);
    const audit = await ownerClient.listAuditEvents(projectId, { limit: 100 });
    const briefWrites = audit.items.filter(
      (event) => event.action === "brief.write" && event.entityId === draftId,
    );
    expect(briefWrites).toHaveLength(1);
    expect(handle.getModel().conflict).toBeNull();
    expect(queryTestId(root, "draft-conflict")).toBeNull();
    // The drift item is still present; the brief did not replace it.
    const driftItem = await ownerClient.getItem(projectId, driftItemId);
    expect(driftItem.data.title).toBe("Concurrent revision drift");
  }, 60_000);
});

describe("owner-only release publish flow", () => {
  it("publishes a prepared slice only after the typed version confirmation", async () => {
    const testFixture = await createConsoleFixture();
    fixture = testFixture;
    const { root, ownerClient } = testFixture;
    const projectId = await connectAndBootstrap(testFixture);

    const milestoneId = await createMilestone(
      testFixture,
      projectId,
      "Publish milestone",
    );
    const publishBriefId = await createBrief(testFixture, projectId, {
      title: "Publish the prepared slice",
      statement: "Only the owner confirmation may publish a release.",
      summary: "Owner publish flow.",
    });
    await transitionBrief(testFixture, projectId, publishBriefId, "shaped");
    await linkBriefToMilestone(
      testFixture,
      projectId,
      publishBriefId,
      milestoneId,
    );
    const itemId = await createItem(testFixture, projectId, {
      title: "Ship the slice",
      briefId: publishBriefId,
      objective: "Exercise the owner publish path.",
      acceptance: "Publish is owner-confirmed",
    });
    await startItem(testFixture, projectId, itemId);
    await completeItem(testFixture, projectId, itemId, EVIDENCE);
    const releaseId = await prepareRelease(testFixture, projectId, {
      milestoneId,
      briefId: publishBriefId,
      version: "2.0.0",
    });

    await gotoSection(testFixture, projectId, "releases");
    await waitForTestId(root, `release-row-${releaseId}`);
    await waitFor("owner publish entry", () =>
      queryTestId(root, "publish-release"),
    );
    clickTestId(root, "publish-release");
    await waitForTestId(root, "publish-dialog");
    expect(
      requireTestId(root, "publish-dialog").textContent ?? "",
    ).toContain("不会创建 Git 标签或 GitHub Release，也不会部署");
    await waitForTestId(root, "publish-confirm");
    expect(isSubmitDisabled(root, "publish-submit")).toBe(true);

    fillField(root, "publish-confirm", "2.0.0");
    await waitFor("publish submit enabled", () =>
      !isSubmitDisabled(root, "publish-submit"),
    );
    clickTestId(root, "publish-submit");
    await waitForFormClosed(root, "publish-form");

    const published = await ownerClient.getRelease(projectId, releaseId);
    expect(published.data.status).toBe("published");
    expect(published.data).not.toHaveProperty("publishedAt");
    const releasedMilestone = await ownerClient.getMilestone(
      projectId,
      milestoneId,
    );
    expect(releasedMilestone.data.status).toBe("released");
    const item = await ownerClient.getItem(projectId, itemId);
    expect(item.data.status).toBe("done");

    const audit = await ownerClient.listAuditEvents(projectId, { limit: 100 });
    expect(audit.items.map((event) => event.action)).toContain(
      "release.publish",
    );
    await waitFor("release row shows published", () => {
      const row = queryTestId(root, `release-row-${releaseId}`);
      return row?.textContent?.includes("已发布") === true;
    });
  });
});

describe("I012 Console safety and release partition guards", () => {
  it("does not call prepareRelease when the milestone item collection is incomplete", async () => {
    const mock = createIncompleteReleaseClient();
    const root = createConsoleRoot();
    const handle = mountConsoleAt(root, {
      clientFactory: () => mock.client,
    });
    try {
      fillField(root, "api-base-url", "http://127.0.0.1:1");
      clickTestId(root, "connect-continue");
      await waitForTestId(root, "connect-form");
      clickTestId(root, "other-methods-toggle");
      await waitForTestId(root, "token-fallback-toggle");
      clickTestId(root, "token-fallback-toggle");
      await waitForTestId(root, "access-token");
      fillField(root, "access-token", "mock-token");
      submitForm(root, "connect-form", "connect-submit");
      await waitFor("mock console connected", () =>
        handle.getModel().connected ? true : false,
      );
      await waitForTestId(root, "project-name");
      fillField(root, "project-name", "Incomplete snapshot");
      clickTestId(root, "project-bootstrap");
      const projectId = await waitFor(
        "mock bootstrap project id",
        () => handle.getModel().projectId,
      );

      await gotoSection({ root, handle }, projectId, "releases");
      await waitFor("mock inventory incomplete", () =>
        handle.getModel().items.complete === false ? true : false,
      );
      clickTestId(root, "prepare-release");
      await waitForTestId(root, "release-form");
      await waitFor("release milestone option", () => {
        const select = queryTestId(root, "release-milestone");
        return select instanceof HTMLSelectElement &&
          Array.from(select.options).some(
            (option) => option.value === MOCK_MILESTONE_ID,
          )
          ? true
          : false;
      });
      const select = requireTestId(root, "release-milestone");
      if (!(select instanceof HTMLSelectElement)) {
        throw new Error("release-milestone is not a select.");
      }
      select.value = MOCK_MILESTONE_ID;
      select.dispatchEvent(new Event("change", { bubbles: true }));
      await waitForTestId(root, `release-include-${MOCK_BRIEF_ID}`);

      const submit = requireTestId(root, "release-submit");
      const disabled = isSubmitDisabled(root, "release-submit");
      if (!disabled) {
        submit.click();
      }
      await waitFor("no prepareRelease call", () =>
        mock.prepareReleaseCalls() === 0 ? true : false,
      );
      expect(mock.prepareReleaseCalls()).toBe(0);
      expect(queryTestId(root, "release-form")).not.toBeNull();
      // Some implementations disable the submit; others keep it enabled but
      // show a blocking error. Either way no prepare command may be emitted.
      expect(disabled || formErrorText(root).length > 0).toBe(true);
      expect(
        (queryTestId(root, "release-form")?.textContent ?? "").toLowerCase(),
      ).toContain("不完整");
    } finally {
      try {
        handle.destroy();
      } finally {
        root.remove();
        document.body.replaceChildren();
        window.localStorage.clear();
      }
    }
  }, 60_000);

  it("requires a reason before excluding a Release item and the server still validates an empty reason", async () => {
    const testFixture = await createConsoleFixture();
    fixture = testFixture;
    const { root, handle, ownerClient } = testFixture;
    const projectId = await connectAndBootstrap(testFixture);

    const milestoneId = "milestone_exclusion_e2e";
    let revision = (await ownerClient.getProject(projectId)).revision;
    await ownerClient.createMilestone(projectId, {
      expectedRevision: revision,
      idempotencyKey: "e2e-exclusion-milestone",
      id: milestoneId,
      name: "Exclusion milestone",
    });
    const exclusionBriefId = "brief_exclusion_e2e";
    revision = (await ownerClient.getProject(projectId)).revision;
    await ownerClient.captureBrief(projectId, {
      expectedRevision: revision,
      idempotencyKey: "e2e-exclusion-brief",
      id: exclusionBriefId,
      title: "Exclusion brief",
      statement: "Prove that an excluded item still requires a reason.",
    });
    revision = (await ownerClient.getProject(projectId)).revision;
    await ownerClient.transitionBrief(projectId, exclusionBriefId, {
      expectedRevision: revision,
      idempotencyKey: "e2e-exclusion-brief-shaped",
      to: "shaped",
    });
    revision = (await ownerClient.getProject(projectId)).revision;
    await ownerClient.linkBrief(projectId, exclusionBriefId, {
      expectedRevision: revision,
      idempotencyKey: "e2e-exclusion-brief-milestone",
      milestoneId,
    });
    const itemId = "item_exclusion_e2e";
    revision = (await ownerClient.getProject(projectId)).revision;
    await ownerClient.createItem(projectId, {
      expectedRevision: revision,
      idempotencyKey: "e2e-exclusion-item",
      id: itemId,
      title: "Item intentionally excluded",
      originBriefId: exclusionBriefId,
    });
    await ownerClient.getProject(projectId);

    clickTestId(root, "global-refresh");
    await waitFor("Console sees exclusion fixtures", () => {
      const model = handle.getModel();
      return model.milestones.records.some(
        (record) => record.entityId === milestoneId,
      ) &&
        model.items.records.some((record) => record.entityId === itemId)
        ? true
        : false;
    });

    await gotoSection(testFixture, projectId, "releases");
    clickTestId(root, "prepare-release");
    await waitForTestId(root, "release-form");
    await waitFor("release milestone option", () => {
      const select = queryTestId(root, "release-milestone");
      return select instanceof HTMLSelectElement &&
        Array.from(select.options).some((option) => option.value === milestoneId)
        ? true
        : false;
    });
    const select = requireTestId(root, "release-milestone");
    if (!(select instanceof HTMLSelectElement)) {
      throw new Error("release-milestone is not a select.");
    }
    select.value = milestoneId;
    select.dispatchEvent(new Event("change", { bubbles: true }));
    await waitForTestId(root, `release-include-${exclusionBriefId}`);

    // Select the exclude radio → the reason input becomes required.
    setReleaseItemExcluded(root, exclusionBriefId);
    const reason = await waitFor(
      "exclusion reason input appears",
      () => {
        const control = findReleaseReasonInput(root, exclusionBriefId);
        if (control === null) {
          return false;
        }
        if (
          (control instanceof HTMLInputElement ||
            control instanceof HTMLTextAreaElement) &&
          control.disabled
        ) {
          return false;
        }
        return control;
      },
    );
    if (
      !(reason instanceof HTMLInputElement) &&
      !(reason instanceof HTMLTextAreaElement)
    ) {
      throw new Error("The exclusion reason control is not a text field.");
    }
    reason.focus();
    reason.value = "   ";
    reason.dispatchEvent(new Event("input", { bubbles: true }));
    reason.dispatchEvent(new Event("change", { bubbles: true }));

    const submit = requireTestId(root, "release-submit");
    if (!isDisabled(root, "release-submit")) {
      submit.click();
    }
    const blocked = await waitFor(
      "empty exclusion reason rejected by the UI",
      () => {
        const banner = queryTestId(root, "release-decision-error");
        if (
          banner !== null &&
          !banner.hidden &&
          (banner.textContent ?? "").trim().length > 0
        ) {
          return true;
        }
        return queryTestId(root, "form-error") !== null;
      },
      { timeoutMs: 2_000 },
    ).catch(() => false);
    expect(blocked).toBe(true);
    expect(queryTestId(root, "release-form")).not.toBeNull();
    expect(
      (queryTestId(root, "release-decision-error")?.textContent ?? "").toLowerCase(),
    ).toContain("原因");
    expect(
      (queryTestId(root, "release-form")?.textContent ?? "").toLowerCase(),
    ).toContain("原因");
    const releasesAfterUiAttempt = await ownerClient.listReleases(projectId, {
      limit: 100,
    });
    expect(releasesAfterUiAttempt.items).toHaveLength(0);

    // The server remains the authority even if a client skips the UI guard.
    const latest = await ownerClient.getProject(projectId);
    let serverError: unknown;
    try {
      await ownerClient.prepareRelease(projectId, {
        expectedRevision: latest.revision,
        idempotencyKey: "e2e-exclusion-empty-reason",
        id: "release_empty_reason",
        milestoneId,
        version: "1.0.0",
        includedBriefIds: [],
        excludedBriefs: [{ briefId: exclusionBriefId, reason: "   " }],
      });
    } catch (error) {
      serverError = error;
    }
    expect(serverError).toBeInstanceOf(PmApiError);
    const apiError = serverError as PmApiError;
    expect(apiError.status).toBe(400);
    expect(apiError.code).toBe("INVALID_TEXT");
    expect(apiError.field ?? "").toContain("reason");
    const releasesAfterServerAttempt = await ownerClient.listReleases(
      projectId,
      { limit: 100 },
    );
    expect(releasesAfterServerAttempt.items).toHaveLength(0);
    expect(
      handle
        .getModel()
        .releases.records.some(
          (record) => record.entityId === "release_empty_reason",
        ),
    ).toBe(false);
  }, 60_000);

  it("renders hostile entity text as inert text and keeps the bearer token out of URLs and storage", async () => {
    const testFixture = await createConsoleFixture();
    fixture = testFixture;
    const { root, ownerClient } = testFixture;
    const projectId = await connectAndBootstrap(testFixture);

    const hostileTitle =
      '<img src=x onerror="window.__pmXss=1"><script>window.__pmXss=2</script>';
    const briefId = await createBrief(testFixture, projectId, {
      title: hostileTitle,
      statement: "Markup in data must stay text.",
      summary: "<svg onload=window.__pmXss=3></svg>",
    });

    await gotoSection(testFixture, projectId, "briefs");
    await waitForTestId(root, `brief-row-${briefId}`);
    const row = requireTestId(root, `brief-row-${briefId}`);
    if (queryTestId(root, "brief-detail") === null) {
      clickTestIdIfPresent(root, `brief-row-${briefId}`);
      await waitForTestId(root, "brief-detail");
    }
    expect(row.textContent ?? "").toContain(hostileTitle);
    expect(row.querySelector("img")).toBeNull();
    expect(row.querySelector("script")).toBeNull();
    expect(row.querySelector("[onerror]")).toBeNull();
    expect(root.querySelector("img")).toBeNull();
    expect(root.querySelector("script")).toBeNull();
    expect(
      Object.getOwnPropertyDescriptor(window, "__pmXss"),
    ).toBeUndefined();

    const brief = await ownerClient.getBrief(projectId, briefId);
    expect(brief.data.title).toBe(hostileTitle);
    expectNoSecretLeak(testFixture, projectId);
    // The hostile title itself must never become executable markup anywhere.
    expect(document.body.innerHTML).not.toContain("<script>");
  }, 60_000);
});
describe("Console cookie session (account authentication P1)", () => {
  it("restores a remembered session after a remount without a Bearer", async () => {
    const testFixture = await createConsoleFixture();
    fixture = testFixture;
    const jar: CookieJar = { value: null };
    const owner = createPmClient({
      baseUrl: testFixture.baseUrl,
      tokenProvider: () => OWNER_TOKEN,
      fetchImpl: withCookieJar(createRealHttpFetch(), jar),
    });
    const issued = await owner.createConsoleSession({ rememberDevice: true });
    expect(issued.sessionToken).toMatch(/^cs_[A-Za-z0-9_-]{43}$/u);
    expect(jar.value).not.toBeNull();

    // A remount with only the cookie stands in for a browser refresh: the
    // console must recover the session without ever seeing a Bearer token.
    const root = createConsoleRoot();
    const handle = mountConsoleAt(root, {
      apiBaseUrl: testFixture.baseUrl,
      fetchImpl: withCookieJar(createRealHttpFetch(), { value: jar.value }),
    });
    try {
      await waitFor("restored cookie session", () => {
        const current = handle.getModel();
        if (current.issue !== null) {
          throw new Error(`Restore failed: ${current.issue.message}`);
        }
        return current.connected;
      });
      expect(handle.getModel().connection?.kind).toBe("console-session");
      expect(handle.getModel().connection?.displayName).toBe(
        testFixture.principal.displayName,
      );
      await waitForTestId(root, "connect-flow");
    } finally {
      handle.destroy();
      root.remove();
    }
  }, 30_000);
});

describe("Tenant admin surface (account authentication P3)", () => {
  function memberRowByLogin(
    root: ParentNode,
    loginName: string,
  ): HTMLTableRowElement | null {
    return (
      Array.from(root.querySelectorAll<HTMLTableRowElement>("tbody tr")).find(
        (row) => row.textContent?.includes(loginName) === true,
      ) ?? null
    );
  }

  it("creates a member, shows a one-time code and revokes the session on disable", async () => {
    const testFixture = await createConsoleFixture();
    fixture = testFixture;
    const { root, baseUrl } = testFixture;
    await connectAndBootstrap(testFixture, { name: "Admin E2E" });

    // The probe answers 200 for the owner, so the tenant entry appears.
    await waitForTestId(root, "admin-nav");
    clickTestId(root, "admin-nav");
    await waitForTestId(root, "admin-shell");
    await waitForTestId(root, "admin-overview");
    clickTestId(root, "admin-nav-members");
    await waitForTestId(root, "admin-members");
    await waitForTestId(root, "admin-member-create-toggle");

    clickTestId(root, "admin-member-create-toggle");
    await waitForTestId(root, "admin-member-create");
    fillField(root, "admin-member-display-name", "Alice");
    fillField(root, "admin-member-login-name", "alice@example.com");
    clickTestId(root, "admin-member-submit");
    await waitFor("created member row", () => {
      const row = memberRowByLogin(root, "alice@example.com");
      return row?.textContent?.includes("未设置") === true ? row : null;
    });

    const invite = await waitFor("enabled invite button", () => {
      const button = memberRowByLogin(root, "alice@example.com")?.querySelector<
        HTMLButtonElement
      >('[data-testid="admin-invite-issue"]');
      return button !== null && button !== undefined && !button.disabled
        ? button
        : null;
    });
    invite.click();
    const codeElement = await waitFor("one-time invitation code", () => {
      const scope = queryTestId(root, "admin-invite-code");
      return scope?.querySelector("code") ?? null;
    });
    const code = codeElement.textContent?.trim() ?? "";
    expect(code).toMatch(
      /^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{4}-[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{4}$/u,
    );

    const memberJar: CookieJar = { value: null };
    const memberClient = createPmClient({
      baseUrl,
      fetchImpl: withCookieJar(createRealHttpFetch(), memberJar),
    });
    await memberClient.exchangeInvitation({
      code,
      password: "invite-passphrase-1",
      // The fixture clock is fixed in the past; a 12-hour session would be
      // expired against the real clock used by authenticate().
      rememberDevice: true,
    });
    expect(memberJar.value).not.toBeNull();
    expect((await memberClient.getConsoleSession()).principal.displayName).toBe(
      "Alice",
    );

    const disable = await waitFor("enabled disable button", () => {
      const button = memberRowByLogin(root, "alice@example.com")?.querySelector<
        HTMLButtonElement
      >('[data-testid="admin-member-disable"]');
      return button !== null && button !== undefined && !button.disabled
        ? button
        : null;
    });
    disable.click();
    await waitForTestId(root, "admin-confirm-disable");
    clickTestId(root, "admin-confirm-disable");
    await waitFor("disabled member row", () => {
      const row = memberRowByLogin(root, "alice@example.com");
      return row?.textContent?.includes("已停用") === true ? row : null;
    });
    await expect(memberClient.getConsoleSession()).rejects.toMatchObject({
      status: 401,
    });

    clickTestId(root, "admin-nav-sessions");
    await waitForTestId(root, "admin-sessions");
    await waitFor("revoked session", () => {
      const text = textOf(root, "admin-sessions");
      return text.includes("Alice") && text.includes("已撤销");
    });

    clickTestId(root, "admin-nav-audit");
    await waitForTestId(root, "admin-audit");
    await waitFor("tenant audit events", () => {
      const text = textOf(root, "admin-audit");
      return text.includes("创建成员") && text.includes("停用成员");
    });
  }, 30_000);
});
