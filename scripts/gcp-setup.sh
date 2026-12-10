#!/usr/bin/env bash
set -euo pipefail

# Provisions a strictly ₹0 Google Cloud Always-Free setup + Billing Kill-Switch.
# Usage:
#   PROJECT_ID="whatsapp-ai-bridge-$(date +%s | tail -c 5)" \
#   BILLING_ACCOUNT_ID="XXXXXX-XXXXXX-XXXXXX" \
#   ./scripts/gcp-setup.sh

GCLOUD="${GCLOUD:-$HOME/.local/bin/gcloud}"
PROJECT_ID="${PROJECT_ID:?Set PROJECT_ID (e.g. whatsapp-ai-bridge-1234)}"
BILLING_ACCOUNT_ID="${BILLING_ACCOUNT_ID:?Set BILLING_ACCOUNT_ID}"
REGION="${REGION:-us-central1}"
ZONE="${ZONE:-us-central1-a}"
VM_NAME="${VM_NAME:-whatsapp-baileys-vm}"
NETWORK_NAME="${NETWORK_NAME:-whatsapp-ipv6-net}"
SUBNET_NAME="${SUBNET_NAME:-whatsapp-ipv6-subnet}"
BUDGET_CURRENCY="${BUDGET_CURRENCY:-INR}"
BUDGET_AMOUNT="${BUDGET_AMOUNT:-1}" # ₹1 / $0.01 threshold trigger

echo "==> 1. Creating or selecting project: ${PROJECT_ID}"
if ! "$GCLOUD" projects describe "$PROJECT_ID" >/dev/null 2>&1; then
  "$GCLOUD" projects create "$PROJECT_ID" --name="WhatsApp AI Bridge"
fi
"$GCLOUD" config set project "$PROJECT_ID"

echo "==> 2. Linking billing account: ${BILLING_ACCOUNT_ID}"
"$GCLOUD" billing projects link "$PROJECT_ID" --billing-account="$BILLING_ACCOUNT_ID"

echo "==> 3. Enabling only required APIs (Compute, Billing, Budgets, Pub/Sub, Cloud Functions, Cloud Build, Cloud Run, Eventarc)"
"$GCLOUD" services enable \
  compute.googleapis.com \
  cloudbilling.googleapis.com \
  billingbudgets.googleapis.com \
  pubsub.googleapis.com \
  cloudfunctions.googleapis.com \
  run.googleapis.com \
  eventarc.googleapis.com \
  cloudbuild.googleapis.com \
  iap.googleapis.com

echo "==> 4. Creating IPv6-enabled VPC + subnet (Premium Tier for 1 GB/month Always Free egress)"
if ! "$GCLOUD" compute networks describe "$NETWORK_NAME" >/dev/null 2>&1; then
  "$GCLOUD" compute networks create "$NETWORK_NAME" \
    --subnet-mode=custom \
    --enable-ula-internal-ipv6
fi

if ! "$GCLOUD" compute networks subnets describe "$SUBNET_NAME" --region="$REGION" >/dev/null 2>&1; then
  "$GCLOUD" compute networks subnets create "$SUBNET_NAME" \
    --network="$NETWORK_NAME" \
    --region="$REGION" \
    --range="10.10.0.0/24" \
    --stack-type=IPV4_IPV6 \
    --ipv6-access-type=EXTERNAL \
    --enable-private-ip-google-access
fi

echo "==> 5. Creating firewall rules (IAP SSH + optional IPv6 SSH; no public web ports needed)"
if ! "$GCLOUD" compute firewall-rules describe "${NETWORK_NAME}-allow-iap-ssh" >/dev/null 2>&1; then
  "$GCLOUD" compute firewall-rules create "${NETWORK_NAME}-allow-iap-ssh" \
    --network="$NETWORK_NAME" \
    --action=ALLOW \
    --rules=tcp:22 \
    --source-ranges=35.235.240.0/20 \
    --target-tags=whatsapp-bridge
fi

echo "==> 6. Creating Always-Free e2-micro VM (Debian 12, 10GB pd-standard, NO external IPv4, external IPv6)"
if ! "$GCLOUD" compute instances describe "$VM_NAME" --zone="$ZONE" >/dev/null 2>&1; then
  "$GCLOUD" compute instances create "$VM_NAME" \
    --zone="$ZONE" \
    --machine-type=e2-micro \
    --subnet="$SUBNET_NAME" \
    --stack-type=IPV4_IPV6 \
    --ipv6-network-tier=PREMIUM \
    --no-address \
    --image-family=debian-12 \
    --image-project=debian-cloud \
    --boot-disk-type=pd-standard \
    --boot-disk-size=10GB \
    --tags=whatsapp-bridge \
    --metadata=enable-oslogin=TRUE
fi

echo "==> 7. Setting up Pub/Sub + Cloud Run Function billing kill-switch"
TOPIC_NAME="billing-kill-switch"
if ! "$GCLOUD" pubsub topics describe "$TOPIC_NAME" >/dev/null 2>&1; then
  "$GCLOUD" pubsub topics create "$TOPIC_NAME"
fi

SA_NAME="billing-kill-switch-sa"
SA_EMAIL="${SA_NAME}@${PROJECT_ID}.iam.gserviceaccount.com"
if ! "$GCLOUD" iam service-accounts describe "$SA_EMAIL" >/dev/null 2>&1; then
  "$GCLOUD" iam service-accounts create "$SA_NAME" \
    --display-name="GCP Billing Kill-Switch SA"
fi

# Ensure Eventarc & Pub/Sub service agents exist and have permissions for Gen2 Pub/Sub triggers
PROJECT_NUMBER="$("$GCLOUD" projects describe "$PROJECT_ID" --format='value(projectNumber)')"
"$GCLOUD" beta services identity create --service=eventarc.googleapis.com --project="$PROJECT_ID" >/dev/null 2>&1 || true
"$GCLOUD" beta services identity create --service=pubsub.googleapis.com --project="$PROJECT_ID" >/dev/null 2>&1 || true

# Grant Project Billing Manager + Eventarc/Run invoker so the kill-switch can run and detach billing
"$GCLOUD" projects add-iam-policy-binding "$PROJECT_ID" \
  --member="serviceAccount:${SA_EMAIL}" \
  --role="roles/billing.projectManager" >/dev/null
"$GCLOUD" projects add-iam-policy-binding "$PROJECT_ID" \
  --member="serviceAccount:${SA_EMAIL}" \
  --role="roles/run.invoker" >/dev/null
"$GCLOUD" projects add-iam-policy-binding "$PROJECT_ID" \
  --member="serviceAccount:${SA_EMAIL}" \
  --role="roles/eventarc.eventReceiver" >/dev/null
"$GCLOUD" projects add-iam-policy-binding "$PROJECT_ID" \
  --member="serviceAccount:service-${PROJECT_NUMBER}@gcp-sa-pubsub.iam.gserviceaccount.com" \
  --role="roles/iam.serviceAccountTokenCreator" >/dev/null
"$GCLOUD" projects add-iam-policy-binding "$PROJECT_ID" \
  --member="serviceAccount:service-${PROJECT_NUMBER}@gcp-sa-eventarc.iam.gserviceaccount.com" \
  --role="roles/eventarc.serviceAgent" >/dev/null || true

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"

"$GCLOUD" functions deploy billing-kill-switch \
  --gen2 \
  --runtime=nodejs22 \
  --region="$REGION" \
  --source="${REPO_ROOT}/gcp-billing-guardrail" \
  --entry-point=stopBillingOnSpend \
  --trigger-topic="$TOPIC_NAME" \
  --service-account="$SA_EMAIL" \
  --memory=256MB \
  --set-env-vars="GCP_PROJECT=${PROJECT_ID},MAX_ALLOWED_COST=0.01" \
  --quiet

echo "==> 8. Creating ₹1 / \$0.01 Budget Alert wired to Pub/Sub topic ${TOPIC_NAME}"
"$GCLOUD" billing budgets create \
  --billing-account="$BILLING_ACCOUNT_ID" \
  --display-name="Zero-Rupee-Hard-Kill-${PROJECT_ID}" \
  --budget-amount="${BUDGET_AMOUNT}${BUDGET_CURRENCY}" \
  --calendar-period=month \
  --filter-projects="projects/${PROJECT_ID}" \
  --threshold-rule=percent=0.01,basis=current-spend \
  --threshold-rule=percent=0.5,basis=current-spend \
  --threshold-rule=percent=1.0,basis=current-spend \
  --notifications-rule-pubsub-topic="projects/${PROJECT_ID}/topics/${TOPIC_NAME}" || true

echo "==> DONE! VM details:"
"$GCLOUD" compute instances describe "$VM_NAME" --zone="$ZONE" \
  --format="table(name,machineType.basename(),status,networkInterfaces[0].ipv6AccessConfigs[0].externalIpv6,networkInterfaces[0].accessConfigs)"
