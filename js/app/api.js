// The app pages' fetch wrapper for the Worker's JSON endpoints. Same origin only, so the session cookie
// (HttpOnly; this code never sees it) goes along. A 401 means signed out: the browser is sent to /login,
// unless the caller asks to be told instead (stayOn401), as the sign-in page does.
// `path` is always a fixed '/api/...' string written by the caller. Values go in `query` (an object; entries that
// are null or undefined are left out), which is encoded here with URLSearchParams, or in a JSON `body`.
export async function api(path, { method = 'GET', body, query, stayOn401 = false } = {}) {
  if (query) {
    const entries = Object.entries(query).filter(([, v]) => v !== null && v !== undefined).map(([k, v]) => [k, String(v)]);
    if (entries.length) path = path + '?' + new URLSearchParams(entries).toString();
  }
  const init = { method, headers: { Accept: 'application/json' }, credentials: 'same-origin', cache: 'no-store' };
  if (body !== undefined) {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const res = await fetch(path, init);
  if (res.status === 401 && !stayOn401) {
    window.location.assign('/login');
    return new Promise(() => {}); // the page is leaving: callers neither continue nor show an error
  }
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, data };
}
