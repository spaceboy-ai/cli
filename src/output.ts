/**
 * Output contract: with --json every command prints exactly one JSON value on
 * stdout; without it, a plain-text table or key/value lines. Diagnostics go
 * to stderr so stdout stays parseable.
 */

import { glyphs } from "./style.js"

export interface OutputOptions {
    json: boolean
}

export function printJson(value: unknown): void {
    process.stdout.write(`${JSON.stringify(value, null, 2)}\n`)
}

/** One compact JSON value per line — the NDJSON contract of streaming --json modes. */
export function printJsonLine(value: unknown): void {
    process.stdout.write(`${JSON.stringify(value)}\n`)
}

export function printLine(text: string): void {
    process.stdout.write(`${text}\n`)
}

export function printDiagnostic(text: string): void {
    process.stderr.write(`${text}\n`)
}

/** Success diagnostic with a green check (color only on interactive TTYs). */
export function printSuccess(text: string): void {
    process.stderr.write(`${glyphs.ok()} ${text}\n`)
}

/** Failure diagnostic with a red cross (color only on interactive TTYs). */
export function printFailure(text: string): void {
    process.stderr.write(`${glyphs.fail()} ${text}\n`)
}

/** Renders rows as an aligned plain-text table with a header. */
export function printTable(headers: string[], rows: string[][]): void {
    const widths = headers.map((header, column) =>
        Math.max(header.length, ...rows.map((row) => (row[column] ?? "").length)),
    )
    const renderRow = (cells: string[]): string =>
        cells.map((cell, column) => cell.padEnd(widths[column] ?? 0)).join("  ")
    printLine(renderRow(headers))
    printLine(renderRow(widths.map((width) => "-".repeat(width))))
    for (const row of rows) {
        printLine(renderRow(row))
    }
}

export function formatInstant(value: string | null | undefined): string {
    if (!value) {
        return "-"
    }
    return new Date(value).toISOString().replace(/\.\d{3}Z$/, "Z")
}
