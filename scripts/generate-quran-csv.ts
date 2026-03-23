import { promises as fs } from "node:fs";
import path from "node:path";

type ParsedAyah = {
  id: string;
  surah: number;
  ayah: number;
  arabic: string;
  english: string;
};

const projectRoot = path.resolve(__dirname, "..");
const inputDir = path.join(projectRoot, "Quran - Muslim - Tafsir", "quran_combined");
const outputPath = path.join(projectRoot, "quran.csv");

const LABELS = {
  arabic: "arabic text:",
  english: "english text:",
  urdu: "urdu text:",
};

function parseNumberLine(lines: string[], prefix: string): number {
  const line = lines.find((entry) => entry.startsWith(prefix));
  if (!line) {
    throw new Error(`Missing line starting with "${prefix}"`);
  }
  const value = Number(line.replace(prefix, "").trim());
  if (Number.isNaN(value)) {
    throw new Error(`Unable to parse number from line "${line}"`);
  }
  return value;
}

function extractBlock(lines: string[], label: string, stopLabels: string[]): string {
  const normalized = lines.map((line) => line.trim().toLowerCase());
  const start = normalized.findIndex((line) => line === label);
  if (start === -1) {
    throw new Error(`Label "${label}" not found`);
  }

  const stopCandidates = stopLabels
    .map((stopLabel) =>
      normalized.findIndex((line, idx) => idx > start && line === stopLabel),
    )
    .filter((idx) => idx !== -1);

  const stop = stopCandidates.length ? Math.min(...stopCandidates) : lines.length;

  const block = lines
    .slice(start + 1, stop)
    .map((line) => line.trim())
    .filter(Boolean)
    .join(" ");

  return block;
}

function stripSurahAyahSuffix(text: string, surah: number, ayah: number): string {
  const pattern = new RegExp(`\\s*-\\s*Surah\\s*${surah}\\s*-\\s*Ayat\\s*${ayah}\\s*$`, "i");
  return text.replace(pattern, "").trim();
}

function escapeCsv(value: string): string {
  const escaped = value.replace(/"/g, '""');
  return `"${escaped}"`;
}

async function parseFile(filePath: string): Promise<ParsedAyah> {
  const content = await fs.readFile(filePath, "utf8");
  const lines = content.split(/\r?\n/);

  const surah = parseNumberLine(lines, "Surah number: ");
  const ayah = parseNumberLine(lines, "Ayah number: ");

  const arabic = extractBlock(lines, LABELS.arabic, [LABELS.english]);
  const rawEnglish = extractBlock(lines, LABELS.english, [LABELS.urdu]);
  const english = stripSurahAyahSuffix(rawEnglish, surah, ayah);

  return {
    id: `Q:${surah}:${ayah}`,
    surah,
    ayah,
    arabic,
    english,
  };
}

async function main() {
  const entries = await fs.readdir(inputDir);
  const txtFiles = entries.filter((entry) => entry.toLowerCase().endsWith(".txt")).sort();

  if (txtFiles.length === 0) {
    throw new Error(`No .txt files found in ${inputDir}`);
  }

  const rows: string[] = ["id,surah,ayah,arabic,english"];

  for (const fileName of txtFiles) {
    const parsed = await parseFile(path.join(inputDir, fileName));
    rows.push(
      [
        parsed.id,
        parsed.surah,
        parsed.ayah,
        escapeCsv(parsed.arabic),
        escapeCsv(parsed.english),
      ].join(","),
    );
  }

  await fs.writeFile(outputPath, rows.join("\n"), "utf8");
  console.log(`Wrote ${rows.length - 1} ayahs to ${outputPath}`);
}

main().catch((error) => {
  console.error("Failed to generate quran.csv:", error);
  process.exitCode = 1;
});
