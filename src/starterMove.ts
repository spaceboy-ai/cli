/**
 * How a starter-baseline move reads. The same contract version on both
 * sides means a kernel fix that kept the contract, so what moved is the
 * kernel publish (its stamp); across contracts the version change is the
 * news and the stamps are added. A stamp the server did not send (an older
 * server, or a move recorded before stamps were) is left out, never guessed.
 * Mirrors the server's starterMoveSummary.
 */
export function describeStarterMove(input: {
    fromVersion?: number | null
    toVersion?: number | null
    fromStamp?: string | null
    toStamp?: string | null
}): string {
    const { fromVersion, toVersion, fromStamp, toStamp } = input
    const stamps = toStamp ? (fromStamp ? `${fromStamp} → ${toStamp}` : `to ${toStamp}`) : null
    if (fromVersion != null && fromVersion === toVersion) {
        return `Starter kernel moved${stamps === null ? "" : ` ${stamps}`} (contract v${toVersion})`
    }
    const versions = `v${fromVersion ?? "?"} → v${toVersion ?? "?"}`
    return `Starter baseline moved ${versions}` + (toStamp ? ` (kernel ${fromStamp ? `${fromStamp} → ${toStamp}` : toStamp})` : "")
}
