/** Thin fetch wrappers — ported verbatim from public/control/index.html's request helpers. */

/* eslint-disable @typescript-eslint/no-explicit-any --
 * This is the transport boundary: response bodies are untyped JSON and the
 * wrappers carry no schema. Callers that know the shape already say so via
 * getJson<T>. Typing each route's body properly is an API-typing task. */

export class ApiError extends Error {
  status?: number;
  constructor(message: string, status?: number) {
    super(message);
    this.status = status;
  }
}

async function responseJson(r: Response): Promise<any> {
  const data = await r.json().catch(() => ({}));
  if (!r.ok || data?.ok === false) {
    const reasons = Array.isArray(data?.reasons)
      ? data.reasons.map((reason: unknown) => typeof reason === "string" ? reason : (reason && typeof reason === "object" && "code" in reason ? String(reason.code) : "")).filter(Boolean)
      : [];
    throw new ApiError(data?.error || reasons.join(", ") || `Request failed (${r.status})`, r.status);
  }
  return data;
}

export function call(url: string, body?: unknown): Promise<any> {
  const opts: RequestInit = { method: "POST" };
  if (body !== undefined) {
    opts.headers = { "Content-Type": "application/json" };
    opts.body = JSON.stringify(body);
  }
  return fetch(url, opts).then(responseJson);
}

export function methodJson(method: string, url: string, body?: unknown): Promise<any> {
  return fetch(url, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body ?? {}) }).then(responseJson);
}

export function patchJson(url: string, body: unknown): Promise<any> {
  return methodJson("PATCH", url, body);
}

export function putJson(url: string, body: unknown): Promise<any> {
  return methodJson("PUT", url, body);
}

export function deleteJson(url: string): Promise<any> {
  return fetch(url, { method: "DELETE" }).then(responseJson);
}

export function getJson<T = any>(path: string): Promise<T> {
  return fetch(path, { headers: { Accept: "application/json" } }).then(responseJson);
}

