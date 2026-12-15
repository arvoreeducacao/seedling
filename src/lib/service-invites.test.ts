import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seedling-service-"));
process.env.SEEDLING_DATA_DIR = dir;
process.env.DATABASE_URL = `file:${path.join(dir, "test.db")}`;
process.env.SEEDLING_SERVICE_KEY = "k".repeat(32);

let service: typeof import("./service-invites");
let dbm: typeof import("./db");

beforeAll(async () => {
  dbm = await import("./db");
  await dbm.ready();
  service = await import("./service-invites");
  await dbm.db.insert(dbm.schema.jobs).values([
    { id: "job1", name: "Backend", challengeIds: ["c1", "c2"], minutes: 60 },
    { id: "old", name: "Old", challengeIds: ["c1"], minutes: 30, archived: true },
  ]);
});

afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

const key = "k".repeat(32);

describe("service key", () => {
  it("takes only the configured bearer key", () => {
    expect(service.hasServiceKey(`Bearer ${key}`)).toBe(true);
    expect(service.hasServiceKey(`Bearer ${"x".repeat(32)}`)).toBe(false);
    expect(service.hasServiceKey(key)).toBe(false);
    expect(service.hasServiceKey(null)).toBe(false);
    expect(service.hasServiceKey("Bearer short", "short")).toBe(false);
  });
});

describe("service invite input", () => {
  it("needs a reference, a name and an email", () => {
    expect(service.parseServiceInvite({ reference: "app:coding", name: " Ana ", email: "Ana@Example.com" })).toEqual({
      reference: "app:coding",
      name: "Ana",
      email: "ana@example.com",
    });
    expect(service.parseServiceInvite({ reference: "a b", name: "Ana", email: "ana@example.com" })).toBeNull();
    expect(service.parseServiceInvite({ reference: "r", name: "", email: "ana@example.com" })).toBeNull();
    expect(service.parseServiceInvite({ reference: "r", name: "Ana", email: "nope" })).toBeNull();
  });
});

describe("service invites", () => {
  it("creates one session per candidate and job, and refreshes the link when asked again", async () => {
    const input = { reference: "app1:coding", name: "Ana", email: "ana@example.com" };
    const first = await service.inviteFromService("job1", input);
    const again = await service.inviteFromService("job1", input);
    expect(first?.link).toMatch(/\/s\/inv_/);
    expect(again?.id).toBe(first?.id);
    expect(again?.link).not.toBe(first?.link);
    expect(await service.inviteFromService("old", input)).toBeNull();
    expect(await service.inviteFromService("missing", input)).toBeNull();
    expect(await service.outcomeForService("job1", first?.id as string)).toEqual({ status: "pending" });
    expect(await service.outcomeForService("other", first?.id as string)).toBeNull();
  });
});

describe("service outcome", () => {
  const base = { startedAt: new Date(0), endedAt: new Date(45 * 60_000), evaluations: [] };

  it("waits while the candidate works", () => {
    expect(service.serviceOutcome({ ...base, status: "running", attempts: [] })).toEqual({ status: "pending" });
    expect(service.serviceOutcome({ ...base, status: "expired", startedAt: null, attempts: [] })).toEqual({ status: "pending" });
  });

  it("grades by the hidden tests until the team evaluates", () => {
    expect(
      service.serviceOutcome({
        ...base,
        status: "submitted",
        attempts: [
          { submittedAt: new Date(1), hiddenPassed: 5, hiddenTotal: 5 },
          { submittedAt: new Date(1), hiddenPassed: 1, hiddenTotal: 3 },
        ],
      }),
    ).toEqual({
      status: "done",
      score: 7.5,
      summary: "6 de 8 testes escondidos passaram; ainda sem avaliação do time.",
      durationSeconds: 2700,
      criteria: [],
      checks: [
        { text: "Problema 1: 5 de 5 testes", passed: true },
        { text: "Problema 2: 1 de 3 testes", passed: false },
      ],
    });
  });

  it("grades by the team evaluation when there is one", () => {
    const outcome = service.serviceOutcome({
      ...base,
      status: "submitted",
      attempts: [{ submittedAt: new Date(1), hiddenPassed: 2, hiddenTotal: 4 }],
      evaluations: [
        { dado: 4, ia: 3, codigo: 3, defesa: 2 },
        { dado: 4, ia: 4, codigo: 3, defesa: 2 },
      ],
    });
    expect(outcome).toMatchObject({
      status: "done",
      score: 7.8,
      criteria: [
        { label: "Leitura do dado", score: 10 },
        { label: "Uso da IA", score: 8.8 },
        { label: "Código", score: 7.5 },
        { label: "Defesa da solução", score: 5 },
      ],
    });
  });

  it("fails a cancelled session", () => {
    expect(service.serviceOutcome({ ...base, status: "cancelled", attempts: [] })).toEqual({
      status: "failed",
      reason: "a entrevista foi cancelada",
    });
  });

  it("waits while the hidden tests of a submitted session are still running", () => {
    expect(
      service.serviceOutcome({ ...base, status: "submitted", attempts: [{ submittedAt: new Date(1), hiddenPassed: null, hiddenTotal: null }] }),
    ).toEqual({ status: "pending" });
    expect(service.serviceOutcome({ ...base, status: "submitted", attempts: [] })).toEqual({ status: "pending" });
  });
});
