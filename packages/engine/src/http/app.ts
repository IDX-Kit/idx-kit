import { createMiddleware } from "hono/factory";
import { Hono } from "hono";
import type { Context } from "hono";
import { Buffer } from "node:buffer";
import { bodyLimit } from "hono/body-limit";
import { bearerAuth } from "hono/bearer-auth";
import { HTTPException } from "hono/http-exception";
import { requestId } from "hono/request-id";
import { zValidator } from "@hono/zod-validator";
import type { DiscoveryResponse } from "@idx-kit/client";
import type { Repository } from "../db/read.ts";
import {
  createInquiry,
  inquiryHeaders,
  inquirySchema,
  invalidInquiry,
  receipt,
} from "../domain/inquiry.ts";
import { listingDetail } from "../domain/detail.ts";
import { sendInquiryEmail } from "../domain/inquiry-email.ts";
import type { InquiryEmailSettings } from "../domain/inquiry-email.ts";
import { checkInquirySpam } from "../domain/inquiry-spam.ts";
import { listingPins, listingSearch } from "../domain/search.ts";
import {
  pinsSchema,
  searchQuery,
  searchSchema,
  catalogSchema,
  invalidQuery,
  invalidCursor,
  SEARCH_TERMS_MAX_BYTES,
  CURSOR_MAX_BYTES,
} from "../domain/search-query.ts";
import { hashSecret } from "../domain/keys.ts";
import { failureFields, logLine } from "../log.ts";
import { HttpProblem, problemResponse } from "./problem.ts";

type InquiryOptions = {
  email?: {
    settings: InquiryEmailSettings;
    waitUntil?: (task: Promise<void>) => void;
  };
  turnstileSecret?: unknown;
};

type AppEnv = {
  Bindings: {
    db: Repository;
    inquiryOptions: () => InquiryOptions;
  };
  Variables: {
    requestId: string;
    code: string;
    route: string;
    site: string;
    keyId: string;
    failure: Record<string, unknown>;
  };
};

export function createApp(
  db: Repository | undefined,
  contract: unknown,
  release: string,
  log: (line: string) => void = console.error,
  options: InquiryOptions = {},
) {
  const app = new Hono<AppEnv>();
  const database = (c: Context<AppEnv>) => db ?? c.env.db;
  const contractJson = JSON.stringify(contract);
  // A zero limit rejects every supplied ID, so the middleware always generates one.
  app.use(requestId({ headerName: "Request-Id", limitLength: 0 }));
  app.use("*", async (c, next) => {
    const started = performance.now();
    c.set("code", "ok");
    c.set("route", "/api/*");
    await next();
    c.header("Request-Id", c.get("requestId"));
    if (!c.res.headers.has("Cache-Control"))
      c.header("Cache-Control", "no-store");
    const method = [
      "GET",
      "HEAD",
      "POST",
      "PUT",
      "PATCH",
      "DELETE",
      "OPTIONS",
    ].includes(c.req.method)
      ? c.req.method
      : "OTHER";
    log(
      logLine({
        method,
        route: c.get("route"),
        status: c.res.status,
        code: c.get("code"),
        duration: Math.round((performance.now() - started) * 1000) / 1000,
        requestId: c.get("requestId"),
        timestamp: new Date().toISOString(),
        keyId: c.get("keyId"),
        engineRelease: release,
        ...c.get("failure"),
      }),
    );
  });
  app.onError((error, c) => {
    const problem =
      error instanceof HTTPException && error.status === 401
        ? new HttpProblem(
            401,
            "unauthorized",
            "A valid secret key is required.",
          )
        : error instanceof HTTPException && error.status === 400
          ? new HttpProblem(400, "invalid_json", "Use a valid JSON body.")
          : error;
    c.set(
      "code",
      problem instanceof HttpProblem ? problem.code : "internal_error",
    );
    const cause =
      problem instanceof HttpProblem && problem.cause ? problem.cause : error;
    c.set("failure", {
      ...failureFields(cause),
      ...(problem instanceof HttpProblem && problem.operation
        ? { operation: problem.operation }
        : c.get("route").startsWith("/api/v1/inquiries")
          ? { operation: "inquiry.request" }
          : c.get("route").startsWith("/api/v1/listings") ||
              c.get("route") === "/api/v1/pins" ||
              c.get("route") === "/api/v1/filters"
            ? {}
            : {
                message: error.message,
                ...(problem instanceof HttpProblem ||
                error instanceof HTTPException
                  ? {}
                  : { stack: error.stack }),
              }),
    });
    return problemResponse(problem, c.get("requestId"));
  });
  for (const path of [
    "/api",
    "/api/v1/openapi.json",
    "/api/v1/listings",
    "/api/v1/filters",
    "/api/v1/listings/:listingId",
    "/api/v1/pins",
    "/api/v1/inquiries",
    "/api/v1/inquiries/:inquiryId",
  ]) {
    app.use(path, async (c, next) => {
      c.set(
        "route",
        path
          .replace(":listingId", "{listingId}")
          .replace(":inquiryId", "{inquiryId}"),
      );
      await next();
    });
  }
  app.use("*", async (c, next) => {
    if (
      c.req.header("Origin") !== undefined &&
      /^Bearer\s/i.test(c.req.header("Authorization") ?? "")
    )
      throw new HttpProblem(
        403,
        "origin_forbidden",
        "Secret keys cannot be used with an Origin header.",
      );
    await next();
  });
  app.use("*", async (c, next) => {
    const route = c.get("route");
    if (route !== "/api/*") {
      const allowed = route === "/api/v1/inquiries" ? "POST" : "GET";
      if (c.req.method !== allowed)
        throw new HttpProblem(
          405,
          "method_not_allowed",
          `Use ${allowed} on this resource.`,
          { allowedMethod: allowed },
        );
      const url = new URL(c.req.url);
      // Preserve raw encoding while Node parses each parameter's name.
      const pairs = url.search.slice(1).split("&");
      const terms = pairs
        .filter((pair) => !new URLSearchParams(pair).has("after"))
        .join("&");
      if (
        Buffer.byteLength(terms) > SEARCH_TERMS_MAX_BYTES ||
        (route !== "/api/v1/listings" &&
          route !== "/api/v1/pins" &&
          route !== "/api/v1/filters" &&
          url.searchParams.size)
      )
        throw new HttpProblem(
          400,
          "invalid_query",
          "The query string is not supported.",
        );
      const cursors = pairs.filter((pair) =>
        new URLSearchParams(pair).has("after"),
      );
      // Count any extra percent encoding against the same cursor allowance.
      if (
        cursors.length === 1 &&
        Buffer.byteLength(cursors[0]) > "after=".length + CURSOR_MAX_BYTES
      )
        throw invalidCursor();
    }
    await next();
  });
  app.get("/api", () => {
    const body: DiscoveryResponse = {
      data: {
        engineVersion: release,
        supportedVersions: [
          {
            major: "v1",
            contractVersion: "1.10.0",
            capabilities: [
              "listingSearch",
              "listingSearchFirstPhoto",
              "listingFilters",
              "listingPins",
              "listingDetail",
              "displayRulesV1",
              "inquiryCreate",
              "inquiryForms",
              "inquiryReceipt",
            ],
          },
        ],
      },
      meta: {},
    };
    return Response.json(body);
  });
  app.get(
    "/api/v1/openapi.json",
    () =>
      new Response(contractJson, {
        headers: { "Content-Type": "application/json" },
      }),
  );
  const authorize = (scope: string) =>
    bearerAuth<AppEnv>({
      // Malformed bearer headers have the same 401 problem as missing or invalid keys.
      invalidAuthenticationHeader: {
        message: new Response(null, { status: 401 }),
      },
      async verifyToken(token, c) {
        const key = await database(c).key(await hashSecret(token), scope);
        if (!key) return false;
        if (!key.scopes.includes(scope))
          throw new HttpProblem(
            403,
            "insufficient_scope",
            "The key does not grant this operation.",
          );
        if (key.key_id) c.set("keyId", key.key_id);
        if (key.retry_after != null)
          throw new HttpProblem(
            429,
            "rate_limited",
            "The key has reached its listing request limit. Wait and try again.",
            { retryAfter: key.retry_after },
          );
        c.set("site", key.site_id);
        return true;
      },
    });
  const validEncoding = createMiddleware<AppEnv>(async (c, next) => {
    const url = new URL(c.req.url);
    try {
      decodeURIComponent(url.search);
    } catch {
      throw invalidQuery();
    }
    // Hono omits empty names from its parsed query object.
    if (url.searchParams.has("")) throw invalidQuery();
    await next();
  });
  app.get(
    "/api/v1/filters",
    authorize("listings:read"),
    validEncoding,
    zValidator("query", catalogSchema, (result) => {
      if (!result.success) throw invalidQuery();
    }),
    async (c) => {
      const body = await database(c).filters(
        c.get("site"),
        c.req.valid("query").choices,
      );
      return Response.json(body, {
        headers: { "Cache-Control": "private, no-store" },
      });
    },
  );
  app.get(
    "/api/v1/listings",
    authorize("listings:read"),
    validEncoding,
    zValidator("query", searchSchema, (result) => {
      if (!result.success) throw invalidQuery();
    }),
    async (c) => {
      const query = searchQuery(c.req.valid("query"), c.get("site"));
      const body = listingSearch(
        await database(c).search(query),
        query.context,
      );
      return Response.json(body, {
        headers: { "Cache-Control": "private, no-store" },
      });
    },
  );
  app.get(
    "/api/v1/pins",
    authorize("listings:read"),
    validEncoding,
    zValidator("query", pinsSchema, (result) => {
      if (!result.success) throw invalidQuery();
    }),
    async (c) => {
      const query = { site: c.get("site"), ...c.req.valid("query") };
      return Response.json(listingPins(await database(c).pins(query)), {
        headers: { "Cache-Control": "private, no-store" },
      });
    },
  );
  app.get(
    "/api/v1/listings/:listingId",
    authorize("listings:read"),
    async (c) => {
      const id = c.req.param("listingId");
      const row = /^[A-Za-z0-9_-]+$/.test(id)
        ? await database(c).listing(c.get("site"), id, true)
        : undefined;
      if (!row)
        throw new HttpProblem(404, "not_found", "The resource was not found.");
      return Response.json(listingDetail(row), {
        headers: { "Cache-Control": "private, no-store" },
      });
    },
  );
  app.post(
    "/api/v1/inquiries",
    authorize("inquiries:write"),
    bodyLimit({
      maxSize: 16 * 1024,
      onError: () => {
        throw new HttpProblem(
          413,
          "body_too_large",
          "The inquiry body is too large.",
        );
      },
    }),
    async (c, next) => {
      if (
        !/^application\/json(?:;|$)/i.test(c.req.header("Content-Type") ?? "")
      )
        throw new HttpProblem(
          415,
          "unsupported_media_type",
          "Use application/json.",
        );
      await next();
    },
    zValidator("header", inquiryHeaders, (result) => {
      if (!result.success)
        throw new HttpProblem(
          400,
          "invalid_idempotency_key",
          "Use a quoted UUIDv4 Idempotency-Key.",
        );
    }),
    zValidator("json", inquirySchema, (result) => {
      if (!result.success) throw invalidInquiry(result.error.issues);
    }),
    async (c) => {
      const input = c.req.valid("json");
      const key = c.req.valid("header")["idempotency-key"];
      const requestId = c.get("requestId");
      const site = c.get("site");
      const repo = database(c);
      const { email, turnstileSecret } = db ? options : c.env.inquiryOptions();
      const creation = createInquiry(
        repo,
        site,
        key,
        input,
        {
          enforceLimit: turnstileSecret === undefined,
          emailRequested: email !== undefined && email.settings.mode !== "off",
        },
        () =>
          checkInquirySpam(
            turnstileSecret,
            c.req.header("Turnstile-Token"),
            key,
            requestId,
            log,
          ),
      );
      if (email && email.settings.mode !== "off") {
        const task = creation.then(
          async ({ row, created }) => {
            if (created)
              await sendInquiryEmail(repo, email.settings, input, row, site, {
                requestId,
                log,
              });
          },
          () => {},
        );
        email.waitUntil?.(task);
      }
      const { row } = await creation;
      return Response.json(receipt(row), {
        status: 201,
        headers: {
          Location: `/api/v1/inquiries/${row.id}`,
          "Cache-Control": "no-store",
        },
      });
    },
  );
  app.get(
    "/api/v1/inquiries/:inquiryId",
    authorize("inquiries:read"),
    async (c) => {
      const row = await database(c).inquiryReceipt(
        c.get("site"),
        c.req.param("inquiryId"),
      );
      if (!row)
        throw new HttpProblem(404, "not_found", "The resource was not found.");
      return Response.json(receipt(row), {
        headers: { "Cache-Control": "no-store" },
      });
    },
  );
  app.notFound((c) => {
    const [, root, version] = c.req.path.split("/");
    if (
      root === "api" &&
      ["listings", "pins", "filters", "inquiries"].includes(version)
    )
      throw new HttpProblem(
        400,
        "api_version_required",
        "Use an explicit API version.",
      );
    if (root === "api" && /^v[0-9]+$/.test(version) && version !== "v1")
      throw new HttpProblem(
        404,
        "api_version_unsupported",
        "This API version is not supported.",
      );
    throw new HttpProblem(404, "not_found", "The resource was not found.");
  });
  return app;
}
