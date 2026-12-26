import { validateAdminValue } from "@superfunctions/admin";
import { describe, expect, it } from "vitest";
import { sendFnAdminCapability } from "../index.js";

const operation = (id: string) => sendFnAdminCapability.operations.find((candidate) => candidate.id === id)!;
const now = "2026-01-01T00:00:00.000Z";

describe("SendFn email failover in the admin capability", () => {
  it("accepts the failover event as a filter and in the listed deliveries", () => {
    const event = {
      id: "event-1", referenceId: "email-1", referenceType: "email", eventType: "failover", provider: "first",
      providerEventId: null, recipientEmail: "ada@example.com", recipientPhone: null, deviceToken: null,
      metadata: { failureClass: "failover", nextProvider: "second" }, eventTimestamp: now, createdAt: now,
    };
    const { inputSchema, outputSchema } = operation("sendfn.deliveries.list");
    expect(validateAdminValue(inputSchema, { eventType: "failover" })).toEqual([]);
    expect(validateAdminValue(outputSchema, { items: [event], nextCursor: null })).toEqual([]);
    expect(validateAdminValue(outputSchema, { items: [{ ...event, eventType: "unknown" }], nextCursor: null })).not.toEqual([]);
  });

  it("accepts the attempts of a sent email", () => {
    const item = {
      id: "email-1", userId: "user-1", to: "ada@example.com", from: "hello@example.com", subject: "Hi",
      templateId: null, templateData: null, provider: "second", providerMessageId: "message-1", status: "sent",
      attempts: [{ provider: "first", outcome: "failover", errorCode: "DOWN" }, { provider: "second", outcome: "sent" }],
      sentAt: now, deliveredAt: null, bouncedAt: null, complainedAt: null, metadata: {}, createdAt: now, updatedAt: now,
    };
    expect(validateAdminValue(operation("sendfn.messages.send-email").outputSchema, { item })).toEqual([]);
  });
});
