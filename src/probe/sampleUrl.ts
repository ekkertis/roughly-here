/** The Ookla /hello handlers reject query strings. Both timers also use cache: 'no-store'. */
export function sampleUrl(url: string): string {
  if (url.endsWith('.prod.hosts.ooklaserver.net:8080/hello')) return url;
  return url + (url.includes('?') ? '&' : '?') + 'r=' + Math.random().toString(36).slice(2);
}
