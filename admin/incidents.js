import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { STORE_FILE } from "./store.js";

// Agent/MCP writers can replace registry.json from an in-memory snapshot.
// Keep operator decisions in a separate file so those writes cannot erase them.
const INCIDENTS_FILE = process.env.OPSKEEP_INCIDENTS_FILE || `${STORE_FILE}.incidents.json`;
const KINDS = {
  deployment: "Check the deployment result and confirm whether production is affected.",
  domain: "Verify the expiry in the registrar and decide whether to renew.",
  invoice: "Check the billing record and decide whether to follow up or pay.",
  other: "Verify the source and choose an owner and a next step.",
};
const SEVERITIES = { high: 0, medium: 1, low: 2 };
export const REVIEW_STATES = ["open", "acknowledged", "resolved"];

function readQueue() {
  try {
    const data = JSON.parse(fs.readFileSync(INCIDENTS_FILE, "utf8"));
    if (!Array.isArray(data.signals) || !data.reviews || Array.isArray(data.reviews) || typeof data.reviews !== "object") {
      throw new Error("Invalid incident queue format.");
    }
    return data;
  } catch (err) {
    if (err.code === "ENOENT") return { signals: [], reviews: {} };
    throw err;
  }
}

function writeQueue(data) {
  fs.mkdirSync(path.dirname(INCIDENTS_FILE), { recursive: true, mode: 0o700 });
  const temp = `${INCIDENTS_FILE}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temp, JSON.stringify(data, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    fs.renameSync(temp, INCIDENTS_FILE);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

function field(value, label, max, required = false) {
  if (value == null && !required) return "";
  if (typeof value !== "string") throw new Error(`${label} must be text.`);
  const clean = value.trim();
  if (required && !clean) throw new Error(`${label} is required.`);
  if (clean.length > max) throw new Error(`${label} is limited to ${max} characters.`);
  return clean;
}

function safeEvidenceLink(link) {
  if (!link) return "";
  const message = "Use an HTTPS source link without credentials.";
  let url;
  try { url = new URL(link); } catch { throw new Error(message); }
  if (url.protocol !== "https:" || url.username || url.password ||
      [...url.searchParams.keys()].some((key) => /token|secret|signature|credential|^key$|^sig$|^x-amz-/i.test(key))) {
    throw new Error(message);
  }
  return url.href;
}

export function validateSignal(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("A signal record is required.");
  const kind = field(input.kind, "Category", 24, true);
  const severity = field(input.severity, "Priority", 16, true);
  if (!Object.hasOwn(KINDS, kind)) throw new Error("Choose a valid category.");
  if (!Object.hasOwn(SEVERITIES, severity)) throw new Error("Choose a valid priority.");
  const dueDate = field(input.dueDate, "Due date", 10);
  if (dueDate) {
    const d = new Date(`${dueDate}T00:00:00Z`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dueDate) || Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== dueDate) {
      throw new Error("Use a valid due date (YYYY-MM-DD).");
    }
  }
  return {
    kind, severity, dueDate,
    title: field(input.title, "Title", 120, true),
    source: field(input.source, "Source", 60, true),
    reference: field(input.reference, "Event reference", 140),
    evidence: field(input.evidence, "Evidence", 700, true),
    owner: field(input.owner, "Suggested owner", 80),
    sourceUrl: safeEvidenceLink(field(input.sourceUrl, "Source link", 500)),
    nextStep: field(input.nextStep, "Suggested next step", 280) || KINDS[kind],
  };
}

const normalize = (text) => text.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
const digest = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 24);

export function recordSignal(signal, now = new Date().toISOString()) {
  const data = readQueue();
  const id = `notice-${digest([signal.kind, normalize(signal.source), normalize(signal.reference || signal.title)])}`;
  const existing = data.signals.find((item) => item.id === id);
  if (existing) return { incident: withReview(existing, data), duplicate: true };
  const incident = { id, ...signal, createdAt: now };
  data.signals.push(incident);
  writeQueue(data);
  return { incident: withReview(incident, data), duplicate: false };
}

function failedRuns(registry) {
  return Object.entries(registry.agentRuns ?? {}).flatMap(([runId, run]) => {
    if (run?.status !== "failed") return [];
    const client = registry.clients?.[run.clientId]?.name;
    return [{
      id: `run-${digest(runId)}`, kind: "agent", severity: "high", title: client ? `Agent run failed · ${client}` : "Agent run failed",
      source: "OpsKeep agent runs", reference: runId, dueDate: "", sourceUrl: "", owner: "OpsKeep operator",
      evidence: `Run ${runId} is marked failed in the OpsKeep registry.`,
      nextStep: "Review the failed run and decide whether it needs a retry or a handoff.",
      createdAt: run.finishedAt || run.createdAt || "",
    }];
  });
}

function withReview(item, data) {
  const review = data.reviews[item.id];
  return { ...item, status: review?.status || "open", reviewedAt: review?.at || null, reviewedBy: review?.by || null };
}

export function listIncidents(registry) {
  const data = readQueue();
  const incidents = [...data.signals, ...failedRuns(registry)].map((item) => withReview(item, data));
  return incidents.sort((a, b) => (SEVERITIES[a.severity] - SEVERITIES[b.severity]) ||
    (a.dueDate || "9999-12-31").localeCompare(b.dueDate || "9999-12-31") ||
    String(b.createdAt).localeCompare(String(a.createdAt)) || a.id.localeCompare(b.id));
}

export function reviewIncident(registry, id, status, user, now = new Date().toISOString()) {
  if (!REVIEW_STATES.includes(status)) return { error: "Choose a valid review status.", code: 400 };
  const data = readQueue();
  const item = data.signals.find((x) => x.id === id) || failedRuns(registry).find((x) => x.id === id);
  if (!item) return { error: "Incident not found.", code: 404 };
  if ((data.reviews[id]?.status || "open") !== status) {
    data.reviews[id] = { status, at: now, by: user };
    writeQueue(data);
  }
  return { incident: withReview(item, data) };
}
