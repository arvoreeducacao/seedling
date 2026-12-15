import { hasServiceKey, outcomeForService } from "@/lib/service-invites";

export const dynamic = "force-dynamic";

export async function GET(req: Request, { params }: { params: Promise<{ jobId: string; id: string }> }) {
  if (!hasServiceKey(req.headers.get("authorization"))) return Response.json({ error: "unauthorized" }, { status: 401 });
  const { jobId, id } = await params;
  const outcome = await outcomeForService(jobId, id);
  if (!outcome) return Response.json({ error: "not_found" }, { status: 404 });
  return Response.json(outcome);
}
