import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { verifyIntegrationRequest } from "@/lib/integration-auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Lista evenimentelor viitoare, pentru legarea unui cost din pay.platinumsocial.ro. Semnat cu body gol. */
export async function GET(request: Request) {
  const auth = verifyIntegrationRequest(request.headers, "");
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });

  const events = await prisma.event.findMany({
    where: { endDate: { gte: new Date(Date.now() - 7 * 24 * 3600 * 1000) } },
    orderBy: { startDate: "asc" },
    select: { id: true, slug: true, title: true, startDate: true },
  });
  return NextResponse.json({ events });
}
