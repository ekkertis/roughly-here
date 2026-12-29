/** Use the published Ookla /hello URL as-is. Both timers disable caching and ignore stale timing entries. */
export function sampleUrl(url: string): string {
  if (url.endsWith('.prod.hosts.ooklaserver.net:8080/hello')) return url;
  return url + (url.includes('?') ? '&' : '?') + 'r=' + Math.random().toString(36).slice(2);
}
