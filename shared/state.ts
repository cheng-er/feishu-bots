import { z } from "zod";
import { errorCodes } from "./errors.ts";
import { G_TRANSFER_RECORD_LIMIT, GTransferRecordSchema } from "./g-transfer.ts";

const id = z.string().min(1).max(128);
const isoTime = z.string().min(1).max(40);
const sha256Hex = z.string().regex(/^[0-9a-f]{64}$/);
export const MAX_INTERRUPT_ATTEMPTS = 3;
export const AppIdSchema = z.string().regex(/^cli_[A-Za-z0-9]{1,60}$/);

export const BindingSchema = z
  .object({
    chatId: id,
    ownerOpenId: id,
    agentId: id,
    boundAt: isoTime,
  })
  .strict();

const StoredBindingSchema = BindingSchema.extend({
  groupStatusAuthorization: z.object({ appId: AppIdSchema, generation: z.int().positive() }).strict().optional(),
});

export const ReplySchema = z
  .object({
    text: z.string().max(60000),
    state: z.enum(["pending", "sent", "failed"]),
    attempts: z.number().int().min(0).max(1000),
    cardsSent: z.number().int().min(0).max(100),
    nextAt: isoTime,
    code: z.string().max(64).nullable(),
    messageId: id.nullable(),
    // F3: what the reply text is. Drives the final status-card view.
    outcome: z.enum(["reply", "interrupted", "error"]).default("reply"),
  })
  .strict();

// F3: one status-card view. endedAt is set only for the final kinds (done, stopped, cancelled, failed).
export const CardViewSchema = z
  .object({
    kind: z.enum(["queued", "thinking", "tool", "writing", "waiting", "done", "stopped", "cancelled", "failed"]),
    endedAt: isoTime.nullable(),
  })
  .strict();

// F3: best-effort status card for one job. shown is the view Feishu last accepted.
export const StatusCardSchema = z
  .object({
    messageId: id.nullable(),
    shown: CardViewSchema.nullable(),
    attempts: z.number().int().min(0).max(10),
    nextAt: isoTime,
    closed: z.boolean(),
    // F4: Feishu card entity id. Non-null means this card streams through cardkit for its whole life.
    cardId: id.nullable().default(null),
  })
  .strict();

// G1: a host-returned uploaded_file reference, frozen before the job is submitted.
export const UploadedFileRefSchema = z
  .object({
    id: id,
    fileName: z.string().min(1).refine(name => Array.from(name).length <= 255),
    mimeType: z.string().min(1).max(128),
    size: z.number().int().nonnegative(),
    path: z.string().min(1).max(4096),
  })
  .strict();

// G1: one inbound attachment attached to a job. The binding snapshot pins the
// generation and app that accepted it; later steps recheck both before any I/O.
export const JobMediaSchema = z
  .object({
    kind: z.enum(["image", "file"]),
    fileKey: z.string().min(1).max(512),
    fileName: z.string().min(1).refine(name => Array.from(name).length <= 255).nullable(),
    appId: z.string().regex(/^cli_[A-Za-z0-9]{1,60}$/),
    binding: BindingSchema,
    stage: z.enum(["queued", "saved", "uploaded"]),
    path: z.string().min(1).max(1024).nullable(),
    savedAt: isoTime.nullable(),
    mimeType: z.string().min(1).max(128).nullable(),
    upload: UploadedFileRefSchema.nullable(),
  })
  .strict()
  .superRefine((media, ctx) => {
    if (media.stage === "queued") {
      if (media.path !== null || media.savedAt !== null || media.mimeType !== null || media.upload !== null) {
        ctx.addIssue({ code: "custom", message: "queued media has no saved file or upload", path: ["stage"] });
      }
      return;
    }
    if (media.path === null || media.savedAt === null || media.mimeType === null) {
      ctx.addIssue({ code: "custom", message: "saved media requires path, savedAt and mimeType", path: ["stage"] });
    }
    if (media.stage === "saved" && media.upload !== null) {
      ctx.addIssue({ code: "custom", message: "saved media has no upload", path: ["upload"] });
    }
    if (media.stage === "uploaded" && media.upload === null) {
      ctx.addIssue({ code: "custom", message: "uploaded media requires an upload reference", path: ["upload"] });
    }
  });

export const JobSchema = z
  .object({
    id,
    chatId: id,
    agentId: id,
    text: z.string().max(12000),
    createdAt: isoTime,
    dispatch: z.enum(["pending", "sending", "sent", "failed"]),
    after: z.object({ epoch: z.string().max(128), seq: z.number().int().min(0) }).strict().nullable(),
    reply: ReplySchema.nullable(),
    card: StatusCardSchema.nullable().default(null),
    // G5: binding generation that created this job. Absent in older state files.
    boundAt: isoTime.nullable().optional(),
    // G5: the App and owner that authorized the job, and the persisted send intent.
    appId: AppIdSchema.optional(),
    ownerOpenId: id.optional(),
    sendStartedAt: isoTime.optional(),
    requestKey: id.optional(), // Roles persist a host key alongside the original Feishu message ID.
    // G5: old-generation started result kept for reconciliation; the cursor
    // and request id stay on the row and are never reused for delivery.
    legacyResult: z.enum(["accepted", "uncertain"]).optional(),
    // G2b: set when a stop command confirmed this job's turn stopped. Optional so older states load.
    stoppedAt: isoTime.optional(),
    // H1: successor intent, predecessor terminal marker and positive host turn evidence.
    interruptOf: id.optional(),
    interruptRequested: z.boolean().optional(),
    interruptAttempts: z.int().min(1).max(MAX_INTERRUPT_ATTEMPTS).optional(),
    supersededBy: z.object({ id, at: isoTime }).strict().optional(),
    turnEnded: z.enum(["completed", "canceled", "failed"]).optional(),
    // G2c: true after the status card's streamed preview was removed following a delivered normal reply.
    previewCollapsed: z.boolean().optional(),
    // G2bc: bounded collapse recovery. attempting may have reached the wire; retry may be repeated; abandoned stops.
    previewCollapseState: z.enum(["attempting", "retry", "abandoned"]).optional(),
    previewCollapseFailures: z.number().int().min(0).max(3).optional(),
    previewCollapseAttempts: z.number().int().min(0).max(3).optional(),
    previewCollapseAt: isoTime.optional(),
    // G1: absent for text messages and for entries written before media support.
    media: JobMediaSchema.nullable().optional(),
  })
  .strict();

// F1: a pending pairing code for one agent. Only the SHA-256 of the canonical code is stored.
export const PairingSchema = z
  .object({
    agentId: id,
    codeHash: sha256Hex,
    createdAt: isoTime,
    expiresAt: isoTime,
  })
  .strict();

// F1: wrong-code attempts per chat. failures holds attempt times inside the current window.
export const PairLockSchema = z
  .object({
    chatId: id,
    failures: z.array(isoTime).max(5),
    lockedUntil: isoTime.nullable(),
  })
  .strict();

// F5: one approval card for one pending Paseo permission request.
export const ApprovalChoiceSchema = z
  .object({
    // "allow" | "deny" | "act:<actionId>" | "opt:<index>"
    id: z.string().min(1).max(64),
    label: z.string().min(1).max(100),
    // PermissionReply sent to Paseo when this choice is clicked.
    reply: z.record(z.string(), z.unknown()),
  })
  .strict();

export const ApprovalSchema = z
  .object({
    id,
    jobId: id,
    chatId: id,
    agentId: id,
    requestId: z.string().min(1).max(256),
    kind: z.enum(["tool", "plan", "question", "other"]),
    title: z.string().max(200),
    body: z.string().max(2000),
    // Empty means the request must be answered in Paseo.
    choices: z.array(ApprovalChoiceSchema).max(5),
    nonce: z.string().regex(/^[0-9a-f]{32}$/),
    state: z.enum(["sending", "open", "answering", "answered", "failed", "elsewhere", "dropped"]),
    chosen: z.string().max(64).nullable(),
    // "retry" means the last submit was rejected and the card shows a retry line.
    note: z.enum(["retry"]).nullable(),
    messageId: id.nullable(),
    attempts: z.number().int().min(0).max(10),
    nextAt: isoTime,
    createdAt: isoTime,
    // G5: binding generation that opened this approval. Absent in older state files.
    boundAt: isoTime.nullable().optional(),
    appId: AppIdSchema.optional(),
    ownerOpenId: id.optional(),
  })
  .strict();

const f6Time = z.iso.datetime();
const uuidV4 = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
// G7: one answered status query. Kept apart from the bounded shared seen ring.
export const GroupStatusReplySchema = z
  .object({
    appId: AppIdSchema,
    messageId: id,
    repliedAt: isoTime,
  })
  .strict();
// The old App floor and binding tombstones are read during G7 migration.
export const GroupStatusAppSchema = z
  .object({
    appId: AppIdSchema,
    since: isoTime.nullable(),
  })
  .strict();
export const GroupStatusBindingKeySchema = z
  .object({
    chatId: id,
    agentId: id,
    ownerOpenId: id,
    boundAt: isoTime,
  })
  .strict();
// G2: one persisted stop intent. The key is (appId, messageId).
export const StopRequestRecordSchema = z
  .object({
    appId: AppIdSchema,
    messageId: id,
    createdAt: isoTime,
  })
  .strict();


export const VerifiedFeishuIdentitySchema = z
  .object({
    appId: AppIdSchema,
    openId: id,
    unionId: id.optional(),
    verifiedAt: f6Time,
  })
  .strict();

export const OwnerUnionSchema = z
  .object({
    appId: AppIdSchema,
    openId: id,
    verifiedAt: f6Time,
    unionId: id,
  })
  .strict();
export type OwnerUnionRecord = z.infer<typeof OwnerUnionSchema>;

export const FeishuIdentityChallengeSchema = z
  .object({
    id: uuidV4,
    appId: AppIdSchema,
    codeHash: sha256Hex,
    createdAt: f6Time,
    expiresAt: f6Time,
  })
  .strict();

export const GroupCreationStateSchema = z.enum([
  "creating", "checking_member", "needs_reconciliation", "bound", "failed", "abandoned",
]);

export const GroupCreationSchema = z
  .object({
    id: uuidV4,
    appId: AppIdSchema,
    agentId: id,
    openId: id,
    name: z.string().min(1).refine(name => Array.from(name).length <= 60),
    uuid: uuidV4,
    chatId: id.nullable(),
    external: z.boolean().nullable(),
    state: GroupCreationStateSchema,
    code: z.enum(errorCodes).nullable(),
    createdAt: f6Time,
    updatedAt: f6Time,
    revision: z.int().positive(),
    createAttempts: z.int().nonnegative(),
    retryNotBefore: f6Time.nullable(),
  })
  .strict()
  .superRefine((operation, ctx) => {
    if (operation.uuid !== operation.id) {
      ctx.addIssue({ code: "custom", message: "uuid must equal id", path: ["uuid"] });
    }
    if (operation.state === "creating" || operation.state === "failed") {
      if (operation.chatId !== null) {
        ctx.addIssue({ code: "custom", message: "chatId must be null in " + operation.state, path: ["chatId"] });
      }
    }
    if (operation.state === "checking_member" || operation.state === "bound") {
      if (operation.chatId === null) {
        ctx.addIssue({ code: "custom", message: "chatId is required in " + operation.state, path: ["chatId"] });
      }
    }
    if (operation.state === "failed" && operation.createAttempts !== 1) {
      ctx.addIssue({ code: "custom", message: "failed is reserved for the initial attempt", path: ["createAttempts"] });
    }
    if (operation.state === "bound" && operation.code !== null) {
      ctx.addIssue({ code: "custom", message: "code must be null in bound", path: ["code"] });
    }
  });

// G4: one declared view snapshot delivered by external card data.
const gAlias = z.string().regex(/^[a-z][a-z0-9-]{0,23}$/);
const gTemplateId = z.string().regex(/^[a-z][a-z0-9-]{0,23}[.][a-z][a-z0-9-]{0,23}$/);
const gToken = z.string().regex(/^[0-9a-f]{32}$/);

export const GCardViewDataSchema = z
  .object({
    key: gAlias,
    sections: z.array(z.object({ key: gAlias, items: z.array(z.string().max(500)).min(1).max(5) }).strict())
      .min(1).max(5),
  })
  .strict();

// G4: one card message per app, binding generation, template and business key.
export const GCardInstanceSchema = z
  .object({
    appId: AppIdSchema,
    templateId: gTemplateId,
    instanceKey: gAlias,
    agentId: id,
    chatId: id,
    boundAt: isoTime,
    ownerOpenId: id,
    messageId: id.nullable(),
    revision: z.number().int().min(0),
    contentVersion: z.number().int().min(0),
    view: gAlias,
    views: z.array(GCardViewDataSchema).max(5),
    hash: sha256Hex.nullable(),
    terminal: z.boolean(),
    token: gToken,
    lastAction: z.object({ id: gAlias, at: isoTime }).strict().nullable(),
    pin: z.enum(["none", "pinned", "unconfirmed", "needs_configuration"]),
    manualUnpinVersion: z.number().int().min(0).nullable(),
    patch: z.enum(["ok", "rejected", "unconfirmed"]),
    notice: z.object({ reason: z.enum(["cardOutdated", "pinUncertain"]), version: z.number().int().min(0) }).strict().nullable(),
    // Last attempted content that is not yet confirmed in the message.
    pending: z.object({
      revision: z.number().int().min(1),
      terminal: z.boolean(),
      views: z.array(GCardViewDataSchema).min(1).max(5),
    }).strict().nullable().optional(),
    updatedAt: isoTime,
  })
  .strict();

// G4: latest approved external data, kept even before the bound person opens a card.
export const GCardDataSchema = z
  .object({
    appId: AppIdSchema,
    templateId: gTemplateId,
    instanceKey: gAlias,
    agentId: id,
    chatId: id,
    boundAt: isoTime,
    revision: z.number().int().min(1),
    terminal: z.boolean(),
    views: z.array(GCardViewDataSchema).min(1).max(5),
    expiresAt: isoTime,
    updatedAt: isoTime,
  })
  .strict();

// G4: pins this plugin created for its own confirmed instances.
export const GCardPinSchema = z
  .object({
    appId: AppIdSchema,
    templateId: gTemplateId,
    agentId: id,
    chatId: id,
    boundAt: isoTime,
    messageId: id,
    at: isoTime,
    // Provenance from the SDK pin list. Optional so records written before the
    // rework still load; deletion requires matching evidence.
    operatorId: id.nullable().optional(),
    operatorIdType: z.string().max(32).nullable().optional(),
    createTime: z.string().max(40).nullable().optional(),
    state: z.enum(["pending", "confirmed", "unknown"]).optional(),
  })
  .strict();

// G4: send intent recorded before the Feishu call so an explicit retry reuses the UUID and body.
export const GCardSendSchema = z
  .object({
    appId: AppIdSchema,
    templateId: gTemplateId,
    instanceKey: gAlias,
    agentId: id,
    chatId: id,
    boundAt: isoTime,
    ownerOpenId: id,
    revision: z.number().int().min(1),
    uuid: z.string().regex(/^g4:[0-9a-f]{40}$/),
    token: gToken,
    // Frozen request evidence; optional for intents written before the rework.
    fingerprint: sha256Hex.optional(),
    card: z.string().max(12288).optional(),
    views: z.array(GCardViewDataSchema).max(5).optional(),
    terminal: z.boolean().optional(),
    at: isoTime,
  })
  .strict();

// G4: business-key version floor retained after data/instance eviction.
export const GCardVersionSchema = z
  .object({
    appId: AppIdSchema,
    templateId: gTemplateId,
    instanceKey: gAlias,
    agentId: id,
    chatId: id,
    boundAt: isoTime,
    revision: z.number().int().min(0),
    sentRevision: z.number().int().min(0),
    updatedAt: isoTime,
  })
  .strict();

// G4: one callback delivery and its settlement.
export const GCardActionRecordSchema = z
  .object({
    appId: AppIdSchema,
    deliveryId: z.string().min(1).max(128),
    fingerprint: sha256Hex,
    messageId: id,
    actionId: gAlias,
    version: z.number().int().min(0),
    state: z.enum(["started", "sent", "rejected", "unknown"]),
    outMessageId: id.nullable(),
    ownerOpenId: id.optional(),
    token: gToken.optional(),
    at: isoTime,
  })
  .strict();

function unique<T>(items: T[], key: (item: T) => string, path: string, ctx: z.RefinementCtx) {
  const keys = new Set<string>();
  for (const item of items) {
    const value = key(item);
    if (keys.has(value)) ctx.addIssue({ code: "custom", message: "duplicate " + path, path: [path] });
    keys.add(value);
  }
}

const roleSlotId = z.string().regex(/^[a-z][a-z0-9-]{0,23}$/);
const roleText60 = z.string().min(1).refine(value => [...value].length <= 60);

// G5: the effective incumbent, its authorization evidence and consumed events.
export const RoleFollowSlotSchema = z
  .object({
    slotId: roleSlotId,
    agentId: id,
    revision: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    updatedAt: isoTime,
  })
  .strict();

export const RoleFollowAuthorizationSchema = z
  .object({
    slotId: roleSlotId,
    appId: AppIdSchema,
    revision: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    chatId: id.optional(),
    ownerOpenId: id.optional(),
    agentId: id.optional(),
    boundAt: isoTime.optional(),
    updatedAt: isoTime,
  })
  .strict();

export const RoleFollowEventSchema = z
  .object({
    key: z.string().min(1).max(320),
    slotId: roleSlotId,
    revision: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    previousAgentId: id.optional(),
    newAgentId: id,
    appId: AppIdSchema.optional(),
    at: isoTime,
  })
  .strict();

export const ROLE_FOLLOW_SUMMARY_MAX_ATTEMPTS = 10;

export const RoleFollowSummarySchema = z
  .object({
    key: z.string().min(1).max(400),
    appId: AppIdSchema,
    chatId: id,
    ownerOpenId: id,
    agentId: id,
    boundAt: isoTime,
    displayName: roleText60,
    count: z.number().int().nonnegative().max(200),
    attempts: z.number().int().nonnegative().max(ROLE_FOLLOW_SUMMARY_MAX_ATTEMPTS),
    nextAt: isoTime,
    createdAt: isoTime,
    status: z.enum(["pending", "sending", "uncertain", "exhausted"]),
  })
  .strict();

export const RoleFollowStateSchema = z
  .object({
    slots: z.array(RoleFollowSlotSchema).max(200).optional(),
    events: z.array(RoleFollowEventSchema).max(1000).optional(),
    authorizations: z.array(RoleFollowAuthorizationSchema).max(200).optional(),
    summaries: z.array(RoleFollowSummarySchema).max(500).optional(),
    bindingGenerations: z.record(id, isoTime).optional(),
    blocked: z.array(z.string().max(400)).max(1000).optional(),
  })
  .strict();

export function emptyRoleFollowState(): RoleFollowState {
  return { slots: [], events: [], authorizations: [], summaries: [] };
}

const bindingLimit = 500;

// Fields added after the first release use .default(...) so older v1 files still load.
// A change that older files cannot satisfy needs a new version literal and a migration.
export const PluginStateSchema = z
  .object({
    version: z.literal(1),
    bindings: z.array(StoredBindingSchema).max(bindingLimit),
    seen: z.array(id).max(1000),
    roleSessions: z.array(z.object({
      chatId: id,
      // Opaque session identifier. Keep the existing v1 length bounds.
      generation: z.string().min(1).max(40),
      active: z.boolean(),
    }).strict()).max(bindingLimit).optional(),
    jobs: z.array(JobSchema).max(200),
    pairings: z.array(PairingSchema).max(50).default([]),
    pairLocks: z.array(PairLockSchema).max(500).default([]),
    approvals: z.array(ApprovalSchema).max(200).default([]),
    f6AppId: AppIdSchema.nullable().default(null),
    verifiedFeishuIdentity: VerifiedFeishuIdentitySchema.nullable().default(null),
    feishuIdentityChallenge: FeishuIdentityChallengeSchema.nullable().default(null),
    groupCreations: z.array(GroupCreationSchema).max(50).default([]),
    gCardInstances: z.array(GCardInstanceSchema).max(200).optional(),
    gCardData: z.array(GCardDataSchema).max(200).optional(),
    gCardPins: z.array(GCardPinSchema).max(200).optional(),
    gCardSends: z.array(GCardSendSchema).max(200).optional(),
    gCardVersions: z.array(GCardVersionSchema).max(1000).optional(),
    gCardActions: z.array(GCardActionRecordSchema).max(200).optional(),
    roleFollow: RoleFollowStateSchema.optional(),
    // G3: transfer requests. Optional (not defaulted) so legacy states parse to their
    // existing shape; consumers treat an absent field as an empty list.
    gTransferRequests: z.array(GTransferRecordSchema).max(G_TRANSFER_RECORD_LIMIT).optional(),
    // Optional so older v1 files load unchanged; readers use `?? []`.
    groupStatusReplies: z.array(GroupStatusReplySchema).max(200).optional(),
    // Legacy fields stay readable for the one-time migration.
    groupStatusApp: GroupStatusAppSchema.optional(),
    groupStatusRevoked: z.array(GroupStatusBindingKeySchema).max(500).optional(),
    groupStatusAppCleared: z.boolean().optional(),
    groupStatusAppAnchor: AppIdSchema.optional(),
    groupStatusAuthorizationGeneration: z.int().nonnegative().optional(),
    stopRequests: z.array(StopRequestRecordSchema).max(200).optional(),
  })
  .strict()
  .superRefine((state, ctx) => {
    unique(state.bindings, b => b.chatId, "bindings", ctx);
    unique(state.bindings, b => b.agentId, "bindings", ctx);
    unique(state.roleSessions ?? [], session => session.chatId, "roleSessions", ctx);
    unique(state.pairings, p => p.agentId, "pairings", ctx);
    unique(state.pairings, p => p.codeHash, "pairings", ctx);
    unique(state.pairLocks, l => l.chatId, "pairLocks", ctx);
    unique(state.approvals, a => a.id, "approvals", ctx);
    unique(state.groupCreations, operation => operation.id, "groupCreations", ctx);
    unique(state.gCardInstances ?? [],
      card => JSON.stringify([card.appId, card.agentId, card.chatId, card.boundAt, card.templateId, card.instanceKey]),
      "gCardInstances", ctx);
    unique(state.gCardData ?? [],
      card => JSON.stringify([card.appId, card.agentId, card.chatId, card.boundAt, card.templateId, card.instanceKey]),
      "gCardData", ctx);
    unique(state.gCardPins ?? [], pin => pin.messageId, "gCardPins", ctx);
    unique(state.gCardSends ?? [], send => send.uuid, "gCardSends", ctx);
    unique(state.gCardVersions ?? [],
      version => JSON.stringify([version.appId, version.agentId, version.chatId, version.boundAt,
        version.templateId, version.instanceKey]), "gCardVersions", ctx);
    unique(state.gCardActions ?? [], action => JSON.stringify([action.appId, action.deliveryId]), "gCardActions", ctx);
    unique(state.roleFollow?.slots ?? [], slot => slot.slotId, "roleFollow", ctx);
    unique(state.roleFollow?.events ?? [], event => event.key, "roleFollow", ctx);
    unique(state.roleFollow?.authorizations ?? [], entry => entry.slotId, "roleFollow", ctx);
    unique(state.roleFollow?.summaries ?? [], entry => entry.key, "roleFollow", ctx);
    unique(state.roleFollow?.blocked ?? [], key => key, "roleFollow", ctx);
    unique(state.groupStatusReplies ?? [], entry => JSON.stringify([entry.appId, entry.messageId]),
      "groupStatusReplies", ctx);
    unique(state.groupStatusRevoked ?? [],
      entry => JSON.stringify([entry.chatId, entry.agentId, entry.ownerOpenId, entry.boundAt]), "groupStatusRevoked", ctx);
    unique(state.stopRequests ?? [], request => JSON.stringify([request.appId, request.messageId]), "stopRequests", ctx);
    const inFlight = state.groupCreations.filter(operation =>
      operation.state === "creating" || operation.state === "checking_member" || operation.state === "needs_reconciliation",
    );
    unique(inFlight, operation => operation.appId, "groupCreations", ctx);
    unique(inFlight, operation => operation.agentId, "groupCreations", ctx);
    unique(inFlight.filter(operation => operation.chatId !== null),
      operation => JSON.stringify([operation.appId, operation.chatId]), "groupCreations", ctx);
    if (state.bindings.length + inFlight.length > bindingLimit) {
      ctx.addIssue({ code: "custom", message: "bindings and in-flight group creations exceed capacity", path: ["bindings"] });
    }
    for (const field of ["verifiedFeishuIdentity", "feishuIdentityChallenge"] as const) {
      const entry = state[field];
      if (entry !== null && entry.appId !== state.f6AppId) {
        ctx.addIssue({ code: "custom", message: "appId must match f6AppId", path: [field, "appId"] });
      }
    }
  });

export type Binding = z.infer<typeof StoredBindingSchema>;
export type Reply = z.infer<typeof ReplySchema>;
export type Job = z.infer<typeof JobSchema>;
export type UploadedFileRef = z.infer<typeof UploadedFileRefSchema>;
export type JobMedia = z.infer<typeof JobMediaSchema>;
export type CardView = z.infer<typeof CardViewSchema>;
export type StatusCard = z.infer<typeof StatusCardSchema>;
export type Pairing = z.infer<typeof PairingSchema>;
export type PairLock = z.infer<typeof PairLockSchema>;
export type ApprovalChoice = z.infer<typeof ApprovalChoiceSchema>;
export type Approval = z.infer<typeof ApprovalSchema>;
export type VerifiedFeishuIdentity = z.infer<typeof VerifiedFeishuIdentitySchema>;
export type FeishuIdentityChallenge = z.infer<typeof FeishuIdentityChallengeSchema>;
export type GroupCreationState = z.infer<typeof GroupCreationStateSchema>;
export type GroupCreation = z.infer<typeof GroupCreationSchema>;
export type GCardViewData = z.infer<typeof GCardViewDataSchema>;
export type GCardInstance = z.infer<typeof GCardInstanceSchema>;
export type GCardData = z.infer<typeof GCardDataSchema>;
export type GCardPin = z.infer<typeof GCardPinSchema>;
export type GCardSend = z.infer<typeof GCardSendSchema>;
export type GCardVersion = z.infer<typeof GCardVersionSchema>;
export type GCardActionRecord = z.infer<typeof GCardActionRecordSchema>;
export type RoleFollowSlot = z.infer<typeof RoleFollowSlotSchema>;
export type RoleFollowAuthorization = z.infer<typeof RoleFollowAuthorizationSchema>;
export type RoleFollowEvent = z.infer<typeof RoleFollowEventSchema>;
export type RoleFollowSummary = z.infer<typeof RoleFollowSummarySchema>;
export type RoleFollowState = z.infer<typeof RoleFollowStateSchema>;
export type GroupStatusReply = z.infer<typeof GroupStatusReplySchema>;
export type GroupStatusApp = z.infer<typeof GroupStatusAppSchema>;
export type GroupStatusBindingKey = z.infer<typeof GroupStatusBindingKeySchema>;
export type StopRequestRecord = z.infer<typeof StopRequestRecordSchema>;
export type PluginState = z.infer<typeof PluginStateSchema>;

export function emptyState(): PluginState {
  return {
    version: 1, bindings: [], seen: [], jobs: [], pairings: [], pairLocks: [], approvals: [],
    f6AppId: null, verifiedFeishuIdentity: null, feishuIdentityChallenge: null, groupCreations: [],
    gCardInstances: [], gCardData: [], gCardPins: [], gCardSends: [], gCardVersions: [], gCardActions: [],
    roleFollow: emptyRoleFollowState(),
    gTransferRequests: [],
    groupStatusReplies: [],
    stopRequests: [],
  };
}
