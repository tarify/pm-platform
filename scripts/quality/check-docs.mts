import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_SKIP_DIRECTORIES,
  makeDiagnostic,
  relativePosix,
  type Diagnostic,
} from "./lib/util.mts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const DIAGNOSTIC_LIMIT = 200;
const SKIP_DIRECTORIES: readonly string[] = [
  ...DEFAULT_SKIP_DIRECTORIES,
  ".pm",
  ".pm-local",
  ".codebuddy",
  ".qoder",
];

/** docs/ 阅读面白名单：新增文档必须显式登记，防止文档再次膨胀。 */
const DOC_ALLOWLIST: ReadonlySet<string> = new Set([
  "architecture.md",
  "DOMAIN.md",
  "INTERFACES.md",
  "UI.md",
  "INTEGRATION.md",
  "OPERATIONS.md",
]);

function listMarkdownFiles(directory: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (SKIP_DIRECTORIES.includes(entry.name)) {
        continue;
      }
      files.push(...listMarkdownFiles(join(directory, entry.name)));
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith(".md")) {
      files.push(join(directory, entry.name));
    }
  }
  return files;
}

interface LinkMatch {
  readonly target: string;
  readonly line: number;
}

function collectLinks(source: string): LinkMatch[] {
  const links: LinkMatch[] = [];
  const lines = source.split(/\r?\n/);
  let inFence = false;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) {
      continue;
    }
    const pattern = /\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
    for (const match of line.matchAll(pattern)) {
      const target = match[1];
      if (target !== undefined) {
        links.push({ target, line: index + 1 });
      }
    }
  }
  return links;
}

function isExternal(target: string): boolean {
  return (
    target.startsWith("http://") ||
    target.startsWith("https://") ||
    target.startsWith("mailto:") ||
    target.startsWith("#")
  );
}

function resolveLinkTarget(file: string, target: string): string {
  const withoutAnchor = target.split("#")[0] ?? "";
  const withoutQuery = withoutAnchor.split("?")[0] ?? "";
  let decoded = withoutQuery;
  try {
    decoded = decodeURIComponent(withoutQuery);
  } catch {
    // Keep the raw target when it is not valid percent-encoding.
  }
  return resolve(dirname(file), decoded);
}

function checkLinks(files: readonly string[]): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  for (const file of files) {
    const relativeFile = relativePosix(root, file);
    const source = readFileSync(file, "utf8");
    for (const link of collectLinks(source)) {
      if (isExternal(link.target) || link.target.startsWith("/")) {
        continue;
      }
      const targetPath = resolveLinkTarget(file, link.target);
      if (!existsSync(targetPath)) {
        diagnostics.push(
          makeDiagnostic(
            "broken-link",
            `link target does not exist: ${link.target}`,
            relativeFile,
            link.line,
          ),
        );
      } else if (link.target.endsWith("/") && !statSync(targetPath).isDirectory()) {
        diagnostics.push(
          makeDiagnostic(
            "broken-link",
            `link target is not a directory: ${link.target}`,
            relativeFile,
            link.line,
          ),
        );
      }
    }
  }
  return diagnostics;
}

function checkDocAllowlist(): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  for (const file of listMarkdownFiles(join(root, "docs"))) {
    const relativeFile = relativePosix(root, file);
    const name = relativeFile.slice("docs/".length);
    if (!DOC_ALLOWLIST.has(name)) {
      diagnostics.push(
        makeDiagnostic(
          "unlisted-doc",
          `docs/${name} is not in the documentation allowlist; either merge it into an existing doc or register it in scripts/quality/check-docs.mts`,
          relativeFile,
        ),
      );
    }
  }
  return diagnostics;
}

const markdownFiles = listMarkdownFiles(root);
const diagnostics: Diagnostic[] = [...checkLinks(markdownFiles), ...checkDocAllowlist()];

const staleToolDiagnostics: Diagnostic[] = [];
for (const file of markdownFiles) {
  const relativeFile = relativePosix(root, file);
  const source = readFileSync(file, "utf8");
  const lines = source.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    if ((lines[index] ?? "").includes("pm_project status")) {
      staleToolDiagnostics.push(
        makeDiagnostic(
          "stale-tool",
          'obsolete PM command "pm_project status" (use pm_get_project / pm_list_entities)',
          relativeFile,
          index + 1,
        ),
      );
    }
  }
}
diagnostics.push(...staleToolDiagnostics);

if (diagnostics.length > 0) {
  for (const diagnostic of diagnostics.slice(0, DIAGNOSTIC_LIMIT)) {
    const location =
      diagnostic.file === undefined
        ? ""
        : ` ${diagnostic.file}${diagnostic.line === undefined ? "" : `:${diagnostic.line}`}`;
    console.error(`quality:docs: [${diagnostic.rule}]${location} ${diagnostic.message}`);
  }
  if (diagnostics.length > DIAGNOSTIC_LIMIT) {
    console.error(
      `quality:docs: ... ${diagnostics.length - DIAGNOSTIC_LIMIT} more diagnostic(s) omitted.`,
    );
  }
  console.error(`quality:docs: ${diagnostics.length} error(s).`);
  process.exitCode = 1;
} else {
  console.log(
    `quality:docs: OK - ${markdownFiles.length} markdown file(s); links and allowlist are consistent.`,
  );
}
