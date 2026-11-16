// The app pages' fetch wrapper for the Worker's JSON endpoints. Same origin only, so the session cookie
// (HttpOnly; this code never sees it) goes along. A 401 means signed out: the browser is sent to /login.
export async function api(path, { method = 'GET', body } = {}) {
  const init = { method, headers: { Accept: 'application/json' }, credentials: 'same-origin', cache: 'no-store' };
  if (body !== undefined) {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const res = await fetch(path, init);
  if (res.status === 401) {
    window.location.assign('/login');
    return new Promise(() => {}); // the page is leaving: callers neither continue nor show an error
  }
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, data };
}
