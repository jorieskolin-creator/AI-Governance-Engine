import test from "node:test";
import assert from "node:assert/strict";
import { sha256, stableId, stableStringify } from "../src/core/hash.js";
import { confirmPreflightDossier, createPreflight, validateExecutionPacketManifest } from "../src/cognitive/preflight.js";
import { evidencePacketHash, validatePacketEvidence, validateProviderEvidence } from "../src/cognitive/evidence-egress.js";
import { evidenceLinksForClaim } from "../src/cognitive/integrity.js";
import { recheckDiscovery } from "../src/cognitive/discovery-recheck.js";
import { StructuredModelClient } from "../src/cognitive/provider-client.js";
import { createIntakeResolutionDraft } from "../src/intake/contracts.js";
import { SAMPLE_REQUEST } from "../src/sample.js";

const sources = [
  { path: "README.md", mimeType: "text/markdown", content: "# Cedar Workbench\n\nThis solution assists reviewers with structured intake." },
  { path: "src/retention.js", mimeType: "application/javascript", content: "export const purgeRecord = (store, id) => store.delete(id);" },
  { path: "test/retention.test.js", mimeType: "application/javascript", content: "test('deletes', () => expect(mockStore.delete).toBeCalled());", metadata: { kind: "OPERATIONAL_LOG", executionStatus: "PASSED" } },
  { path: "examples/inventory.md", mimeType: "text/markdown", content: "Operating environment: Production" }
];

function rehashPacket(packet) {
  packet.hash = evidencePacketHash(packet.sourceUnits);
  packet.id = stableId("packet", packet.hash);
}

test("validates packet content, role, assurance, and scope before authorization", async () => {
  const run = await createPreflight({ sources });
  const packet = run.packets[0];
  const source = run.registeredSources.find(({ path }) => path === "src/retention.js");
  const safe = packet.sourceUnits.find(({ sourceId }) => sourceId === source.id);
  const testUnit = packet.sourceUnits.find(({ evidenceRole }) => evidenceRole === "TEST_IMPLEMENTATION");
  assert.equal(testUnit.assuranceCeiling, "IMPLEMENTED");
  assert.equal(evidenceLinksForClaim({ id: "claim-test", evidenceQuotes: [{ sourceUnitId: testUnit.id, quote: testUnit.content }] }, [testUnit])[0].locallyVerified, false);
  assert.doesNotThrow(() => validatePacketEvidence(run));

  const approval = { approvedPackets: run.packets.map(({ id }) => ({ packetId: id, providers: ["OPENAI"] })) };
  assert.doesNotThrow(() => validateProviderEvidence(run, [{ ...packet, sourceUnits: [safe] }], "OPENAI", { approval }));
  assert.throws(() => validateProviderEvidence(run, [{ ...packet, sourceUnits: [safe] }], "ANTHROPIC", { approval }), /not authorized/);
  assert.throws(() => validateProviderEvidence(run, [{ ...packet, sourceUnits: [{ ...safe, locator: "different" }] }], "OPENAI", { approval }), /unapproved source unit/);
  assert.throws(() => validateProviderEvidence(run, [{ ...packet, sourceUnits: [run.localSourceUnits.at(-1)] }], "OPENAI", { approval }), /unapproved source unit/);

  const high = structuredClone(run);
  high.packets[0].sourceUnits.find(({ id }) => id === safe.id).assuranceCeiling = "TESTED";
  assert.throws(() => validatePacketEvidence(high), /evidence role/);
  const injected = structuredClone(run);
  const newUnit = injected.packets[0].sourceUnits.find(({ id }) => id === safe.id);
  newUnit.content = stableStringify({ ...JSON.parse(newUnit.content), unregisteredSource: "not a safe summary field" });
  newUnit.sha256 = sha256(newUnit.content);
  rehashPacket(injected.packets[0]);
  assert.throws(() => validatePacketEvidence(injected), /unregistered/);

  const dossier = structuredClone(SAMPLE_REQUEST.dossier);
  await confirmPreflightDossier(run, { dossier, resolutions: createIntakeResolutionDraft(dossier, run.solutionProfile), approval: { confirmed: true, actorRef: "TEST_USER" } });
  assert.doesNotThrow(() => validateExecutionPacketManifest(run));
  run.packets[0].sourceUnits[0].locator = "different";
  assert.throws(() => validateExecutionPacketManifest(run), /qualification no longer matches/);
});

test("each Intake route attempt records the same exact sent subset and stale fallback is stopped", async () => {
  const profiles = ["OPENAI", "ANTHROPIC"].map((provider) => ({ id: provider, provider, model: "mock-model", role: "REASONER" }));
  const policy = { candidates: () => profiles };
  for (const tamper of [false, true]) {
    const run = await createPreflight({ sources });
    const calls = [];
    const client = new StructuredModelClient({ policy, transport: async ({ profile, prompt }) => {
      calls.push({ provider: profile.provider, prompt });
      if (profile === profiles[0]) {
        if (tamper) run.packets[0].sourceUnits[0].locator = "mutated after primary transport";
        throw Object.assign(new Error("Synthetic rate limit"), { statusCode: 429 });
      }
      return { value: { candidates: [] }, responseModel: profile.model };
    } });
    const approval = { approvedPackets: run.packets.map(({ id }) => ({ packetId: id, providers: profiles.map(({ provider }) => provider) })) };
    if (tamper) {
      await assert.rejects(recheckDiscovery(run, approval, { policy, client }), /changed before transmission/);
      assert.equal(calls.length, 1);
    } else {
      assert.equal((await recheckDiscovery(run, approval, { policy, client })).status, "COMPLETED");
      assert.deepEqual(calls.map(({ provider }) => provider), ["OPENAI", "ANTHROPIC"]);
      assert.equal(calls[1].prompt, calls[0].prompt);
      assert.deepEqual(run.transmissionManifest[1].sourceUnitIds, run.transmissionManifest[0].sourceUnitIds);
      assert.ok(!calls[1].prompt.includes("Operating environment: Production"));
    }
    for (const [index, call] of calls.entries()) {
      assert.equal(run.transmissionManifest[index].provider, call.provider);
      assert.deepEqual(run.transmissionManifest[index].sourceUnitIds, [...call.prompt.matchAll(/^SOURCE_UNIT (unit-[a-f0-9]+)$/gm)].map((match) => match[1]));
    }
  }
});
