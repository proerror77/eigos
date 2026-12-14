import type { Database, Sql } from '../../runtime/database.js';
import { ensureAccountProviderCredentialsTable } from '../../capabilities/didi/account-credentials.js';
import { ensurePeerA2ATables } from '../../capabilities/peer-a2a/schema.js';

export async function grantVmRuntime(db: Database, role: string, client: Sql) {
  if (!/^[a-z][a-z0-9_]{0,62}$/.test(role)) throw new Error('Invalid runtime role');
  const result = await db.query(
    `SELECT 1 FROM pg_roles WHERE rolname=$1 AND rolcanlogin AND NOT
    (rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls)
    AND NOT pg_has_role(rolname,current_user,'MEMBER')`,
    [role],
    client,
  );
  if (!result.rowCount) throw new Error('Use a separate unprivileged runtime login');
  const s = db.schema,
    grantee = '"' + role + '"';
  const tables = (names: string) =>
    names
      .split(' ')
      .map((name) => s + '.' + name)
      .join(',');
  await ensureAccountProviderCredentialsTable(db, client);
  await ensurePeerA2ATables(db, client);
  await db.query(
    `GRANT USAGE ON SCHEMA ${s} TO ${grantee};
    GRANT INSERT,UPDATE ON ${s}.resource_reservation_changes,${s}.resource_reservations TO ${grantee};
    GRANT INSERT,DELETE ON ${s}.reservation_dispatches TO ${grantee};
    GRANT SELECT ON ALL TABLES IN SCHEMA ${s} TO ${grantee};
    GRANT INSERT,UPDATE ON ${tables('provider_quotas action_write_budgets inbound_listeners inbound_listener_buckets inbound_deliveries inbound_stream_batches time_series_points semantic_index_cursors object_views entity_bindings scenario_evaluation_suites scenario_evaluation_runs component_source_oauth_grants organizations data_connections quarantined_rows pipeline_sync_schedules compute_endpoints compute_invocations ml_training_runs ml_endpoint_model_bindings aifde_apply_outbox candidate_bundles bundle_evaluation_policy solution_installations')} TO ${grantee};
    GRANT USAGE,SELECT ON ALL SEQUENCES IN SCHEMA ${s} TO ${grantee};
    GRANT SELECT,INSERT,UPDATE,DELETE ON ${tables('objects links source_values object_edits object_sets organization_members tasks task_turns pa_requests source_calls external_operations scheduled_actions observation_interests action_effects action_undo_requests index_streams index_transactions materializations materialized_links materialized_objects process_notifications workflows workflow_steps workflow_runs object_rules rule_matches change_subscriptions scenarios scenario_actions scenario_sessions scenario_links scenario_objects scenario_approvals semantic_indexes semantic_vectors provider_budgets provider_concurrency_leases provider_circuit_states compute_callback_receipts function_invocations account_provider_credentials peer_auth_tokens')} TO ${grantee};
    GRANT INSERT ON ${tables('actions action_changes task_inbox_events edit_history link_history change_commits execution_trace machinery_history geometry_blobs entity_binding_history input_snapshots pipeline_definitions pipeline_builds pipeline_row_outcomes lineage_edges candidate_bundle_evaluations ml_model_artifacts ml_prediction_outcomes workflow_revisions workflow_publications')} TO ${grantee};
    REVOKE UPDATE,DELETE,TRUNCATE ON ${s}.ml_model_artifacts,${s}.ml_prediction_outcomes,${s}.workflow_revisions,${s}.workflow_publications FROM ${grantee};
    GRANT INSERT(owner,email_hash,signup_mode,approved_at), UPDATE(approved_at,revoked_at,email_hash,agent_token_hash,signup_mode) ON ${s}.accounts TO ${grantee};
    GRANT UPDATE(redeemed_by) ON ${s}.member_invitations TO ${grantee};
    GRANT INSERT,DELETE ON ${s}.member_sessions TO ${grantee};
    GRANT INSERT,UPDATE(email_hash,email,purpose,applied_at) ON ${s}.account_applications TO ${grantee};`,
    [],
    client,
  );
}
