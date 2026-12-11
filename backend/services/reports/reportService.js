import {
  AlignmentType,
  BorderStyle,
  Document,
  Packer,
  Paragraph,
  ShadingType,
  Table,
  TableCell,
  TableRow,
  TextRun,
  VerticalAlign,
  WidthType,
} from "docx";
import { config } from "../../config.js";
import { getPrisma } from "../prisma.js";
import { getGeminiClient, getGroqClient } from "../ai/aiProviders.js";

const MAX_PROMPT_CHARS = 6000;
const MAX_ROWS = 1000;
const MAX_COLUMNS = 16;
const DEFAULT_FONT = "Calibri";
const DEFAULT_BORDER_COLOR = "94A3B8";
const CELL_MARGINS = { top: 100, bottom: 100, left: 140, right: 140 };
const PAGE_MARGINS = { top: 720, right: 720, bottom: 720, left: 720 };
const DEFAULT_TITLE_STYLE = { color: "0F172A", bold: true, size: 32, font: DEFAULT_FONT };
const DEFAULT_SUBTITLE_STYLE = { color: "475569", size: 20, font: DEFAULT_FONT };
const DEFAULT_HEADER_STYLE = { fill: "1E3A5F", color: "FFFFFF", bold: true, size: 21, font: DEFAULT_FONT };
const DEFAULT_BODY_STYLE = { color: "1E293B", size: 20, font: DEFAULT_FONT, alternateFill: "F8FAFC" };
const ACRONYMS = new Set(["id", "pan", "cin", "din", "gst", "agm", "egm", "roc", "mca", "url", "api", "pf", "spv"]);

const QUOTED_IDENTIFIERS = new Map(
  [
    "RepositoryMeta",
    "Division",
    "Company",
    "CompanyDetail",
    "StoredFile",
    "Meeting",
    "AdminUser",
    "incorporationDate",
    "divisionId",
    "meetingProfile",
    "createdAt",
    "updatedAt",
    "companyId",
    "detailKey",
    "fieldPath",
    "originalName",
    "physicalName",
    "mimeType",
    "meetingNumber",
    "scheduledDate",
    "heldDate",
    "earlyConducted",
    "noticeSentDate",
    "agendaSentDate",
    "attendanceDate",
    "minutesCirculatedDate",
    "commentsReceivedDate",
    "finalMinutesDate",
    "minutesSignedDate",
    "signedMinutesCirculatedDate",
    "passwordHash",
    "tokenVersion",
  ].map((name) => [name.toLowerCase(), `"${name}"`]),
);

// Keep this prompt deliberately factual. The model has no write access and the
// query is independently validated and executed in a read-only transaction.
const DATABASE_SCHEMA = `generator client {
  provider = "prisma-client"
  output   = "../generated/prisma"
}

datasource db {
  provider = "postgresql"
}

model RepositoryMeta {
  id        Int      @id @default(1)
  name      String
  createdAt DateTime @default(now())
  updatedAt DateTime @updatedAt
}

model Division {
  id        String    @id
  name      String
  createdAt DateTime  @default(now())
  updatedAt DateTime  @updatedAt
  companies Company[]
}

model Company {
  id                 String          @id
  name               String
  incorporationDate  DateTime        @db.Date
  divisionId         String
  status              String          @default("ACTIVE")
  meetingProfile     String          @default("STANDARD_120")
  division            Division       @relation(fields: [divisionId], references: [id], onDelete: Restrict)
  details            CompanyDetail[]
  files              StoredFile[]
  meetings            Meeting[]
  createdAt          DateTime        @default(now())
  updatedAt          DateTime        @updatedAt

  @@index([divisionId, incorporationDate])
  @@index([divisionId, status])
}

model CompanyDetail {
  id        String   @id @default(cuid())
  companyId String
  detailKey String
  data      Json
  company   Company  @relation(fields: [companyId], references: [id], onDelete: Cascade)
  createdAt DateTime @default(now())
  updatedAt DateTime @updatedAt

  @@unique([companyId, detailKey])
  @@index([detailKey])
}

model StoredFile {
  id           String   @id
  companyId    String
  detailKey    String
  fieldPath    String
  originalName String
  physicalName String
  mimeType     String   @default("application/octet-stream")
  size         Int      @default(0)
  company      Company  @relation(fields: [companyId], references: [id], onDelete: Cascade)
  createdAt    DateTime @default(now())
  updatedAt    DateTime @updatedAt

  @@index([companyId, detailKey])
  @@index([companyId, detailKey, fieldPath])
  @@index([companyId, detailKey, id])
}

model Meeting {
  id                     String   @id @default(cuid())
  companyId              String
  type                   String
  meetingNumber          String?
  scheduledDate          DateTime? @db.Date
  heldDate               DateTime? @db.Date
  status                 String   @default("PLANNED")
  earlyConducted         Boolean  @default(false)
  noticeSentDate         DateTime? @db.Date
  agendaSentDate         DateTime? @db.Date
  attendanceDate         DateTime? @db.Date
  minutesCirculatedDate  DateTime? @db.Date
  commentsReceivedDate   DateTime? @db.Date
  finalMinutesDate       DateTime? @db.Date
  minutesSignedDate      DateTime? @db.Date
  signedMinutesCirculatedDate DateTime? @db.Date
  notes                  String?
  createdAt              DateTime @default(now())
  updatedAt              DateTime @updatedAt
  company                Company  @relation(fields: [companyId], references: [id], onDelete: Cascade)

  @@index([companyId, type, heldDate])
  @@index([companyId, type, scheduledDate])
  @@index([scheduledDate])
  @@index([heldDate])
}

enum AdminRole {
  SUPER
  MAJOR
  MINOR
}

model AdminUser {
  id           String    @id @default(cuid())
  username     String    @unique
  passwordHash String
  role         AdminRole @default(MINOR)
  active       Boolean   @default(true)
  tokenVersion Int       @default(0)
  createdAt    DateTime  @default(now())
  updatedAt    DateTime  @updatedAt
}
`;

function badRequest(message) {
  const error = new Error(message);
  error.status = 400;
  return error;
}

function parseJson(text, message) {
  const cleaned = String(text || "")
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "");
  try {
    return JSON.parse(cleaned);
  } catch {
    throw badRequest(message);
  }
}

function quoteIdentifiers(sql) {
  return sql.replace(/'(?:''|[^'])*'|"(?:""|[^"])*"|\b[a-z_][a-z0-9_]*\b/gi, (token) => {
    if (token.startsWith("'") || token.startsWith('"')) return token;
    return QUOTED_IDENTIFIERS.get(token.toLowerCase()) || token;
  });
}

function validateSelect(sql) {
  const normalized = String(sql || "").trim().replace(/;\s*$/, "");
  if (!normalized) throw badRequest("The report planner did not return a query.");
  if (normalized.length > 20000) throw badRequest("The generated query is too large.");
  if (!/^(select|with)\b/i.test(normalized)) throw badRequest("Only a SELECT query can be used for a report.");
  if (/;|--|\/\*|\*\/|\b(insert|update|delete|drop|alter|create|grant|revoke|copy|call|do|execute|prepare|deallocate|vacuum|analyze|truncate|merge|into|set|show|pg_sleep|for\s+(update|share)|pg_read_file|pg_catalog|information_schema)\b/i.test(normalized)) {
    throw badRequest("The generated query contains an unsupported operation.");
  }
  return quoteIdentifiers(normalized);
}

async function askModel(provider, systemInstruction, input) {
  if (provider === "groq") {
    const client = getGroqClient();
    if (!client) throw Object.assign(new Error("Groq is not configured."), { status: 503 });
    const response = await client.chat.completions.create({
      model: config.groqModel,
      temperature: 0,
      response_format: { type: "json_object" },
      messages: [{ role: "system", content: systemInstruction }, { role: "user", content: input }],
    });
    return response.choices?.[0]?.message?.content || "";
  }
  if (provider === "gemini") {
    const client = getGeminiClient();
    if (!client) throw Object.assign(new Error("Gemini is not configured."), { status: 503 });
    const response = await client.interactions.create({
      model: config.geminiModel,
      system_instruction: systemInstruction,
      input,
      store: false,
      response_format: { type: "text", mime_type: "application/json" },
    });
    return response.output_text || "";
  }
  throw badRequest("Unsupported AI provider.");
}

async function fetchRows(sql) {
  const prisma = getPrisma();
  return prisma.$transaction(async (tx) => {
    await tx.$executeRawUnsafe("SET TRANSACTION READ ONLY");
    await tx.$executeRawUnsafe("SET LOCAL statement_timeout = '10000'");
    const result = await tx.$queryRawUnsafe(
      `SELECT * FROM (${sql}) AS "reportResult" LIMIT ${MAX_ROWS}`,
    );
    return Array.isArray(result) ? result : [];
  });
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const VALID_FORMATS = new Set(["text", "date", "datetime", "number", "currency", "percent", "boolean"]);
const VALID_OPERATORS = new Set(["eq", "neq", "contains", "startsWith", "endsWith", "gt", "gte", "lt", "lte", "empty", "notEmpty"]);
const ALIGNMENTS = {
  left: AlignmentType.LEFT,
  center: AlignmentType.CENTER,
  right: AlignmentType.RIGHT,
  justify: AlignmentType.BOTH,
  justified: AlignmentType.BOTH,
};

function safeJson(value) {
  return JSON.stringify(value, (_key, item) =>
    typeof item === "bigint" ? item.toString() : item,
  );
}

function humanizeLabel(key, rawLabel) {
  const candidate = String(rawLabel || "").trim();
  const isRawKey = !candidate || candidate === key || /^[a-z0-9_]+$/.test(candidate) || /^[a-z]+[A-Z][A-Za-z0-9]*$/.test(candidate);
  if (!isRawKey) return candidate.slice(0, 80);

  const source = candidate || String(key || "");
  return source
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .trim()
    .split(/\s+/)
    .map((word) => (ACRONYMS.has(word.toLowerCase()) ? word.toUpperCase() : word.charAt(0).toUpperCase() + word.slice(1).toLowerCase()))
    .join(" ")
    .slice(0, 80);
}

function formatDateValue(value, format, dateFormat) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  if (format === "datetime") {
    return `${date.toISOString().slice(0, 10)} ${date.toISOString().slice(11, 16)}`;
  }
  const yyyy = String(date.getUTCFullYear());
  const mm = String(date.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(date.getUTCDate()).padStart(2, "0");
  const mmm = MONTHS[date.getUTCMonth()];
  if (dateFormat === "DD MMM YYYY") return `${dd} ${mmm} ${yyyy}`;
  if (dateFormat === "DD/MM/YYYY") return `${dd}/${mm}/${yyyy}`;
  if (dateFormat === "MM/DD/YYYY") return `${mm}/${dd}/${yyyy}`;
  return `${yyyy}-${mm}-${dd}`;
}

function formatCell(value, column) {
  if (value === null || value === undefined) return "";
  if (value instanceof Date || (column.format === "date" || column.format === "datetime")) {
    return formatDateValue(value, column.format, column.dateFormat);
  }
  if (column.format === "boolean" || typeof value === "boolean") {
    if (typeof value === "boolean") return value ? "Yes" : "No";
    const lowered = String(value).trim().toLowerCase();
    if (lowered === "true" || lowered === "1" || lowered === "yes") return "Yes";
    if (lowered === "false" || lowered === "0" || lowered === "no") return "No";
  }
  if (column.format === "number" || column.format === "currency" || column.format === "percent") {
    const num = Number(value);
    if (Number.isFinite(num)) {
      if (column.format === "percent") return `${num}%`;
      if (column.format === "currency") {
        const symbol = column.currencySymbol || "₹";
        return `${symbol}${num.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
      }
      return num.toLocaleString("en-IN");
    }
  }
  if (Array.isArray(value)) {
    return value.every((item) => item === null || typeof item !== "object")
      ? value.filter((item) => item !== null && item !== undefined).join(", ")
      : safeJson(value);
  }
  if (typeof value === "object") return safeJson(value);
  return String(value);
}

function normalizeHex(value) {
  const cleaned = String(value || "").trim().replace(/^#/, "");
  if (/^[0-9a-f]{3}$/i.test(cleaned)) {
    return cleaned
      .split("")
      .map((ch) => ch + ch)
      .join("")
      .toUpperCase();
  }
  return /^[0-9a-f]{6}$/i.test(cleaned) ? cleaned.toUpperCase() : undefined;
}

function isLightHex(hex) {
  if (!hex || hex.length !== 6) return true;
  const r = parseInt(hex.slice(0, 2), 16);
  const g = parseInt(hex.slice(2, 4), 16);
  const b = parseInt(hex.slice(4, 6), 16);
  return (0.299 * r + 0.587 * g + 0.114 * b) / 255 > 0.6;
}

function normalizeFontSize(value) {
  const num = Number(value);
  if (!Number.isFinite(num) || num < 6 || num > 72) return undefined;
  return Math.round(num * 2);
}

function normalizeStyle(raw) {
  if (!raw || typeof raw !== "object") return {};
  const style = {};
  const fill = normalizeHex(raw.fill);
  const alternateFill = normalizeHex(raw.alternateFill);
  const color = normalizeHex(raw.color);
  const size = normalizeFontSize(raw.fontSize);
  const align = ALIGNMENTS[String(raw.align || "").trim().toLowerCase()];
  const font = typeof raw.font === "string" ? raw.font.trim().slice(0, 60) : "";

  if (fill) style.fill = fill;
  if (alternateFill) style.alternateFill = alternateFill;
  if (color) style.color = color;
  if (size) style.size = size;
  if (align) style.align = align;
  if (font) style.font = font;
  if (typeof raw.bold === "boolean") style.bold = raw.bold;
  if (typeof raw.italics === "boolean") style.italics = raw.italics;
  if (typeof raw.underline === "boolean") style.underline = raw.underline;
  if (typeof raw.strike === "boolean") style.strike = raw.strike;
  return style;
}

function normalizeBorders(value) {
  const raw = String(value || "").trim().toLowerCase();
  if (raw === "none") {
    const none = { style: BorderStyle.NONE, size: 0, color: "auto" };
    return { top: none, bottom: none, left: none, right: none, insideHorizontal: none, insideVertical: none };
  }
  const color = normalizeHex(raw) || DEFAULT_BORDER_COLOR;
  const edge = { style: BorderStyle.SINGLE, size: 6, color };
  return { top: edge, bottom: edge, left: edge, right: edge, insideHorizontal: edge, insideVertical: edge };
}

function normalizeRules(rawRules, availableKeys) {
  if (!Array.isArray(rawRules)) return [];
  return rawRules
    .filter((rule) => availableKeys.has(rule?.column) && VALID_OPERATORS.has(rule?.operator))
    .slice(0, 20)
    .map((rule) => ({
      column: rule.column,
      operator: rule.operator,
      value: rule.value ?? "",
      target: rule.target === "row" ? "row" : "cell",
      style: normalizeStyle(rule.style),
    }))
    .filter((rule) => Object.keys(rule.style).length > 0);
}

function evaluateRule(rule, row) {
  const raw = row[rule.column];
  const empty = raw === null || raw === undefined || String(raw).trim() === "";
  if (rule.operator === "empty") return empty;
  if (rule.operator === "notEmpty") return !empty;
  if (empty) return false;

  const actualStr = (raw instanceof Date ? raw.toISOString().slice(0, 10) : String(raw)).trim().toLowerCase();
  const targetStr = String(rule.value).trim().toLowerCase();
  if (rule.operator === "eq") return actualStr === targetStr;
  if (rule.operator === "neq") return actualStr !== targetStr;
  if (rule.operator === "contains") return actualStr.includes(targetStr);
  if (rule.operator === "startsWith") return actualStr.startsWith(targetStr);
  if (rule.operator === "endsWith") return actualStr.endsWith(targetStr);

  const actualNum = Number(raw);
  const targetNum = Number(rule.value);
  const left = Number.isFinite(actualNum) && Number.isFinite(targetNum) ? actualNum : actualStr;
  const right = Number.isFinite(actualNum) && Number.isFinite(targetNum) ? targetNum : targetStr;
  if (rule.operator === "gt") return left > right;
  if (rule.operator === "gte") return left >= right;
  if (rule.operator === "lt") return left < right;
  if (rule.operator === "lte") return left <= right;
  return false;
}

function defaultColumnAlign(format, rows, key) {
  if (format === "number" || format === "currency" || format === "percent") return AlignmentType.RIGHT;
  if (format === "boolean") return AlignmentType.CENTER;
  const sample = rows.slice(0, 20).map((row) => row[key]).filter((val) => val !== null && val !== undefined);
  if (sample.length && sample.every((val) => typeof val === "number" || typeof val === "bigint")) {
    return AlignmentType.RIGHT;
  }
  return undefined;
}

function computeColumnWidths(columns, rows) {
  const hasExplicit = columns.some((col) => Number.isFinite(col.widthPct) && col.widthPct > 0);
  const weights = hasExplicit
    ? columns.map((col) => (Number.isFinite(col.widthPct) && col.widthPct > 0 ? col.widthPct : 15))
    : columns.map((col) => {
        const sampleMax = rows.slice(0, 50).reduce(
          (max, row) => Math.max(max, formatCell(row[col.key], col).length),
          col.label.length,
        );
        return Math.min(48, Math.max(10, sampleMax));
      });

  const total = weights.reduce((sum, w) => sum + w, 0) || 1;
  const pcts = weights.map((w) => Math.max(8, Math.round((w / total) * 100)));
  const diff = 100 - pcts.reduce((sum, p) => sum + p, 0);
  if (diff !== 0 && pcts.length) {
    const widestIdx = pcts.indexOf(Math.max(...pcts));
    pcts[widestIdx] = Math.max(8, pcts[widestIdx] + diff);
  }
  return pcts;
}

function normalizePlan(rawPlan, rows) {
  const available = new Set(Object.keys(rows[0] || {}));
  const columns = Array.isArray(rawPlan.columns) ? rawPlan.columns : [];
  const selected = columns
    .filter((column) => available.has(column?.key))
    .slice(0, MAX_COLUMNS)
    .map((column) => {
      const format = VALID_FORMATS.has(column.format) ? column.format : "text";
      const widthNum = Number(column.widthPct);
      return {
        key: column.key,
        label: humanizeLabel(column.key, column.label),
        format,
        dateFormat: typeof column.dateFormat === "string" ? column.dateFormat.trim() : "",
        currencySymbol: typeof column.currencySymbol === "string" ? column.currencySymbol.trim().slice(0, 6) : "",
        widthPct: Number.isFinite(widthNum) && widthNum > 0 ? widthNum : undefined,
        defaultAlign: defaultColumnAlign(format, rows, column.key),
        headerStyle: normalizeStyle(column.headerStyle),
        style: normalizeStyle(column.style),
      };
    });
  if (!selected.length) {
    throw badRequest("The report formatter did not select usable report columns.");
  }

  const orientation = rawPlan.orientation === "landscape" || (rawPlan.orientation !== "portrait" && selected.length >= 6)
    ? "landscape"
    : "portrait";

  return {
    title: String(rawPlan.title || "").trim().slice(0, 160),
    subtitle: String(rawPlan.subtitle || "").trim().slice(0, 240),
    footerNote: String(rawPlan.footerNote || "").trim().slice(0, 240),
    orientation,
    titleStyle: normalizeStyle(rawPlan.titleStyle),
    subtitleStyle: normalizeStyle(rawPlan.subtitleStyle),
    headerStyle: normalizeStyle(rawPlan.headerStyle),
    bodyStyle: normalizeStyle(rawPlan.bodyStyle),
    borders: normalizeBorders(rawPlan.borderColor),
    rules: normalizeRules(rawPlan.rules, available),
    columns: selected,
  };
}

function buildTextParagraph(text, style, spacing) {
  const runOptions = { text };
  if (style.bold !== undefined) runOptions.bold = style.bold;
  if (style.italics !== undefined) runOptions.italics = style.italics;
  if (style.underline) runOptions.underline = {};
  if (style.strike !== undefined) runOptions.strike = style.strike;
  if (style.color) runOptions.color = style.color;
  if (style.size) runOptions.size = style.size;
  if (style.font) runOptions.font = style.font;

  const paragraphOptions = { children: [new TextRun(runOptions)] };
  if (style.align) paragraphOptions.alignment = style.align;
  if (spacing) paragraphOptions.spacing = spacing;
  return new Paragraph(paragraphOptions);
}

function buildStyledCell(text, style, width) {
  const cellOptions = {
    children: [buildTextParagraph(text, style)],
    width: { size: width, type: WidthType.PERCENTAGE },
    margins: CELL_MARGINS,
    verticalAlign: VerticalAlign.CENTER,
  };
  if (style.fill) {
    cellOptions.shading = { type: ShadingType.CLEAR, color: "auto", fill: style.fill };
  }
  return new TableCell(cellOptions);
}

function resolveHeaderStyle(plan, column) {
  const merged = { ...DEFAULT_HEADER_STYLE, ...plan.headerStyle, ...column.headerStyle };
  const explicitColor = column.headerStyle.color || plan.headerStyle.color;
  if (!explicitColor && merged.fill) {
    merged.color = isLightHex(merged.fill) ? "0F172A" : "FFFFFF";
  }
  if (!merged.align && column.defaultAlign) merged.align = column.defaultAlign;
  return merged;
}

function resolveBodyStyle(plan, column, row, rowIndex) {
  const hasExplicitFill = Boolean(plan.bodyStyle.fill);
  const baseFill = plan.bodyStyle.alternateFill
    ? (rowIndex % 2 === 1 ? plan.bodyStyle.alternateFill : plan.bodyStyle.fill)
    : (!hasExplicitFill && rowIndex % 2 === 1 ? DEFAULT_BODY_STYLE.alternateFill : plan.bodyStyle.fill);

  const ruleStyle = {};
  for (const rule of plan.rules) {
    if ((rule.target === "row" || rule.column === column.key) && evaluateRule(rule, row)) {
      Object.assign(ruleStyle, rule.style);
    }
  }

  const merged = {
    color: DEFAULT_BODY_STYLE.color,
    size: DEFAULT_BODY_STYLE.size,
    font: DEFAULT_BODY_STYLE.font,
    ...plan.bodyStyle,
    ...(baseFill ? { fill: baseFill } : {}),
    ...column.style,
    ...ruleStyle,
  };
  if (!merged.align && column.defaultAlign) merged.align = column.defaultAlign;
  const explicitColor = ruleStyle.color || column.style.color || plan.bodyStyle.color;
  if (!explicitColor && merged.fill) {
    merged.color = isLightHex(merged.fill) ? "0F172A" : "FFFFFF";
  }
  return merged;
}

function buildDocument(plan, rows) {
  const widths = computeColumnWidths(plan.columns, rows);
  const header = new TableRow({
    tableHeader: true,
    cantSplit: true,
    children: plan.columns.map((column, index) =>
      buildStyledCell(column.label, resolveHeaderStyle(plan, column), widths[index]),
    ),
  });
  const body = rows.map((row, rowIndex) =>
    new TableRow({
      cantSplit: true,
      children: plan.columns.map((column, index) =>
        buildStyledCell(
          formatCell(row[column.key], column).slice(0, 5000),
          resolveBodyStyle(plan, column, row, rowIndex),
          widths[index],
        ),
      ),
    }),
  );

  const children = [];
  if (plan.title) {
    children.push(
      buildTextParagraph(
        plan.title,
        { ...DEFAULT_TITLE_STYLE, ...plan.titleStyle },
        { after: plan.subtitle ? 60 : 180 },
      ),
    );
  }
  if (plan.subtitle) {
    children.push(
      buildTextParagraph(
        plan.subtitle,
        { ...DEFAULT_SUBTITLE_STYLE, ...plan.subtitleStyle },
        { after: 180 },
      ),
    );
  }

  children.push(
    new Table({
      rows: [header, ...body],
      width: { size: 100, type: WidthType.PERCENTAGE },
      borders: plan.borders,
    }),
  );

  if (plan.footerNote) {
    children.push(
      buildTextParagraph(
        plan.footerNote,
        { ...DEFAULT_SUBTITLE_STYLE, italics: true, size: 18 },
        { before: 160 },
      ),
    );
  }

  return new Document({
    sections: [
      {
        properties: {
          page: {
            margin: PAGE_MARGINS,
            ...(plan.orientation === "landscape" ? { size: { orientation: "landscape" } } : {}),
          },
        },
        children,
      },
    ],
  });
}

export async function createAiReport({ provider, prompt }) {
  const request = String(prompt || "").trim().slice(0, MAX_PROMPT_CHARS);
  if (!request) throw badRequest("Describe the report you want to create.");

  const queryText = await askModel(provider,
    `You translate report requests into exactly one safe PostgreSQL SELECT query. Return JSON only: {"sql":"..."}. ${DATABASE_SCHEMA}\nAll PostgreSQL table names and camelCase column names are case-sensitive and MUST be double-quoted (for example, "Company", "Division", "CompanyDetail", "Meeting", "incorporationDate", "divisionId", "companyId"). Always alias ambiguous or joined columns clearly with double quotes (e.g., c.name AS "companyName", d.name AS "divisionName") so column keys never collide. Return only columns needed by the request. Never use SELECT *, never modify data, never include comments, and add LIMIT ${MAX_ROWS}.`,
    `Report request: ${request}`);
  const { sql } = parseJson(queryText, "The report planner returned an invalid query response.");
  const rows = await fetchRows(validateSelect(sql));
  if (!rows.length) throw badRequest("No records matched this report request.");

  const planText = await askModel(provider,
    `You are an expert Word (.docx) report designer. Format the data set into a polished, executive-ready report matching the user's request. Return JSON only:
{
  "title": "Clean Report Title",
  "subtitle": "",
  "footerNote": "",
  "orientation": "portrait" | "landscape",
  "titleStyle": { "color": "HEX", "fontSize": 16, "bold": true, "italics": false, "underline": false, "font": "Calibri", "align": "left"|"center"|"right" },
  "subtitleStyle": {},
  "headerStyle": { "fill": "HEX", "color": "HEX", "bold": true, "italics": false, "underline": false, "fontSize": 10.5, "font": "Calibri", "align": "left"|"center"|"right" },
  "bodyStyle": { "fill": "HEX", "color": "HEX", "bold": false, "italics": false, "underline": false, "fontSize": 10, "font": "Calibri", "align": "left"|"center"|"right" },
  "borderColor": "94A3B8",
  "columns": [{
    "key": "exact data key",
    "label": "Human-Readable Title Case Heading",
    "format": "text"|"date"|"datetime"|"number"|"currency"|"percent"|"boolean",
    "dateFormat": "YYYY-MM-DD"|"DD MMM YYYY"|"DD/MM/YYYY"|"MM/DD/YYYY",
    "currencySymbol": "",
    "widthPct": 25,
    "headerStyle": {},
    "style": {}
  }],
  "rules": [{
    "column": "exact data key",
    "operator": "eq"|"neq"|"contains"|"startsWith"|"endsWith"|"gt"|"gte"|"lt"|"lte"|"empty"|"notEmpty",
    "value": "",
    "target": "cell"|"row",
    "style": { "fill": "HEX", "color": "HEX", "bold": true, "italics": false }
  }]
}
Guidelines:
1. Column "label": ALWAYS convert raw database keys into clean, human-readable Title Case headings (e.g. "name" -> "Company Name", "incorporationDate" -> "Incorporation Date", "divisionName" -> "Division"). Never output raw camelCase or snake_case column names as headings.
2. Title & subtitle: Provide a concise, professional "title" describing the report unless the user asks for no title. Use "subtitle" only if helpful (e.g. record count or filter summary).
3. Borders & alternating rows: Always keep visible borders (default "94A3B8"); ONLY set "borderColor": "none" if the user explicitly asks for no borders. Do NOT set "alternateFill" in bodyStyle unless the user explicitly asks for striped/alternating row colors.
4. Styling intelligence: Use 6-digit hex colors without #. Choose tasteful, harmonious, readable shades (never harsh neon like #0000FF or #FF00FF unless specifically asked for an exact hex). Keep strong contrast between fill and font color. Style both headerStyle and bodyStyle cohesively when a theme/color is requested; apply column-specific styles only to the requested columns; use "rules" for any conditional/status/value highlighting requested. Omit style overrides if the user didn't specify styling so crisp defaults apply.
5. Keep "key" strictly matching Available columns. Do not invent columns or data.`,
    `User request: ${request}\nTotal rows: ${rows.length}\nAvailable columns: ${safeJson(Object.keys(rows[0]))}\nRepresentative data (for formatting only): ${safeJson(rows.slice(0, 20))}`);
  const plan = normalizePlan(parseJson(planText, "The report formatter returned an invalid layout response."), rows);
  const buffer = await Packer.toBuffer(buildDocument(plan, rows));
  return { buffer, rowCount: rows.length, model: provider === "groq" ? config.groqModel : config.geminiModel };
}
