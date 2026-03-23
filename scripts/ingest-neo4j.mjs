// node scripts/ingest-neo4j.mjs

import { promises as fs } from "node:fs";
import path from "node:path";
import neo4j from "neo4j-driver";

const PROJECT_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");

const DEFAULTS = {
  quranDir: path.join(PROJECT_ROOT, "Quran - Muslim - Tafsir", "quran_combined"),
  tafsirDir: path.join(PROJECT_ROOT, "Quran - Muslim - Tafsir", "tafsir_structured"),
  hadithDir: path.join(PROJECT_ROOT, "Quran - Muslim - Tafsir", "muslim_texts"),
  batchSize: 500,
};

function getEnv(name, fallback) {
  const value = process.env[name];
  return value && value.trim().length ? value.trim() : fallback;
}

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const entry = argv[i];
    if (!entry.startsWith("--")) continue;
    const [key, rawValue] = entry.slice(2).split("=");
    const value = rawValue ?? argv[i + 1];
    args[key] = value;
    if (rawValue == null) i += 1;
  }
  return args;
}

const args = parseArgs(process.argv.slice(2));

const NEO4J_URI = getEnv("NEO4J_URI", "neo4j://localhost:7687");
const NEO4J_USER = getEnv("NEO4J_USER", "neo4j");
const NEO4J_PASSWORD = getEnv("NEO4J_PASSWORD", "neo4jpassword");

const quranDir = args.quranDir ? path.resolve(args.quranDir) : DEFAULTS.quranDir;
const tafsirDir = args.tafsirDir ? path.resolve(args.tafsirDir) : DEFAULTS.tafsirDir;
const hadithDir = args.hadithDir ? path.resolve(args.hadithDir) : DEFAULTS.hadithDir;
const batchSize = Number(args.batchSize ?? DEFAULTS.batchSize);

const LABELS = {
  arabic: "arabic text:",
  english: "english text:",
  urdu: "urdu text:",
};

function parseNumberLine(lines, prefix) {
  const line = lines.find((entry) => entry.startsWith(prefix));
  if (!line) throw new Error(`Missing line starting with "${prefix}"`);
  const value = Number(line.replace(prefix, "").trim());
  if (Number.isNaN(value)) throw new Error(`Unable to parse number from line "${line}"`);
  return value;
}

function extractBlock(lines, label, stopLabels) {
  const normalized = lines.map((line) => line.trim().toLowerCase());
  const start = normalized.findIndex((line) => line === label);
  if (start === -1) throw new Error(`Label "${label}" not found`);

  const stopCandidates = stopLabels
    .map((stopLabel) => normalized.findIndex((line, idx) => idx > start && line === stopLabel))
    .filter((idx) => idx !== -1);

  const stop = stopCandidates.length ? Math.min(...stopCandidates) : lines.length;

  return lines
    .slice(start + 1, stop)
    .map((line) => line.trim())
    .filter(Boolean)
    .join(" ");
}

function stripSurahAyahSuffix(text, surah, ayah) {
  const pattern = new RegExp(`\\s*-\\s*Surah\\s*${surah}\\s*-\\s*Ayat\\s*${ayah}\\s*$`, "i");
  return text.replace(pattern, "").trim();
}

async function* walkFiles(rootDir, predicate) {
  const stack = [rootDir];
  while (stack.length) {
    const current = stack.pop();
    const entries = await fs.readdir(current, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(fullPath);
        continue;
      }
      if (predicate(fullPath)) yield fullPath;
    }
  }
}

async function ensureConstraints(driver) {
  const session = driver.session({ defaultAccessMode: neo4j.session.WRITE });
  try {
    await session.executeWrite(async (tx) => {
      await tx.run(
        "CREATE CONSTRAINT verse_id IF NOT EXISTS FOR (v:Verse) REQUIRE v.id IS UNIQUE",
      );
      await tx.run(
        "CREATE CONSTRAINT tafsir_id IF NOT EXISTS FOR (t:TafsirSegment) REQUIRE t.id IS UNIQUE",
      );
      await tx.run(
        "CREATE CONSTRAINT hadith_id IF NOT EXISTS FOR (h:Hadith) REQUIRE h.id IS UNIQUE",
      );
    });
  } finally {
    await session.close();
  }
}

async function importVerses(driver) {
  const session = driver.session({ defaultAccessMode: neo4j.session.WRITE });
  let buffer = [];
  let processed = 0;

  async function flush() {
    if (!buffer.length) return;
    const rows = buffer;
    buffer = [];

    await session.executeWrite(async (tx) => {
      await tx.run(
        `UNWIND $rows AS row
         MERGE (v:Verse {id: row.id})
         SET v.surah = row.surah,
             v.ayah = row.ayah,
             v.arabic = row.arabic,
             v.english = row.english`,
        { rows },
      );
    });

    processed += rows.length;
    process.stdout.write(`\rVerses imported: ${processed}`);
  }

  try {
    const entries = await fs.readdir(quranDir);
    const txtFiles = entries.filter((e) => e.toLowerCase().endsWith(".txt")).sort();

    for (const fileName of txtFiles) {
      const content = await fs.readFile(path.join(quranDir, fileName), "utf8");
      const lines = content.split(/\r?\n/);

      const surah = parseNumberLine(lines, "Surah number: ");
      const ayah = parseNumberLine(lines, "Ayah number: ");

      const arabic = extractBlock(lines, LABELS.arabic, [LABELS.english]);
      const rawEnglish = extractBlock(lines, LABELS.english, [LABELS.urdu]);
      const english = stripSurahAyahSuffix(rawEnglish, surah, ayah);

      buffer.push({ id: `Q:${surah}:${ayah}`, surah, ayah, arabic, english });
      if (buffer.length >= batchSize) await flush();
    }

    await flush();
    process.stdout.write("\n");
  } finally {
    await session.close();
  }
}

async function importTafsir(driver) {
  const session = driver.session({ defaultAccessMode: neo4j.session.WRITE });
  let buffer = [];
  let processed = 0;

  async function flush() {
    if (!buffer.length) return;
    const rows = buffer;
    buffer = [];

    await session.executeWrite(async (tx) => {
      await tx.run(
        `UNWIND $rows AS row
         MERGE (t:TafsirSegment {id: row.id})
         SET t.surah = row.surah,
             t.ayahStart = row.ayahStart,
             t.ayahEnd = row.ayahEnd,
             t.type = row.type,
             t.text = row.text,
             t.source = row.source,
             t.author = row.author`,
        { rows },
      );

      await tx.run(
        `UNWIND $rows AS row
         WITH row
         WHERE row.ayahStart >= 1 AND row.ayahEnd >= row.ayahStart
         MATCH (t:TafsirSegment {id: row.id})
         UNWIND range(row.ayahStart, row.ayahEnd) AS a
         MATCH (v:Verse {id: ('Q:' + toString(row.surah) + ':' + toString(a))})
         MERGE (t)-[:EXPLAINS]->(v)`,
        { rows },
      );
    });

    processed += rows.length;
    process.stdout.write(`\rTafsir segments imported: ${processed}`);
  }

  try {
    for await (const filePath of walkFiles(tafsirDir, (p) => p.toLowerCase().endsWith(".json"))) {
      const raw = await fs.readFile(filePath, "utf8");
      const json = JSON.parse(raw);

      buffer.push({
        id: json.id,
        surah: json.surah,
        ayahStart: json.ayah_start,
        ayahEnd: json.ayah_end,
        type: json.type,
        text: json.text,
        source: json.source,
        author: json.author,
      });

      if (buffer.length >= batchSize) await flush();
    }

    await flush();
    process.stdout.write("\n");
  } finally {
    await session.close();
  }
}

function parseHadithTxt(content) {
  const lines = content.split(/\r?\n/);

  function findValue(prefix) {
    const line = lines.find((l) => l.startsWith(prefix));
    if (!line) return "";
    return line.slice(prefix.length).trim();
  }

  const hadithId = findValue("Hadith ID: ");
  if (!hadithId) return null;

  const bookName = findValue("Book Name: ");
  const chapterId = findValue("Chapter ID: ");
  const chapterNameEn = findValue("Chapter Name (English): ");
  const chapterNameAr = findValue("Chapter Name (Arabic): ");
  const arabicHadith = findValue("Arabic Hadith: ");
  const englishHadith = findValue("English Hadith: ");
  const englishNarrator = findValue("English Narrator: ");
  const englishText = findValue("English Text: ");

  return {
    id: `M:${hadithId}`,
    sourceId: Number(hadithId),
    collection: bookName || "Sahih Muslim",
    chapterId: chapterId ? Number(chapterId) : null,
    chapterNameEn,
    chapterNameAr,
    arabic: arabicHadith,
    english: englishHadith,
    narrator: englishNarrator,
    text: englishText || englishHadith,
  };
}

async function importHadith(driver) {
  const session = driver.session({ defaultAccessMode: neo4j.session.WRITE });
  let buffer = [];
  let processed = 0;

  async function flush() {
    if (!buffer.length) return;
    const rows = buffer;
    buffer = [];

    await session.executeWrite(async (tx) => {
      await tx.run(
        `UNWIND $rows AS row
         MERGE (h:Hadith {id: row.id})
         SET h.sourceId = row.sourceId,
             h.collection = row.collection,
             h.chapterId = row.chapterId,
             h.chapterNameEn = row.chapterNameEn,
             h.chapterNameAr = row.chapterNameAr,
             h.arabic = row.arabic,
             h.english = row.english,
             h.narrator = row.narrator,
             h.text = row.text`,
        { rows },
      );
    });

    processed += rows.length;
    process.stdout.write(`\rHadith imported: ${processed}`);
  }

  try {
    for await (const filePath of walkFiles(hadithDir, (p) => p.toLowerCase().endsWith(".txt"))) {
      const content = await fs.readFile(filePath, "utf8");
      const parsed = parseHadithTxt(content);
      if (!parsed) continue;

      buffer.push(parsed);
      if (buffer.length >= batchSize) await flush();
    }

    await flush();
    process.stdout.write("\n");
  } finally {
    await session.close();
  }
}

async function main() {
  if (!Number.isFinite(batchSize) || batchSize <= 0) {
    throw new Error("batchSize must be a positive number");
  }

  const driver = neo4j.driver(NEO4J_URI, neo4j.auth.basic(NEO4J_USER, NEO4J_PASSWORD), {
    maxConnectionPoolSize: 50,
  });

  try {
    await driver.verifyConnectivity();
    await ensureConstraints(driver);

    await importVerses(driver);
    await importTafsir(driver);
    await importHadith(driver);

    console.log("Ingestion complete.");
  } finally {
    await driver.close();
  }
}

main().catch((error) => {
  console.error("Ingestion failed:", error);
  process.exitCode = 1;
});
