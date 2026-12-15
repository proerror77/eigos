# Tokyo Production Runbook: `eigos-ml-compute` over Cloudflare Tunnel & `agentgateway`

This runbook deploys the standalone stateless multi-model EIGOS ML compute service (`eigos-multileg-replan-ranker` and `eigos-peer-dinner-ranker`) on the Tokyo ECS origin and exposes it exclusively over HTTPS at `https://compute.eigos.mandonothing.com` through Cloudflare WAF / IP allowlist, Cloudflare Tunnel, and local `agentgateway` (zero additional ports or tunnels).

## Traffic & Security Boundary

```text
EIGOS Gateway / Worker (Foundry ComputeRegistry)
  │  Authorization: Bearer <secretRef: eigos_ml_compute_token>
  │  x-mdn-model-artifact-digest: <pinned sha256>
  ▼
Cloudflare Edge (TLS + WAF / Tokyo origin egress IP allowlist; optional mTLS / Origin Rule)
  │  hostname: compute.eigos.mandonothing.com
  ▼
Cloudflare Tunnel (cloudflared on Tokyo origin)
  │  http://127.0.0.1:13212
  ▼
agentgateway (127.0.0.1:13212, hostnames: [compute.eigos.mandonothing.com])
  │  http://127.0.0.1:3271
  ▼
eigos-ml-compute.service (127.0.0.1:3271, loopback-only, read-only /var/lib/eigos/ml-artifacts)
```

- **Loopback only**: `eigos-ml-compute.service` binds strictly to `127.0.0.1:3271` with systemd `IPAddressDeny=any` + `IPAddressAllow=localhost`.
- **Immutable artifacts**: `/var/lib/eigos/ml-artifacts/` is mounted read-only inside the service unit (`ProtectSystem=strict`, `ReadOnlyPaths=/var/lib/eigos/ml-artifacts`). The `/reload` handler enforces `fs.realpathSync` containment inside `EIGOS_ML_ARTIFACT_DIR` and fail-closed SHA-256 verification before atomically swapping the active model reference.
- **Multi-model single-process routing (`127.0.0.1:3271`)**: Both `eigos-multileg-replan-ranker` (`/v1/models/multileg-replan-ranker/{predict,reload,healthz}`) and `eigos-peer-dinner-ranker` (`/v1/models/peer-dinner-ranker/{predict,reload,healthz}`) share the single `eigos-ml-compute.service` process, single-header `Authorization: Bearer <secretRef: eigos_ml_compute_token>`, and `https://compute.eigos.mandonothing.com` Cloudflare Tunnel with independent immutable artifact slots and zero cross-model reload interference. `GET /healthz` preserves backward-compatible top-level fields and exposes a per-model `models` digest map (and accepts `?model=peer-dinner-ranker` or `?model=multileg-replan-ranker`).
- **Constant-time auth**: Every `/predict` and `/reload` call requires `Authorization: Bearer <EIGOS_ML_COMPUTE_TOKEN>` verified via `crypto.timingSafeEqual`.

---

## 1. Prepare Immutable Artifact Directory & Train Initial Artifact (`v1.0.0`)

On a trusted build host (or during release packaging), train and verify the immutable artifact:

```sh
npx tsx scripts/ml/train-replan-ranker.ts \
  --out /tmp/replan-ranker-v1.0.0.json \
  --version 1.0.0 \
  --seed 42 \
  --l2 0.1
```

Record the printed `artifactDigest` (64-char lowercase hex SHA-256) and `featureSpecDigest`.

On the Tokyo origin, create the read-only artifact directory and install the artifact atomically:

```sh
sudo install -d -o root -g eigos -m 0750 /var/lib/eigos/ml-artifacts
sudo install -o root -g eigos -m 0640 /tmp/replan-ranker-v1.0.0.json \
  /var/lib/eigos/ml-artifacts/replan-ranker-v1.0.0.json
```

---

## 2. Generate Bearer Token, Configure `/etc/eigos/ml-compute.env`, & Seal `secretRef`

Generate a 32-byte random Bearer token (keep out of git and logs):

```sh
ML_COMPUTE_TOKEN="$(openssl rand -hex 32)"
```

Write `/etc/eigos/ml-compute.env` (replace `<V1_0_0_SHA256>` with the exact `artifactDigest` printed in step 1):

```sh
sudo install -d -o root -g eigos -m 0750 /etc/eigos
sudo tee /etc/eigos/ml-compute.env >/dev/null <<EOF
EIGOS_ML_COMPUTE_HOST=127.0.0.1
EIGOS_ML_COMPUTE_PORT=3271
EIGOS_ML_ARTIFACT_DIR=/var/lib/eigos/ml-artifacts
EIGOS_ML_ARTIFACT_PATH=/var/lib/eigos/ml-artifacts/replan-ranker-v1.0.0.json
EIGOS_ML_ARTIFACT_DIGEST=<V1_0_0_SHA256>
# Optional startup preload for Peer A2A dinner ranker (also hot-loadable via POST /v1/models/peer-dinner-ranker/reload):
# EIGOS_PEER_DINNER_ARTIFACT_PATH=/var/lib/eigos/ml-artifacts/peer-dinner-ranker-v1.0.0.json
# EIGOS_PEER_DINNER_ARTIFACT_DIGEST=<PEER_V1_0_0_SHA256>
EIGOS_ML_COMPUTE_TOKEN=${ML_COMPUTE_TOKEN}
EOF
sudo chown root:eigos /etc/eigos/ml-compute.env
sudo chmod 0640 /etc/eigos/ml-compute.env
```

Seal `eigos_ml_compute_token` into the Foundry component/source secret bundle so EIGOS `ComputeRegistry` resolves `secretRef: "eigos_ml_compute_token"` without storing plaintext tokens in PostgreSQL:

```sh
# Merge into the existing source secrets JSON (include any existing secrets alongside eigos_ml_compute_token)
printf '{"eigos_ml_compute_token":"%s"}\n' "${ML_COMPUTE_TOKEN}" \
  | npx tsx scripts/seal-component-source-secrets.ts /etc/eigos/source-secrets.key \
  > /tmp/sealed-source-secrets.json
```

Install the sealed secret bundle at your host's configured `EIGOS_COMPONENT_SOURCE_SECRETS_FILE` path (mode `0640`, `root:eigos`), then shred `/tmp/sealed-source-secrets.json` and unset `ML_COMPUTE_TOKEN`.

---

## 3. Install and Start `eigos-ml-compute.service`

Note on installed path:
- VM release archives installed with `deploy/vm/install.mjs` place the compiled entrypoint at `/opt/eigos/current/apps/compute-ml/main.js` (matching `deploy/vm/eigos-ml-compute.service`).
- If running directly from a built repository checkout on the host, adjust `ExecStart` to `/usr/bin/node /opt/eigos/current/dist/apps/compute-ml/main.js`.

```sh
sudo install -o root -g root -m 0644 deploy/vm/eigos-ml-compute.service \
  /etc/systemd/system/eigos-ml-compute.service
sudo systemctl daemon-reload
sudo systemctl enable --now eigos-ml-compute.service
sudo systemctl status eigos-ml-compute.service --no-pager
```

Verify loopback binding and local health:

```sh
ss -ltn | grep 3271
curl -sS -i http://127.0.0.1:3271/healthz
```

Confirm HTTP `200`, header `x-mdn-active-model-digest: <V1_0_0_SHA256>`, and JSON body `activeArtifactDigest` matching `<V1_0_0_SHA256>`.

---

## 4. Add `agentgateway` Route for `compute.eigos.mandonothing.com`

Append the dedicated compute route to `/etc/eigos-agentgateway/config.yaml` under `routes:` (preserving existing `eigos-feishu-beta-review` and `eigos-gateway` routes):

```yaml
  - name: eigos-ml-compute
    gateways: [eigos]
    hostnames: [compute.eigos.mandonothing.com]
    backends:
      - host: 127.0.0.1:3271
```

Validate before reloading `agentgateway`:

```sh
sudo /opt/eigos-agentgateway/v1.7.0/agentgateway --validate-only \
  -f /etc/eigos-agentgateway/config.yaml
curl -sS -i -H 'Host: compute.eigos.mandonothing.com' http://127.0.0.1:13212/healthz
```

---

## 5. Configure Cloudflare Tunnel & Edge Perimeter Security

1. **Cloudflare Tunnel ingress rule** (save current tunnel config privately first as rollback input):
   Add an ingress rule **before** the catch-all `http_status:404` rule:
   ```yaml
   - hostname: compute.eigos.mandonothing.com
     service: http://127.0.0.1:13212
   ```
   Create the matching proxied CNAME DNS record `compute.eigos.mandonothing.com` pointing to `<TUNNEL_ID>.cfargotunnel.com`.
2. **Cloudflare WAF / IP Allowlist + Single-Header Bearer Auth**:
   - Create a Cloudflare WAF Custom Rule for `http.host eq "compute.eigos.mandonothing.com"` that **allows only** the Tokyo EIGOS VM egress IP(s) (and optionally enforces Cloudflare mTLS / Origin Rule) and blocks all other source IPs with `403`.
   - Rely on the mandatory single-header `Authorization: Bearer <secretRef: eigos_ml_compute_token>` enforced in constant time by `apps/compute-ml` for every `/predict` and `/reload` call.
   - > **WARNING — Do NOT enable Cloudflare Access Service Token policy (`CF-Access-Client-Id` + `CF-Access-Client-Secret`) on `compute.eigos.mandonothing.com`:**
     > `MDN-Foundry v0.20.0` `ComputeRegistry.resolveEndpointAuthHeaders` emits a **single** configured auth header (`Authorization: Bearer <secretRef>`) and rejects HTTP `3xx` redirects. Enabling a Cloudflare Access dual-header Service Token policy on this hostname will cause Cloudflare Edge to reject Foundry `invoke` / `reloadUrl` / `healthUrl` calls with `302` / `403` until upstream Foundry adds multi-header endpoint authentication.

---

## 6. Post-Deploy Verification & Lock-Free Hot-Reload (`v1.0.0` → `v1.1.0`)

Verify auth fail-closed (`401`) and public health (`200`):

```sh
# Must return 401 Unauthorized without Bearer token
curl -sS -o /dev/null -w '%{http_code}\n' -X POST \
  -H 'Content-Type: application/json' \
  -d '{}' \
  http://127.0.0.1:3271/v1/models/multileg-replan-ranker/predict

# Must return 200 with x-mdn-active-model-digest
curl -sS -i http://127.0.0.1:3271/healthz
```

When promoting a retrained artifact (`v1.1.0`) via MDN-Foundry v0.20.0 PR B lock-free two-phase cutover (`reloadUrl` → `healthUrl` → atomic `bind_endpoint_model`):

1. Stage the new immutable artifact atomically into `/var/lib/eigos/ml-artifacts/replan-ranker-v1.1.0.json` (mode `0640`, `root:eigos`).
2. Update `EIGOS_ML_ARTIFACT_PATH` and `EIGOS_ML_ARTIFACT_DIGEST` in `/etc/eigos/ml-compute.env` so future service restarts boot directly into `v1.1.0`.
3. Trigger `/reload` (or let Foundry PR B `bind_endpoint_model` invoke `reloadUrl` and verify `healthUrl` automatically):
   ```sh
   curl -sS -i -X POST \
     -H "Authorization: Bearer ${ML_COMPUTE_TOKEN}" \
     -H 'Content-Type: application/json' \
     -d '{
       "artifactUri": "file:///var/lib/eigos/ml-artifacts/replan-ranker-v1.1.0.json",
       "artifactDigest": "<V1_1_0_SHA256>",
       "modelName": "eigos-multileg-replan-ranker",
       "modelVersion": "1.1.0",
       "transition": "promote",
       "idempotencyKey": "promote-v1-1-0"
     }' \
     http://127.0.0.1:3271/v1/models/multileg-replan-ranker/reload
   ```
4. Confirm `/reload` returns HTTP `200` with `activeArtifactDigest == <V1_1_0_SHA256>` and `/healthz` emits `x-mdn-active-model-digest: <V1_1_0_SHA256>`.
5. On any integrity mismatch, path escape, or schema error, `/reload` returns `400`/`403`/`409` and leaves `v1.0.0` actively serving with zero downtime.

---

## 7. Multi-Model Coexistence: `eigos-peer-dinner-ranker` (Cross-User Peer A2A)

`eigos-peer-dinner-ranker` reuses the exact same `https://compute.eigos.mandonothing.com` tunnel, `127.0.0.1:3271` listener, `/var/lib/eigos/ml-artifacts` directory, and `secretRef: "eigos_ml_compute_token"` (single-header Bearer auth):

| Route | Purpose |
| --- | --- |
| `POST /v1/models/peer-dinner-ranker/predict` | Scores strictly 10 anonymized aggregate dinner features (`zero PSP`); stamps `x-mdn-served-model-digest` |
| `POST /v1/models/peer-dinner-ranker/reload` | Verifies SHA-256 + `realpathSync` containment and swaps only the `peer-dinner-ranker` slot (never touches `multileg-replan-ranker`) |
| `GET /v1/models/peer-dinner-ranker/healthz` | Per-model health endpoint returning `x-mdn-active-model-digest` for Foundry `requireVerifiedReload: true` |

Train, bootstrap, retrain from real `org:peer_dinner_ml` outcomes, or roll back via:

```sh
npx tsx scripts/ml/train-peer-dinner-ranker.ts --out /var/lib/eigos/ml-artifacts/peer-dinner-ranker-v1.0.0.json --version 1.0.0
npx tsx scripts/ml/bootstrap-peer-dinner-ml-loop.ts bootstrap --gateway https://eigos.mandonothing.com --artifact-dir /var/lib/eigos/ml-artifacts
npx tsx scripts/ml/bootstrap-peer-dinner-ml-loop.ts retrain --gateway https://eigos.mandonothing.com --artifact-dir /var/lib/eigos/ml-artifacts --version 1.1.0
npx tsx scripts/ml/bootstrap-peer-dinner-ml-loop.ts rollback --gateway https://eigos.mandonothing.com
```
