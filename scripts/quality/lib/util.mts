import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import type { Dirent } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";

export interface Diagnostic {
  readonly rule: string;
  readonly message: string;
  readonly file?: string;
  readonly line?: number;
}

export const DEFAULT_SKIP_DIRECTORIES: readonly string[] = [
  ".git",
  ".ai-project",
  "node_modules",
  "dist",
  "coverage",
  "build",
  ".next",
  ".turbo",
  ".cache",
];

export function makeDiagnostic(
  rule: string,
  message: string,
  file?: string,
  line?: number,
): Diagnostic {
  if (file === undefined) {
    return { rule, message };
  }
  if (line === undefined) {
    return { rule, message, file };
  }
  return { rule, message, file, line };
}

export function toPosixPath(value: string): string {
  return value.split(sep).join("/");
}

export function relativePosix(root: string, absolutePath: string): string {
  return toPosixPath(relative(root, absolutePath));
}

export function readTextFile(absolutePath: string): string {
  return readFileSync(absolutePath, "utf8");
}

export function readJsonFile(absolutePath: string): unknown {
  const parsed: unknown = JSON.parse(readTextFile(absolutePath));
  return parsed;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isStringArray(value: unknown): value is readonly string[] {
  if (!Array.isArray(value)) {
    return false;
  }
  const items: readonly unknown[] = value;
  return items.every((item) => typeof item === "string");
}

export function getString(
  record: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = record[key];
  return typeof value === "string" ? value : undefined;
}

export function getBoolean(
  record: Record<string, unknown>,
  key: string,
): boolean | undefined {
  const value = record[key];
  return typeof value === "boolean" ? value : undefined;
}

export function lineNumberAt(text: string, index: number): number {
  const limit = Math.min(Math.max(index, 0), text.length);
  let line = 1;
  for (let position = 0; position < limit; position += 1) {
    if (text.charCodeAt(position) === 10) {
      line += 1;
    }
  }
  return line;
}

/**
 * Removes comment text while preserving line breaks and string literals.
 * It is intentionally a small lexer: the quality scripts only need to avoid
 * matching inside comments, not to become a TypeScript parser.
 */
export function stripComments(source: string): string {
  let result = "";
  let index = 0;
  let state: "code" | "single" | "double" | "template" | "line" | "block" =
    "code";

  while (index < source.length) {
    const char = source.charAt(index);
    const next = source.charAt(index + 1);

    if (state === "code") {
      if (char === "/" && next === "/") {
        state = "line";
        result += "  ";
        index += 2;
        continue;
      }
      if (char === "/" && next === "*") {
        state = "block";
        result += "  ";
        index += 2;
        continue;
      }
      if (char === "'") {
        state = "single";
      } else if (char === '"') {
        state = "double";
      } else if (char === "`") {
        state = "template";
      }
      result += char;
      index += 1;
      continue;
    }

    if (state === "line") {
      if (char === "\n") {
        state = "code";
        result += char;
      } else {
        result += " ";
      }
      index += 1;
      continue;
    }

    if (state === "block") {
      if (char === "*" && next === "/") {
        result += "  ";
        index += 2;
        state = "code";
        continue;
      }
      result += char === "\n" ? "\n" : " ";
      index += 1;
      continue;
    }

    result += char;
    if (char === "\\") {
      const escaped = source.charAt(index + 1);
      if (escaped.length > 0) {
        result += escaped;
        index += 2;
        continue;
      }
    }
    if (
      (state === "single" && char === "'") ||
      (state === "double" && char === '"') ||
      (state === "template" && char === "`")
    ) {
      state = "code";
    }
    index += 1;
  }

  return result;
}

export function isPathInside(parent: string, candidate: string): boolean {
  const relativePath = relative(parent, candidate);
  return (
    relativePath === "" ||
    (!relativePath.startsWith(`..${sep}`) &&
      relativePath !== ".." &&
      !isAbsolute(relativePath))
  );
}

export interface WalkOptions {
  readonly skipDirectoryNames?: readonly string[];
  readonly skipRelativePrefixes?: readonly string[];
}

export interface GlobOptions extends WalkOptions {
  readonly includeFiles?: boolean;
  readonly includeDirectories?: boolean;
}

function normalizePrefix(prefix: string): string {
  return prefix
    .replaceAll("\\", "/")
    .replace(/\/+$/u, "");
}

function shouldSkipRelative(
  relativePath: string,
  skipPrefixes: readonly string[],
): boolean {
  return skipPrefixes.some(
    (prefix) =>
      prefix.length > 0 &&
      (relativePath === prefix || relativePath.startsWith(`${prefix}/`)),
  );
}

function readDirectoryEntries(directory: string): Dirent[] {
  try {
    const entries = readdirSync(directory, { withFileTypes: true });
    entries.sort((left, right) => left.name.localeCompare(right.name));
    return entries;
  } catch {
    return [];
  }
}

export function walkFiles(root: string, options: WalkOptions = {}): string[] {
  const skipDirectories = new Set(
    options.skipDirectoryNames ?? DEFAULT_SKIP_DIRECTORIES,
  );
  const skipPrefixes = (options.skipRelativePrefixes ?? []).map(
    normalizePrefix,
  );
  const files: string[] = [];

  const visit = (directory: string): void => {
    for (const entry of readDirectoryEntries(directory)) {
      const absolutePath = join(directory, entry.name);
      const relativePath = relativePosix(root, absolutePath);
      if (shouldSkipRelative(relativePath, skipPrefixes)) {
        continue;
      }
      if (entry.isDirectory()) {
        if (!skipDirectories.has(entry.name)) {
          visit(absolutePath);
        }
      } else if (entry.isFile()) {
        files.push(absolutePath);
      }
    }
  };

  visit(root);
  return files;
}

function collectDirectories(
  root: string,
  start: string,
  skipDirectories: ReadonlySet<string>,
  skipPrefixes: readonly string[],
): string[] {
  const directories: string[] = [];

  const visit = (directory: string): void => {
    directories.push(directory);
    for (const entry of readDirectoryEntries(directory)) {
      if (!entry.isDirectory() || skipDirectories.has(entry.name)) {
        continue;
      }
      const absolutePath = join(directory, entry.name);
      if (shouldSkipRelative(relativePosix(root, absolutePath), skipPrefixes)) {
        continue;
      }
      visit(absolutePath);
    }
  };

  visit(start);
  return directories;
}

function matchesSegment(name: string, segment: string): boolean {
  if (!segment.includes("*")) {
    return name === segment;
  }
  const pattern = segment
    .split("*")
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"))
    .join(".*");
  return new RegExp(`^${pattern}$`, "u").test(name);
}

/**
 * Expands a workspace-style glob using only Node built-ins. Supported forms are
 * literal segments, `*` within a single segment, and `**` across directories.
 */
export function expandGlob(
  root: string,
  pattern: string,
  options: GlobOptions = {},
): string[] {
  const includeFiles = options.includeFiles ?? false;
  const includeDirectories = options.includeDirectories ?? true;
  const skipDirectories = new Set(
    options.skipDirectoryNames ?? DEFAULT_SKIP_DIRECTORIES,
  );
  const skipPrefixes = (options.skipRelativePrefixes ?? []).map(
    normalizePrefix,
  );
  const segments = pattern
    .replaceAll("\\", "/")
    .split("/")
    .filter((segment) => segment.length > 0);

  let current: string[] = [root];

  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index] ?? "";
    const isLast = index === segments.length - 1;
    const next: string[] = [];

    for (const basePath of current) {
      if (segment === "**") {
        const directories = collectDirectories(
          root,
          basePath,
          skipDirectories,
          skipPrefixes,
        );
        if (!isLast) {
          next.push(...directories);
          continue;
        }
        if (includeDirectories) {
          next.push(...directories);
        }
        if (includeFiles) {
          for (const directory of directories) {
            for (const entry of readDirectoryEntries(directory)) {
              if (entry.isFile()) {
                next.push(join(directory, entry.name));
              }
            }
          }
        }
        continue;
      }

      if (segment.includes("*")) {
        for (const entry of readDirectoryEntries(basePath)) {
          if (!matchesSegment(entry.name, segment)) {
            continue;
          }
          const absolutePath = join(basePath, entry.name);
          if (shouldSkipRelative(relativePosix(root, absolutePath), skipPrefixes)) {
            continue;
          }
          if (entry.isDirectory()) {
            if (skipDirectories.has(entry.name)) {
              continue;
            }
            if (!isLast || includeDirectories) {
              next.push(absolutePath);
            }
          } else if (entry.isFile() && isLast && includeFiles) {
            next.push(absolutePath);
          }
        }
        continue;
      }

      const absolutePath = join(basePath, segment);
      if (!existsSync(absolutePath)) {
        continue;
      }
      try {
        const stats = statSync(absolutePath);
        if (stats.isDirectory()) {
          if (!isLast || includeDirectories) {
            next.push(absolutePath);
          }
        } else if (stats.isFile() && isLast && includeFiles) {
          next.push(absolutePath);
        }
      } catch {
        // Ignore broken links and files that disappear during the scan.
      }
    }

    current = next;
  }

  return current.sort();
}

export function formatDiagnostic(root: string, diagnostic: Diagnostic): string {
  const rawFile = diagnostic.file;
  const file =
    rawFile === undefined
      ? "(workspace)"
      : isAbsolute(rawFile)
        ? relativePosix(root, rawFile)
        : rawFile;
  const line = diagnostic.line === undefined ? "" : `:${diagnostic.line}`;
  return `[${diagnostic.rule}] ${file}${line}: ${diagnostic.message}`;
}