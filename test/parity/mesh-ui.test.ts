import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { expect, it } from "vitest";
import { EXIT, nodeHost, runCli } from "../../src/cli";
import { createMcpServer } from "../../src/cli/mcp";
import { createDemoBackend } from "../../src/core/demo";
import { createEngine, DEFAULT_SETTINGS } from "../../src/core/engine";
import { toolName } from "../../src/core/mcpNames";
import { type CommandInfo, createRegistry } from "../../src/core/registry";
import { DEFAULT_ROUTE, PAGES, ROUTES } from "../../src/renderer/src/app/routes";

const root = resolve(__dirname, "../..");
const manifestPath = join(root, "docs/parity/mesh-ui.json");
const upstream = "f53746d21592b0e77fd4bde9f1df936d3783fb34";
const read = (path: string) => readFileSync(join(root, path), "utf8").replace(/\r\n/g, "\n");
const withoutComments = (source: string) => source.split("\n").filter((line) => !/^\s*#/.test(line)).join("\n");

// These suites cover behavior that a registry or packaging configuration cannot describe.
const behaviorChecks = [
  "src/cli/confirm.test.ts",
  "src/core/access.test.ts",
  "src/core/demo/backend.test.ts",
  "src/core/engine.test.ts",
  "src/core/spec.test.ts",
  "src/main/cli-host.test.ts",
  "src/main/demo-switch.test.ts",
  "src/main/install-kind.test.ts",
  "src/main/secret-store.test.ts",
  "src/main/startup.test.ts",
  "src/main/tray.test.ts",
  "src/main/updater.test.ts",
  "src/main/window-state.test.ts",
  "src/renderer/src/app/useWrite.test.ts",
  "src/renderer/src/features/palette/places.test.ts",
  "test/cli/cli.test.ts",
  "test/mcp/mcp.test.ts",
  "test/packaging/launchers.test.ts",
  "test/packaging/release.test.ts",
];

const readRoutes = () => ROUTES.map(({ id, path, parent, nav, count, natOnly }) => ({
  id, path, parent: parent ?? null, nav: nav ?? null, count: count ?? null,
  natOnly: natOnly ?? false, hasPage: Boolean(PAGES[id]),
}));

function schemaContract(schema: Record<string, unknown>): Record<string, unknown> {
  // Ignore documentation and JSON Schema maps' key order. Compare array order
  // verbatim except for required fields and enum members, which are sets.
  return Object.fromEntries(Object.entries(schema)
    .filter(([key]) => key !== "description" && key !== "title")
    .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
    .map(([key, value]) => [key, schemaValue(key, value)]));
}

function schemaValue(key: string, value: unknown): unknown {
  if (Array.isArray(value)) {
    const entries: unknown[] = value.map((entry: unknown) => schemaValue("", entry));
    return key === "required" || key === "enum" ? entries.sort() : entries;
  }
  if (value !== null && typeof value === "object") {
    const object = value as Record<string, unknown>;
    // A schema map can contain params literally called "title" or "description".
    if (key === "properties" || key === "patternProperties" || key === "$defs") {
      return Object.fromEntries(Object.entries(object).map(([name, entry]) => [name, schemaValue("", entry)]));
    }
    return schemaContract(object);
  }
  return value;
}

async function cli(args: string[]) {
  let stdout = "";
  let stderr = "";
  const code = await runCli(
    ["--demo", "--format", "json", ...args],
    { stdout: (text) => { stdout += text; }, stderr: (text) => { stderr += text; } },
    { ...nodeHost(), env: {} },
  );
  return { code, stdout, stderr };
}

async function demoTools(): Promise<Tool[]> {
  const server = createMcpServer(createEngine({ backend: createDemoBackend(), surface: "mcp" }), { watchMs: 0 });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "parity-check", version: "1" });
  try {
    await server.connect(serverSide);
    await client.connect(clientSide);
    const tools: Tool[] = [];
    let cursor: string | undefined;
    do {
      const page = await client.listTools(cursor === undefined ? undefined : { cursor });
      tools.push(...page.tools);
      cursor = page.nextCursor;
    } while (cursor !== undefined);
    return tools;
  } finally {
    await client.close();
    await server.close();
  }
}

async function readCommands() {
  const response = await cli(["commands"]);
  expect(response.code, response.stderr).toBe(EXIT.ok);
  const live = createRegistry(undefined, { backend: "eero" }).describe();
  const demo = JSON.parse(response.stdout) as CommandInfo[];
  const liveById = new Map(live.map((command) => [command.id, command]));
  const tools = await demoTools();
  const toolsByName = new Map(tools.map((tool) => [tool.name, tool]));
  expect(toolsByName.size, "MCP tool names must be unique").toBe(tools.length);
  expect(new Set(demo.map((command) => command.id)).size, "CLI IDs must be unique").toBe(demo.length);

  const commands = demo.sort((left, right) => left.id < right.id ? -1 : 1).map((command) => {
    const { id, effect, scope, sensitive, access, gate, confirmsWhenOffline, params } = command;
    const liveInfo = liveById.get(id);
    if (liveInfo) expect(liveInfo, id).toEqual(command);
    liveById.delete(id);
    const tool = toolsByName.get(toolName(id));
    toolsByName.delete(toolName(id));
    const annotations = tool?.annotations;
    const mcp = tool ? {
      name: tool.name,
      inputSchema: schemaContract(tool.inputSchema),
      annotations: {
        readOnlyHint: annotations?.readOnlyHint ?? null,
        idempotentHint: annotations?.idempotentHint ?? null,
        destructiveHint: annotations?.destructiveHint ?? null,
        openWorldHint: annotations?.openWorldHint ?? null,
      },
    } : null;
    return [id, {
      live: liveInfo !== undefined, effect, scope, sensitive, access, gate, confirmsWhenOffline,
      params: schemaContract(params), mcp,
    }] as const;
  });
  expect(toolsByName.size, "MCP must advertise only registered commands").toBe(0);
  return Object.fromEntries(commands);
}

function topLevelBlock(source: string, heading: string): string {
  const lines = withoutComments(source).split("\n");
  const start = lines.indexOf(`${heading}:`);
  expect(start, heading).toBeGreaterThanOrEqual(0);
  const end = lines.findIndex((line, index) => index > start && /^\S/.test(line));
  return lines.slice(start + 1, end === -1 ? undefined : end).join("\n");
}

function readPackages() {
  const builder = read("electron-builder.yml");
  return Object.fromEntries(["mac", "win", "linux"].map((platform) => {
    const block = topLevelBlock(builder, platform);
    const targets = block.match(/^  target:\s*\n((?:    [^\n]+\n?)+)/m)?.[1] ?? "";
    let currentTarget: string | undefined;
    const packages: Record<string, string[]> = {};
    for (const line of targets.trimEnd().split("\n")) {
      const target = /^    - (?:target: )?([\w-]+)\s*$/.exec(line);
      const arch = /^      arch: (?:\[([\w, -]+)\]|([\w-]+))\s*$/.exec(line);
      if (target?.[1]) {
        currentTarget = target[1];
        packages[currentTarget] = [];
      } else if (arch && currentTarget !== undefined) {
        packages[currentTarget] = (arch[1] ?? arch[2] ?? "").split(",").map((item) => item.trim());
      } else {
        throw new Error(`Unrecognized electron-builder ${platform} target declaration: ${line}`);
      }
    }
    return [platform, packages];
  }));
}

function readChecks() {
  const { scripts } = JSON.parse(read("package.json")) as { scripts: Record<string, string> };
  const checkSteps = scripts.check?.split(/\s*&&\s*/) ?? [];
  const ci = withoutComments(read(".github/workflows/ci.yml"));
  const runners = ci.match(/\bos: \[(.+?)\]/)?.[1]?.split(",").map((runner) => runner.trim()) ?? [];
  const ciSteps = [...ci.matchAll(/^\s*- run: (.+)$/gm)].map((match) => match[1]?.trim() ?? "");
  const releaseJobs = topLevelBlock(read(".github/workflows/release.yml"), "jobs");
  const packageJobs = Object.fromEntries(["mac", "win", "linux"].map((platform) => {
    const job = topLevelBlock(releaseJobs.replace(/^ {2}/gm, ""), platform);
    const steps = [...job.matchAll(/^\s*- run: pnpm (dist(?::dir|:smoke)?)(?:\s|$)/gm)]
      .map((match) => match[1] ?? "");
    return [platform, {
      steps,
      arches: [...job.matchAll(/^\s*- arch: (\S+)/gm)].map((match) => match[1] ?? ""),
    }];
  }));
  return {
    checkSteps,
    ciSteps,
    packageJobs,
    ciPlatforms: runners.map((runner) => runner.split("-")[0]),
    availableScripts: ["build", "typecheck", "test", "dist", "dist:dir", "dist:smoke", "ui:shot", "test:keychainless"]
      .filter((name) => Boolean(scripts[name]?.trim())),
    behaviorChecks: behaviorChecks.filter((path) => existsSync(join(root, path))),
    buildsWithoutPublishing: ["dist", "dist:dir"].every((name) => /--publish never(?:\s|$)/.test(scripts[name] ?? "")),
  };
}

function expectSubsequence<T>(current: T[], baseline: T[], message: string) {
  let index = -1;
  for (const entry of baseline) {
    index = current.indexOf(entry, index + 1);
    expect(index, `${message}: ${String(entry)}`).toBeGreaterThanOrEqual(0);
  }
}

function expectSchema(current: Record<string, unknown>, baseline: Record<string, unknown>, message: string) {
  const { properties, enum: allowed, ...expected } = baseline;
  const { properties: currentProperties, enum: currentAllowed, ...actual } = current;
  expect(actual, message).toEqual(expected);
  if (Array.isArray(allowed)) expect(currentAllowed, message).toEqual(expect.arrayContaining(allowed));
  else expect(currentAllowed, message).toBeUndefined();

  if (properties && typeof properties === "object") {
    expect(currentProperties, message).toBeDefined();
    for (const [name, property] of Object.entries(properties)) {
      const value = (currentProperties as Record<string, unknown>)[name];
      const path = `${message}.${name}`;
      expect(value, path).toBeDefined();
      expectSchema(value as Record<string, unknown>, property as Record<string, unknown>, path);
    }
  }
}

type Manifest = {
  defaultRoute: string;
  cliExit: typeof EXIT;
  accessDefaults: Pick<typeof DEFAULT_SETTINGS, "cliAccess" | "mcpAccess" | "revealSecrets">;
  routes: ReturnType<typeof readRoutes>;
  packages: ReturnType<typeof readPackages>;
  checks: ReturnType<typeof readChecks>;
  commands: Awaited<ReturnType<typeof readCommands>>;
  upstream: string;
};

it("preserves the pinned Mesh UI routes, package targets, checks, CLI and MCP contracts", async () => {
  const current: Manifest = {
    upstream,
    defaultRoute: DEFAULT_ROUTE,
    cliExit: EXIT,
    accessDefaults: {
      cliAccess: DEFAULT_SETTINGS.cliAccess,
      mcpAccess: DEFAULT_SETTINGS.mcpAccess,
      revealSecrets: DEFAULT_SETTINGS.revealSecrets,
    },
    routes: readRoutes(),
    packages: readPackages(),
    checks: readChecks(),
    commands: await readCommands(),
  };
  if (process.env.EERO_PARITY_RECORD_PINNED === "1") {
    const revision = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
    expect(revision, "Record the baseline from the pinned upstream checkout").toBe(upstream);
    execFileSync("git", ["diff", "--quiet", "HEAD", "--"], { cwd: root });
    // Keep one record per route, package platform and command for concise diffs.
    const { routes, packages, commands, ...header } = current;
    const rows = (records: object) => Object.entries(records)
      .map(([key, value]) => `    ${JSON.stringify(key)}: ${JSON.stringify(value)}`).join(",\n");
    writeFileSync(manifestPath, [
      JSON.stringify(header, null, 2).slice(0, -2) + ",",
      '  "routes": [',
      routes.map((route) => `    ${JSON.stringify(route)}`).join(",\n"),
      "  ],",
      '  "packages": {',
      rows(packages),
      "  },",
      '  "commands": {',
      rows(commands),
      "  }",
      "}\n",
    ].join("\n"));
    return;
  }

  const baseline = JSON.parse(read("docs/parity/mesh-ui.json")) as Manifest;
  expect(baseline.upstream).toBe(upstream);
  expect(current.defaultRoute).toBe(baseline.defaultRoute);
  expect(current.cliExit).toMatchObject(baseline.cliExit);
  expect(current.accessDefaults).toEqual(baseline.accessDefaults);
  const byPath = new Map(current.routes.map((route) => [route.path, route]));
  expect(byPath.size, "Route paths must be unique").toBe(current.routes.length);
  expectSubsequence(current.routes.map(({ path }) => path), baseline.routes.map(({ path }) => path), "Route missing or reordered");
  for (const route of baseline.routes) expect(byPath.get(route.path), route.path).toEqual(route);
  for (const [platform, targets] of Object.entries(baseline.packages)) {
    for (const [target, arches] of Object.entries(targets)) {
      expect(Object.hasOwn(current.packages[platform] ?? {}, target), `${platform} ${target}`).toBe(true);
      expect(current.packages[platform]?.[target]).toEqual(expect.arrayContaining(arches));
    }
  }

  expectSubsequence(current.checks.checkSteps, baseline.checks.checkSteps, "Local check step missing or reordered");
  expectSubsequence(current.checks.ciSteps, baseline.checks.ciSteps, "CI step missing or reordered");
  for (const key of ["ciPlatforms", "availableScripts", "behaviorChecks"] as const) {
    expect(current.checks[key], key).toEqual(expect.arrayContaining(baseline.checks[key]));
  }
  expect(current.checks.buildsWithoutPublishing).toBe(true);
  for (const [platform, job] of Object.entries(baseline.checks.packageJobs)) {
    const currentJob = current.checks.packageJobs[platform];
    if (!currentJob) throw new Error(`Missing packaging job: ${platform}`);
    expectSubsequence(currentJob.steps, job.steps, `${platform} packaging check missing or reordered`);
    expect(currentJob.arches).toEqual(expect.arrayContaining(job.arches));
  }

  for (const [id, command] of Object.entries(baseline.commands)) {
    const actual = current.commands[id];
    if (!actual) throw new Error(`Missing CLI command: ${id}`);
    const { params, mcp, ...contract } = command;
    const { params: actualParams, mcp: actualMcp, ...actualContract } = actual;
    expect(actualContract, id).toEqual(contract);
    expectSchema(actualParams, params, `CLI ${id}`);
    if (mcp) {
      if (!actualMcp) throw new Error(`Missing MCP tool: ${mcp.name}`);
      expect(actualMcp.name, id).toBe(mcp.name);
      expect(actualMcp.annotations, mcp.name).toEqual(mcp.annotations);
      expectSchema(actualMcp.inputSchema, mcp.inputSchema, `MCP ${mcp.name}`);
    } else {
      expect(actualMcp, id).toBeNull();
    }
  }
});
