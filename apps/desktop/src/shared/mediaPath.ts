export function isNetworkLikePath(folderPath: string): boolean {
  const normalized = folderPath.replace(/\\/g, '/');
  return normalized.startsWith('/Volumes/')
    || normalized.startsWith('/Network/')
    || normalized.startsWith('/mnt/')
    || normalized.startsWith('/media/')
    || /^\/\/[^/]+\/[^/]+/.test(normalized);
}
