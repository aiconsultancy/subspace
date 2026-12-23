import { OptionalRelay } from "./crew";
import { Schema } from "effect";
import { Fleet } from "./fleets";
import {
  DateOnly,
  Line,
  Name,
  NullableString,
  PageQuery,
  Paragraph,
  Timestamp,
  Uuid,
} from "./validation";

const FleetFields = {
  fleetId: Schema.NullOr(Uuid),
  fleet: Schema.NullOr(Fleet),
  fleetIds: Schema.optional(Schema.Array(Uuid)),
  effectiveFleetIds: Schema.optional(Schema.Array(Uuid)),
};
export const InitiativeFleetAssignments = Schema.Struct({
  fleetIds: Schema.Array(Uuid).check(Schema.isMaxLength(100)),
  version: Schema.Int.check(Schema.isGreaterThan(0)),
});
const Status = Schema.Literals(["planned", "active", "completed", "canceled"]);
const Channels = Paragraph(8192);
const MemberIds = Schema.Array(Uuid).check(Schema.isMaxLength(500));
const Description = Paragraph(65_536);
export const Version = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 2147483647 }));
export const maxInitiativeAncestorDepth = 5;

export const InitiativeMemberRole = Schema.Literals(["viewer", "contributor"]);
export const InitiativeMember = Schema.Struct({
  userId: Uuid,
  displayName: Name,
  role: InitiativeMemberRole,
});
export const InitiativeMemberPage = Schema.Struct({
  ownerId: Uuid,
  version: Version,
  items: Schema.Array(InitiativeMember),
  nextCursor: NullableString,
});
export const SetInitiativeMember = Schema.Struct({
  role: InitiativeMemberRole,
  version: Version,
}).annotate({ parseOptions: { onExcessProperty: "error" } });
export const InitiativeMemberChange = Schema.Struct({
  initiativeId: Uuid,
  version: Version,
  member: Schema.NullOr(InitiativeMember),
});

const StakeholderFields = {
  name: Name,
  role: Name,
  slackHandle: Schema.NullOr(Line(255)),
  teamsHandle: Schema.NullOr(Line(255)),
  userId: Schema.NullOr(Uuid),
};
export const Stakeholder = Schema.Struct({ id: Uuid, ...StakeholderFields }).annotate({
  identifier: "InitiativeStakeholder",
});
export const NewStakeholder = Schema.Struct({
  ...StakeholderFields,
  slackHandle: Schema.optional(StakeholderFields.slackHandle),
  teamsHandle: Schema.optional(StakeholderFields.teamsHandle),
  userId: Schema.optional(StakeholderFields.userId),
});
export const EditStakeholder = NewStakeholder.mapFields((fields) => ({
  ...fields,
  name: Schema.optional(fields.name),
  role: Schema.optional(fields.role),
}));
export const InitiativeAccess = Schema.Struct({
  role: Schema.NullOr(Schema.Literals(["viewer", "contributor", "owner"])),
  source: Schema.Literals([
    "direct",
    "inherited",
    "owner",
    "fleet",
    "organisationAdmin",
    "organisation",
  ]),
  fromInitiativeId: Schema.NullOr(Uuid),
  canEditWork: Schema.Boolean,
  canManageSettings: Schema.Boolean,
  canManageMembers: Schema.Boolean,
  canTransferOwnership: Schema.Boolean,
});

export const MemberInitiative = Schema.Struct({
  id: Uuid,
  name: Name,
  channels: Channels,
  stakeholders: Schema.Array(Stakeholder),
  access: Schema.optional(InitiativeAccess),
  ...FleetFields,
}).annotate({ identifier: "MemberInitiative" });

export const Initiative = Schema.Struct({
  ...MemberInitiative.fields,
  parentId: Schema.NullOr(Uuid),
  level: Schema.Int,
  path: Schema.Array(Schema.Struct({ id: Uuid, name: Name, archived: Schema.Boolean })),
  childCount: Schema.Int,
  status: Status,
  ownerId: Uuid,
  ownerName: NullableString,
  ownerAvailable: Schema.Boolean,
  targetDate: Schema.NullOr(DateOnly),
  archived: Schema.Boolean,
  ancestorArchived: Schema.Boolean,
  rollUp: Schema.Struct({
    projectCount: Schema.Int,
    completedCount: Schema.Int,
    openHealth: Schema.Struct({
      offTrack: Schema.Int,
      atRisk: Schema.Int,
      onTrack: Schema.Int,
      noUpdate: Schema.Int,
    }),
  }),
  version: Version,
  createdAt: Timestamp,
  updatedAt: Timestamp,
}).annotate({ identifier: "Initiative" });

export const InitiativeDetail = Schema.Struct({
  ...Initiative.fields,
  description: NullableString,
  directProjectCount: Schema.Int,
  today: DateOnly,
}).annotate({ identifier: "InitiativeDetail" });

export const InitiativePage = Schema.Struct({
  items: Schema.Array(Initiative),
  nextCursor: NullableString,
  totalCount: Schema.Int,
  maxLevel: Schema.Int,
  today: DateOnly,
}).annotate({ identifier: "InitiativePage" });

export const InitiativeQuery = Schema.Struct({
  ...PageQuery,
  search: Schema.optional(Paragraph(200)),
  ownerId: Schema.optional(Uuid),
  status: Schema.optional(Status),
  includeArchived: Schema.optional(Schema.Boolean),
  rootId: Schema.optional(Uuid),
  assignable: Schema.optional(Schema.Boolean),
});

export const InitiativeProjectsQuery = Schema.Struct({
  ...PageQuery,
  scope: Schema.optional(Schema.Literals(["all", "direct"])),
});

export const CreateInitiative = Schema.Struct({
  relayedCrew: Schema.optional(Schema.Null),
  name: Name,
  ownerId: Uuid,
  description: Schema.optional(Schema.NullOr(Description)),
  status: Schema.optional(Status),
  targetDate: Schema.optional(Schema.NullOr(DateOnly)),
  parentId: Schema.optional(Schema.NullOr(Uuid)),
  channelConfiguration: Schema.optional(
    Schema.Struct({
      channels: Schema.optional(Channels),
      memberUserIds: Schema.optional(MemberIds),
    }),
  ),
});

export const InitiativeVersion = Schema.Struct({ version: Version, relayedCrew: OptionalRelay });
export const UpdateInitiative = Schema.Struct({
  ...InitiativeVersion.fields,
  name: Schema.optional(Name),
  ownerId: Schema.optional(Uuid),
  description: Schema.optional(Schema.NullOr(Description)),
  status: Schema.optional(Status),
  targetDate: Schema.optional(Schema.NullOr(DateOnly)),
  parentId: Schema.optional(Schema.NullOr(Uuid)),
});
export type InitiativeEdit =
  | typeof UpdateInitiative.Type
  | (typeof InitiativeVersion.Type & { archived: boolean });

export const ChannelChanges = Schema.Struct({
  version: Version,
  channels: Schema.optional(Channels),
  addMemberUserIds: Schema.optional(MemberIds),
  removeMemberUserIds: Schema.optional(MemberIds),
});

export const ChannelConfiguration = Schema.Struct({
  id: Uuid,
  version: Version,
  channels: Channels,
  memberUserIds: MemberIds,
});
