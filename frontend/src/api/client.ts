/**
 * The typed API client (spec next-ui-build-1 B3).
 *
 * `api.get("/api/me")` is typed by schema.d.ts, which `npm run gen:api`
 * generates from openapi.json (the app's /api routes): the paths, their path
 * and query parameters, the JSON body and the answer. Requests go to the same
 * origin with its cookies (the Access session) and never follow a redirect, so
 * session.ts can tell an ended session from an answer. An error answer
 * becomes an ApiError whose message is fit for a notification.
 */
import { QueryClient } from "@tanstack/react-query";
import type { paths } from "./schema";
import { endsSession, isSignedOut, markSignedOut, SignedOutError } from "./session";

export type Method = "get" | "post" | "put" | "patch" | "delete";

// ── Types from the schema ───────────────────────────────────────────────────

/** The operation at `path` for `method` (never when the path has no such method). */
export type Operation<Paths, P extends keyof Paths, M extends Method> = NonNullable<
  Paths[P][M & keyof Paths[P]]
>;

/** The paths that have `method`. */
export type PathsWith<Paths, M extends Method> = {
  [P in keyof Paths]: [Operation<Paths, P, M>] extends [never] ? never : P;
}[keyof Paths];

type ParametersOf<O> = O extends { parameters: infer X } ? X : object;
type PathParams<O> = ParametersOf<O> extends { path: infer X } ? X : never;
type QueryParams<O> = ParametersOf<O> extends { query?: infer X } ? Exclude<X, undefined> : never;
type JsonBodyOf<B> = [B] extends [never]
  ? never
  : B extends { content: { "application/json": infer J } }
    ? J
    : never;
type JsonBody<O> = O extends { requestBody?: infer B } ? JsonBodyOf<Exclude<B, undefined>> : never;

type PathOption<O> = [PathParams<O>] extends [never] ? { path?: never } : { path: PathParams<O> };
type QueryOption<O> = [QueryParams<O>] extends [never]
  ? { query?: never }
  : ParametersOf<O> extends { query: object }
    ? { query: QueryParams<O> }
    : { query?: QueryParams<O> };
type BodyOption<O> = [JsonBody<O>] extends [never]
  ? { body?: never }
  : O extends { requestBody: object }
    ? { body: JsonBody<O> }
    : { body?: JsonBody<O> };

/** A request's options: what the operation takes, and an AbortSignal. */
export type RequestOptions<O> = PathOption<O> &
  QueryOption<O> &
  BodyOption<O> & { signal?: AbortSignal };

/** The options argument: optional unless the operation needs a part of it. */
type OptionsArg<O> =
  object extends RequestOptions<O> ? [options?: RequestOptions<O>] : [options: RequestOptions<O>];

type SuccessStatus = 200 | 201 | 202 | 204;
type ResponsesOf<O> = O extends { responses: infer R } ? R : never;
type JsonOf<R> = R extends { content: { "application/json": infer J } } ? J : undefined;

/** The JSON a successful answer carries (undefined for 204 No Content). */
export type ResponseData<O> = JsonOf<ResponsesOf<O>[SuccessStatus & keyof ResponsesOf<O>]>;

type Call<Paths, M extends Method> = <P extends PathsWith<Paths, M>>(
  path: P,
  ...options: OptionsArg<Operation<Paths, P, M>>
) => Promise<ResponseData<Operation<Paths, P, M>>>;

export type Client<Paths> = { [M in Method]: Call<Paths, M> };

// ── Errors ──────────────────────────────────────────────────────────────────

export const NETWORK_ERROR = "Could not reach WorkTimer: check the connection and try again";
const UNKNOWN_ERROR = "Something went wrong";

/** An answer that was not a success, or no answer at all (status 0). */
export class ApiError extends Error {
  readonly status: number;
  readonly body: unknown;

  constructor(message: string, status: number, body?: unknown) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.body = body;
  }
}

/** A notification's text for any error a request or a query can throw. */
export function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return UNKNOWN_ERROR;
}

/**
 * The message for an error answer: FastAPI's `detail` (a text, or a 422's list
 * of validation errors, each "field: message"), the cross-site guard's
 * `error`, else the HTTP status.
 */
export function answerMessage(status: number, body: unknown): string {
  const detail = isRecord(body) ? (body.detail ?? body.error) : undefined;
  if (typeof detail === "string" && detail.trim()) return detail;
  if (Array.isArray(detail)) {
    const parts = detail.map(validationMessage).filter(Boolean);
    if (parts.length) return parts.join("; ");
  }
  return status >= 500
    ? `WorkTimer had a problem (HTTP ${status}): try again`
    : `The request was refused (HTTP ${status})`;
}

const LOCATIONS = new Set(["body", "query", "path", "header", "cookie"]);

/** One of FastAPI's validation errors: {loc: ["body", "field"], msg: "..."}. */
function validationMessage(item: unknown): string {
  if (!isRecord(item) || typeof item.msg !== "string") return "";
  const message = item.msg.replace(/^Value error, /, "");
  const loc = Array.isArray(item.loc) ? item.loc.map(String) : [];
  const field = (LOCATIONS.has(loc[0]) ? loc.slice(1) : loc).join(".");
  return field ? `${field}: ${message}` : message;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// ── Requests ────────────────────────────────────────────────────────────────

type Scalar = string | number | boolean;

interface RawOptions {
  path?: Record<string, Scalar>;
  query?: Record<string, Scalar | Scalar[] | null | undefined>;
  body?: unknown;
  signal?: AbortSignal;
}

/** `/api/x/{id}` with its path parameters filled in and the query appended. */
export function buildUrl(
  template: string,
  path?: RawOptions["path"],
  query?: RawOptions["query"],
): string {
  const url = template.replace(/\{([^}]+)\}/g, (_, name: string) => {
    const value = path?.[name];
    if (value === undefined) throw new Error(`Missing path parameter "${name}" for ${template}`);
    return encodeURIComponent(String(value));
  });
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(query ?? {})) {
    if (value === undefined || value === null) continue;
    for (const item of Array.isArray(value) ? value : [value]) search.append(key, String(item));
  }
  const text = search.toString();
  return text ? `${url}?${text}` : url;
}

const NO_JSON = Symbol("no JSON");

async function readJson(response: Response): Promise<unknown> {
  const type = response.headers.get("content-type") ?? "";
  if (response.status === 204 || !/[/+]json\b/i.test(type)) return NO_JSON;
  try {
    return await response.json();
  } catch {
    return NO_JSON;
  }
}

async function request(method: Method, path: string, options: RawOptions = {}): Promise<unknown> {
  if (isSignedOut()) throw new SignedOutError();
  const headers: Record<string, string> = { Accept: "application/json" };
  const init: RequestInit = {
    method: method.toUpperCase(),
    headers,
    credentials: "same-origin",
    redirect: "manual",
    signal: options.signal,
  };
  if (options.body !== undefined) {
    headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(options.body);
  }
  const url = buildUrl(path, options.path, options.query);

  let response: Response;
  try {
    response = await fetch(url, init);
  } catch (error) {
    if (options.signal?.aborted) throw error; // cancelled (TanStack Query): not a failure
    throw new ApiError(NETWORK_ERROR, 0);
  }
  if (endsSession(response)) {
    markSignedOut();
    throw new SignedOutError();
  }

  const body = await readJson(response);
  if (!response.ok) {
    const json = body === NO_JSON ? undefined : body;
    throw new ApiError(answerMessage(response.status, json), response.status, json);
  }
  if (response.status === 204) return undefined;
  if (body === NO_JSON) {
    throw new ApiError(`WorkTimer's answer was not JSON (HTTP ${response.status})`, response.status);
  }
  return body;
}

/** A client over the API described by `Paths` (schema.d.ts's `paths`). */
export function createClient<Paths>(): Client<Paths> {
  const call = (method: Method) => (path: string, options?: RawOptions) =>
    request(method, path, options);
  const client = {
    get: call("get"),
    post: call("post"),
    put: call("put"),
    patch: call("patch"),
    delete: call("delete"),
  };
  return client as unknown as Client<Paths>;
}

/** WorkTimer's API. */
export const api = createClient<paths>();

// ── Queries ─────────────────────────────────────────────────────────────────

/** Retry a failed query twice, but not a refusal (4xx) and not a signed-out tab. */
export function shouldRetry(failures: number, error: unknown): boolean {
  if (error instanceof SignedOutError) return false;
  if (error instanceof ApiError && error.status >= 400 && error.status < 500) return false;
  return failures < 2;
}

/**
 * The app's QueryClient: TanStack Query's defaults (refetch on focus and on
 * reconnect, decision 22), none of it once the tab is signed out.
 */
export function createQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        retry: shouldRetry,
        refetchOnWindowFocus: () => !isSignedOut(),
        refetchOnReconnect: () => !isSignedOut(),
      },
      mutations: { retry: false },
    },
  });
}
