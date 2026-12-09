import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { dirname, isAbsolute, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { Command } from "commander";
import { graphqlRequest } from "../client.js";
import {
  DeployedEnvironmentOptions,
  addDeployedEnvironmentOptions,
  resolveDeployedEnvironmentId,
} from "../deployedEnvironment.js";
import {
  CliError,
  EXIT_FAILURE,
  EXIT_FORBIDDEN,
  EXIT_USAGE,
} from "../errors.js";
import {
  CreateRepositoryCloneAccessData,
  CreateStorageExportLinksData,
  DatabaseExportData,
  EnvironmentExportPlanData,
  EnvironmentStorageFilesData,
  GqlDatabaseExport,
  GqlEnvironmentExportPlan,
  GqlEnvironmentStorageFile,
  StartDatabaseExportData,
  StartStorageExportData,
  createRepositoryCloneAccessMutation,
  createStorageExportLinksMutation,
  databaseExportQuery,
  environmentExportPlanQuery,
  environmentStorageFilesQuery,
  startDatabaseExportMutation,
  startStorageExportMutation,
} from "../operations.js";
import {
  printDiagnostic,
  printJson,
  printLine,
  printSuccess,
  printTable,
} from "../output.js";
import { readProjectLink } from "../projectLink.js";

/** How often `db export` asks whether the export has finished. */
export const EXPORT_POLL_MS = 3_000;
/** The server stops an export after about 8 minutes; give up waiting a little later. */
const EXPORT_WAIT_LIMIT_MS = 15 * 60_000;
const DOWNLOAD_CONCURRENCY = 4;
const LINKS_PER_REQUEST = 100;

type ExportOptions = DeployedEnvironmentOptions & {
  out?: string;
  wait?: boolean;
  export?: string;
  prefix?: string;
};

/**
 * Leaving Spaceboy (docs: "Leave Spaceboy"): `db export` writes the
 * environment's database as a gzipped plain-SQL file any Postgres restores
 * with psql; `storage files` / `storage export` take its uploaded files;
 * `repo clone` takes the repository with its history. Production data
 * needs the organisation owner and an explicit `--target production`.
 */
export function registerDbExportCommand(db: Command, program: Command): void {
  addDeployedEnvironmentOptions(
    db
      .command("export")
      .description(
        "Download the whole database (schema and data) as a .sql.gz file psql restores into any Postgres " +
          "(OWNER/ADMIN; production: OWNER and an explicit --target production). One export runs at a time per " +
          "environment: a second request while one is running returns the same export",
      ),
  )
    .option(
      "--out <file>",
      "Where to write the file (default: ./<environment>-database-<date>.sql.gz)",
    )
    .option("--no-wait", "Start the export and print its id without waiting")
    .option(
      "--export <exportId>",
      "Wait for and download an export started earlier (with --no-wait)",
    )
    .action(async (options: ExportOptions, command: Command) => {
      const json = program.opts<{ json?: boolean }>().json === true;
      let exported: GqlDatabaseExport;
      if (options.export !== undefined) {
        exported = await fetchExport(options.export, false);
      } else {
        const environmentId = await resolveDeployedEnvironmentId(options);
        const confirmProduction = explicitProductionTarget(options, command);
        const plan = await fetchPlan(environmentId, undefined);
        refuseUnconfirmedProduction(plan, confirmProduction, "db export");
        if (!plan.database) {
          throw new CliError(
            `${describeEnvironment(plan)} has no database to export.`,
            EXIT_FAILURE,
          );
        }
        printDiagnostic(databasePlanSummary(plan));
        const started = await graphqlRequest<StartDatabaseExportData>(
          startDatabaseExportMutation,
          {
            input: { environmentId, confirmProduction },
          },
        );
        exported = started.startDatabaseExport;
        if (options.wait === false) {
          if (json) {
            printJson(exported);
          } else {
            printLine(exported.exportId);
            printDiagnostic(
              `Export started. Download it with: spaceboy db export --export ${exported.exportId}`,
            );
          }
          return;
        }
      }
      exported = await waitForExport(exported);
      if (exported.status !== "SUCCEEDED") {
        throw new CliError(
          exported.status === "EXPIRED"
            ? "That export has been deleted (exports are kept for a few hours). Run `spaceboy db export` again."
            : `The export failed: ${exported.failureReason ?? "no reason given"}`,
          EXIT_FAILURE,
          undefined,
          undefined,
          exported,
        );
      }
      const withLink = await fetchExport(exported.exportId, true);
      if (!withLink.downloadUrl) {
        throw new CliError(
          "The export has no download link (it may have just expired). Run it again.",
          EXIT_FAILURE,
        );
      }
      const file = resolve(options.out ?? defaultExportFileName(withLink));
      printDiagnostic(
        `Downloading ${formatBytes(withLink.sizeBytes ?? 0)} to ${file}...`,
      );
      const written = await downloadToFile(withLink.downloadUrl, file);
      if (withLink.sizeBytes !== null && written !== withLink.sizeBytes) {
        rmSync(file, { force: true });
        throw new CliError(
          `The download was incomplete (${written} of ${withLink.sizeBytes} bytes). Run \`spaceboy db export --export ${withLink.exportId}\` again.`,
          EXIT_FAILURE,
        );
      }
      const restore = `gunzip -c ${shellQuote(file)} | psql -v ON_ERROR_STOP=1 --single-transaction -d <your database>`;
      if (json) {
        const {
          downloadUrl: _url,
          downloadUrlExpiresAt: _expires,
          ...rest
        } = withLink;
        printJson({ ...rest, file, restore });
        return;
      }
      printSuccess(
        `Database exported: ${withLink.tableCount ?? 0} tables, ${withLink.rowCount ?? 0} rows, ${formatBytes(written)} (${formatBytes(withLink.uncompressedBytes ?? 0)} of SQL).`,
      );
      printLine(file);
      for (const excluded of withLink.excludedData) {
        printDiagnostic(
          `Not as in the database: ${excluded.table}: ${excluded.reason}.`,
        );
      }
      printDiagnostic(`Restore into an empty Postgres database: ${restore}`);
    });
}

export function registerStorageCommands(program: Command): void {
  const storage = program
    .command("storage")
    .description(
      "The files an environment's app stored (uploads): list them, download them all",
    );

  addDeployedEnvironmentOptions(
    storage
      .command("files")
      .description(
        "Every uploaded file with its size (OWNER/ADMIN; production: OWNER)",
      ),
  )
    .option(
      "--prefix <prefix>",
      "Only files whose key starts with this (for example uploads/2026/)",
    )
    .action(
      async (options: DeployedEnvironmentOptions & { prefix?: string }) => {
        const json = program.opts<{ json?: boolean }>().json === true;
        const environmentId = await resolveDeployedEnvironmentId(options);
        const files: GqlEnvironmentStorageFile[] = [];
        for await (const page of storagePages(environmentId, options.prefix)) {
          files.push(...page);
        }
        const totalBytes = files.reduce((sum, file) => sum + file.sizeBytes, 0);
        if (json) {
          printJson({
            environmentId,
            fileCount: files.length,
            totalBytes,
            files,
          });
          return;
        }
        printTable(
          ["SIZE", "UPDATED", "KEY"],
          files.map((file) => [
            formatBytes(file.sizeBytes),
            file.updatedAt ?? "-",
            file.key,
          ]),
        );
        printDiagnostic(`${files.length} files, ${formatBytes(totalBytes)}`);
      },
    );

  addDeployedEnvironmentOptions(
    storage
      .command("export")
      .description(
        "Download every uploaded file into a folder; run it again to resume " +
          "(OWNER/ADMIN; production: OWNER and an explicit --target production)",
      ),
  )
    .option(
      "--out <dir>",
      "Folder to download into (default: ./<environment>-files)",
    )
    .option(
      "--prefix <prefix>",
      "Only files whose key starts with this: export a large folder in parts",
    )
    .action(async (options: ExportOptions, command: Command) => {
      const json = program.opts<{ json?: boolean }>().json === true;
      const environmentId = await resolveDeployedEnvironmentId(options);
      const confirmProduction = explicitProductionTarget(options, command);
      const plan = await fetchPlan(environmentId, options.prefix);
      refuseUnconfirmedProduction(plan, confirmProduction, "storage export");
      if (!plan.storage) {
        throw new CliError(
          `${describeEnvironment(plan)} has no file storage.`,
          EXIT_FAILURE,
        );
      }
      if (!plan.storage.complete) {
        throw new CliError(
          `More than ${plan.storage.fileCount} files${options.prefix ? ` under ${options.prefix}` : ""}: export them in parts with --prefix (see \`spaceboy storage files --prefix <p>\`).`,
          EXIT_FORBIDDEN,
        );
      }
      const outDir = resolve(
        options.out ??
          `${slugify(plan.projectName)}-${slugify(plan.environmentName)}-files`,
      );
      printDiagnostic(
        `Downloading ${plan.storage.fileCount} files (${formatBytes(plan.storage.totalBytes)}) of ${describeEnvironment(plan)} into ${outDir}.`,
      );
      const started = (
        await graphqlRequest<StartStorageExportData>(
          startStorageExportMutation,
          {
            input: {
              environmentId,
              confirmProduction,
              ...(options.prefix ? { prefix: options.prefix } : {}),
            },
          },
        )
      ).startStorageExport;
      mkdirSync(outDir, { recursive: true });
      const result = {
        downloaded: 0,
        skipped: 0,
        bytes: 0,
        failed: [] as Array<{ key: string; reason: string }>,
      };
      for await (const page of storagePages(environmentId, options.prefix)) {
        const pending: GqlEnvironmentStorageFile[] = [];
        for (const file of page) {
          const local = localPathForKey(outDir, file.key);
          if (local === undefined) {
            result.failed.push({
              key: file.key,
              reason: "the name is not a safe local path; download it by hand",
            });
          } else if (await alreadyDownloaded(local, file)) {
            result.skipped += 1;
          } else {
            pending.push(file);
          }
        }
        for (
          let index = 0;
          index < pending.length;
          index += LINKS_PER_REQUEST
        ) {
          const batch = pending.slice(index, index + LINKS_PER_REQUEST);
          const links = (
            await graphqlRequest<CreateStorageExportLinksData>(
              createStorageExportLinksMutation,
              {
                input: {
                  exportId: started.exportId,
                  keys: batch.map((file) => file.key),
                },
              },
            )
          ).createStorageExportLinks.links;
          const urlByKey = new Map(links.map((link) => [link.key, link.url]));
          await runPool(batch, DOWNLOAD_CONCURRENCY, async (file) => {
            const url = urlByKey.get(file.key);
            const local = localPathForKey(outDir, file.key)!;
            try {
              if (!url) {
                throw new Error("no link was returned");
              }
              mkdirSync(dirname(local), { recursive: true });
              const written = await downloadToFile(url, local);
              if (file.md5 && (await md5Base64(local)) !== file.md5) {
                rmSync(local, { force: true });
                throw new Error(
                  "the downloaded bytes do not match the file's checksum",
                );
              }
              result.downloaded += 1;
              result.bytes += written;
            } catch (error) {
              result.failed.push({
                key: file.key,
                reason: error instanceof Error ? error.message : String(error),
              });
            }
          });
        }
      }
      const summary = {
        exportId: started.exportId,
        environmentId,
        directory: outDir,
        fileCount: started.fileCount,
        ...result,
      };
      if (result.failed.length > 0) {
        throw new CliError(
          `${result.failed.length} files did not download (${result.failed
            .slice(0, 3)
            .map((failure) => `${failure.key}: ${failure.reason}`)
            .join(
              "; ",
            )}). Run the same command again to retry them; finished files are skipped.`,
          EXIT_FAILURE,
          undefined,
          undefined,
          summary,
        );
      }
      if (json) {
        printJson(summary);
        return;
      }
      printSuccess(
        `Files downloaded: ${result.downloaded} new (${formatBytes(result.bytes)}), ${result.skipped} already there.`,
      );
      printLine(outDir);
    });
}

export function registerRepoCommands(program: Command): void {
  const repo = program
    .command("repo")
    .description("The project's git repository");
  repo
    .command("clone [directory]")
    .description(
      "Clone the project's repository with its full history (OWNER/ADMIN); --mirror takes every branch and tag, " +
        "ready to push to your own GitHub",
    )
    .option(
      "--project <projectId>",
      "Project id (default: the linked folder's project)",
    )
    .option(
      "--mirror",
      "A bare mirror clone (all branches and tags), to push elsewhere with `git push --all` and `git push --tags`",
    )
    .action(
      async (
        directory: string | undefined,
        options: { project?: string; mirror?: boolean },
      ) => {
        const json = program.opts<{ json?: boolean }>().json === true;
        const projectId = options.project ?? readProjectLink();
        if (projectId === undefined) {
          throw new CliError(
            "Pass --project <projectId>, or run this inside a folder created by `spaceboy init`.",
            EXIT_USAGE,
          );
        }
        const mirror = options.mirror === true;
        const access = (
          await graphqlRequest<CreateRepositoryCloneAccessData>(
            createRepositoryCloneAccessMutation,
            {
              input: { projectId, mirror },
            },
          )
        ).createRepositoryCloneAccess;
        const repositoryName = access.fullName.split("/").pop() ?? "repository";
        const target = resolve(
          directory ?? (mirror ? `${repositoryName}.git` : repositoryName),
        );
        if (existsSync(target)) {
          throw new CliError(
            `${target} already exists. Pass another directory.`,
            EXIT_USAGE,
          );
        }
        printDiagnostic(
          `Cloning ${access.fullName}${mirror ? " (mirror)" : ""} into ${target}...`,
        );
        await gitCloneWithToken(access.cloneUrl, access.token, target, mirror);
        // Not `push --mirror`: a mirror clone also holds GitHub's hidden
        // refs/pull/* refs, which GitHub refuses ("deny updating a hidden
        // ref"). Branches and tags are the whole history.
        const destination = "https://github.com/<you>/<new-repository>.git";
        const next =
          `git -C ${shellQuote(target)} push --all ${destination} && ` +
          `git -C ${shellQuote(target)} push --tags ${destination}`;
        if (json) {
          printJson({
            directory: target,
            repository: access.fullName,
            defaultBranch: access.defaultBranch,
            mirror,
            next,
          });
          return;
        }
        printSuccess(`Cloned ${access.fullName} with its history.`);
        printLine(target);
        printDiagnostic(
          `To move it to your own GitHub: create an empty repository there, then run: ${next}`,
        );
      },
    );
}

// --- helpers ------------------------------------------------------------------

/**
 * Only `--target production` typed on the command line confirms
 * production: the default target, an --environment id or a linked folder
 * never do, so an agent cannot export production data by accident.
 */
export function explicitProductionTarget(
  options: DeployedEnvironmentOptions,
  command: Command,
): boolean {
  return (
    options.target.toLowerCase() === "production" &&
    command.getOptionValueSource("target") === "cli"
  );
}

function refuseUnconfirmedProduction(
  plan: GqlEnvironmentExportPlan,
  confirmed: boolean,
  commandName: string,
): void {
  if (plan.isProduction && !confirmed) {
    throw new CliError(
      `${describeEnvironment(plan)} is production: this copies your users' data out of Spaceboy. ` +
        `Ask your person first, then run \`spaceboy ${commandName} --project ${plan.projectId} --target production\`.`,
      EXIT_USAGE,
    );
  }
}

async function fetchPlan(
  environmentId: string,
  storagePrefix: string | undefined,
): Promise<GqlEnvironmentExportPlan> {
  return (
    await graphqlRequest<EnvironmentExportPlanData>(
      environmentExportPlanQuery,
      {
        input: { environmentId, ...(storagePrefix ? { storagePrefix } : {}) },
      },
    )
  ).environmentExportPlan;
}

async function fetchExport(
  exportId: string,
  includeDownloadUrl: boolean,
): Promise<GqlDatabaseExport> {
  return (
    await graphqlRequest<DatabaseExportData>(databaseExportQuery, {
      input: { exportId, includeDownloadUrl },
    })
  ).databaseExport;
}

async function waitForExport(
  start: GqlDatabaseExport,
): Promise<GqlDatabaseExport> {
  let current = start;
  const deadline = Date.now() + EXPORT_WAIT_LIMIT_MS;
  while (current.status === "RUNNING") {
    if (Date.now() > deadline) {
      throw new CliError(
        `The export is still running. Check again with: spaceboy db export --export ${current.exportId}`,
        EXIT_FAILURE,
      );
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, EXPORT_POLL_MS));
    current = await fetchExport(current.exportId, false);
  }
  return current;
}

function databasePlanSummary(plan: GqlEnvironmentExportPlan): string {
  const database = plan.database!;
  const excluded = database.tables.filter((table) => table.dataExcludedReason);
  const lines = [
    `Exporting the database of ${describeEnvironment(plan)}: ${database.tables.length} tables, ` +
      `${formatBytes(database.sizeBytes)} on disk (the file is usually much smaller). Schema and all rows, in one consistent snapshot.`,
  ];
  for (const table of excluded) {
    lines.push(`${table.name}: ${table.dataExcludedReason}.`);
  }
  lines.push(
    "The file includes your users' password hashes: keep it somewhere safe.",
  );
  return lines.join("\n");
}

function describeEnvironment(plan: GqlEnvironmentExportPlan): string {
  return `${plan.projectName} / ${plan.environmentName}${plan.isProduction ? " (production)" : ""}`;
}

function defaultExportFileName(exported: GqlDatabaseExport): string {
  const date = (exported.finishedAt ?? exported.requestedAt).slice(0, 10);
  return `${exported.environmentId}-database-${date}.sql.gz`;
}

async function* storagePages(
  environmentId: string,
  prefix: string | undefined,
): AsyncGenerator<GqlEnvironmentStorageFile[]> {
  let pageToken: string | undefined;
  do {
    const page = (
      await graphqlRequest<EnvironmentStorageFilesData>(
        environmentStorageFilesQuery,
        {
          input: {
            environmentId,
            limit: 1000,
            ...(prefix ? { prefix } : {}),
            ...(pageToken ? { pageToken } : {}),
          },
        },
      )
    ).environmentStorageFiles;
    yield page.files;
    pageToken = page.nextPageToken ?? undefined;
  } while (pageToken);
}

/** The local path for a file key, or undefined when the key would leave the folder. */
export function localPathForKey(
  outDir: string,
  key: string,
): string | undefined {
  const segments = key.split("/");
  if (
    key.length === 0 ||
    isAbsolute(key) ||
    key.includes("\\") ||
    key.includes("\u0000") ||
    segments.some(
      (segment) => segment === "" || segment === "." || segment === "..",
    )
  ) {
    return undefined;
  }
  const local = resolve(outDir, ...segments);
  return local.startsWith(resolve(outDir) + sep) ? local : undefined;
}

async function alreadyDownloaded(
  local: string,
  file: GqlEnvironmentStorageFile,
): Promise<boolean> {
  if (!existsSync(local) || statSync(local).size !== file.sizeBytes) {
    return false;
  }
  return file.md5 ? (await md5Base64(local)) === file.md5 : true;
}

async function md5Base64(file: string): Promise<string> {
  const hash = createHash("md5");
  for await (const chunk of createReadStream(file)) {
    hash.update(chunk as Buffer);
  }
  return hash.digest("base64");
}

/** Streams a URL to a file through `<file>.part`, renamed only once complete. */
async function downloadToFile(url: string, file: string): Promise<number> {
  let response: Response;
  try {
    response = await fetch(url);
  } catch (error) {
    throw new CliError(
      `Download failed: ${error instanceof Error ? error.message : String(error)}`,
      EXIT_FAILURE,
    );
  }
  if (!response.ok || response.body === null) {
    throw new CliError(
      `Download failed with HTTP ${response.status}.`,
      EXIT_FAILURE,
    );
  }
  const partial = `${file}.part`;
  let written = 0;
  const counter = async function* (
    source: AsyncIterable<Uint8Array>,
  ): AsyncGenerator<Uint8Array> {
    for await (const chunk of source) {
      written += chunk.length;
      yield chunk;
    }
  };
  try {
    await pipeline(
      Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]),
      counter,
      createWriteStream(partial),
    );
  } catch (error) {
    rmSync(partial, { force: true });
    throw new CliError(
      `Download failed: ${error instanceof Error ? error.message : String(error)}`,
      EXIT_FAILURE,
    );
  }
  renameSync(partial, file);
  return written;
}

async function runPool<T>(
  items: T[],
  concurrency: number,
  run: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  const workers = Array.from(
    { length: Math.min(concurrency, items.length) },
    async () => {
      while (next < items.length) {
        const item = items[next]!;
        next += 1;
        await run(item);
      }
    },
  );
  await Promise.all(workers);
}

/**
 * git clone with the one-hour read token passed as an HTTP header through
 * git's environment configuration: it never appears on a command line
 * (visible to other users in `ps`) or in the clone's .git/config.
 */
async function gitCloneWithToken(
  cloneUrl: string,
  token: string,
  target: string,
  mirror: boolean,
): Promise<void> {
  const header = `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`;
  const env = {
    ...process.env,
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
    GIT_CONFIG_VALUE_0: header,
  };
  // "--" ends the options: a URL or folder name can never be read as one.
  const args = [
    "clone",
    ...(mirror ? ["--mirror"] : []),
    "--",
    cloneUrl,
    target,
  ];
  const child = spawn("git", args, {
    env,
    stdio: ["ignore", "ignore", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  const code = await new Promise<number>((resolveExit, rejectExit) => {
    child.on("error", (error) =>
      rejectExit(
        new CliError(
          `Could not run git (${error.message}). Install git and try again.`,
          EXIT_FAILURE,
        ),
      ),
    );
    child.on("close", (exitCode) => resolveExit(exitCode ?? 1));
  });
  if (code !== 0) {
    throw new CliError(
      `git clone failed: ${stderr.trim().split("\n").slice(-3).join(" ")}`,
      EXIT_FAILURE,
    );
  }
}

function slugify(value: string): string {
  return (
    value
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "") || "environment"
  );
}

function shellQuote(value: string): string {
  return /^[A-Za-z0-9_./:-]+$/.test(value)
    ? value
    : `'${value.replace(/'/g, "'\\''")}'`;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(value < 10 ? 1 : 0)} ${units[unit]}`;
}
