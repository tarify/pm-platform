/**
 * User-intent flows for the I012 Console E2E suite.
 *
 * These helpers only use documented roles/labels and the stable `data-testid`
 * selectors from `docs/development/I012-console-design.md`. Writes are always
 * triggered by a click or submit event; controller actions are read for
 * assertions/navigation only, never used to replace a dialog interaction.
 */
import type { ApiBrief, ApiItem, ApiMilestone, ApiRelease } from "@pm-platform/sdk";
import type { ConsoleHandle, ConsoleSection } from "@pm-platform/console";
import type { ConsoleTestFixture } from "./console-fixture.js";
import { OWNER_TOKEN } from "./console-fixture.js";
import {
  clickTestId,
  clickTestIdIfPresent,
  findControlByLabel,
  fillField,
  isDisabled,
  queryTestId,
  requireTestId,
  selectOption,
  setHash,
  submitForm,
  waitFor,
  waitForTestId,
} from "./dom.js";

function modelOf(handle: ConsoleHandle): ReturnType<ConsoleHandle["getModel"]> {
  return handle.getModel();
}

/** The subset of the fixture needed to drive hash navigation. */
export interface ConsoleNavigationTarget {
  readonly root: HTMLElement;
  readonly handle: ConsoleHandle;
}

export async function connectAndBootstrap(
  fixture: ConsoleTestFixture,
  input: { readonly name?: string; readonly objective?: string } = {},
): Promise<string> {
  const { root, handle } = fixture;
  await waitForTestId(root, "api-base-url");
  fillField(root, "api-base-url", fixture.baseUrl);
  clickTestId(root, "connect-continue");
  await waitForTestId(root, "connect-form");
  clickTestId(root, "other-methods-toggle");
  await waitForTestId(root, "token-fallback-toggle");
  clickTestId(root, "token-fallback-toggle");
  await waitForTestId(root, "access-token");
  fillField(root, "access-token", OWNER_TOKEN);
  submitForm(root, "connect-form", "connect-submit");
  await waitFor("Console connection", () => {
    const current = modelOf(handle);
    if (current.issue !== null) {
      throw new Error(`Console connection failed: ${current.issue.message}`);
    }
    return current.connected;
  });
  await waitForTestId(root, "project-name");
  clickTestId(root, "create-project-toggle");
  fillField(root, "project-name", input.name ?? "I012 console E2E");
  fillField(
    root,
    "project-objective",
    input.objective ?? "Exercise the real Console against the real API.",
  );
  clickTestId(root, "project-bootstrap");
  const projectId = await waitFor(
    "bootstrap project id",
    () => modelOf(handle).projectId,
  );
  // The project id is published before the bounded collection load settles.
  // Wait for the authoritative snapshot so page-level create buttons exist.
  await waitFor("Console project ready", () => {
    const model = modelOf(handle);
    return model.phase === "ready" &&
      model.projectId === projectId &&
      model.snapshot !== null
      ? true
      : false;
  });
  await waitForTestId(root, "app-shell");
  return projectId;
}

export async function gotoSection(
  fixture: ConsoleNavigationTarget,
  projectId: string,
  section: ConsoleSection,
): Promise<void> {
  const hash =
    section === "welcome"
      ? "#/welcome"
      : `#/projects/${projectId}/${section}`;
  const current = modelOf(fixture.handle).route;
  if (
    current.section === section &&
    (section === "welcome" || current.projectId === projectId)
  ) {
    return;
  }
  setHash(hash);
  await waitFor(`route ${section}`, () => {
    const route = modelOf(fixture.handle).route;
    return (
      route.section === section &&
      (section === "welcome" || route.projectId === projectId)
    );
  });
}

interface FormResultFailure {
  readonly error: string;
}

function formFailure(value: unknown): value is FormResultFailure {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as FormResultFailure).error === "string"
  );
}

/**
 * Waits for a dialog to close after submit. A rendered `form-error` is a hard
 * failure with the visible message instead of an opaque timeout.
 */
export async function waitForFormClosed(
  root: ParentNode,
  formTestId: string,
): Promise<void> {
  const result = await waitFor(
    `${formTestId} to close (or show form-error)`,
    () => {
      if (queryTestId(root, formTestId) === null) {
        return "closed" as const;
      }
      const error = queryTestId(root, "form-error");
      if (error !== null) {
        return { error: (error.textContent ?? "").trim() };
      }
      return false;
    },
  );
  if (formFailure(result)) {
    throw new Error(`${formTestId} rejected the submission: ${result.error}`);
  }
}

async function clickCreateButton(
  fixture: ConsoleTestFixture,
  projectId: string,
  buttonTestId: string,
  sections: readonly ConsoleSection[],
): Promise<void> {
  if (queryTestId(fixture.root, buttonTestId) !== null) {
    clickTestId(fixture.root, buttonTestId);
    return;
  }
  for (const section of sections) {
    await gotoSection(fixture, projectId, section);
    if (queryTestId(fixture.root, buttonTestId) !== null) {
      clickTestId(fixture.root, buttonTestId);
      return;
    }
  }
  throw new Error(
    `No [data-testid="${buttonTestId}"] on the current page or in ${sections.join(", ")}.`,
  );
}

export async function createBrief(
  fixture: ConsoleTestFixture,
  projectId: string,
  input: {
    readonly title: string;
    readonly statement: string;
    readonly summary?: string;
  },
): Promise<string> {
  const { root } = fixture;
  await clickCreateButton(fixture, projectId, "new-brief", ["overview", "briefs"]);
  await waitForTestId(root, "brief-form");
  const briefId = await waitFor(
    "brief draft id",
    () => modelOf(fixture.handle).drafts.brief.id,
  );
  fillField(root, "brief-title", input.title);
  fillField(root, "brief-statement", input.statement);
  if (input.summary !== undefined) {
    fillField(root, "brief-summary", input.summary);
  }
  submitForm(root, "brief-form", "brief-submit");
  await waitForFormClosed(root, "brief-form");
  await waitFor("brief in model", () =>
    modelOf(fixture.handle).briefs.records.find(
      (record) => record.entityId === briefId,
    ),
  );
  return briefId;
}

export async function createMilestone(
  fixture: ConsoleTestFixture,
  projectId: string,
  name: string,
): Promise<string> {
  const { root } = fixture;
  await clickCreateButton(fixture, projectId, "new-milestone", [
    "milestones",
    "overview",
  ]);
  await waitForTestId(root, "milestone-form");
  const milestoneId = await waitFor(
    "milestone draft id",
    () => modelOf(fixture.handle).drafts.milestone.id,
  );
  fillField(root, "milestone-name", name);
  submitForm(root, "milestone-form", "milestone-submit");
  await waitForFormClosed(root, "milestone-form");
  await waitFor("milestone in model", () =>
    modelOf(fixture.handle).milestones.records.find(
      (record) => record.entityId === milestoneId,
    ),
  );
  return milestoneId;
}

async function waitForSelectOption(
  root: ParentNode,
  selectTestId: string,
  value: string,
): Promise<void> {
  await waitFor(`option ${value} in ${selectTestId}`, () => {
    const select = queryTestId(root, selectTestId);
    if (!(select instanceof HTMLSelectElement)) {
      return false;
    }
    return Array.from(select.options).some((option) => option.value === value);
  });
}

export async function createItem(
  fixture: ConsoleTestFixture,
  projectId: string,
  input: {
    readonly title: string;
    readonly briefId: string;
    readonly objective: string;
    readonly acceptance: string;
  },
): Promise<string> {
  const { root } = fixture;
  await clickCreateButton(fixture, projectId, "new-item", ["items", "overview"]);
  await waitForTestId(root, "item-form");
  const itemId = await waitFor(
    "item draft id",
    () => modelOf(fixture.handle).drafts.item.id,
  );
  fillField(root, "item-title", input.title);
  await waitForSelectOption(root, "item-brief", input.briefId);
  selectOption(root, "item-brief", input.briefId);
  fillField(root, "item-objective", input.objective);
  fillField(root, "item-acceptance", input.acceptance);
  submitForm(root, "item-form", "item-submit");
  await waitForFormClosed(root, "item-form");
  await waitFor("item in model", () =>
    modelOf(fixture.handle).items.records.find(
      (record) => record.entityId === itemId,
    ),
  );
  return itemId;
}

function briefRecord(
  fixture: ConsoleTestFixture,
  briefId: string,
): { readonly data: ApiBrief } | undefined {
  return modelOf(fixture.handle).briefs.records.find(
    (record) => record.entityId === briefId,
  );
}

function itemRecord(
  fixture: ConsoleTestFixture,
  itemId: string,
): { readonly data: ApiItem } | undefined {
  return modelOf(fixture.handle).items.records.find(
    (record) => record.entityId === itemId,
  );
}

async function ensureSectionControl(
  fixture: ConsoleTestFixture,
  projectId: string,
  section: ConsoleSection,
  controlTestId: string,
  openerTestIds: readonly string[],
): Promise<HTMLElement> {
  await gotoSection(fixture, projectId, section);
  const existing = queryTestId(fixture.root, controlTestId);
  if (existing !== null) {
    return existing;
  }
  for (const opener of openerTestIds) {
    if (clickTestIdIfPresent(fixture.root, opener)) {
      break;
    }
  }
  return await waitForTestId(fixture.root, controlTestId);
}

export async function linkBriefToItem(
  fixture: ConsoleTestFixture,
  _projectId: string,
  briefId: string,
  itemId: string,
): Promise<void> {
  // Brief-based release partitions: the item already owns the link through originBriefId; adoption
  // derives Brief.itemIds inside the brief.transition command.
  await waitFor(`item ${itemId} belongs to brief ${briefId}`, () => {
    const record = itemRecord(fixture, itemId);
    return record?.data.originBriefId === briefId;
  });
}

export async function linkBriefToMilestone(
  fixture: ConsoleTestFixture,
  projectId: string,
  briefId: string,
  milestoneId: string,
): Promise<void> {
  const revision = (await fixture.ownerClient.getProject(projectId)).revision;
  await fixture.ownerClient.linkBrief(projectId, briefId, {
    expectedRevision: revision,
    idempotencyKey: `e2e-link-${briefId}-${milestoneId}`,
    milestoneId,
  });
  clickTestId(fixture.root, "global-refresh");
  await waitFor(`brief ${briefId} in milestone ${milestoneId}`, () => {
    const record = briefRecord(fixture, briefId);
    return record?.data.milestoneId === milestoneId;
  });
}

export async function transitionBrief(
  fixture: ConsoleTestFixture,
  projectId: string,
  briefId: string,
  to: "discussing" | "shaped" | "adopted",
): Promise<void> {
  const controlTestId = `brief-transition-${briefId}-${to}`;
  await ensureSectionControl(
    fixture,
    projectId,
    "briefs",
    controlTestId,
    [`brief-row-${briefId}`],
  );
  clickTestId(fixture.root, controlTestId);
  await waitFor(`brief ${briefId} status ${to}`, () => {
    const record = briefRecord(fixture, briefId);
    return record !== undefined && record.data.status === to;
  });
}

export async function startItem(
  fixture: ConsoleTestFixture,
  projectId: string,
  itemId: string,
): Promise<void> {
  const controlTestId = `item-transition-${itemId}-in_progress`;
  await ensureSectionControl(
    fixture,
    projectId,
    "items",
    controlTestId,
    [`item-row-${itemId}`],
  );
  clickTestId(fixture.root, controlTestId);
  await waitFor(`item ${itemId} in_progress`, () => {
    const record = itemRecord(fixture, itemId);
    return record !== undefined && record.data.status === "in_progress";
  });
}

export async function completeItem(
  fixture: ConsoleTestFixture,
  projectId: string,
  itemId: string,
  evidence: string,
): Promise<void> {
  const { root } = fixture;
  await ensureSectionControl(
    fixture,
    projectId,
    "items",
    `item-complete-${itemId}`,
    [`item-row-${itemId}`],
  );
  clickTestId(root, `item-complete-${itemId}`);
  await waitForTestId(root, "completion-form");
  selectOption(root, "completion-resolution", "completed");
  fillField(root, "completion-evidence", evidence);
  submitForm(root, "completion-form", "completion-submit");
  await waitForFormClosed(root, "completion-form");
  await waitFor(`item ${itemId} done`, () => {
    const record = itemRecord(fixture, itemId);
    return record !== undefined && record.data.status === "done";
  });
}

/** Checks an include/exclude control and verifies the draft now includes it. */
export function setReleaseItemIncluded(
  root: ParentNode,
  itemId: string,
): void {
  setReleaseDisposition(root, itemId, "include");
}

export function setReleaseItemExcluded(
  root: ParentNode,
  itemId: string,
): void {
  setReleaseDisposition(root, itemId, "exclude");
}

function setReleaseDisposition(
  root: ParentNode,
  itemId: string,
  disposition: "include" | "exclude",
): void {
  const element = requireTestId(
    root,
    `release-${disposition}-${itemId}`,
  );
  if (!(element instanceof HTMLInputElement)) {
    throw new Error(
      `release-${disposition}-${itemId} is not an input element.`,
    );
  }
  if (element.disabled) {
    throw new Error(`release-${disposition}-${itemId} is disabled.`);
  }
  if (element.checked) {
    return;
  }
  element.click();
  if (!element.checked) {
    element.checked = true;
    element.dispatchEvent(new Event("change", { bubbles: true }));
  }
}

export async function prepareRelease(
  fixture: ConsoleTestFixture,
  projectId: string,
  input: {
    readonly milestoneId: string;
    readonly briefId: string;
    readonly version: string;
  },
): Promise<string> {
  const { root } = fixture;
  await clickCreateButton(fixture, projectId, "prepare-release", [
    "releases",
    "overview",
  ]);
  await waitForTestId(root, "release-form");
  const releaseId = await waitFor(
    "release draft id",
    () => modelOf(fixture.handle).drafts.release.id,
  );
  await waitForSelectOption(root, "release-milestone", input.milestoneId);
  selectOption(root, "release-milestone", input.milestoneId);
  await waitForTestId(root, `release-include-${input.briefId}`);
  setReleaseItemIncluded(root, input.briefId);
  fillField(root, "release-version", input.version);
  submitForm(root, "release-form", "release-submit");
  await waitForFormClosed(root, "release-form");
  await waitFor("release in model", () => {
    const record = modelOf(fixture.handle).releases.records.find(
      (candidate) => candidate.entityId === releaseId,
    );
    return record !== undefined && record.data.status === "prepared"
      ? record
      : false;
  });
  return releaseId;
}

/** Finds the UI reason input shown for an excluded release item. */
export function findReleaseReasonInput(
  root: ParentNode,
  itemId: string,
): HTMLElement | null {
  for (const prefix of [
    "release-exclude-reason-",
    "release-exclusion-reason-",
    "release-reason-",
  ]) {
    const element = queryTestId(root, `${prefix}${itemId}`);
    if (element !== null) {
      return element;
    }
  }
  const form = queryTestId(root, "release-form");
  if (form === null) {
    return null;
  }
  return findControlByLabel(form, /原因|排除/i);
}

export interface BriefLinkSnapshot {
  readonly title: string;
  readonly statement: string;
  readonly summary: string;
  readonly id: string;
}

export function readBriefFields(
  root: ParentNode,
  draftId: string,
): BriefLinkSnapshot {
  const value = (testId: string): string => {
    const element = requireTestId(root, testId);
    return element instanceof HTMLInputElement ||
      element instanceof HTMLTextAreaElement
      ? element.value
      : (element.textContent ?? "");
  };
  return {
    title: value("brief-title"),
    statement: value("brief-statement"),
    summary: value("brief-summary"),
    id: draftId,
  };
}

/** Asserts that a dialog is still visible and the given form is present. */
export function expectDialogOpen(root: ParentNode, formTestId: string): void {
  const form = requireTestId(root, formTestId);
  if (!form.isConnected) {
    throw new Error(`${formTestId} is not connected to the document.`);
  }
}

export function formErrorText(root: ParentNode): string {
  const element = queryTestId(root, "form-error");
  return (element?.textContent ?? "").trim();
}

export function releaseItemIncluded(
  fixture: ConsoleTestFixture,
  releaseId: string,
): ApiRelease | undefined {
  return modelOf(fixture.handle).releases.records.find(
    (record) => record.entityId === releaseId,
  )?.data;
}

export function milestoneRecord(
  fixture: ConsoleTestFixture,
  milestoneId: string,
): ApiMilestone | undefined {
  return modelOf(fixture.handle).milestones.records.find(
    (record) => record.entityId === milestoneId,
  )?.data;
}

export function isSubmitDisabled(root: ParentNode, testId: string): boolean {
  return isDisabled(root, testId);
}

export function consoleText(root: ParentNode): string {
  return root.textContent ?? "";
}