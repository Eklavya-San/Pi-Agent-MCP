import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadRepoConfig, REPO_CONFIG_FILENAME } from "../src/repo-config.js";
import { defaultVerificationCommands } from "../src/verify.js";

const tempDirs: string[] = [];

function makeDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("repo config (.pi-agent.json) and multi-language verification detection", () => {
  it("returns null when .pi-agent.json is absent", () => {
    expect(loadRepoConfig(makeDir("pi-repo-cfg-"))).toBeNull();
  });

  it("throws a clear error on malformed JSON or invalid schema", () => {
    const badJsonDir = makeDir("pi-repo-bad-json-");
    writeFileSync(join(badJsonDir, REPO_CONFIG_FILENAME), "{ bad json", "utf-8");
    expect(() => loadRepoConfig(badJsonDir)).toThrow(/Invalid JSON/);

    const badSchemaDir = makeDir("pi-repo-bad-schema-");
    writeFileSync(
      join(badSchemaDir, REPO_CONFIG_FILENAME),
      JSON.stringify({ unknownKey: true }),
      "utf-8"
    );
    expect(() => loadRepoConfig(badSchemaDir)).toThrow(/Invalid \.pi-agent\.json schema/);
  });

  it("prefers explicit verify commands from .pi-agent.json", () => {
    const dir = makeDir("pi-repo-explicit-");
    writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: { test: "vitest" } }));
    writeFileSync(
      join(dir, REPO_CONFIG_FILENAME),
      JSON.stringify({ verify: [{ name: "custom-py", command: "pytest -q" }] })
    );
    expect(defaultVerificationCommands(dir)).toEqual([
      { name: "custom-py", command: "pytest -q", required: true },
    ]);
  });

  it("detects Python, Go, Rust, Maven, Gradle, and Make projects", () => {
    const pyDir = makeDir("pi-lang-py-");
    writeFileSync(join(pyDir, "pyproject.toml"), "[project]\nname='demo'\n");
    expect(defaultVerificationCommands(pyDir).map((c) => c.command)).toContain("pytest");

    const goDir = makeDir("pi-lang-go-");
    writeFileSync(join(goDir, "go.mod"), "module example.com/demo\n");
    expect(defaultVerificationCommands(goDir).map((c) => c.command)).toEqual([
      "go test ./...",
      "go vet ./...",
    ]);

    const rustDir = makeDir("pi-lang-rs-");
    writeFileSync(join(rustDir, "Cargo.toml"), "[package]\nname='demo'\n");
    expect(defaultVerificationCommands(rustDir).map((c) => c.command)).toEqual([
      "cargo test",
      "cargo check",
    ]);

    const mvnDir = makeDir("pi-lang-mvn-");
    writeFileSync(join(mvnDir, "pom.xml"), "<project></project>");
    expect(defaultVerificationCommands(mvnDir).map((c) => c.command)).toContain("mvn test");

    const gradleDir = makeDir("pi-lang-gradle-");
    writeFileSync(join(gradleDir, "build.gradle"), "");
    expect(defaultVerificationCommands(gradleDir).map((c) => c.command)).toEqual(["gradle test"]);

    const makeDirPath = makeDir("pi-lang-make-");
    writeFileSync(join(makeDirPath, "Makefile"), "test:\n\techo ok\n");
    expect(defaultVerificationCommands(makeDirPath).map((c) => c.command)).toEqual(["make test"]);
  });
});
