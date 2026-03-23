import { NextResponse } from "next/server";

export async function POST(req: Request) {
  const body = (await req.json().catch(() => ({}))) as { message?: string };
  const message = typeof body.message === "string" ? body.message : "";

  return NextResponse.json({ reply: `You said: ${message}` });
}
