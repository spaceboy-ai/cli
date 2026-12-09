import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const spawnMock = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, spawn: spawnMock };
});

import { EventEmitter } from "node:events";
import { resetVersionWarningForTests } from "../src/client.js";
import { localPathForKey } from "../src/commands/dataExport.js";
import { runCli } from "../src/program.js";

let workDir: string;
let stdoutLines: string[];
let stderrLines: string[];
const fetchMock = vi.fn();
const graphqlCalls: Array<{
  operation: string;
  input: Record<string, unknown>;
}> = [];
let graphqlHandlers: Record<
  string,
  (input: Record<string, unknown>) => unknown
> = {};
let downloads: Record<string, Buffer> = {};

function run(args: string[]): Promise<number> {
  return runCli(["node", "spaceboy", ...args]);
}

function plan(overrides: Record<string, unknown> = {}): unknown {
  return {
    environmentExportPlan: {
      environmentId: "env_1",
      environmentName: "Production",
      projectId: "prj_1",
      projectName: "Acme",
      isProduction: true,
      database: {
        sizeBytes: 50 * 1024 * 1024,
        tables: [
          { name: "users", rowEstimate: 10, dataExcludedReason: null },
          {
            name: "auth_refresh_tokens",
            rowEstimate: 3,
            dataExcludedReason: "rows left out: live sign-in sessions",
          },
        ],
      },
      storage: { fileCount: 2, totalBytes: 9, complete: true },
      ...overrides,
    },
  };
}

const sqlBytes = Buffer.from(
  "-- Spaceboy database export\n-- Export complete.\n",
);

function exportView(
  status: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    exportId: "dbx_1",
    environmentId: "env_1",
    status,
    requestedAt: "2026-12-08T10:00:00Z",
    finishedAt: status === "RUNNING" ? null : "2026-12-08T10:01:00Z",
    sizeBytes: status === "SUCCEEDED" ? sqlBytes.length : null,
    uncompressedBytes: 2048,
    tableCount: 2,
    rowCount: 13,
    failureReason: null,
    excludedData: [
      { table: "public.auth_refresh_tokens", reason: "live sign-in sessions" },
    ],
    deleteAfter: "2026-12-08T16:01:00Z",
    downloadUrl: null,
    downloadUrlExpiresAt: null,
    ...extra,
  };
}

function md5(content: string): string {
  return createHash("md5").update(content).digest("base64");
}

describe("leave with your data: db export, storage export, repo clone", () => {
  beforeEach(() => {
    resetVersionWarningForTests();
    workDir = mkdtempSync(join(tmpdir(), "spaceboy-export-test-"));
    process.env["SPACEBOY_CONFIG_PATH"] = join(workDir, "config.json");
    process.env["SPACEBOY_API_KEY"] = "rbk_test_token";
    process.env["SPACEBOY_API_URL"] = "https://api.test/graphql";
    stdoutLines = [];
    stderrLines = [];
    graphqlCalls.length = 0;
    graphqlHandlers = {};
    downloads = {};
    vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      stdoutLines.push(String(chunk));
      return true;
    });
    vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      stderrLines.push(String(chunk));
      return true;
    });
    fetchMock.mockReset();
    fetchMock.mockImplementation(
      async (url: string, init?: { body?: string }) => {
        if (url === "https://api.test/graphql") {
          const body = JSON.parse(init!.body!) as {
            query: string;
            variables: { input: Record<string, unknown> };
          };
          const operation = /(?:query|mutation) (\w+)/.exec(body.query)![1]!;
          graphqlCalls.push({ operation, input: body.variables.input });
          const handler = graphqlHandlers[operation];
          if (!handler) {
            throw new Error(`unexpected operation ${operation}`);
          }
          return {
            status: 200,
            headers: new Headers(),
            json: async () => ({ data: handler(body.variables.input) }),
          };
        }
        const content = downloads[url];
        if (!content) {
          return { ok: false, status: 404, body: null };
        }
        return {
          ok: true,
          status: 200,
          body: Readable.toWeb(Readable.from([content])),
        };
      },
    );
    vi.stubGlobal("fetch", fetchMock);
    vi.useFakeTimers({
      toFake: ["setTimeout"],
      shouldAdvanceTime: true,
      advanceTimeDelta: 1000,
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    spawnMock.mockReset();
    rmSync(workDir, { recursive: true, force: true });
    delete process.env["SPACEBOY_CONFIG_PATH"];
    delete process.env["SPACEBOY_API_KEY"];
    delete process.env["SPACEBOY_API_URL"];
  });

  it("refuses production without an explicit --target production, and says to ask the person first", async () => {
    graphqlHandlers["CliEnvironmentExportPlan"] = () => plan();
    const exitCode = await run(["db", "export", "--environment", "env_1"]);
    expect(exitCode).toBe(2);
    expect(stderrLines.join("")).toContain("Ask your person first");
    expect(graphqlCalls.map((call) => call.operation)).toEqual([
      "CliEnvironmentExportPlan",
    ]);
  });

  it("exports production with --target production: prints what and how big, waits, downloads, never prints the link", async () => {
    graphqlHandlers["CliEnvironmentExportPlan"] = () => plan();
    graphqlHandlers["CliStartDatabaseExport"] = () => ({
      startDatabaseExport: exportView("RUNNING"),
    });
    let polls = 0;
    graphqlHandlers["CliDatabaseExport"] = (input) => {
      polls += 1;
      if (input["includeDownloadUrl"] === true) {
        return {
          databaseExport: exportView("SUCCEEDED", {
            downloadUrl: "https://storage.test/signed?sig=secret",
            downloadUrlExpiresAt: "2026-12-08T10:16:00Z",
          }),
        };
      }
      return {
        databaseExport: exportView(polls < 2 ? "RUNNING" : "SUCCEEDED"),
      };
    };
    downloads["https://storage.test/signed?sig=secret"] = sqlBytes;
    const file = join(workDir, "db.sql.gz");

    const exitCode = await run([
      "--json",
      "db",
      "export",
      "--environment",
      "env_1",
      "--target",
      "production",
      "--out",
      file,
    ]);

    expect(exitCode).toBe(0);
    expect(
      graphqlCalls.find((call) => call.operation === "CliStartDatabaseExport")!
        .input,
    ).toEqual({
      environmentId: "env_1",
      confirmProduction: true,
    });
    expect(readFileSync(file)).toEqual(sqlBytes);
    const result = JSON.parse(stdoutLines.join(""));
    expect(result.file).toBe(file);
    expect(result.restore).toContain(
      "psql -v ON_ERROR_STOP=1 --single-transaction",
    );
    expect(result.downloadUrl).toBeUndefined();
    expect(stdoutLines.join("") + stderrLines.join("")).not.toContain(
      "sig=secret",
    );
    const diagnostics = stderrLines.join("");
    expect(diagnostics).toContain("Acme / Production (production)");
    expect(diagnostics).toContain("50 MB on disk");
    expect(diagnostics).toContain(
      "auth_refresh_tokens: rows left out: live sign-in sessions",
    );
    expect(diagnostics).toContain("includes your users' password hashes");
  });

  it("--no-wait prints the export id; --export picks it up later", async () => {
    graphqlHandlers["CliEnvironmentExportPlan"] = () =>
      plan({ isProduction: false, environmentName: "Development" });
    graphqlHandlers["CliStartDatabaseExport"] = () => ({
      startDatabaseExport: exportView("RUNNING"),
    });
    expect(
      await run(["db", "export", "--environment", "env_1", "--no-wait"]),
    ).toBe(0);
    expect(stdoutLines.join("").trim()).toBe("dbx_1");
    expect(
      graphqlCalls.find((call) => call.operation === "CliStartDatabaseExport")!
        .input["confirmProduction"],
    ).toBe(false);

    graphqlHandlers["CliDatabaseExport"] = () => ({
      databaseExport: exportView("FAILED", {
        failureReason: "public.measurements (partitioned table)",
      }),
    });
    expect(await run(["db", "export", "--export", "dbx_1"])).toBe(1);
    expect(stderrLines.join("")).toContain(
      "The export failed: public.measurements (partitioned table)",
    );
  });

  it("storage export downloads into a folder, skips files already there, checks every checksum", async () => {
    const out = join(workDir, "files");
    mkdirSync(join(out, "uploads"), { recursive: true });
    writeFileSync(join(out, "uploads", "a.png"), "png-bytes");
    graphqlHandlers["CliEnvironmentExportPlan"] = () =>
      plan({ isProduction: false, environmentName: "Development" });
    graphqlHandlers["CliStartStorageExport"] = () => ({
      startStorageExport: {
        exportId: "stx_1",
        environmentId: "env_1",
        fileCount: 3,
        totalBytes: 30,
        linksAvailableUntil: "2026-12-08T16:00:00Z",
      },
    });
    graphqlHandlers["CliEnvironmentStorageFiles"] = () => ({
      environmentStorageFiles: {
        files: [
          {
            key: "uploads/a.png",
            sizeBytes: 9,
            md5: md5("png-bytes"),
            updatedAt: null,
            contentType: null,
          },
          {
            key: "uploads/nested/b.pdf",
            sizeBytes: 9,
            md5: md5("pdf-bytes"),
            updatedAt: null,
            contentType: null,
          },
          {
            key: "uploads/c.txt",
            sizeBytes: 5,
            md5: md5("right"),
            updatedAt: null,
            contentType: null,
          },
        ],
        nextPageToken: null,
      },
    });
    graphqlHandlers["CliCreateStorageExportLinks"] = (input) => ({
      createStorageExportLinks: {
        links: (input["keys"] as string[]).map((key) => ({
          key,
          url: `https://storage.test/${key}`,
        })),
        expiresAt: "2026-12-08T10:15:00Z",
      },
    });
    downloads["https://storage.test/uploads/nested/b.pdf"] =
      Buffer.from("pdf-bytes");
    downloads["https://storage.test/uploads/c.txt"] = Buffer.from("wrong");

    const exitCode = await run([
      "--json",
      "storage",
      "export",
      "--environment",
      "env_1",
      "--out",
      out,
    ]);

    expect(exitCode).toBe(1);
    expect(
      graphqlCalls.find(
        (call) => call.operation === "CliCreateStorageExportLinks",
      )!.input["keys"],
    ).toEqual(["uploads/nested/b.pdf", "uploads/c.txt"]);
    expect(readFileSync(join(out, "uploads", "nested", "b.pdf"), "utf8")).toBe(
      "pdf-bytes",
    );
    const error = JSON.parse(stdoutLines.join("")).error;
    expect(error.message).toContain(
      "uploads/c.txt: the downloaded bytes do not match",
    );
    expect(error.details).toMatchObject({ downloaded: 1, skipped: 1 });

    // Second run: the good files are skipped, only the bad one is asked for again.
    graphqlCalls.length = 0;
    stdoutLines.length = 0;
    downloads["https://storage.test/uploads/c.txt"] = Buffer.from("right");
    expect(
      await run([
        "--json",
        "storage",
        "export",
        "--environment",
        "env_1",
        "--out",
        out,
      ]),
    ).toBe(0);
    expect(
      graphqlCalls.find(
        (call) => call.operation === "CliCreateStorageExportLinks",
      )!.input["keys"],
    ).toEqual(["uploads/c.txt"]);
    expect(JSON.parse(stdoutLines.join(""))).toMatchObject({
      downloaded: 1,
      skipped: 2,
      failed: [],
    });
  });

  it("storage export passes --prefix through, and refuses a folder too large to list in one go", async () => {
    graphqlHandlers["CliEnvironmentExportPlan"] = (input) =>
      plan({
        isProduction: false,
        environmentName: "Development",
        storage: input["storagePrefix"]
          ? { fileCount: 1, totalBytes: 3, complete: true }
          : { fileCount: 50000, totalBytes: 9, complete: false },
      });
    expect(
      await run([
        "storage",
        "export",
        "--environment",
        "env_1",
        "--out",
        join(workDir, "f"),
      ]),
    ).toBe(4);
    expect(stderrLines.join("")).toContain(
      "export them in parts with --prefix",
    );
    graphqlHandlers["CliStartStorageExport"] = () => ({
      startStorageExport: {
        exportId: "stx_2",
        environmentId: "env_1",
        fileCount: 0,
        totalBytes: 0,
        linksAvailableUntil: "2026-12-08T16:00:00Z",
      },
    });
    graphqlHandlers["CliEnvironmentStorageFiles"] = () => ({
      environmentStorageFiles: { files: [], nextPageToken: null },
    });
    expect(
      await run([
        "storage",
        "export",
        "--environment",
        "env_1",
        "--prefix",
        "uploads/2026/",
        "--out",
        join(workDir, "f"),
      ]),
    ).toBe(0);
    expect(
      graphqlCalls.find((call) => call.operation === "CliStartStorageExport")!
        .input["prefix"],
    ).toBe("uploads/2026/");
    expect(
      graphqlCalls
        .filter((call) => call.operation === "CliEnvironmentStorageFiles")
        .every((call) => call.input["prefix"] === "uploads/2026/"),
    ).toBe(true);
  });

  it("storage files --json lists every page with totals", async () => {
    let page = 0;
    graphqlHandlers["CliEnvironmentStorageFiles"] = () => {
      page += 1;
      return {
        environmentStorageFiles:
          page === 1
            ? {
                files: [
                  {
                    key: "a",
                    sizeBytes: 3,
                    md5: null,
                    updatedAt: null,
                    contentType: null,
                  },
                ],
                nextPageToken: "p2",
              }
            : {
                files: [
                  {
                    key: "b",
                    sizeBytes: 4,
                    md5: null,
                    updatedAt: null,
                    contentType: null,
                  },
                ],
                nextPageToken: null,
              },
      };
    };
    expect(
      await run(["--json", "storage", "files", "--environment", "env_1"]),
    ).toBe(0);
    expect(JSON.parse(stdoutLines.join(""))).toMatchObject({
      fileCount: 2,
      totalBytes: 7,
    });
    expect(graphqlCalls[1]!.input["pageToken"]).toBe("p2");
  });

  it("never maps a file key outside the download folder", () => {
    const out = join(workDir, "files");
    expect(localPathForKey(out, "uploads/a.png")).toBe(
      join(out, "uploads", "a.png"),
    );
    for (const key of [
      "../escape",
      "uploads/../../x",
      "/etc/passwd",
      "a//b",
      "a\\b",
      "./a",
      "",
    ]) {
      expect(localPathForKey(out, key)).toBeUndefined();
    }
  });

  it("repo clone hands git the token in its environment, never on the command line", async () => {
    graphqlHandlers["CliCreateRepositoryCloneAccess"] = () => ({
      createRepositoryCloneAccess: {
        cloneUrl: "https://github.com/spaceboy-customers/acme.git",
        token: "ghs_secrettoken",
        expiresAt: "2026-12-08T11:00:00Z",
        defaultBranch: "main",
        fullName: "spaceboy-customers/acme",
      },
    });
    spawnMock.mockImplementation(() => {
      const child = new EventEmitter() as EventEmitter & {
        stderr: EventEmitter;
      };
      child.stderr = new EventEmitter();
      setImmediate(() => child.emit("close", 0));
      return child;
    });
    const target = join(workDir, "acme.git");

    expect(
      await run([
        "--json",
        "repo",
        "clone",
        target,
        "--project",
        "prj_1",
        "--mirror",
      ]),
    ).toBe(0);

    const [command, args, options] = spawnMock.mock.calls[0]! as [
      string,
      string[],
      { env: Record<string, string> },
    ];
    expect(command).toBe("git");
    expect(args).toEqual([
      "clone",
      "--mirror",
      "--",
      "https://github.com/spaceboy-customers/acme.git",
      target,
    ]);
    expect(args.join(" ")).not.toContain("ghs_secrettoken");
    expect(options.env["GIT_CONFIG_KEY_0"]).toBe(
      "http.https://github.com/.extraheader",
    );
    expect(
      Buffer.from(
        options.env["GIT_CONFIG_VALUE_0"]!.split(" ").pop()!,
        "base64",
      ).toString(),
    ).toBe("x-access-token:ghs_secrettoken");
    expect(graphqlCalls[0]!.input).toEqual({
      projectId: "prj_1",
      mirror: true,
    });
    const result = JSON.parse(stdoutLines.join(""));
    expect(result).toMatchObject({
      directory: target,
      repository: "spaceboy-customers/acme",
      mirror: true,
    });
    expect(JSON.stringify(result)).not.toContain("ghs_secrettoken");
    // GitHub refuses its own hidden refs/pull/* on a push --mirror.
    expect(result.next).not.toContain("--mirror");
    expect(result.next).toContain("push --all https://github.com/<you>/<new-repository>.git");
    expect(result.next).toContain("push --tags https://github.com/<you>/<new-repository>.git");
  });
});
