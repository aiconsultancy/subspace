import type { Effect } from "effect";
import type { DecisionCommentInput } from "../../decision-comments";
import { onBackend } from "../../db/selected";
import type { Member } from "../../identity";
import {
  type CommentStore,
  type CommentQuery,
  type CommentChange,
  createDecisionCommentWith,
  changeDecisionCommentWith,
  getDecisionCommentWith,
  listDecisionCommentsWith,
} from "./policy";
import { readDecisionCommentsPostgres, writeDecisionCommentsPostgres } from "./postgres";
import { readDecisionCommentsSqlite, writeDecisionCommentsSqlite } from "./sqlite";

function read<A, E>(member: Member, work: (store: CommentStore) => Effect.Effect<A, E>) {
  return onBackend({
    postgres: (db) => readDecisionCommentsPostgres(db, member, work),
    sqlite: (activity) => readDecisionCommentsSqlite(activity, member, work),
  });
}

function write<A, E>(
  member: Member,
  work: (store: CommentStore, actor: Member) => Effect.Effect<A, E>,
) {
  return onBackend({
    postgres: (db) => writeDecisionCommentsPostgres(db, member, work),
    sqlite: (activity) => writeDecisionCommentsSqlite(activity, member, work),
  });
}

export const listDecisionComments = (
  member: Member,
  reference: string,
  query: CommentQuery,
  root?: string,
) => read(member, (store) => listDecisionCommentsWith(store, member, reference, query, root));

export const getDecisionComment = (member: Member, reference: string, id: string) =>
  read(member, (store) => getDecisionCommentWith(store, member, reference, id));

export const createDecisionComment = (
  member: Member,
  reference: string,
  input: typeof DecisionCommentInput.Type,
) => write(member, (store, actor) => createDecisionCommentWith(store, actor, reference, input));

export const changeDecisionComment = (
  member: Member,
  reference: string,
  id: string,
  change: CommentChange,
) =>
  write(member, (store, actor) => changeDecisionCommentWith(store, actor, reference, id, change));
