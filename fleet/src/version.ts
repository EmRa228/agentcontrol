export function versionTuple(value: string): [number, number, number] {
  const parts = String(value || "")
    .replace(/^v/i, "")
    .split(".")
    .map((part) => parseInt(part, 10) || 0);
  while (parts.length < 3) parts.push(0);
  return [parts[0], parts[1], parts[2]];
}

export function versionIsNewer(remote: string, local: string): boolean {
  const r = versionTuple(remote);
  const l = versionTuple(local);
  for (let i = 0; i < 3; i += 1) {
    if (r[i] > l[i]) return true;
    if (r[i] < l[i]) return false;
  }
  return false;
}

export function versionIsAtLeast(version: string, minimum: string): boolean {
  return !versionIsNewer(minimum, version);
}
