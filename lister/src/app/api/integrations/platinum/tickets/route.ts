import { randomUUID } from "node:crypto";
import { NextResponse } from "next/server";
import { z } from "zod";
import type { MenuType } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { verifyIntegrationRequest } from "@/lib/integration-auth";
import { isSmtpConfigured } from "@/lib/mail";
import { sendParticipantQrEmail } from "@/lib/qr-email";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Creează (sau găsește) participantul plătit integral în pay.platinumsocial.ro
 * și îi trimite biletul QR pe email. Idempotent după `externalId`:
 * apelurile repetate nu dublează participantul și nu retrimit emailul (decât cu `resend: true`).
 */
const payloadSchema = z.object({
  externalId: z.string().trim().min(1).max(200),
  /** Slug-ul evenimentului din Lister (/e/{slug}) sau id-ul lui. */
  event: z.string().trim().min(1).max(200),
  firstName: z.string().trim().min(1).max(100),
  lastName: z.string().trim().min(1).max(100),
  email: z.string().trim().email().max(200),
  phone: z.string().trim().max(40).optional().nullable(),
  group: z.string().trim().max(200).optional().nullable(),
  menu: z.string().trim().max(200).optional().nullable(),
  resend: z.boolean().optional(),
  /// Câmpuri opționale: lipsă = neschimbat, null = șters.
  tableNumber: z.number().int().min(0).max(100000).nullable().optional(),
  floor: z.string().trim().max(100).nullable().optional(),
  busReturn: z.boolean().nullable().optional(),
  /// Doar actualizează un participant existent (fără creare și fără email).
  updateOnly: z.boolean().optional(),
});

function menuTypeFrom(name?: string | null): MenuType | null {
  if (!name) return null;
  const n = name
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase();
  if (n.includes("veg")) return "vegetarian";
  if (n.includes("porc") && (n.includes("vit") || n.includes("vac"))) return "no_pork_no_beef";
  if (n.includes("porc")) return "no_pork";
  return "normal";
}

async function findEvent(ref: string) {
  const bySlug = await prisma.event.findUnique({ where: { slug: ref } });
  if (bySlug) return bySlug;
  if (/^[0-9a-f]{24}$/i.test(ref)) return prisma.event.findUnique({ where: { id: ref } });
  return null;
}

export async function POST(request: Request) {
  const raw = await request.text();
  const auth = verifyIntegrationRequest(request.headers, raw);
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });

  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return NextResponse.json({ error: "invalid-json" }, { status: 400 });
  }
  const parsed = payloadSchema.safeParse(json);
  if (!parsed.success) {
    return NextResponse.json({ error: "invalid-payload", issues: parsed.error.issues }, { status: 400 });
  }
  const input = parsed.data;

  const event = await findEvent(input.event);
  if (!event) return NextResponse.json({ error: "event-not-found" }, { status: 404 });

  const group = input.group?.trim() ?? "";
  const data = {
    firstName: input.firstName,
    lastName: input.lastName,
    email: input.email.toLowerCase(),
    phone: input.phone || null,
    group,
    menuType: menuTypeFrom(input.menu),
    paid: true,
    ...(input.tableNumber !== undefined ? { tableNumber: input.tableNumber } : {}),
    ...(input.floor !== undefined ? { floor: input.floor || null } : {}),
    ...(input.busReturn !== undefined ? { busReturn: Boolean(input.busReturn) } : {}),
  };

  let participant = await prisma.participant.findFirst({
    where: { eventId: event.id, externalId: input.externalId },
  });

  if (!participant && input.updateOnly) {
    return NextResponse.json({ error: "participant-not-found" }, { status: 404 });
  }

  if (!participant) {
    // Poate exista deja din import (același nume + grupă): îl legăm în loc să-l dublăm.
    const sameName = await prisma.participant.findFirst({
      where: {
        eventId: event.id,
        firstName: { equals: input.firstName, mode: "insensitive" },
        lastName: { equals: input.lastName, mode: "insensitive" },
        group: { equals: group, mode: "insensitive" },
      },
    });
    if (sameName?.externalId && sameName.externalId !== input.externalId) {
      return NextResponse.json({ error: "name-conflict", participantId: sameName.id }, { status: 409 });
    }
    if (sameName) {
      participant = await prisma.participant.update({
        where: { id: sameName.id },
        data: {
          ...data,
          externalId: input.externalId,
          email: sameName.email ?? data.email,
          phone: sameName.phone ?? data.phone,
          menuType: data.menuType ?? sameName.menuType,
        },
      });
    } else {
      try {
        participant = await prisma.participant.create({
          data: {
            ...data,
            eventId: event.id,
            externalId: input.externalId,
            source: "payment",
            qrToken: randomUUID(),
          },
        });
      } catch (e) {
        const code = e && typeof e === "object" && "code" in e ? String((e as { code: string }).code) : "";
        if (code !== "P2002") throw e;
        // Cerere concurentă cu același participant: folosim înregistrarea deja creată.
        participant = await prisma.participant.findFirst({
          where: { eventId: event.id, externalId: input.externalId },
        });
        if (!participant) return NextResponse.json({ error: "name-conflict" }, { status: 409 });
      }
    }
  } else {
    participant = await prisma.participant.update({
      where: { id: participant.id },
      data: { ...data, menuType: data.menuType ?? participant.menuType },
    });
  }

  let emailed = false;
  if (!input.updateOnly && (!participant.qrEmailSentAt || input.resend)) {
    if (!isSmtpConfigured()) {
      return NextResponse.json(
        { error: "smtp-not-configured", participantId: participant.id },
        { status: 503 },
      );
    }
    try {
      await sendParticipantQrEmail(event, participant);
    } catch (e) {
      console.error("[integrations/platinum] email eșuat", {
        participantId: participant.id,
        message: e instanceof Error ? e.message : String(e),
      });
      return NextResponse.json({ error: "email-failed", participantId: participant.id }, { status: 502 });
    }
    participant = await prisma.participant.update({
      where: { id: participant.id },
      data: { qrEmailSentAt: new Date() },
    });
    emailed = true;
  }

  return NextResponse.json({
    ok: true,
    participantId: participant.id,
    emailed,
    qrEmailSentAt: participant.qrEmailSentAt?.toISOString() ?? null,
    event: { id: event.id, slug: event.slug, title: event.title },
  });
}
