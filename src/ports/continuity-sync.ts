/**
 * continuity-sync port — push / pull sealed continuity bundles to an off-machine target
 * (a mounted directory, or any S3-compatible bucket: Cloudflare R2, MinIO, AWS S3, B2).
 *
 * The target only ever sees sealed bytes (see ./continuity.ts): it is untrusted storage.
 * Layout per cluster: `<clusterId>/epoch-<epoch>.wcc-bundle` plus `<clusterId>/latest.json`
 * (a ContinuityRemotePointer). The bundle is written first, the pointer second, so a reader
 * never sees a pointer to a bundle that isn't there yet; readers verify the SHA-256 anyway.
 *
 * Implemented by src/adapters/continuity/sync-target.ts. Pure interface: no node built-ins.
 */

/** Contents of `<clusterId>/latest.json`. */
export interface ContinuityRemotePointer {
  clusterId: string
  epoch: number
  /** Object key of the bundle (relative to the target root / bucket). */
  key: string
  /** Lowercase hex SHA-256 of the bundle bytes. */
  sha256: string
  bytes: number
  /** ISO-8601 time the pointer was written. */
  updatedAt: string
}

export interface ContinuitySyncTargetPort {
  /** Upload the bundle for `epoch`, then move `latest.json` to it. Refuses to move `latest` backwards in epoch. */
  putBundle(opts: { clusterId: string; epoch: number; bundleBytes: Uint8Array; now?: Date }): Promise<ContinuityRemotePointer>
  /** Latest bundle for the cluster, SHA-256 verified (throws on mismatch); null when nothing was ever published. */
  getLatestBundle(clusterId: string): Promise<{ pointer: ContinuityRemotePointer; bundleBytes: Uint8Array } | null>
}
