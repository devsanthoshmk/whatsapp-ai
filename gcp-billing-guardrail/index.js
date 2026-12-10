import functions from '@google-cloud/functions-framework';
import { GoogleAuth } from 'google-auth-library';

const PROJECT_ID = process.env.GCP_PROJECT || process.env.GOOGLE_CLOUD_PROJECT;
const MAX_ALLOWED_COST = Number(process.env.MAX_ALLOWED_COST ?? '0.01');

const auth = new GoogleAuth({
  scopes: ['https://www.googleapis.com/auth/cloud-billing', 'https://www.googleapis.com/auth/cloud-platform'],
});

/**
 * Pub/Sub Cloud Function triggered by Google Cloud Billing Budget alerts.
 * If actual cost (or alertThresholdExceeded when configured on actual spend) exceeds
 * MAX_ALLOWED_COST (default 0.01), immediately detaches billing from the project.
 */
functions.cloudEvent('stopBillingOnSpend', async (cloudEvent) => {
  const b64 = cloudEvent?.data?.message?.data;
  if (!b64) {
    console.log('No Pub/Sub message data received; ignoring.');
    return;
  }

  const payload = JSON.parse(Buffer.from(b64, 'base64').toString('utf8'));
  const costAmount = Number(payload.costAmount ?? 0);
  const budgetAmount = Number(payload.budgetAmount ?? 0);
  const alertThresholdExceeded = Number(payload.alertThresholdExceeded ?? 0);
  const costIntervalStart = payload.costIntervalStart ?? 'unknown';

  console.log(
    JSON.stringify({
      projectId: PROJECT_ID,
      costAmount,
      budgetAmount,
      alertThresholdExceeded,
      currencyCode: payload.currencyCode,
      costIntervalStart,
    }),
  );

  // Only kill billing when actual incurred cost exceeds MAX_ALLOWED_COST (e.g. > 0.01)
  if (costAmount <= MAX_ALLOWED_COST) {
    console.log(`Actual cost ${costAmount} <= ${MAX_ALLOWED_COST}; keeping billing active.`);
    return;
  }

  if (!PROJECT_ID) {
    throw new Error('Missing GCP_PROJECT / GOOGLE_CLOUD_PROJECT env var');
  }

  const client = await auth.getClient();
  const billingUrl = `https://cloudbilling.googleapis.com/v1/projects/${PROJECT_ID}/billingInfo`;

  const currentRes = await client.request({ url: billingUrl, method: 'GET' });
  if (!currentRes.data?.billingEnabled) {
    console.log(`Billing already disabled for ${PROJECT_ID}`);
    return;
  }

  console.warn(`ALERT: costAmount=${costAmount} > ${MAX_ALLOWED_COST}. Disabling billing on ${PROJECT_ID}!`);
  await client.request({
    url: billingUrl,
    method: 'PUT',
    data: { billingAccountName: '' },
  });
  console.warn(`Successfully disabled billing on ${PROJECT_ID}.`);
});
