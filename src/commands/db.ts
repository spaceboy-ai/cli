import { readFileSync } from "node:fs"
import { Command } from "commander"
import { graphqlRequest } from "../client.js"
import {
    DeployedEnvironmentOptions,
    addDeployedEnvironmentOptions,
    resolveDeployedEnvironmentId,
} from "../deployedEnvironment.js"
import { CliError, EXIT_USAGE } from "../errors.js"
import { registerDbExportCommand } from "./dataExport.js"
import {
    EnvironmentSqlMigrationsData,
    EnvironmentSqlSchemaData,
    RunEnvironmentSqlQueryData,
    environmentSqlMigrationsQuery,
    environmentSqlSchemaQuery,
    runEnvironmentSqlQueryMutation,
} from "../operations.js"
import { printDiagnostic, printJson, printLine, printTable } from "../output.js"

/**
 * A deployed environment's own Postgres database, through the same
 * owner/admin SQL access the dashboard's Database page uses: the platform
 * connects with the environment's role, caps statements at 10 seconds and
 * results at 500 rows, refuses writes without --write, and audit-logs every
 * statement. Schema changes belong in migrations, not here.
 */
export function registerDbCommands(program: Command): void {
    const db = program
        .command("db")
        .description("Inspect, query and export a deployed environment's Postgres database (OWNER/ADMIN)")

    addDeployedEnvironmentOptions(
        db.command("tables").description("Tables and columns of the public schema, with row estimates"),
    ).action(async (options: DeployedEnvironmentOptions) => {
        const json = program.opts<{ json?: boolean }>().json === true
        const environmentId = await resolveDeployedEnvironmentId(options)
        const data = await graphqlRequest<EnvironmentSqlSchemaData>(environmentSqlSchemaQuery, {
            input: { environmentId },
        })
        if (json) {
            printJson(data.environmentSqlSchema)
            return
        }
        for (const table of data.environmentSqlSchema) {
            const columns = table.columns
                .map((column) => `${column.name}${column.isPrimaryKey ? "*" : ""} ${column.dataType}`)
                .join(", ")
            printLine(`${table.name} (~${Math.max(table.rowEstimate, 0)} rows): ${columns}`)
        }
    })

    addDeployedEnvironmentOptions(
        db.command("migrations").description("Migrations applied to the database (its schema_migrations ledger)"),
    ).action(async (options: DeployedEnvironmentOptions) => {
        const json = program.opts<{ json?: boolean }>().json === true
        const environmentId = await resolveDeployedEnvironmentId(options)
        const data = await graphqlRequest<EnvironmentSqlMigrationsData>(environmentSqlMigrationsQuery, {
            input: { environmentId },
        })
        if (json) {
            printJson(data.environmentSqlMigrations)
            return
        }
        printTable(
            ["APPLIED", "FILE"],
            data.environmentSqlMigrations.map((migration) => [migration.appliedAt, migration.filename]),
        )
    })

    addDeployedEnvironmentOptions(
        db
            .command("query <sql>")
            .description("Run one SQL statement (@file reads it from a file); data changes need --write"),
    )
        .option("--write", "Allow a statement that modifies data")
        .action(async (sqlArgument: string, options: DeployedEnvironmentOptions & { write?: boolean }) => {
            const json = program.opts<{ json?: boolean }>().json === true
            const sql = readSqlArgument(sqlArgument)
            const environmentId = await resolveDeployedEnvironmentId(options)
            const data = await graphqlRequest<RunEnvironmentSqlQueryData>(runEnvironmentSqlQueryMutation, {
                input: { environmentId, sql, confirmWrite: options.write === true },
            })
            const result = data.runEnvironmentSqlQuery
            if (json) {
                printJson(result)
                return
            }
            if (result.columns.length > 0) {
                printTable(
                    result.columns,
                    result.rows.map((row) => row.values.map((value) => value ?? "NULL")),
                )
            }
            printDiagnostic(
                `${result.command} ${result.rowCount}${result.truncated ? " (output cut at 500 rows)" : ""}`,
            )
        })

    registerDbExportCommand(db, program)
}

function readSqlArgument(value: string): string {
    if (!value.startsWith("@")) {
        return value
    }
    try {
        return readFileSync(value.slice(1), "utf8")
    } catch (error) {
        throw new CliError(
            `Could not read the SQL file ${value.slice(1)}: ${error instanceof Error ? error.message : String(error)}`,
            EXIT_USAGE,
        )
    }
}
