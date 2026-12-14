import type { HttpApiTransport, WebhookConnector, CreatedSignalEndpoint, WebhookReceipt } from "../../api/index.js";
import type { WebhookEvent as SdkEvent, WebhookSessionTemplateConfig as SdkTemplateConfig } from "../../src/webhook-types.js";
import type { WebhookEvent, WebhookSessionTemplateConfig } from "../../api/index.js";
declare const api: HttpApiTransport;
declare const sdkEvent: SdkEvent;
declare const sdkConfig: SdkTemplateConfig;
const wireEvent: WebhookEvent = sdkEvent;
const wireConfig: WebhookSessionTemplateConfig = sdkConfig;
const roundTripEvent: SdkEvent = wireEvent;
const roundTripConfig: SdkTemplateConfig = wireConfig;
async function operations() {
    const endpoint: CreatedSignalEndpoint = await api.createSignalEndpoint("session", "ready", { maxUses: 100 });
    await api.listSignalEndpoints(endpoint.sessionId);
    await api.revokeSignalEndpoint(endpoint.endpointId);
    const connector: WebhookConnector = await api.createWebhookConnector({ label: "Webhook", provider: "github",
        source: { repositoryId: "1" }, auth: { mode: "github-hmac-sha256", secretRef: "REFERENCE" } });
    await api.listWebhookConnectors();
    await api.updateWebhookConnector(connector.id, { expectedRevision: connector.revision, state: "disabled" });
    await api.revokeWebhookConnector(connector.id);
    const template = await api.createWebhookSessionTemplate({ label: "Template", source: { repositoryId: "1" },
        config: roundTripConfig, prompt: { instruction: "Review", fields: ["title"] } });
    await api.listWebhookSessionTemplates();
    await api.updateWebhookSessionTemplate(template.id, { expectedRevision: template.revision, label: "Updated" });
    await api.revokeWebhookSessionTemplate(template.id);
    const binding = await api.createWebhookBinding({ label: "Binding", connectorId: connector.id, filters: {},
        action: { type: "create_session", templateId: template.id } });
    await api.listWebhookBindings();
    await api.updateWebhookBinding(binding.id, { expectedRevision: binding.revision, state: "disabled" });
    await api.revokeWebhookBinding(binding.id);
    await api.testWebhookBinding(binding.id, { event: roundTripEvent });
    const receipts: WebhookReceipt[] = await api.listWebhookReceipts();
    await api.getWebhookReceipt(receipts[0].receiptId);
    await api.replayWebhookReceipt(receipts[0].receiptId, { confirmed: true });
    const metrics = await api.getWebhookMetrics();
    await api.updateWebhookRetentionPolicy({ expectedRevision: metrics.retention.policy.revision,
        receiptRetentionDays: 30, replayRetentionDays: 7 });
    // @ts-expect-error Webhook methods must not fall through the legacy any index signature.
    await api.createSignalEndpoint("session", "ready", { maxUses: "unbounded" });
    // @ts-expect-error Resource revisions are numeric wire contracts.
    await api.updateWebhookBinding(binding.id, { expectedRevision: "stale" });
    // @ts-expect-error A metadata endpoint list never contains the one-time token.
    (await api.listSignalEndpoints("session"))[0].token;
}
void operations;
