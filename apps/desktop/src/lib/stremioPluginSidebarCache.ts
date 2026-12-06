import type { StremioPluginSummary } from '@/shared/desktopProtocol';

const CACHE_KEY = 'loomtv:plugin-sidebar-cache:v1';

export type CachedSidebarPlugin = Pick<StremioPluginSummary, 'addonId' | 'name' | 'state' | 'trusted'> & {
  catalogCount?: number;
  resources?: readonly string[];
  configured?: boolean;
};

/** Built in to Discover and Captions, so never a separate sidebar source. */
const EMBEDDED_ADDON_IDS = new Set(['com.linvo.cinemeta', 'org.stremio.opensubtitlesv3']);

export function isBrowsableStremioSource(plugin: CachedSidebarPlugin): boolean {
  return !EMBEDDED_ADDON_IDS.has(plugin.addonId)
    && plugin.state === 'enabled' && plugin.trusted && plugin.configured !== false
    && (Boolean(plugin.catalogCount && plugin.catalogCount > 0) || plugin.resources?.includes('stream') === true || plugin.addonId === 'org.archive.clean');
}

export function saveCachedSidebarPlugins(plugins: readonly StremioPluginSummary[]): void {
  const cached = plugins.map(({ addonId, name, state, trusted, resources, catalogs, configured }) => ({ addonId, name, state, trusted, resources, catalogCount: catalogs.length, configured }));
  try {
    window.localStorage.setItem(CACHE_KEY, JSON.stringify(cached));
  } catch {
    // A blocked renderer cache affects only the optional sidebar shortcut.
  }
}
