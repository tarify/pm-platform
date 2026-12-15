import * as ts from "typescript";

export interface SourceImport {
  readonly specifier: string;
  readonly line: number;
}

function lineAt(sourceFile: ts.SourceFile, position: number): number {
  return sourceFile.getLineAndCharacterOfPosition(position).line + 1;
}

function addStringSpecifier(
  imports: SourceImport[],
  sourceFile: ts.SourceFile,
  specifier: ts.StringLiteral,
): void {
  imports.push({
    specifier: specifier.text,
    line: lineAt(sourceFile, specifier.getStart(sourceFile)),
  });
}

/**
 * Extracts literal module specifiers from the TypeScript syntax tree. This
 * covers value and type imports, `export... from` (including `export * as`),
 * import-equals, literal dynamic imports, import types and `require()` calls.
 * Comments and non-literal dynamic imports are ignored by the parser.
 *
 * The optional source file name lets callers select TSX parsing for `.tsx`
 * files while preserving the original TS default for existing callers.
 */
export function extractSourceImports(
  sourceText: string,
  sourceFileName = "quality-boundary-source.ts",
): readonly SourceImport[] {
  const scriptKind = sourceFileName.toLowerCase().endsWith(".tsx")
    ? ts.ScriptKind.TSX
    : ts.ScriptKind.TS;
  const sourceFile = ts.createSourceFile(
    sourceFileName,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
    scriptKind,
  );
  const imports: SourceImport[] = [];

  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      const specifier = node.moduleSpecifier;
      if (specifier !== undefined && ts.isStringLiteral(specifier)) {
        addStringSpecifier(imports, sourceFile, specifier);
      }
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference)
    ) {
      const expression = node.moduleReference.expression;
      if (expression !== undefined && ts.isStringLiteral(expression)) {
        addStringSpecifier(imports, sourceFile, expression);
      }
    } else if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const isDynamicImport = callee.kind === ts.SyntaxKind.ImportKeyword;
      const isRequire = ts.isIdentifier(callee) && callee.text === "require";
      const firstArgument = node.arguments[0];
      if (
        (isDynamicImport || isRequire) &&
        firstArgument !== undefined &&
        ts.isStringLiteral(firstArgument)
      ) {
        addStringSpecifier(imports, sourceFile, firstArgument);
      }
    } else if (ts.isImportTypeNode(node)) {
      const argument = node.argument;
      if (
        ts.isLiteralTypeNode(argument) &&
        ts.isStringLiteral(argument.literal)
      ) {
        addStringSpecifier(imports, sourceFile, argument.literal);
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(sourceFile);
  return imports;
}