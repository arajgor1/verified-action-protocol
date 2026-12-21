// Strict W3C PROV-JSON structural and referential-integrity validator for tests.
// Follows https://www.w3.org/Submission/prov-json/ (Section 3: Representation of PROV-DM).
import assert from "node:assert/strict";
import { schemaValidator } from "@verified-action-protocol/protocol";
import type { ProvDocument } from "@verified-action-protocol/protocol";

const QNAME_PATTERN = "^([A-Za-z_][A-Za-z0-9_.-]*:[A-Za-z0-9_.-]+|_:[A-Za-z0-9_.-]+)$";

const PROV_SCALAR = {
  anyOf: [
    { type: "string" },
    { type: "number" },
    { type: "boolean" },
    {
      type: "object",
      additionalProperties: false,
      required: ["$", "type"],
      properties: {
        $: { type: "string" },
        type: { type: "string", pattern: QNAME_PATTERN },
      },
    },
  ],
};

const PROV_ATTR_VALUE = {
  anyOf: [PROV_SCALAR, { type: "array", items: PROV_SCALAR }],
};

const PROV_ATTR_MAP = {
  type: "object",
  additionalProperties: PROV_ATTR_VALUE,
};

const PROV_NODE_MAP = {
  type: "object",
  propertyNames: { pattern: QNAME_PATTERN },
  additionalProperties: PROV_ATTR_MAP,
};

const relationMap = (requiredKeys: string[]) => ({
  type: "object",
  propertyNames: { pattern: QNAME_PATTERN },
  additionalProperties: {
    type: "object",
    required: requiredKeys,
    properties: Object.fromEntries(requiredKeys.map((k) => [k, { type: "string", pattern: QNAME_PATTERN }])),
    additionalProperties: PROV_ATTR_VALUE,
  },
});

export const PROV_JSON_SCHEMA: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  required: ["prefix"],
  properties: {
    prefix: {
      type: "object",
      additionalProperties: { type: "string", format: "uri" },
    },
    agent: PROV_NODE_MAP,
    entity: PROV_NODE_MAP,
    activity: PROV_NODE_MAP,
    wasGeneratedBy: relationMap(["prov:entity", "prov:activity"]),
    used: relationMap(["prov:activity", "prov:entity"]),
    wasAssociatedWith: relationMap(["prov:activity", "prov:agent"]),
    wasAttributedTo: relationMap(["prov:entity", "prov:agent"]),
    actedOnBehalfOf: relationMap(["prov:delegate", "prov:responsible"]),
    wasDerivedFrom: relationMap(["prov:generatedEntity", "prov:usedEntity"]),
  },
};

const checkProvSchema = schemaValidator().compileInputSchema(PROV_JSON_SCHEMA);

/** Validates both W3C PROV-JSON schema compliance and referential integrity across all relations. */
export function assertValidProvJson(doc: ProvDocument): void {
  const issues = checkProvSchema(doc);
  assert.deepEqual(issues, [], `PROV-JSON schema validation failed: ${JSON.stringify(issues)}`);

  const agents = new Set(Object.keys(doc.agent ?? {}));
  const entities = new Set(Object.keys(doc.entity ?? {}));
  const activities = new Set(Object.keys(doc.activity ?? {}));

  for (const [id, r] of Object.entries(doc.wasGeneratedBy ?? {})) {
    assert.ok(entities.has(String(r["prov:entity"])), `${id}: unknown entity ${String(r["prov:entity"])}`);
    assert.ok(activities.has(String(r["prov:activity"])), `${id}: unknown activity ${String(r["prov:activity"])}`);
  }
  for (const [id, r] of Object.entries(doc.used ?? {})) {
    assert.ok(activities.has(String(r["prov:activity"])), `${id}: unknown activity ${String(r["prov:activity"])}`);
    assert.ok(entities.has(String(r["prov:entity"])), `${id}: unknown entity ${String(r["prov:entity"])}`);
  }
  for (const [id, r] of Object.entries(doc.wasAssociatedWith ?? {})) {
    assert.ok(activities.has(String(r["prov:activity"])), `${id}: unknown activity ${String(r["prov:activity"])}`);
    assert.ok(agents.has(String(r["prov:agent"])), `${id}: unknown agent ${String(r["prov:agent"])}`);
  }
  for (const [id, r] of Object.entries(doc.wasAttributedTo ?? {})) {
    assert.ok(entities.has(String(r["prov:entity"])), `${id}: unknown entity ${String(r["prov:entity"])}`);
    assert.ok(agents.has(String(r["prov:agent"])), `${id}: unknown agent ${String(r["prov:agent"])}`);
  }
  for (const [id, r] of Object.entries(doc.actedOnBehalfOf ?? {})) {
    assert.ok(agents.has(String(r["prov:delegate"])), `${id}: unknown delegate ${String(r["prov:delegate"])}`);
    assert.ok(agents.has(String(r["prov:responsible"])), `${id}: unknown responsible ${String(r["prov:responsible"])}`);
  }
  for (const [id, r] of Object.entries(doc.wasDerivedFrom ?? {})) {
    assert.ok(entities.has(String(r["prov:generatedEntity"])), `${id}: unknown generatedEntity ${String(r["prov:generatedEntity"])}`);
    assert.ok(entities.has(String(r["prov:usedEntity"])), `${id}: unknown usedEntity ${String(r["prov:usedEntity"])}`);
  }
}
