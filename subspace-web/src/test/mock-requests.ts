/**
 * Requests to the mock API for the mock's own tests, through the test MSW
 * server. Paths may leave out `/api/v1`. Requests carry a bearer token,
 * the admin's unless `token` names another; null sends none.
 */
export interface MockRequest {
  readonly method?: string;
  readonly body?: unknown;
  readonly token?: string | null;
}

/** The mock's response to a request. */
export async function request(
  path: string,
  { method = "GET", body, token = "mock-admin" }: MockRequest = {},
) {
  const headers = new Headers();

  if (token !== null) headers.set("Authorization", `Bearer ${token}`);

  if (body !== undefined) headers.set("Content-Type", "application/json");

  const full =
    path.startsWith("/api/") || path.startsWith("http")
      ? path
      : `/api/v1${path}`;

  return fetch(new URL(full, globalThis.location.origin), {
    method,
    headers,
    body: body === undefined ? null : JSON.stringify(body),
  });
}

/** A GET, signed in unless `token` is null. */
export async function get(path: string, token: string | null = "mock-admin") {
  return request(path, { token });
}

/** A write with a JSON body. */
export async function send(method: string, path: string, body: unknown) {
  return request(path, { method, body });
}

/** A response's JSON body. */
export async function json<T>(response: Response) {
  return (await response.json()) as T;
}

/** A request's status and JSON body. */
export async function call<T = unknown>(path: string, init: MockRequest = {}) {
  const response = await request(path, init);

  return { status: response.status, body: await json<T>(response) };
}
