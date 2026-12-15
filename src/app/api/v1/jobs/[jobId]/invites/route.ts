import { hasServiceKey, inviteFromService, parseServiceInvite } from "@/lib/service-invites";

export const dynamic = "force-dynamic";

export async function POST(req: Request, { params }: { params: Promise<{ jobId: string }> }) {
  if (!hasServiceKey(req.headers.get("authorization"))) return Response.json({ error: "unauthorized" }, { status: 401 });
  const input = parseServiceInvite(await req.json().catch(() => null));
  if (!input) return Response.json({ error: "invalid_input" }, { status: 400 });
  const { jobId } = await params;
  const invite = await inviteFromService(jobId, input);
  if (!invite) return Response.json({ error: "job_not_found" }, { status: 404 });
  return Response.json(invite, { status: 201 });
}
