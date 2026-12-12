// Must match package.json; the duplicated-constant drift is what shipped a
// CLI whose --version could not tell installs apart. Guarded by a test.
export const CLI_VERSION = "0.11.1"

/** Standard dotted-numeric comparison: negative when a < b. */
export function compareVersions(a: string, b: string): number {
    const partsA = a.split(".").map(Number)
    const partsB = b.split(".").map(Number)
    for (let index = 0; index < Math.max(partsA.length, partsB.length); index++) {
        const difference = (partsA[index] ?? 0) - (partsB[index] ?? 0)
        if (difference !== 0) {
            return difference
        }
    }
    return 0
}
