import { afterEach, describe, expect, it } from "vitest";
import { resolve } from "node:path";
import { resolveSandboxCommandInvocation, resolveSandboxInvocation } from "../src/sandbox.js";

describe("sandbox wrapper", () => {
  const savedMode = process.env.PI_SANDBOX_MODE;
  const savedImage = process.env.PI_SANDBOX_IMAGE;
  const savedNetwork = process.env.PI_SANDBOX_NETWORK;

  afterEach(() => {
    if (savedMode === undefined) delete process.env.PI_SANDBOX_MODE;
    else process.env.PI_SANDBOX_MODE = savedMode;
    if (savedImage === undefined) delete process.env.PI_SANDBOX_IMAGE;
    else process.env.PI_SANDBOX_IMAGE = savedImage;
    if (savedNetwork === undefined) delete process.env.PI_SANDBOX_NETWORK;
    else process.env.PI_SANDBOX_NETWORK = savedNetwork;
  });

  it("passes through directly in none mode", () => {
    delete process.env.PI_SANDBOX_MODE;
    const inv = resolveSandboxInvocation("pi", ["--print"], { OPENAI_API_KEY: "k" }, "/tmp/repo");
    expect(inv.mode).toBe("none");
    expect(inv.command).toBe("pi");
    expect(inv.args).toEqual(["--print"]);
  });

  it("rejects unsupported sandbox modes", () => {
    process.env.PI_SANDBOX_MODE = "invalid";
    expect(() => resolveSandboxInvocation("pi", [], {}, "/tmp/repo")).toThrow(
      /Unsupported PI_SANDBOX_MODE/
    );
  });

  it("fails closed in docker mode without PI_SANDBOX_IMAGE", () => {
    process.env.PI_SANDBOX_MODE = "docker";
    delete process.env.PI_SANDBOX_IMAGE;
    expect(() => resolveSandboxInvocation("pi", [], {}, "/tmp/repo")).toThrow(/PI_SANDBOX_IMAGE/);
  });

  it("constructs hardened docker invocation with --network none by default and env names only", () => {
    process.env.PI_SANDBOX_MODE = "docker";
    process.env.PI_SANDBOX_IMAGE = "pi-worker:test";
    delete process.env.PI_SANDBOX_NETWORK;

    const inv = resolveSandboxInvocation(
      "pi",
      ["--print", "hello"],
      {
        PATH: "/usr/bin",
        HOME: "/Users/dev",
        OPENAI_API_KEY: "super-secret-value",
        OPENAI_BASE_URL: "https://provider.example.com/v1",
      },
      "/tmp/repo"
    );

    expect(inv.mode).toBe("docker");
    expect(inv.command).toBe("docker");
    expect(inv.args).toContain("--read-only");
    expect(inv.args).toContain("--cap-drop");
    expect(inv.args).toContain("ALL");
    expect(inv.args).toContain("no-new-privileges");
    expect(inv.args).toContain("--network");
    expect(inv.args[inv.args.indexOf("--network") + 1]).toBe("none");
    expect(inv.args).toContain(`${resolve("/tmp/repo")}:/workspace`);
    // Secret values must never appear directly in docker argv
    expect(inv.args.join(" ")).not.toContain("super-secret-value");
    expect(inv.args).toContain("-e");
    expect(inv.args).toContain("OPENAI_API_KEY");
    expect(inv.args).not.toContain("PATH");
    expect(inv.args).not.toContain("HOME");
  });

  it("honors explicit PI_SANDBOX_NETWORK override for worker", () => {
    process.env.PI_SANDBOX_MODE = "docker";
    process.env.PI_SANDBOX_IMAGE = "pi-worker:test";
    process.env.PI_SANDBOX_NETWORK = "pi-model-egress";

    const inv = resolveSandboxInvocation("pi", [], {}, "/tmp/repo");
    expect(inv.args[inv.args.indexOf("--network") + 1]).toBe("pi-model-egress");
  });

  it("wraps verification commands in docker and always forces --network none", () => {
    process.env.PI_SANDBOX_MODE = "docker";
    process.env.PI_SANDBOX_IMAGE = "pi-worker:test";
    process.env.PI_SANDBOX_NETWORK = "bridge";

    const inv = resolveSandboxCommandInvocation("npm test", { CI: "true" }, "/tmp/repo");
    expect(inv.mode).toBe("docker");
    expect(inv.command).toBe("docker");
    expect(inv.args[inv.args.indexOf("--network") + 1]).toBe("none");
    expect(inv.args.slice(-3)).toEqual(["sh", "-lc", "npm test"]);
  });
});
