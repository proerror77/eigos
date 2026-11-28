import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import { test } from 'node:test';
import { createApp } from '../apps/gateway/app.js';
import { readConfig } from '../packages/core/config.js';
import { digest } from '../packages/core/identity.js';
import { decisionRecordInterfaceName } from '../packages/ontology/decision-definition.js';
import {
  itineraryDecisionObservationSource,
  itineraryDecisionObservationType,
  itineraryDecisionPolicyName,
  itineraryDecisionType,
} from '../packages/ontology/itinerary-decisions.js';
import { Access, businessGrants, setGrants } from '../packages/runtime/access.js';
import type { GenericDecisionMemory } from '../packages/runtime/decision-loop.js';
import { Indexing } from '../packages/runtime/indexing.js';
import { Objects } from '../packages/runtime/objects.js';
import { ObservationInterests } from '../packages/runtime/observation-interests.js';
import { OntologyClient } from '../packages/sdk/client.js';
import { fixture, principal } from './fixture.js';
import { calendarAnswer, PlanningFixtureAgent } from './planning-fixture.js';
import { serviceProvider } from './service-fixture.js';

const minutesAfter = (time: string, minutes: number) => new Date(Date.parse(time) + minutes * 60_000).toISOString();

function signHmac(secret: string, ts: string, rawBody: string) {
  return 'sha256=' + createHmac('sha256', secret).update(`${ts}.${rawBody}`).digest('hex');
}

test('EIGOS v52 Wave 2 (P1 + P3): Inbound Webhook + Stream Proxy feed Eigos datasources and drive declarative ItineraryContinuityDecisionPolicy end-to-end', async () => {
  const supplier = serviceProvider();
  const f = await fixture(new PlanningFixtureAgent(), supplier.resolve);
  const reviewer = { ...principal, owner: 'itinerary-continuity-reviewer' };
  const config = readConfig({
    DATABASE_URL: process.env.EIGOS_TEST_DATABASE_URL,
    EIGOS_AUTH_MODE: 'development',
    EIGOS_DEV_TOKEN: 'eigos-wave2-test-token-'.repeat(3),
  });
  const { app } = createApp(config, f.db, f.source, async token => {
    if (token === 'owner-tok') return principal;
    if (token === 'reviewer-tok') return reviewer;
    throw new Error('Unknown identity');
  });
  const server = app.listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const addr = server.address();
    assert.ok(addr && typeof addr !== 'string');
    const baseUrl = `http://127.0.0.1:${addr.port}`;
    const ownerClient = new OntologyClient({ baseUrl, token: 'owner-tok' });
    const reviewerClient = new OntologyClient({ baseUrl, token: 'reviewer-tok' });

    assert(Number(f.model.document.version) >= 52);
    assert.ok(f.model.interfaces.has(decisionRecordInterfaceName));
    assert.ok(f.model.implements('HotelTransferDecision', decisionRecordInterfaceName));
    assert.ok(f.model.implements(itineraryDecisionType, decisionRecordInterfaceName));
    assert.ok(f.model.decisionPolicies.has(itineraryDecisionPolicyName));

    const readGrants = businessGrants(f.model, true);
    const ownerGrants = [
      ...readGrants,
      { resource: 'Eigos/datasource/' + itineraryDecisionObservationSource, permission: 'ingest_source' as const },
      { resource: 'Eigos/listener/' + itineraryDecisionObservationSource, permission: 'ingest_listener' as const },
    ];
    await setGrants(f.db, principal.owner, ownerGrants);
    await setGrants(f.db, reviewer.owner, readGrants);

    const start = new Date(Date.now() + 5 * 86_400_000);
    start.setUTCHours(9, 0, 0, 0);

    // Prepare real calendar-backed SchedulePlans + Scenarios through EIGOS planning workflow (no hotel offer attached).
    async function propose(dayOffset: number, shiftMinutes: number) {
      const from = minutesAfter(start.toISOString(), dayOffset * 1440);
      const date = from.slice(0, 10);
      const planning = {
        title: 'Airport Transfer Handoff',
        start: from,
        end: minutesAfter(from, 240),
        timeZone: 'Asia/Shanghai',
        durationMinutes: 40,
      };
      const task = await f.tasks.submit(principal, { requestId: 'w2-plan-' + date, message: JSON.stringify({ planning }) });
      assert.equal(await f.worker.runOne(), true);
      const waiting = await f.tasks.get(principal, task.id);
      const request = waiting.result as { requestId: string };
      await ownerClient.request('tasks/' + task.id + '/pa-response', {
        requestId: request.requestId,
        response: calendarAnswer(planning),
      });
      assert.equal(await f.worker.runOne(), true);
      const ready = await f.tasks.get(principal, task.id);
      const { plan, scenarioId } = ready.result as { plan: { ref: { type: string; id: string } }; scenarioId: string };
      const prop = ownerClient.scenario(scenarioId);
      const prepared = await prop.evaluate<{ activities: { ref: { type: string; id: string }; revision: number; properties: Record<string, unknown> }[] }>('readSchedulePlan', { plan: plan.ref });
      const [activity] = prepared.activities;
      assert.ok(activity);
      await prop.apply({
        action: 'SaveScheduleActivity',
        requestId: 'w2-edit-' + date,
        input: {
          plan: plan.ref,
          activity: activity.ref,
          revision: activity.revision,
          id: 'meeting',
          name: 'Airport Transfer Handoff',
          start: minutesAfter(from, 60 + shiftMinutes),
          end: minutesAfter(from, 100 + shiftMinutes),
        },
      });
      await prop.inviteReviewers((await prop.inspect()).revision, [reviewer.owner]);
      return { planRef: plan.ref, prop, revClient: reviewerClient.scenario(scenarioId) };
    }

    const day1 = await propose(0, 10);

    // Reviewer inspects -> declarative ItineraryContinuityDecisionPolicy matches with 0 prior lessons!
    const review1 = await day1.revClient.inspectReview<GenericDecisionMemory>();
    assert.ok(review1.decisionMemory);
    assert.equal(review1.decisionMemory.policy, itineraryDecisionPolicyName);
    assert.deepEqual(review1.decisionMemory.prior, []);

    await day1.revClient.approveReview(review1.revision, review1.snapshot, {
      decision: {
        reason: 'Ten-minute buffer should cover terminal handoff.',
        alternative: 'Keep original departure',
        rejectedBecause: 'Tight connection after previous check-out',
        expectedMetrics: { expectedBufferMinutes: 10 },
      },
    });

    const [decision1] = (await ownerClient.query({
      type: itineraryDecisionType,
      from: { object: day1.planRef, link: 'continuityDecisions' },
    })).items;
    assert.ok(decision1);
    assert.equal(decision1.properties.state, 'pending_observation');

    // Polymorphic DecisionRecord Interface query sees the recorded decision!
    const polyDecisions = await ownerClient.query({ type: decisionRecordInterfaceName });
    assert.ok(polyDecisions.items.some(item => item.ref.type === itineraryDecisionType && item.ref.id === decision1.ref.id));

    // Auto-mounted P2 ObservationInterest is waiting on ItineraryContinuityDecisionStateLog!
    const interests = new ObservationInterests(f.db, f.metadata);
    const ownerAccess = await Access.load(f.db, principal);
    const activeInterests = await interests.list(ownerAccess, f.model, { object: decision1.ref });
    assert.equal(activeInterests.items.length, 1);
    assert.equal(activeInterests.items[0]!.status, 'waiting');

    // Merge Day 1 proposal.
    await day1.prop.merge('CommitSchedulePlan', 'w2-merge-day1', review1.revision, { plan: day1.planRef });

    // P1: Register HMAC-SHA256 Inbound Webhook Listener for SyntheticItineraryDecisionObservations.
    const listener = await ownerClient.service<{ id: string; secret: string; endpoint: string }>('create_inbound_listener', {
      datasource: itineraryDecisionObservationSource,
      stream: 'continuity-webhooks',
      authKind: 'hmac_sha256',
      rateLimit: { perMinute: 600, burst: 20 },
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    });
    const observedAt = new Date(Date.parse(String(decision1.properties.approvedAt)) + 60_000).toISOString();
    const obsId = 'obs-eigos-day1';
    const webhookBody = JSON.stringify({
      observedAt,
      rows: [{
        id: obsId,
        decisionId: decision1.ref.id,
        observedAt,
        evidence: 'provider_webhook',
        actualBufferMinutes: 2,
        handoffSucceeded: true,
      }],
    });
    const ts = String(Math.floor(Date.now() / 1000));

    // Bad HMAC rejected with 401.
    const badRes = await fetch(`${baseUrl}${listener.endpoint}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-eigos-delivery-id': 'eigos-obs-bad',
        'x-eigos-timestamp': ts,
        'x-eigos-signature': 'sha256=' + 'a'.repeat(64),
      },
      body: webhookBody,
    });
    assert.equal(badRes.status, 401);

    // Valid signed HMAC webhook -> 202 enqueued -> Indexer commits observation!
    const goodRes = await fetch(`${baseUrl}${listener.endpoint}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-eigos-delivery-id': 'eigos-obs-1',
        'x-eigos-timestamp': ts,
        'x-eigos-signature': signHmac(listener.secret, ts, webhookBody),
      },
      body: webhookBody,
    });
    assert.equal(goodRes.status, 202);
    assert.equal(await new Indexing(f.db, f.metadata).runOne(), true);

    // Transition to ready_for_review -> P2 ObservationInterest wakes & completes!
    const ready = await ownerClient.service<{ revision: number; properties: Record<string, unknown> }>('mark_decision_ready', {
      decision: decision1.ref,
      revision: decision1.revision,
      observation: { type: itineraryDecisionObservationType, id: obsId },
    });
    assert.equal(ready.properties.state, 'ready_for_review');
    await interests.scanCommittedChanges(true);
    await interests.scanOne();
    const afterReady = await interests.list(ownerAccess, f.model, { object: decision1.ref });
    assert.equal(afterReady.items[0]!.status, 'completed');

    // Confirm outcome -> computes bufferDeltaMinutes = -8 via evaluateItineraryDecisionOutcome.
    const verified = await ownerClient.service<{ properties: { state: string; outcome: Record<string, unknown> } }>('confirm_decision_outcome', {
      decision: decision1.ref,
      revision: ready.revision,
      observation: { type: itineraryDecisionObservationType, id: obsId },
      assessment: 'refuted',
      lesson: 'Terminal handoff consumed 8 extra minutes; budget at least 18 minutes buffer.',
      appliesWhen: 'Same Airport Transfer Handoff in Asia/Shanghai',
    });
    assert.equal(verified.properties.state, 'verified');
    assert.deepEqual(verified.properties.outcome.actualMetrics, {
      actualBufferMinutes: 2,
      bufferDeltaMinutes: -8,
      handoffSucceeded: true,
    });

    // Scenario 2: Day 2 review recalls Day 1's verified lesson automatically!
    const day2 = await propose(1, 18);
    const review2 = await day2.revClient.inspectReview<GenericDecisionMemory>();
    assert.equal(review2.decisionMemory?.prior.length, 1);
    const recalled = review2.decisionMemory!.prior[0]!;
    assert.equal(recalled.version, digest(verified.properties.outcome));

    // Adopt the lesson on Day 2 approval.
    await day2.revClient.approveReview(review2.revision, review2.snapshot, {
      decision: {
        reason: 'Increased buffer to 18 minutes per prior observed handoff overrun.',
        alternative: 'Use 10-minute buffer',
        rejectedBecause: 'Previous observation left only 2 minutes margin',
        expectedMetrics: { expectedBufferMinutes: 18 },
        adoptedLesson: { decision: recalled.decision, version: recalled.version },
      },
    });

    // Revoking reviewer's observation read permission blocks CommitSchedulePlan merge!
    await setGrants(f.db, reviewer.owner, readGrants.filter(g => g.resource !== 'Eigos/object/' + itineraryDecisionObservationType));
    await assert.rejects(
      day2.prop.merge('CommitSchedulePlan', 'w2-merge-day2-blocked', review2.revision, { plan: day2.planRef }),
      /requires approval/i,
    );

    // Restoring grant lets CommitSchedulePlan merge cleanly!
    await setGrants(f.db, reviewer.owner, readGrants);
    await day2.prop.merge('CommitSchedulePlan', 'w2-merge-day2-ok', review2.revision, { plan: day2.planRef });

    // Stream Proxy endpoint pushes a second observation batch with automatic monotonic offset.
    const streamRes = await fetch(`${baseUrl}/ingest/streams/Eigos/${itineraryDecisionObservationSource}/continuity-proxy`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer owner-tok' },
      body: JSON.stringify({
        batchId: 'eigos-stream-batch-1',
        observedAt,
        rows: [{
          id: 'obs-eigos-stream',
          decisionId: 'synthetic-placeholder',
          observedAt,
          evidence: 'synthetic',
          actualBufferMinutes: 15,
          handoffSucceeded: true,
        }],
      }),
    });
    assert.equal(streamRes.status, 202);
    const streamReceipt = (await streamRes.json()) as { offset: number; duplicate: boolean };
    assert.equal(streamReceipt.offset, 1);
    assert.equal(streamReceipt.duplicate, false);
  } finally {
    await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
    await f.close();
  }
});
