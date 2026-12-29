import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup, type HttpApiBuilder } from "effect/http-api";
import {
  DecideReview,
  RequestReview,
  ReviewPolicy,
  ReviewState,
  SaveReviewDraft,
  SetReviewPolicy,
} from "./core-documents/review";
import { BearerAuth, ValidationErrors, versionedApi } from "./middleware";
import { endpointErrors as error } from "./problems";
import { runDocumentRequest as run } from "./project-documents/records";
import {
  decideReviewWith,
  requestReviewWith,
  reviewPolicyWith,
  reviewStateWith,
  saveReviewDraftWith,
  setReviewPolicyWith,
} from "./stores/documents/review";
import { Ref, Uuid } from "./validation";

const policy = "/document-review-policies/:homeKind/:homeId";
const home = { homeKind: Schema.Literals(["project", "initiative"]), homeId: Uuid };
const document = { reference: Ref };
const requests = "/documents/:reference/review-requests";

export const documentReviewGroup = HttpApiGroup.make("documentReviews")
  .add(
    HttpApiEndpoint.get("getDocumentReviewPolicy", policy, {
      params: home,
      success: ReviewPolicy,
      error,
    }),
    HttpApiEndpoint.put("setDocumentReviewPolicy", policy, {
      params: home,
      payload: SetReviewPolicy,
      success: ReviewPolicy,
      error,
    }),
    HttpApiEndpoint.get("getDocumentReview", requests, {
      params: document,
      success: ReviewState,
      error,
    }),
    HttpApiEndpoint.post("saveDocumentReviewDraft", "/documents/:reference/drafts", {
      params: document,
      payload: SaveReviewDraft,
      success: ReviewState,
      error,
    }),
    HttpApiEndpoint.post("requestDocumentReview", requests, {
      params: document,
      payload: RequestReview,
      success: ReviewState,
      error,
    }),
    HttpApiEndpoint.post("decideDocumentReview", `${requests}/verdicts`, {
      params: document,
      payload: DecideReview,
      success: ReviewState,
      error,
    }),
  )
  .prefix(versionedApi)
  .middleware(BearerAuth)
  .middleware(ValidationErrors);

export const documentReviewHandlers = (
  handles: HttpApiBuilder.Handlers.FromGroup<typeof documentReviewGroup>,
) =>
  handles
    .handle("getDocumentReviewPolicy", ({ params: { homeKind: kind, homeId: id } }) =>
      run((store, member) => reviewPolicyWith(store, member, { kind, id })),
    )
    .handle("setDocumentReviewPolicy", ({ params: { homeKind: kind, homeId: id }, payload }) =>
      run((store, member) => setReviewPolicyWith(store, member, { kind, id }, payload)),
    )
    .handle("getDocumentReview", ({ params }) =>
      run((store, member) => reviewStateWith(store, member, params.reference)),
    )
    .handle("saveDocumentReviewDraft", ({ params, payload }) =>
      run((store, member) => saveReviewDraftWith(store, member, params.reference, payload)),
    )
    .handle("requestDocumentReview", ({ params, payload }) =>
      run((store, member) => requestReviewWith(store, member, params.reference, payload)),
    )
    .handle("decideDocumentReview", ({ params, payload }) =>
      run((store, member) => decideReviewWith(store, member, params.reference, payload)),
    );
