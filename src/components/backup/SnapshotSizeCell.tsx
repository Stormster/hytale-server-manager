export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

/** Size column of the server-snapshots table; "—" while the size is unknown. */
export function SnapshotSizeCell({
  sizeBytes,
  className,
}: {
  sizeBytes: number | null | undefined;
  className: string;
}) {
  return <td className={className}>{sizeBytes == null ? "—" : formatSize(sizeBytes)}</td>;
}
