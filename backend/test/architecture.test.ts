import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";

const SRC_ROOT = path.resolve(import.meta.dirname, "../src");

function collectTsFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectTsFiles(fullPath));
    } else if (entry.isFile() && entry.name.endsWith(".ts")) {
      files.push(fullPath);
    }
  }
  return files;
}

function getImports(filePath: string): string[] {
  const content = fs.readFileSync(filePath, "utf8");
  const info = ts.preProcessFile(content, true, true);
  return info.importedFiles.map((item) => item.fileName);
}

function isInside(targetFile: string, folder: string): boolean {
  const rel = path.relative(folder, targetFile);
  return !rel.startsWith("..") && !path.isAbsolute(rel);
}

describe("Hexagonal architecture dependency rules (§3.1)", () => {
  const domainDir = path.join(SRC_ROOT, "domain");
  const applicationDir = path.join(SRC_ROOT, "application");

  it("domain imports nothing outside domain", () => {
    const files = collectTsFiles(domainDir);
    const violations: string[] = [];

    for (const file of files) {
      for (const spec of getImports(file)) {
        if (!spec.startsWith(".")) {
          violations.push(`${path.relative(SRC_ROOT, file)} -> ${spec} (external/builtin)`);
          continue;
        }
        const resolved = path.resolve(path.dirname(file), spec.replace(/\.js$/, ".ts"));
        if (!isInside(resolved, domainDir)) {
          violations.push(`${path.relative(SRC_ROOT, file)} -> ${spec} (outside domain)`);
        }
      }
    }

    expect(violations).toEqual([]);
  });

  it("application imports only from domain or application", () => {
    const files = collectTsFiles(applicationDir);
    const violations: string[] = [];

    for (const file of files) {
      for (const spec of getImports(file)) {
        if (!spec.startsWith(".")) {
          violations.push(`${path.relative(SRC_ROOT, file)} -> ${spec} (external/builtin)`);
          continue;
        }
        const resolved = path.resolve(path.dirname(file), spec.replace(/\.js$/, ".ts"));
        if (!isInside(resolved, domainDir) && !isInside(resolved, applicationDir)) {
          violations.push(
            `${path.relative(SRC_ROOT, file)} -> ${spec} (outside domain/application)`,
          );
        }
      }
    }

    expect(violations).toEqual([]);
  });
});
