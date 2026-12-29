/**
 * Read complete objects by full ID only. Both callers have their own policy for missing blobs.
 * A cat-file header is at most 64 hex digits, a type, a decimal size and separators.
 */
export async function readGitBlobs(
  oids: string[],
  limits: { fileBytes: number; batchBytes: number; totalBytes?: number },
  run: (args: string[], input: Buffer, maxOutputBytes: number) => Promise<Buffer | undefined>,
): Promise<Map<string, Buffer>> {
  const blobs = new Map<string, Buffer>();
  const ids = [...new Set(oids.filter(oid => /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(oid)))];
  const input = (batch: string[]) => Buffer.from(batch.join('\n') + '\n');
  const headerBytes = 128;
  const checkCount = Math.max(1, Math.floor(limits.batchBytes / headerBytes));
  const wanted: Array<{ oid: string; header: Buffer; size: number }> = [];
  let total = 0;
  for (let at = 0; at < ids.length; at += checkCount) {
    const batch = ids.slice(at, at + checkCount);
    const checked = await run(['cat-file', '--batch-check'], input(batch), Math.min(limits.batchBytes, batch.length * headerBytes));
    if (!checked) continue;
    const rows = checked.toString('utf8').split('\n');
    if (rows.length !== batch.length + 1 || rows.pop() !== '') continue;
    for (const [i, oid] of batch.entries()) {
      const [id, type, length] = rows[i]!.split(' ');
      const size = Number(length);
      if (id !== oid || type !== 'blob' || !Number.isSafeInteger(size) || size < 0 || size > limits.fileBytes) continue;
      const header = Buffer.from(`${oid} blob ${size}\n`);
      if (header.length + size + 1 > limits.batchBytes) continue;
      total += size;
      if (limits.totalBytes !== undefined && total > limits.totalBytes) return blobs;
      wanted.push({ oid, header, size });
    }
  }
  for (let start = 0; start < wanted.length;) {
    let bytes = 0;
    let end = start;
    while (end < wanted.length) {
      const { header, size } = wanted[end]!;
      const next = bytes + header.length + size + 1;
      if (next > limits.batchBytes) break;
      bytes = next;
      end++;
    }
    const batch = wanted.slice(start, end);
    start = end;
    const data = await run(['cat-file', '--batch'], input(batch.map(item => item.oid)), bytes);
    if (!data || data.length > bytes) continue;
    let offset = 0;
    for (const { oid, header, size } of batch) {
      const body = offset + header.length;
      if (!data.subarray(offset, body).equals(header)) {
        // An object pruned after --batch-check returns just one newline-terminated header.
        const missing = Buffer.from(`${oid} missing\n`);
        if (!data.subarray(offset, offset + missing.length).equals(missing)) break;
        offset += missing.length;
        continue;
      }
      if (data[body + size] !== 10) break;
      blobs.set(oid, data.subarray(body, body + size));
      offset = body + size + 1;
    }
  }
  return blobs;
}
