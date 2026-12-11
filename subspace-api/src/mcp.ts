import { Effect, Result, Schema } from "effect";
import { HttpServerRequest, HttpServerResponse } from "effect/http";
import { HttpApiEndpoint, HttpApiGroup, HttpApiSchema } from "effect/http-api";
import { MediaImage } from "./media";
import { CurrentMember } from "./identity";
import { McpAllowedOrigins } from "./mcp-access";
import {
  declaresViews,
  McpViews,
  readViewResource,
  ToolText,
  viewCapabilities,
  viewResources,
  viewToolMeta,
} from "./mcp-apps";
import { issueSession, isSession, sessionHeader } from "./mcp-sessions";
import { mcpInstructions, mcpTools, ToolName } from "./mcp-tools";
import { BearerAuth } from "./middleware";
import { endpointErrors, problem } from "./problems";
import { Line } from "./validation";

const protocols = ["2025-11-25", "2025-06-18", "2025-03-26"];
const maxWireBytes = 256_000;

const Message = Schema.Struct({
  jsonrpc: Schema.Literal("2.0"),
  method: Line(100),
  id: Schema.optional(Schema.Union([Schema.String, Schema.Int])),
  params: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
});
const jsonResponse = (id: string | number, result: unknown, headers: Record<string, string> = {}) =>
  HttpServerResponse.jsonUnsafe({ jsonrpc: "2.0", id, result }, { headers });
const rpcError = (
  id: string | number | null,
  code: number,
  message: string,
  status = 200,
  data?: unknown,
) =>
  HttpServerResponse.jsonUnsafe(
    { jsonrpc: "2.0", id, error: { code, message, ...(data === undefined ? {} : { data }) } },
    { status },
  );
const imageResult = (image: MediaImage) => ({
  content: [{ type: "image", mimeType: image.mimeType, data: image.data }],
  isError: false,
});
const textResult = (text: ToolText, isError: boolean) => ({
  content: [{ type: "text", text: text.text }],
  structuredContent: text.structuredContent,
  isError,
});
/** Any other value as JSON text, and as structured content when it is an object. */
const jsonResult = (data: unknown, isError: boolean) => ({
  content: [{ type: "text", text: JSON.stringify(data) }],
  ...(typeof data === "object" && data !== null && !Array.isArray(data)
    ? { structuredContent: data }
    : {}),
  isError,
});
/** A tool's value or failure as an MCP tool result, by the kind of value it is. */
function toolResult(data: unknown, isError = false) {
  if (data instanceof MediaImage) return imageResult(data);
  if (data instanceof ToolText) return textResult(data, isError);
  return jsonResult(data, isError);
}
const call = Schema.decodeUnknownResult(
  Schema.Struct({
    name: ToolName,
    arguments: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
  }),
);

/**
 * Refuses a request with an Origin, unless the main listener lists it in MCP_ALLOWED_ORIGINS for
 * hosted clients, and a protocol version this server does not speak.
 */
function admitted(
  request: HttpServerRequest.HttpServerRequest,
): Effect.Effect<void, (typeof endpointErrors)[number]["Type"]> {
  return Effect.gen(function* () {
    const origin = request.headers.origin;
    if (origin !== undefined && !(yield* McpAllowedOrigins).has(origin)) {
      return yield* Effect.fail(problem(403, "This MCP endpoint accepts native clients."));
    }
    const protocol = request.headers["mcp-protocol-version"];
    if (protocol !== undefined && !protocols.includes(protocol)) {
      return yield* Effect.fail(problem(400, "The MCP protocol version is unsupported."));
    }
  });
}

/**
 * The view a request after `initialize` may use: the listener's view while the request carries a
 * session ID that this listener signed for the member and that has not expired, and none without
 * one (an empty header is none). Any other session ID gets 404, so that the client starts a new
 * session. A listener without views, such as the agent listener, keeps no sessions and ignores
 * the header.
 */
function sessionView(request: HttpServerRequest.HttpServerRequest) {
  return Effect.gen(function* () {
    const views = yield* McpViews;
    const session = request.headers[sessionHeader];
    if (views === null || !session) return null;
    const member = yield* CurrentMember;
    if (!isSession(views.sessionSecret, session, member.id, Date.now())) {
      return yield* Effect.fail(
        problem(404, "The MCP session is unknown or has expired. Start a new one with initialize."),
      );
    }
    return views.bundle;
  });
}

function receive(request: HttpServerRequest.HttpServerRequest, hidden: ReadonlySet<string>) {
  return Effect.gen(function* () {
    yield* admitted(request);
    if (
      request.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() !== "application/json"
    ) {
      return rpcError(null, -32600, "Use application/json.", 415);
    }
    if (Number(request.headers["content-length"]) > maxWireBytes) {
      return rpcError(null, -32600, "Request exceeds the MCP size limit.", 413);
    }
    const raw = yield* request.arrayBuffer.pipe(
      Effect.mapError(() => problem(400, "The MCP request body could not be read.")),
    );
    if (raw.byteLength > maxWireBytes)
      return rpcError(null, -32600, "Request exceeds the MCP size limit.", 413);
    const parsed = Schema.decodeUnknownResult(Schema.fromJsonString(Schema.Unknown))(
      new TextDecoder().decode(raw),
    );
    if (Result.isFailure(parsed)) return rpcError(null, -32700, "Invalid JSON.", 400);
    const decoded = Schema.decodeUnknownResult(Message)(parsed.success);
    if (Result.isFailure(decoded)) return rpcError(null, -32600, "Invalid JSON-RPC request.", 400);
    const { method, id, params } = decoded.success;
    // MCP Apps is negotiated at initialize: a client that declares it, on a listener with a view,
    // gets a session, and later requests use the view only through that session.
    const views = yield* McpViews;
    const bundle =
      method === "initialize"
        ? (declaresViews(params?.capabilities) && views?.bundle) || null
        : yield* sessionView(request);
    // Without views, as on the agent listener, the view's tools are neither listed nor callable. A
    // view tool the model may call answers as text without the view; one only the view calls is
    // served only to a session that negotiated it.
    const served = (name: string): name is keyof typeof mcpTools => {
      if (!Object.hasOwn(mcpTools, name) || hidden.has(name)) return false;
      const view = mcpTools[name as keyof typeof mcpTools].view;
      return !view || (views !== null && (bundle !== null || view.includes("model")));
    };
    if (id === undefined) {
      return method.startsWith("notifications/")
        ? HttpServerResponse.empty({ status: 202 })
        : rpcError(null, -32600, "A request ID is required.", 400);
    }
    if (method === "initialize") {
      const requested = params?.protocolVersion;
      const protocolVersion =
        typeof requested === "string" && protocols.includes(requested) ? requested : protocols[0];
      const member = yield* CurrentMember;
      const headers: Record<string, string> =
        views && bundle
          ? { [sessionHeader]: issueSession(views.sessionSecret, member.id, Date.now()) }
          : {};
      return jsonResponse(
        id,
        {
          protocolVersion,
          serverInfo: { name: "Subspace API", version: "1.0.0" },
          capabilities: { tools: {}, resources: {}, extensions: viewCapabilities(bundle) },
          instructions: mcpInstructions,
        },
        headers,
      );
    }
    if (method === "ping") return jsonResponse(id, {});
    if (method === "tools/list") {
      const tools = Object.entries(mcpTools)
        .filter(([name]) => served(name))
        .map(([name, { description, inputSchema, annotations, view }]) => ({
          name,
          description,
          inputSchema,
          annotations,
          _meta: view && viewToolMeta(bundle, view),
        }));
      return jsonResponse(id, { tools });
    }
    if (method === "resources/list") return jsonResponse(id, { resources: viewResources(bundle) });
    if (method === "resources/templates/list") return jsonResponse(id, { resourceTemplates: [] });
    if (method === "resources/read") {
      const uri = params?.uri;
      if (typeof uri !== "string") return rpcError(id, -32602, "Name the resource by its uri.");
      const resource = readViewResource(bundle, uri);
      return resource
        ? jsonResponse(id, resource)
        : rpcError(id, -32002, "Resource not found.", 200, { uri });
    }
    if (method !== "tools/call") return rpcError(id, -32601, "Method not found.");
    const input = call(params);
    if (Result.isFailure(input) || !served(input.success.name)) {
      return rpcError(id, -32602, "Unknown tool or invalid arguments.");
    }
    const member = yield* CurrentMember;
    const tool = mcpTools[input.success.name];
    const result = yield* tool
      .call({ ...member, source: "mcp" }, input.success.arguments ?? {})
      .pipe(Effect.result);
    return jsonResponse(
      id,
      Result.isSuccess(result) ? toolResult(result.success) : toolResult(result.failure, true),
    );
  });
}

export const mcpGroup = HttpApiGroup.make("mcp")
  .add(
    HttpApiEndpoint.post("receive", "/mcp", {
      payload: Message,
      success: [Schema.Unknown, HttpApiSchema.NoContent],
      error: endpointErrors,
    }),
    HttpApiEndpoint.get("listen", "/mcp", {
      success: HttpApiSchema.NoContent,
      error: endpointErrors,
    }),
    HttpApiEndpoint.delete("end", "/mcp", {
      success: HttpApiSchema.NoContent,
      error: endpointErrors,
    }),
  )
  .middleware(BearerAuth);

/**
 * GET, which would open a stream this server does not offer, and DELETE, which would end a
 * session: a session keeps no state here to end, so it lasts until it expires. Both answer 405,
 * once the request is admitted and any session ID it carries is valid.
 */
const notAllowed = (request: HttpServerRequest.HttpServerRequest) =>
  Effect.as(
    Effect.andThen(admitted(request), sessionView(request)),
    HttpServerResponse.empty({ status: 405, headers: { Allow: "POST" } }),
  );

const mcpHandlerSet = (
  handlers: import("effect/http-api/HttpApiBuilder").Handlers.FromGroup<typeof mcpGroup>,
  hidden: ReadonlySet<string>,
) =>
  handlers
    .handleRaw("receive", ({ request }) => receive(request, hidden))
    .handleRaw("listen", ({ request }) => notAllowed(request))
    .handleRaw("end", ({ request }) => notAllowed(request));

/** The MCP handlers, without the tools named in `hidden`, which are neither listed nor callable. */
export const mcpHandlersWithout =
  (hidden: ReadonlySet<string>) =>
  (handlers: import("effect/http-api/HttpApiBuilder").Handlers.FromGroup<typeof mcpGroup>) =>
    mcpHandlerSet(handlers, hidden);

export const mcpHandlers = mcpHandlersWithout(new Set());
