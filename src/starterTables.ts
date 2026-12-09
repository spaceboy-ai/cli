import { CliError } from "./errors.js"
import { findStarterBase, git } from "./starterUpgrade.js"

/** Where the starter keeps its forward-only SQL migrations. */
const MIGRATIONS_DIR = "firebase/functions/migrations"

const CREATE_TABLE = /create\s+table\s+(?:if\s+not\s+exists\s+)?(?:"?public"?\s*\.\s*)?"?([A-Za-z_][A-Za-z0-9_]*)"?/gi

/** Table names a migration file creates. */
export function createdTables(sql: string): string[] {
    return [...sql.matchAll(CREATE_TABLE)].map((match) => match[1]!.toLowerCase())
}

/**
 * The tables the project's starter creates (its kernel and example
 * domains), read from the starter's own migrations at the checkout's
 * recorded starter commit, plus the migration ledger. Undefined when the
 * folder is not a checkout with a recorded starter: then nothing can be
 * told apart and `db tables` lists everything.
 */
export function starterTableNames(dir: string = process.cwd()): Set<string> | undefined {
    let repo: string
    let base: string
    try {
        const top = git(dir, ["rev-parse", "--show-toplevel"], { allowFailure: true })
        if (top.status !== 0) {
            return undefined
        }
        repo = top.stdout.trim()
        base = findStarterBase(repo).commit
    } catch (error) {
        if (error instanceof CliError) {
            return undefined
        }
        throw error
    }
    const files = git(repo, ["ls-tree", "-r", "--name-only", base, "--", MIGRATIONS_DIR], { allowFailure: true })
        .stdout.split("\n")
        .filter((path) => path.endsWith(".sql"))
    if (files.length === 0) {
        return undefined
    }
    const names = new Set<string>(["schema_migrations"])
    for (const path of files) {
        const shown = git(repo, ["show", `${base}:${path}`], { allowFailure: true })
        for (const name of createdTables(shown.stdout)) {
            names.add(name)
        }
    }
    return names
}
