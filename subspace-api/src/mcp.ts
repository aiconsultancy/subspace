import { ByteSize, Effect, Option, Result, Schema, Semaphore } from "effect";
import { HttpIncomingMessage, HttpServerRequest, HttpServerResponse } from "effect/http";
import { HttpApiEndpoint, HttpApiGroup, HttpApiSchema } from "effect/http-api";
import { MediaImage } from "./media";
import { CurrentMember } from "./identity";
import { McpAllowedOrigins } from "./mcp-access";
import {
  declaresViews,
  McpAppTools,
  McpViews,
  readViewResource,
  ToolText,
  viewCapabilities,
  viewResources,
  viewToolMeta,
} from "./mcp-apps";
import { isSession, newSession, sessionHeader } from "./mcp-sessions";
import { largeUploadTools, maxMcpUploadRequestBytes, maxMcpRequestBytes } from "./mcp-limits";
import { mcpInstructions, mcpTools, ToolName } from "./mcp-tools";
import { largeArgument, matchesLargeArgument } from "./mcp-upload-request";
import { BearerAuth } from "./middleware";
import { endpointErrors, problem } from "./problems";
import { Line } from "./validation";

const protocols = ["2025-11-25", "2025-06-18", "2025-03-26"];
const fileReads: ReadonlySet<typeof ToolName.Type> = new Set([
  "subspace_read_attachment",
  "subspace_read_chat_upload",
  "subspace_read_project_attachment",
]);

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
 * Whether a request may call the view's own tools, those only the view calls, and the headers its
 * response carries. Every client of a listener with the view gets the view itself, which a host
 * that draws none ignores and some hosts draw without declaring MCP Apps. The view's own tools are
 * negotiated at `initialize`: a client that declares MCP Apps gets a session ID, and later
 * requests may call them only while they carry one. A request without one (an empty header is
 * none) may not, and one with an ID this server does not make gets 404, so that the client starts
 * a new session. A listener without views, such as the agent listener, keeps no sessions and
 * ignores the header.
 */
function negotiated(
  request: HttpServerRequest.HttpServerRequest,
  method: string,
  capabilities?: unknown,
) {
  const use = (appTools: boolean, headers: Record<string, string> = {}) => ({ appTools, headers });
  return Effect.gen(function* () {
    const views = yield* McpViews;
    if (views === null) return use(false);
    if (method === "initialize") {
      return declaresViews(capabilities) && views.bundle
        ? use(true, { [sessionHeader]: newSession() })
        : use(false);
    }
    const session = request.headers[sessionHeader];
    if (!session) return use(false);
    if (!isSession(session)) {
      return yield* Effect.fail(
        problem(404, "The MCP session is unknown. Start a new one with initialize."),
      );
    }
    return use(views.bundle !== null);
  });
}

const largeRequestSlots = Semaphore.makeUnsafe(2);

const oversized = () => rpcError(null, -32600, "Request exceeds the MCP size limit.", 413);

function receive(request: HttpServerRequest.HttpServerRequest, hidden: ReadonlySet<string>) {
  return Effect.gen(function* () {
    yield* admitted(request);
    if (
      request.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() !== "application/json"
    ) {
      return rpcError(null, -32600, "Use application/json.", 415);
    }
    const length = Number(request.headers["content-length"]);
    if (length > maxMcpUploadRequestBytes) return oversized();
    if (Number.isSafeInteger(length) && length <= maxMcpRequestBytes)
      return yield* dispatch(request, hidden, maxMcpRequestBytes);

    // Keep a slot for the full lifetime of a potentially large request, including tool dispatch.
    const response = yield* largeRequestSlots.withPermitsIfAvailable(1)(
      dispatch(request, hidden, maxMcpUploadRequestBytes),
    );
    return Option.getOrElse(response, () =>
      rpcError(null, -32600, "Large requests are busy. Try again shortly.", 503).pipe(
        HttpServerResponse.setHeader("Retry-After", "1"),
      ),
    );
  });
}

function dispatch(
  request: HttpServerRequest.HttpServerRequest,
  hidden: ReadonlySet<string>,
  limit: number,
) {
  return Effect.gen(function* () {
    const body = yield* Effect.suspend(() => request.arrayBuffer).pipe(
      Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(limit)),
      Effect.result,
      Effect.timeoutOption("30 seconds"),
    );
    if (Option.isNone(body))
      return rpcError(null, -32600, "The MCP request took too long to read.", 408);
    if (Result.isFailure(body.value)) {
      const { reason } = body.value.failure;
      return reason._tag === "RequestParseError" && reason.reason === "BodyTooLarge"
        ? oversized()
        : yield* Effect.fail(problem(400, "The MCP request body could not be read."));
    }

    const raw = body.value.success;
    if (raw.byteLength > limit) return oversized();
    const large = raw.byteLength > maxMcpRequestBytes;
    const payload = large ? largeArgument(new Uint8Array(raw)) : null;
    if (large && payload === null) return oversized();
    const json = new TextDecoder().decode(raw);
    const parsed = Schema.decodeUnknownResult(Schema.fromJsonString(Schema.Unknown))(json);
    if (Result.isFailure(parsed))
      return large ? oversized() : rpcError(null, -32700, "Invalid JSON.", 400);
    const decoded = Schema.decodeUnknownResult(Message)(parsed.success);
    if (Result.isFailure(decoded))
      return large ? oversized() : rpcError(null, -32600, "Invalid JSON-RPC request.", 400);
    const { method, id, params } = decoded.success;
    if (
      payload !== null &&
      (method !== "tools/call" || !matchesLargeArgument(params?.name, params?.arguments, payload))
    )
      return oversized();
    const views = yield* McpViews;
    const bundle = views?.bundle ?? null;
    const { appTools, headers } = yield* negotiated(request, method, params?.capabilities);
    // Without views, as on the agent listener, the view's tools are neither listed nor callable. A
    // view tool the model may call is served to every client, drawn by a host that can and text
    // for one that cannot; one only the view calls is served only to a session that negotiated it.
    const served = (name: string): name is keyof typeof mcpTools => {
      if (!Object.hasOwn(mcpTools, name) || hidden.has(name)) return false;
      const view = mcpTools[name as keyof typeof mcpTools].view;
      return !view || (views !== null && (view.includes("model") || appTools));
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
    const { name, arguments: args } = input.success;
    const tool = mcpTools[name];
    const result = yield* tool
      .call({ ...member, source: "mcp" }, args ?? {})
      .pipe(Effect.provideService(McpAppTools, appTools), Effect.result);
    const fileTransfer =
      Object.hasOwn(largeUploadTools, name) ||
      fileReads.has(name) ||
      (Result.isSuccess(result) && result.success instanceof MediaImage);
    return jsonResponse(
      id,
      Result.isSuccess(result) ? toolResult(result.success) : toolResult(result.failure, true),
      fileTransfer ? { "Content-Encoding": "identity" } : undefined,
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
      success: HttpApiSchema.Empty(405),
      error: endpointErrors,
    }),
    HttpApiEndpoint.delete("end", "/mcp", {
      success: HttpApiSchema.Empty(405),
      error: endpointErrors,
    }),
  )
  .middleware(BearerAuth);

/**
 * GET, which would open a stream this server does not offer, and DELETE, which would end a
 * session: a session keeps no state here to end. Both answer 405, once the request is admitted
 * and any session ID it carries is one this server makes.
 */
const notAllowed = (request: HttpServerRequest.HttpServerRequest) =>
  Effect.as(
    Effect.andThen(admitted(request), negotiated(request, request.method)),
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
