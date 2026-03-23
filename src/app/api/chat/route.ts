import { NextResponse } from "next/server";
import neo4j, { type Integer, type Node } from "neo4j-driver";

const OLLAMA_HOST = "http://localhost:11434";
const OLLAMA_MODEL = "qwen2.5:3b";

const NEO4J_URI = "neo4j://localhost:7687";
const NEO4J_USER = "neo4j";
const NEO4J_PASSWORD = "neo4jpassword";

const neo4jDriver = neo4j.driver(
  NEO4J_URI,
  neo4j.auth.basic(NEO4J_USER, NEO4J_PASSWORD),
  {
    maxConnectionPoolSize: 50,
  },
);

let fullTextIndexesEnsured = false;

function escapeLuceneTerm(term: string): string {
  return term.replace(/[+\-!(){}\[\]^"~*?:\\/]/g, " ").trim();
}

function expandTopicKeywords(keywords: string[]): string[] {
  const set = new Set(keywords.map((k) => k.toLowerCase()));
  const hasEndTimes = set.has("end") || set.has("times") || set.has("time") || set.has("last") || set.has("hour");
  if (hasEndTimes) {
    ["hour", "judgment", "resurrection", "qiyamah", "akhirah", "hereafter", "last", "day"].forEach((k) => set.add(k));
  }
  return Array.from(set);
}

function buildFullTextQuery(keywords: string[]): string {
  const lower = keywords.map((k) => k.toLowerCase());
  const isEndTimesTopic = lower.includes("end") || lower.includes("times") || lower.includes("time") || lower.includes("qiyamah") || lower.includes("akhirah");

  if (isEndTimesTopic) {
    // Focus on strong anchor terms so we don't match arbitrary "time" mentions.
    const anchors = [
      "hour",
      "the hour",
      "judgment",
      "day of judgment",
      "resurrection",
      "day of resurrection",
      "hereafter",
      "akhirah",
      "qiyamah",
    ];
    return anchors.map((w) => `(${w})`).join(" OR ");
  }

  const expanded = expandTopicKeywords(keywords)
    .map((k) => escapeLuceneTerm(k))
    .filter(Boolean);
  const uniq: string[] = [];
  for (const w of expanded) {
    if (!uniq.includes(w)) uniq.push(w);
    if (uniq.length >= 10) break;
  }
  // OR query improves recall for short topic prompts ("end of times")
  return uniq.map((w) => `(${w})`).join(" OR ");
}

async function runCypher<T>(cypher: string, params: Record<string, unknown> = {}): Promise<T[]> {
  const session = neo4jDriver.session({ defaultAccessMode: neo4j.session.READ });
  try {
    const result = await session.executeRead((tx) => tx.run(cypher, params));
    return result.records.map((r) => r.toObject() as T);
  } finally {
    await session.close();
  }
}

async function runCypherWrite(cypher: string, params: Record<string, unknown> = {}): Promise<void> {
  const session = neo4jDriver.session({ defaultAccessMode: neo4j.session.WRITE });
  try {
    await session.executeWrite((tx) => tx.run(cypher, params));
  } finally {
    await session.close();
  }
}

async function ensureFullTextIndexes(): Promise<void> {
  if (fullTextIndexesEnsured) return;
  try {
    await runCypherWrite(
      "CREATE FULLTEXT INDEX verseEnglish IF NOT EXISTS FOR (v:Verse) ON EACH [v.english]",
    );
    await runCypherWrite(
      "CREATE FULLTEXT INDEX tafsirText IF NOT EXISTS FOR (t:TafsirSegment) ON EACH [t.text]",
    );
    await runCypherWrite(
      "CREATE FULLTEXT INDEX hadithText IF NOT EXISTS FOR (h:Hadith) ON EACH [h.text]",
    );
  } finally {
    fullTextIndexesEnsured = true;
  }
}

async function searchTopicInNeo4j(params: { keywords: string[] }): Promise<{
  verses: Array<{ id: string; surah: number; ayah: number; english: string }>;
  tafsir: Array<{ id: string; verseId: string; source?: string; author?: string; text: string }>;
  hadith: Array<{ id: string; collection?: string; text: string }>;
}> {
  const keywords = params.keywords.map((k) => k.toLowerCase()).filter(Boolean);
  if (keywords.length === 0) return { verses: [], tafsir: [], hadith: [] };

  const q = buildFullTextQuery(keywords);
  const isEndTimesTopic = keywords.includes("end") || keywords.includes("times") || keywords.includes("time") || keywords.includes("qiyamah") || keywords.includes("akhirah");
  const endTimesAnchors = ["hour", "judgment", "resurrection", "hereafter", "akhirah", "qiyamah"];

  await ensureFullTextIndexes();

  try {
    const verseRows = await runCypher<{
      id: string;
      surah: unknown;
      ayah: unknown;
      english: string | null;
      score: number;
    }>(
      `CALL db.index.fulltext.queryNodes('verseEnglish', $q) YIELD node, score
       RETURN node.id AS id, node.surah AS surah, node.ayah AS ayah, node.english AS english, score AS score
       ORDER BY score DESC
       LIMIT 5`,
      { q },
    );

    const verses = verseRows
      .filter((r) => r?.english)
      .map((r) => {
        const surah = integerToNumber(r.surah, 0);
        const ayah = integerToNumber(r.ayah, 0);
        const rawId = String(r.id ?? "");
        const normalizedId = rawId.startsWith("Q:") && rawId.split(":").length >= 3 ? rawId : `Q:${surah}:${ayah}`;
        return {
          id: normalizedId,
          surah,
          ayah,
          english: String(r.english ?? ""),
        };
      })
      .filter((v) => v.english.length > 0 && v.surah > 0 && v.ayah > 0)
      .filter((v) => {
        if (!isEndTimesTopic) return true;
        const t = v.english.toLowerCase();
        return endTimesAnchors.some((a) => t.includes(a));
      });

    const tafsirRows = await runCypher<{
      id: string;
      verseId: string;
      source: string | null;
      author: string | null;
      text: string | null;
      score: number;
    }>(
      `CALL db.index.fulltext.queryNodes('tafsirText', $q) YIELD node, score
       WITH node, score
       MATCH (node)-[:EXPLAINS]->(v:Verse)
       RETURN node.id AS id, v.id AS verseId, node.source AS source, node.author AS author, node.text AS text, score AS score
       ORDER BY score DESC
       LIMIT 3`,
      { q },
    );

    const tafsir = tafsirRows
      .filter((r) => r?.id && r?.verseId)
      .map((r) => ({
        id: String(r.id),
        verseId: String(r.verseId),
        source: r.source ? String(r.source) : undefined,
        author: r.author ? String(r.author) : undefined,
        text: String(r.text ?? ""),
      }))
      .filter((t) => t.text.length > 0);

    // If we already have verse hits, de-prioritize hadith to avoid drifting away from "verse about ..."
    const hadithRows = verses.length
      ? []
      : await runCypher<{
          id: string;
          collection: string | null;
          text: string | null;
          score: number;
        }>(
          `CALL db.index.fulltext.queryNodes('hadithText', $q) YIELD node, score
           RETURN node.id AS id, node.collection AS collection, node.text AS text, score AS score
           ORDER BY score DESC
           LIMIT 2`,
          { q },
        );

    const hadith = hadithRows
      .filter((r) => r?.id)
      .map((r) => ({
        id: String(r.id),
        collection: r.collection ? String(r.collection) : undefined,
        text: String(r.text ?? ""),
      }))
      .filter((h) => h.text.length > 0);

    return { verses, tafsir, hadith };
  } catch {
    // fall back to simple CONTAINS search if full-text indexes are unavailable
  }

  const verseRows = await runCypher<{
    id: string;
    surah: unknown;
    ayah: unknown;
    english: string | null;
  }>(
    `MATCH (v:Verse)
     WHERE ANY(k IN $keywords WHERE toLower(coalesce(v.english, '')) CONTAINS k)
     RETURN v.id AS id, v.surah AS surah, v.ayah AS ayah, v.english AS english
     LIMIT 5`,
    { keywords },
  );

  const tafsirRows = await runCypher<{
    id: string;
    verseId: string;
    source: string | null;
    author: string | null;
    text: string | null;
  }>(
    `MATCH (t:TafsirSegment)-[:EXPLAINS]->(v:Verse)
     WHERE ANY(k IN $keywords WHERE toLower(coalesce(t.text, '')) CONTAINS k)
     RETURN t.id AS id, v.id AS verseId, t.source AS source, t.author AS author, t.text AS text
     LIMIT 3`,
    { keywords },
  );

  const hadithRows = await runCypher<{
    id: string;
    collection: string | null;
    text: string | null;
  }>(
    `MATCH (h:Hadith)
     WHERE ANY(k IN $keywords WHERE toLower(coalesce(h.text, '')) CONTAINS k)
     RETURN h.id AS id, h.collection AS collection, h.text AS text
     LIMIT 2`,
    { keywords },
  );

  const verses = verseRows
    .filter((r) => r?.id)
    .map((r) => ({
      id: String(r.id),
      surah: integerToNumber(r.surah, 0),
      ayah: integerToNumber(r.ayah, 0),
      english: String(r.english ?? ""),
    }))
    .filter((v) => v.english.length > 0);

  const tafsir = tafsirRows
    .filter((r) => r?.id && r?.verseId)
    .map((r) => ({
      id: String(r.id),
      verseId: String(r.verseId),
      source: r.source ? String(r.source) : undefined,
      author: r.author ? String(r.author) : undefined,
      text: String(r.text ?? ""),
    }))
    .filter((t) => t.text.length > 0);

  const hadith = hadithRows
    .filter((r) => r?.id)
    .map((r) => ({
      id: String(r.id),
      collection: r.collection ? String(r.collection) : undefined,
      text: String(r.text ?? ""),
    }))
    .filter((h) => h.text.length > 0);

  return { verses, tafsir, hadith };
}

function formatTopicContext(params: {
  keywords: string[];
  verses: Array<{ id: string; surah: number; ayah: number; english: string }>;
  tafsir: Array<{ id: string; verseId: string; source?: string; author?: string; text: string }>;
  hadith: Array<{ id: string; collection?: string; text: string }>;
}): string {
  const truncate = (value: string, max: number) => (value.length > max ? `${value.slice(0, max)}…` : value);
  const parts: string[] = [];
  parts.push(`Topic keywords: ${params.keywords.join(", ")}`);

  if (params.verses.length) {
    parts.push("Verses:");
    for (const v of params.verses.slice(0, 3)) {
      parts.push(`- ${v.id} (${v.surah}:${v.ayah}): ${truncate(v.english, 350)}`);
    }
  }

  if (params.tafsir.length) {
    parts.push("Tafsir segments:");
    for (const t of params.tafsir.slice(0, 2)) {
      const meta = [t.source, t.author].filter(Boolean).join(" | ");
      parts.push(`- ${t.id} -> ${t.verseId}${meta ? ` (${meta})` : ""}: ${truncate(t.text, 500)}`);
    }
  }

  if (params.hadith.length) {
    parts.push("Hadith:");
    for (const h of params.hadith.slice(0, 1)) {
      parts.push(`- ${h.id}${h.collection ? ` (${h.collection})` : ""}: ${truncate(h.text, 450)}`);
    }
  }

  const joined = parts.join("\n");
  return joined.length > 2400 ? `${joined.slice(0, 2400)}…` : joined;
}

async function getRandomVerseFromNeo4j(): Promise<{
  id: string;
  surah: number;
  ayah: number;
  english: string;
} | null> {
  const rows = await runCypher<{
    id: string;
    surah: unknown;
    ayah: unknown;
    english: string | null;
  }>(
    "MATCH (v:Verse) WITH v ORDER BY rand() LIMIT 1 RETURN v.id AS id, v.surah AS surah, v.ayah AS ayah, v.english AS english",
  );

  const row = rows[0];
  if (!row?.id) return null;
  return {
    id: String(row.id),
    surah: integerToNumber(row.surah, 0),
    ayah: integerToNumber(row.ayah, 0),
    english: String(row.english ?? ""),
  };
}

async function callOllama(params: {
  system: string;
  user: string;
  timeoutMs: number;
  options: { num_ctx: number; num_predict: number; temperature: number };
}): Promise<NextResponse> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), params.timeoutMs);

  let res: Response;
  try {
    res = await fetch(`${OLLAMA_HOST.replace(/\/$/, "")}/api/chat`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
      },
      signal: controller.signal,
      body: JSON.stringify({
        model: OLLAMA_MODEL,
        stream: false,
        options: params.options,
        messages: [
          { role: "system", content: params.system },
          { role: "user", content: params.user },
        ],
      }),
    });
  } catch (err) {
    const name = err && typeof err === "object" && "name" in err ? String((err as { name?: unknown }).name) : "";
    if (name === "AbortError") {
      return NextResponse.json(
        { reply: "The local model timed out. Please try again." },
        { status: 504 },
      );
    }
    const msg = err && typeof err === "object" && "message" in err ? String((err as { message?: unknown }).message) : String(err);
    return NextResponse.json({ reply: `Ollama request error. ${msg}` }, { status: 500 });
  } finally {
    clearTimeout(timeout);
  }

  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    return NextResponse.json(
      {
        reply:
          `Ollama request failed (${res.status}). ${errText}` +
          `\n\nHost: ${OLLAMA_HOST}` +
          `\nModel: ${OLLAMA_MODEL}`,
      },
      { status: 500 },
    );
  }

  const data = (await res.json()) as { message?: { content?: string } };
  const reply = data.message?.content?.trim() ?? "";
  return NextResponse.json({ reply });
}

function normalizeQuestion(text: string): string {
  return text.trim().toLowerCase();
}

function isGreetingOrSmallTalk(text: string): boolean {
  const t = normalizeQuestion(text);
  if (t.length <= 3) return true;
  return (
    t === "hi" ||
    t === "hello" ||
    t === "hey" ||
    t === "salam" ||
    t === "assalamualaikum" ||
    t === "as-salamu alaykum" ||
    t.startsWith("hi ") ||
    t.startsWith("hello ") ||
    t.startsWith("hey ")
  );
}

function isReligiousQuestion(text: string): boolean {
  const t = normalizeQuestion(text);
  const keywords = [
    "quran",
    "verse",
    "verses",
    "ayah",
    "ayahs",
    "surah",
    "tafsir",
    "tafseer",
    "hadith",
    "allah",
    "islam",
    "deen",
    "dua",
    "salah",
    "prayer",
    "ramadan",
    "zakat",
    "hajj",
  ];
  return keywords.some((k) => t.includes(k));
}

function isTafsirRequested(text: string): boolean {
  const t = normalizeQuestion(text);
  return t.includes("tafsir") || t.includes("tafseer") || t.includes("tafsir ") || t.includes("from tafsir") || t.includes("from tafseer");
}

function isRandomVerseRequest(text: string): boolean {
  const t = normalizeQuestion(text);
  return (
    (t.includes("random") || t.includes("any") || t.includes("give me") || t.includes("tell me") || t.includes("share")) &&
    (t.includes("verse") || t.includes("ayah")) &&
    (t.includes("quran") || t.includes("quranic"))
  );
}

function isVerseCountQuestion(text: string): boolean {
  const t = normalizeQuestion(text);
  return (
    (t.includes("how many") || t.includes("total")) &&
    (t.includes("verse") || t.includes("verses") || t.includes("ayah") || t.includes("ayahs")) &&
    t.includes("quran")
  );
}

function isTafsirDiscoveryQuestion(text: string): boolean {
  const t = normalizeQuestion(text);
  return t.includes("tafsir") && (t.includes("know") || t.includes("have") || t.includes("which") || t.includes("any"));
}

function isTopicVerseRequest(text: string): boolean {
  const t = normalizeQuestion(text);
  return (
    (t.includes("verse about") || t.includes("verses about") || t.includes("ayah about") || t.includes("ayahs about")) ||
    ((t.includes("verse") || t.includes("ayah")) && (t.includes("about") || t.includes("regarding") || t.includes("on ")))
  );
}

function extractTopicKeywords(text: string): string[] {
  const t = normalizeQuestion(text)
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  const stop = new Set([
    "a",
    "an",
    "the",
    "and",
    "or",
    "to",
    "of",
    "in",
    "on",
    "for",
    "with",
    "about",
    "regarding",
    "verse",
    "verses",
    "ayah",
    "ayahs",
    "quran",
    "quranic",
    "tell",
    "me",
    "give",
    "show",
    "please",
    "explain",
    "short",
  ]);

  const tokens = t
    .split(" ")
    .map((s) => s.trim())
    .filter(Boolean)
    .filter((w) => w.length >= 3)
    .filter((w) => !stop.has(w));

  const uniq: string[] = [];
  for (const w of tokens) {
    if (!uniq.includes(w)) uniq.push(w);
    if (uniq.length >= 6) break;
  }
  return uniq;
}

function integerToNumber(value: unknown, fallback: number): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (value && typeof value === "object" && "toNumber" in value) {
    const maybeToNumber = (value as { toNumber?: unknown }).toNumber;
    if (typeof maybeToNumber === "function") {
      try {
        const n = maybeToNumber.call(value) as unknown;
        return typeof n === "number" && Number.isFinite(n) ? n : fallback;
      } catch {
        return fallback;
      }
    }
  }
  if (neo4j.isInt(value)) {
    const intVal = value as Integer;
    return neo4j.integer.inSafeRange(intVal) ? intVal.toNumber() : fallback;
  }
  if (typeof value === "string") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : fallback;
  }
  return fallback;
}

async function getVerseCountFromNeo4j(): Promise<number> {
  const rows = await runCypher<{ count: Integer }>(
    "MATCH (v:Verse) RETURN count(v) AS count",
  );
  const value = rows[0]?.count;
  return integerToNumber(value, 0);
}

async function getTafsirSourcesFromNeo4j(): Promise<Array<{ source: string; author: string; count: number }>> {
  const rows = await runCypher<{ source: string | null; author: string | null; count: Integer }>(
    "MATCH (t:TafsirSegment) RETURN t.source AS source, t.author AS author, count(t) AS count ORDER BY count DESC",
  );

  return rows
    .map((r) => ({
      source: String(r.source ?? "Unknown"),
      author: String(r.author ?? "Unknown"),
      count: integerToNumber(r.count, 0),
    }))
    .filter((r) => r.source.length > 0);
}

type VerseContext = {
  verseId: string;
  surah: number;
  ayah: number;
  arabic?: string;
  english?: string;
  tafsir: Array<{
    id: string;
    source?: string;
    author?: string;
    text: string;
  }>;
};

function formatTafsirOnlyReply(ctx: VerseContext): string {
  const truncate = (value: string, max: number) => (value.length > max ? `${value.slice(0, max)}…` : value);
  const lines: string[] = [];

  lines.push("Verse(s):");
  if (ctx.english) {
    lines.push(`- ${ctx.verseId} (${ctx.surah}:${ctx.ayah}): ${truncate(ctx.english, 450)}`);
  } else {
    lines.push(`- ${ctx.verseId} (${ctx.surah}:${ctx.ayah})`);
  }

  if (ctx.tafsir.length) {
    lines.push("");
    lines.push("Explanation:");
    for (const t of ctx.tafsir.slice(0, 1)) {
      const meta = [t.source, t.author].filter(Boolean).join(" | ");
      lines.push(`${meta ? `${meta}: ` : ""}${truncate(t.text, 900)}`);
    }
  } else {
    lines.push("");
    lines.push("Explanation:");
    lines.push("No tafsir segment found for this verse in Neo4j yet.");
  }

  lines.push("");
  lines.push("Sources:");
  lines.push(`- ${ctx.verseId}`);
  for (const t of ctx.tafsir.slice(0, 1)) {
    lines.push(`- ${t.id}`);
  }

  return lines.join("\n");
}

function extractFirstVerseRef(text: string): { surah: number; ayah: number } | null {
  const match = text.match(/\b(\d{1,3})\s*:\s*(\d{1,3})\b/);
  if (!match) return null;
  const surah = Number(match[1]);
  const ayah = Number(match[2]);
  if (!Number.isFinite(surah) || !Number.isFinite(ayah)) return null;
  if (surah < 1 || surah > 114) return null;
  if (ayah < 1 || ayah > 300) return null;
  return { surah, ayah };
}

async function fetchVerseContext(params: {
  surah: number;
  ayah: number;
}): Promise<VerseContext | null> {
  const verseId = `Q:${params.surah}:${params.ayah}`;
  const session = neo4jDriver.session({ defaultAccessMode: neo4j.session.READ });
  try {
    const result = await session.executeRead(async (tx) =>
      tx.run(
        `MATCH (v:Verse {id: $verseId})
         OPTIONAL MATCH (t:TafsirSegment)-[:EXPLAINS]->(v)
         WITH v, collect(t) AS tafsirByRel
         OPTIONAL MATCH (t2:TafsirSegment {surah: $surah})
         WHERE t2.ayahStart <= $ayah AND t2.ayahEnd >= $ayah
         WITH v, tafsirByRel, collect(t2) AS tafsirByRange
         RETURN v AS verse,
                (CASE WHEN size(tafsirByRel) > 0 THEN tafsirByRel ELSE tafsirByRange END) AS tafsir`,
        { verseId, surah: params.surah, ayah: params.ayah },
      ),
    );

    if (result.records.length === 0) return null;
    const record = result.records[0];
    const verseNode = record.get("verse") as Node;
    if (!verseNode) return null;

    const verseProps = verseNode.properties as {
      id?: string;
      surah?: unknown;
      ayah?: unknown;
      arabic?: string;
      english?: string;
    };

    const tafsirNodes = (record.get("tafsir") as Node[]) ?? [];
    const tafsir = tafsirNodes
      .filter(Boolean)
      .map((node) => {
        const p = node.properties as {
          id?: string;
          text?: string;
          source?: string;
          author?: string;
        };
        return {
          id: String(p.id ?? ""),
          source: p.source ? String(p.source) : undefined,
          author: p.author ? String(p.author) : undefined,
          text: String(p.text ?? ""),
        };
      })
      .filter((t) => t.id && t.text);

    return {
      verseId: String(verseProps.id ?? verseId),
      surah: integerToNumber(verseProps.surah, params.surah),
      ayah: integerToNumber(verseProps.ayah, params.ayah),
      arabic: verseProps.arabic ? String(verseProps.arabic) : undefined,
      english: verseProps.english ? String(verseProps.english) : undefined,
      tafsir,
    };
  } finally {
    await session.close();
  }
}

function formatVerseContext(ctx: VerseContext): string {
  const parts: string[] = [];
  parts.push(`Verse ${ctx.verseId} (${ctx.surah}:${ctx.ayah})`);

  const truncate = (value: string, max: number) =>
    value.length > max ? `${value.slice(0, max)}…` : value;

  if (ctx.arabic) parts.push(`Arabic: ${truncate(ctx.arabic, 250)}`);
  if (ctx.english) parts.push(`English: ${truncate(ctx.english, 500)}`);

  if (ctx.tafsir.length) {
    parts.push("Tafsir segments:");
    for (const t of ctx.tafsir.slice(0, 1)) {
      const meta = [t.source, t.author].filter(Boolean).join(" | ");
      parts.push(`- ${t.id}${meta ? ` (${meta})` : ""}: ${truncate(t.text, 700)}`);
    }
  }

  const joined = parts.join("\n");
  return joined.length > 2500 ? `${joined.slice(0, 2500)}…` : joined;
}

export async function POST(req: Request) {
  const body = (await req.json().catch(() => ({}))) as { message?: string };
  const message = typeof body.message === "string" ? body.message.trim() : "";

  if (!message) {
    return NextResponse.json({ reply: "" }, { status: 400 });
  }

  if (isGreetingOrSmallTalk(message) || !isReligiousQuestion(message)) {
    return callOllama({
      system: "You are a friendly assistant. Reply briefly.",
      user: message,
      timeoutMs: 10_000,
      options: { num_ctx: 512, num_predict: 60, temperature: 0.3 },
    });
  }

  const verseRef = extractFirstVerseRef(message);

  if (!verseRef && isTafsirRequested(message)) {
    return NextResponse.json({
      reply:
        "Tell me the verse reference you want tafsir for (e.g., 'Explain 112:1 from tafseer').",
    });
  }

  if (isRandomVerseRequest(message)) {
    const verse = await getRandomVerseFromNeo4j();
    if (!verse) {
      return NextResponse.json({ reply: "I couldn't retrieve a verse from Neo4j." }, { status: 500 });
    }

    return NextResponse.json({
      reply:
        `${verse.english}\n\nSources:\n- ${verse.id} (${verse.surah}:${verse.ayah})`,
    });
  }

  if (isVerseCountQuestion(message)) {
    const count = await getVerseCountFromNeo4j();
    return NextResponse.json({ reply: `Neo4j count: The Quran has ${count} verses (ayahs). Source: MATCH (v:Verse) RETURN count(v).` });
  }

  if (isTafsirDiscoveryQuestion(message)) {
    const sources = await getTafsirSourcesFromNeo4j();
    if (sources.length === 0) {
      return NextResponse.json({
        reply: "I couldn't find any tafsir sources in the graph yet.",
      });
    }

    const top = sources.slice(0, 10);
    const formatted = top
      .map((s) => `- ${s.source} — ${s.author} (segments: ${s.count})`)
      .join("\n");

    return NextResponse.json({
      reply:
        "Available tafsir sources in Neo4j (top):\n" +
        formatted +
        "\n\nAsk with a verse reference like 2:255 to get the relevant tafsir text with citations.",
    });
  }

  if (!verseRef && isTopicVerseRequest(message)) {
    const keywords = extractTopicKeywords(message);
    const found = await searchTopicInNeo4j({ keywords });
    const topicContext = formatTopicContext({ keywords, ...found });

    if (found.verses.length === 0 && found.tafsir.length === 0 && found.hadith.length === 0) {
      return NextResponse.json({
        reply:
          "I couldn't find a relevant verse/tafsir/hadith match in Neo4j for that topic. Try a different keyword (e.g., 'judgment', 'hour', 'resurrection') or ask with a verse reference like 2:255.",
      });
    }

    return callOllama({
      system:
        "Use only the provided Neo4j context. Reply naturally and briefly. Format exactly as:\n\nVerse(s):\n- ...\n\nExplanation:\n...\n\nSources:\n- Q:..\n- tafsir:..\n- M:..\n\nDo not invent citations or verses.",
      user: `User question: ${message}\n\nContext (from Neo4j):\n${topicContext}`,
      timeoutMs: 60_000,
      options: { num_ctx: 1024, num_predict: 160, temperature: 0.2 },
    });
  }
  const verseContext = verseRef ? await fetchVerseContext(verseRef) : null;
  const contextBlock = verseContext ? formatVerseContext(verseContext) : "";

  // For verse questions, prefer returning the tafsir directly (fast + grounded) to avoid Ollama timeouts.
  if (verseContext && (isTafsirRequested(message) || verseContext.tafsir.length > 0)) {
    return NextResponse.json({ reply: formatTafsirOnlyReply(verseContext) });
  }

  if (!contextBlock) {
    return NextResponse.json({
      reply:
        "I can answer using the Quran/Tafsir data in Neo4j, but I need a verse reference to stay grounded. Please ask like: 'Explain 2:255' or 'What does 112:1 mean?'.",
    });
  }

  const userPrompt =
    contextBlock.length > 0
      ? `User question: ${message}\n\nContext (from Neo4j):\n${contextBlock}`
      : message;

  return callOllama({
    system:
      "Use only the provided Neo4j context. Reply naturally (gentle, clear). Format exactly as:\n\nVerse(s):\n- ...\n\nExplanation:\n...\n\nSources:\n- Q:..\n- tafsir:..\n\nDo not invent citations or verses.",
    user: userPrompt,
    timeoutMs: 60_000,
    options: { num_ctx: 1024, num_predict: 140, temperature: 0.2 },
  });
}
