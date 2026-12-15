import { timingSafeEqual } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import { hashToken, newToken } from "@/lib/crypto";
import { db, ready, schema } from "@/lib/db";
import { env } from "@/lib/env";
import { average, criteria } from "@/lib/evaluation";
import { createInvite, inviteExpiry, inviteUrl } from "@/lib/sessions";

export const SERVICE_INVITE_DAYS = 7;

export type ServiceInvite = { reference: string; name: string; email: string };

export type ServiceOutcome =
  | { status: "pending" }
  | { status: "failed"; reason: string }
  | {
      status: "done";
      score: number;
      summary: string;
      durationSeconds: number | null;
      criteria: { label: string; score: number }[];
      checks: { text: string; passed: boolean }[];
    };

const criterionLabels: Record<string, string> = {
  dado: "Leitura do dado",
  ia: "Uso da IA",
  codigo: "Código",
  defesa: "Defesa da solução",
};

export function hasServiceKey(header: string | null, key: string = env.serviceKey) {
  const provided = header?.startsWith("Bearer ") ? header.slice("Bearer ".length) : "";
  if (!(key.length >= 32 && provided)) return false;
  const a = Buffer.from(provided);
  const b = Buffer.from(key);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function parseServiceInvite(body: unknown): ServiceInvite | null {
  if (!body || typeof body !== "object") return null;
  const input = body as Record<string, unknown>;
  const reference = typeof input.reference === "string" ? input.reference.trim() : "";
  const name = typeof input.name === "string" ? input.name.trim() : "";
  const email = typeof input.email === "string" ? input.email.trim().toLowerCase() : "";
  if (!/^[\w:-]{1,100}$/.test(reference)) return null;
  if (!name || name.length > 120) return null;
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 320) return null;
  return { reference, name, email };
}

const round1 = (value: number) => Math.round(value * 10) / 10;
const decimal = (value: number) => String(value).replace(".", ",");

export function serviceOutcome(input: {
  status: string;
  startedAt: Date | null;
  endedAt: Date | null;
  attempts: { submittedAt: Date | null; hiddenPassed: number | null; hiddenTotal: number | null }[];
  evaluations: Record<string, number>[];
}): ServiceOutcome {
  if (input.status === "cancelled") return { status: "failed", reason: "a entrevista foi cancelada" };
  if (input.status !== "submitted" && input.status !== "expired") return { status: "pending" };
  if (input.status === "expired" && !input.startedAt) return { status: "pending" };
  if (input.attempts.some((a) => a.submittedAt && a.hiddenTotal === null)) return { status: "pending" };
  const graded = input.attempts.filter((a) => a.hiddenTotal !== null && a.hiddenTotal > 0);
  const passed = graded.reduce((sum, a) => sum + (a.hiddenPassed ?? 0), 0);
  const total = graded.reduce((sum, a) => sum + (a.hiddenTotal ?? 0), 0);
  const perCriterion = criteria
    .map((c) => {
      const values = input.evaluations.map((e) => e[c.key] ?? 0).filter((v) => v > 0);
      return values.length ? { label: criterionLabels[c.key] ?? c.key, score: round1((values.reduce((a, b) => a + b, 0) / values.length) * 2.5) } : null;
    })
    .filter((c): c is { label: string; score: number } => c !== null);
  const evaluated = input.evaluations.map(average).filter((v) => v > 0);
  let score: number;
  if (evaluated.length) score = round1((evaluated.reduce((a, b) => a + b, 0) / evaluated.length) * 2.5);
  else if (total > 0) score = round1((passed / total) * 10);
  else return { status: "pending" };
  const summary = [
    total > 0 ? `${passed} de ${total} testes escondidos passaram` : null,
    evaluated.length ? `avaliação do time com nota ${decimal(score)}` : "ainda sem avaliação do time",
  ]
    .filter(Boolean)
    .join("; ");
  const seconds =
    input.startedAt && input.endedAt ? Math.max(0, Math.round((input.endedAt.getTime() - input.startedAt.getTime()) / 1000)) : null;
  return {
    status: "done",
    score: Math.min(10, score),
    summary: `${summary.charAt(0).toUpperCase()}${summary.slice(1)}.`,
    durationSeconds: seconds,
    criteria: perCriterion,
    checks: graded.map((a, index) => ({
      text: `Problema ${index + 1}: ${a.hiddenPassed ?? 0} de ${a.hiddenTotal} testes`,
      passed: a.hiddenPassed === a.hiddenTotal,
    })),
  };
}

export async function inviteFromService(jobId: string, input: ServiceInvite) {
  await ready();
  const job = await db.query.jobs.findFirst({ where: eq(schema.jobs.id, jobId) });
  if (!job || job.archived) return null;
  const existing = await db.query.sessions.findFirst({
    where: and(
      eq(schema.sessions.jobId, jobId),
      eq(schema.sessions.candidateEmail, input.email),
      inArray(schema.sessions.status, ["invited", "running", "paused"]),
    ),
  });
  if (existing) {
    const token = newToken("inv");
    const expiresAt = inviteExpiry(SERVICE_INVITE_DAYS, existing.scheduledAt ?? null);
    await db
      .update(schema.sessions)
      .set({ inviteTokenHash: hashToken(token), inviteExpiresAt: expiresAt })
      .where(eq(schema.sessions.id, existing.id));
    return { id: existing.id, link: inviteUrl(token), expiresAt: expiresAt.toISOString() };
  }
  const created = await createInvite({
    email: input.email,
    name: input.name,
    jobId,
    challengeIds: job.challengeIds,
    minutes: job.minutes,
    budgetUsd: job.budgetUsd,
    model: job.model,
    mode: "async",
    inviteDays: SERVICE_INVITE_DAYS,
    locale: "pt",
    createdBy: `service:${input.reference}`,
  });
  const session = await db.query.sessions.findFirst({ where: eq(schema.sessions.id, created.id) });
  return { id: created.id, link: created.url, expiresAt: (session?.inviteExpiresAt ?? new Date()).toISOString() };
}

export async function outcomeForService(jobId: string, id: string): Promise<ServiceOutcome | null> {
  await ready();
  const session = await db.query.sessions.findFirst({ where: eq(schema.sessions.id, id) });
  if (!session || session.jobId !== jobId || !session.createdBy?.startsWith("service:")) return null;
  const [attempts, evaluations] = await Promise.all([
    db.query.attempts.findMany({ where: eq(schema.attempts.sessionId, id) }),
    db.query.evaluations.findMany({ where: eq(schema.evaluations.sessionId, id) }),
  ]);
  return serviceOutcome({
    status: session.status,
    startedAt: session.startedAt,
    endedAt: session.endedAt,
    attempts: [...attempts].sort((a, b) => a.index - b.index),
    evaluations: evaluations.map((e) => e.scores),
  });
}
