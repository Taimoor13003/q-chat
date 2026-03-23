import { NextResponse } from "next/server";

const OLLAMA_HOST = "http://localhost:11434";
const OLLAMA_MODEL = "qwen2.5:3b";

export async function POST(req: Request) {
  const body = (await req.json().catch(() => ({}))) as { message?: string };
  const message = typeof body.message === "string" ? body.message.trim() : "";

  if (!message) {
    return NextResponse.json({ reply: "" }, { status: 400 });
  }

  const ollamaHost = OLLAMA_HOST;
  const model = OLLAMA_MODEL;

  const res = await fetch(`${ollamaHost.replace(/\/$/, "")}/api/chat`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
    },
    body: JSON.stringify({
      model,
      stream: false,
      messages: [
        {
          role: "system",
          content:
            "You are a helpful assistant. Keep answers concise. If you cite sources, clearly label them.",
        },
        { role: "user", content: message },
      ],
    }),
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    return NextResponse.json(
      {
        reply:
          `Ollama request failed (${res.status}). ${errText}` +
          `\n\nMake sure Ollama is running and the model is pulled.` +
          `\nHost: ${ollamaHost}` +
          `\nModel: ${model}`,
      },
      { status: 500 },
    );
  }

  const data = (await res.json()) as {
    message?: { content?: string };
  };

  const reply = data.message?.content?.trim() ?? "";
  return NextResponse.json({ reply });
}
