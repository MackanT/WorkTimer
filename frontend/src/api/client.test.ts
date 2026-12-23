import { describe, expect, it, vi } from "vitest";
import {
  answerMessage,
  api,
  ApiError,
  buildUrl,
  createClient,
  errorMessage,
  NETWORK_ERROR,
  shouldRetry,
} from "./client";
import type { components } from "./schema";
import { SignedOutError } from "./session";

type Me = components["schemas"]["Me"];

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function stubFetch(answer: Response | Error) {
  const fetchMock = vi.fn<typeof fetch>();
  if (answer instanceof Error) fetchMock.mockRejectedValue(answer);
  else fetchMock.mockResolvedValue(answer);
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

async function failure(promise: Promise<unknown>): Promise<ApiError> {
  const error = await promise.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(ApiError);
  return error as ApiError;
}

type NoParameters = { query?: never; header?: never; path?: never; cookie?: never };
type NoHeaders = { [name: string]: unknown };

/** A made-up API with what /api/me lacks: path and query parameters, a body, 204. */
interface ThingPaths {
  "/api/things/{thing_id}": {
    parameters: NoParameters;
    get: {
      parameters: {
        query?: { span?: string; tags?: string[] };
        header?: never;
        path: { thing_id: number };
        cookie?: never;
      };
      requestBody?: never;
      responses: {
        200: { headers: NoHeaders; content: { "application/json": { id: number } } };
      };
    };
    post: {
      parameters: { query?: never; header?: never; path: { thing_id: number }; cookie?: never };
      requestBody: { content: { "application/json": { name: string } } };
      responses: { 204: { headers: NoHeaders; content?: never } };
    };
    put?: never;
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
}

describe("typed requests", () => {
  it("gets /api/me as the schema's Me", async () => {
    const me: Me = {
      user_key: 1,
      is_owner: true,
      timezone: "UTC",
      long_timer_hours: 0,
      version: "6.5.0",
      accent: "amber",
    };
    stubFetch(json(me));

    const answer: Me = await api.get("/api/me");

    expect(answer).toEqual(me);
  });

  it("fills in path parameters and appends the query", async () => {
    const fetchMock = stubFetch(json({ id: 7 }));
    const things = createClient<ThingPaths>();

    const thing: { id: number } = await things.get("/api/things/{thing_id}", {
      path: { thing_id: 7 },
      query: { span: "Week", tags: ["a b", "c"] },
    });

    expect(thing).toEqual({ id: 7 });
    expect(fetchMock.mock.calls[0][0]).toBe("/api/things/7?span=Week&tags=a+b&tags=c");
  });

  it("posts a JSON body and takes 204 as no data", async () => {
    const fetchMock = stubFetch(new Response(null, { status: 204 }));
    const things = createClient<ThingPaths>();

    const answer = await things.post("/api/things/{thing_id}", {
      path: { thing_id: 2 },
      body: { name: "Café" },
    });

    expect(answer).toBeUndefined();
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("/api/things/2");
    expect(init).toMatchObject({
      method: "POST",
      body: JSON.stringify({ name: "Café" }),
      credentials: "same-origin",
      redirect: "manual",
      headers: { Accept: "application/json", "Content-Type": "application/json" },
    });
  });

  it("refuses a path without its parameters, in types and at run time", async () => {
    const things = createClient<ThingPaths>();

    // @ts-expect-error the path parameter is required
    await expect(things.get("/api/things/{thing_id}")).rejects.toThrow(
      'Missing path parameter "thing_id"',
    );
  });

  it("builds URLs without empty query values", () => {
    expect(buildUrl("/api/time", undefined, { span: "Day", start: undefined, end: null })).toBe(
      "/api/time?span=Day",
    );
    expect(buildUrl("/api/x/{name}", { name: "a/b" })).toBe("/api/x/a%2Fb");
  });
});

describe("error messages", () => {
  it("uses FastAPI's detail", async () => {
    stubFetch(json({ detail: "The project has a running timer" }, 409));

    const error = await failure(api.get("/api/me"));

    expect(error.message).toBe("The project has a running timer");
    expect(error.status).toBe(409);
  });

  it("lists a 422's validation errors by field", async () => {
    stubFetch(
      json(
        {
          detail: [
            { loc: ["body", "device_time"], msg: "Input should be a valid integer", type: "int_parsing" },
            { loc: ["body"], msg: "Value error, The stop time is before the start", type: "value_error" },
          ],
        },
        422,
      ),
    );

    const error = await failure(api.get("/api/me"));

    expect(error.message).toBe(
      "device_time: Input should be a valid integer; The stop time is before the start",
    );
  });

  it("uses the cross-site guard's error", async () => {
    stubFetch(json({ error: "cross-site request refused" }, 403));

    expect((await failure(api.get("/api/me"))).message).toBe("cross-site request refused");
  });

  it("names the status when the answer says nothing", async () => {
    stubFetch(new Response("Internal Server Error", { status: 500, headers: { "content-type": "text/plain" } }));

    const error = await failure(api.get("/api/me"));

    expect(error.message).toBe("WorkTimer had a problem (HTTP 500): try again");
    expect(answerMessage(404, {})).toBe("The request was refused (HTTP 404)");
  });

  it("takes Cloudflare's HTML page for a down app as an error, not a sign-out", async () => {
    stubFetch(new Response("<html>Bad gateway</html>", { status: 502, headers: { "content-type": "text/html" } }));

    expect((await failure(api.get("/api/me"))).message).toBe(
      "WorkTimer had a problem (HTTP 502): try again",
    );
  });

  it("says when WorkTimer could not be reached", async () => {
    stubFetch(new TypeError("Failed to fetch"));

    const error = await failure(api.get("/api/me"));

    expect(error.message).toBe(NETWORK_ERROR);
    expect(error.status).toBe(0);
  });

  it("refuses a success that is not JSON", async () => {
    stubFetch(new Response("ok", { status: 200, headers: { "content-type": "text/plain" } }));

    expect((await failure(api.get("/api/me"))).message).toBe(
      "WorkTimer's answer was not JSON (HTTP 200)",
    );
  });

  it("gives a notification text for any error", () => {
    expect(errorMessage(new ApiError("Not found", 404))).toBe("Not found");
    expect(errorMessage(new SignedOutError())).toBe("Signed out — reload");
    expect(errorMessage("odd")).toBe("Something went wrong");
  });
});

describe("retries", () => {
  it("retry what may pass next time, twice", () => {
    expect(shouldRetry(0, new ApiError("boom", 500))).toBe(true);
    expect(shouldRetry(1, new ApiError(NETWORK_ERROR, 0))).toBe(true);
    expect(shouldRetry(2, new ApiError("boom", 500))).toBe(false);
  });

  it("never retry a refusal or a signed-out tab", () => {
    expect(shouldRetry(0, new ApiError("Not found", 404))).toBe(false);
    expect(shouldRetry(0, new SignedOutError())).toBe(false);
  });
});
