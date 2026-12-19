import nodemailer from 'nodemailer';
import { GoogleGenAI } from '@google/genai';
import type { SupportedLang } from '../config';
import { getDb, nowIso, uuid } from '../db';
import { sendSmsAsync } from './telephonySmsAdapter';

const AI_TIMEOUT_MS = 6000;

export interface DispatchBriefResult {
  aiBrief: string;
  smsSummary: string;
  aiProvider: 'gemini' | 'heuristic';
}

export function hasGmailCredentials(): boolean {
  const user = process.env.GMAIL_USER || process.env.SMTP_USER;
  const pass = process.env.GMAIL_APP_PASSWORD || process.env.SMTP_PASS;
  return Boolean(user && pass && !user.includes('example') && pass.trim().length >= 8);
}

function createTransporter() {
  const user = (process.env.GMAIL_USER || process.env.SMTP_USER || '').trim();
  const pass = (process.env.GMAIL_APP_PASSWORD || process.env.SMTP_PASS || '').trim();
  const host = process.env.SMTP_HOST?.trim();
  if (host) {
    return nodemailer.createTransport({
      host,
      port: Number(process.env.SMTP_PORT || 587),
      secure: process.env.SMTP_SECURE === 'true',
      auth: { user, pass },
    });
  }
  return nodemailer.createTransport({
    service: 'gmail',
    auth: { user, pass },
  });
}

export async function generateAiWorkerBrief(params: {
  ticketId: string;
  title: string;
  description: string;
  categoryName: string;
  wardName: string;
  address?: string | null;
  slaHours: number;
  priorityBand: string;
}): Promise<DispatchBriefResult> {
  const fallbackBrief = `1. Inspect ${params.categoryName} issue at ${params.wardName}${params.address ? ` (${params.address})` : ''}.\n2. Capture geotagged before/after photo proof within ${params.slaHours}h SLA (${params.priorityBand.toUpperCase()} priority).`;
  const fallbackSms = `NagarSeva [${params.ticketId}] ${params.title.slice(0, 48)} | ${params.wardName} | SLA ${params.slaHours}h (${params.priorityBand.toUpperCase()})`;

  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey || apiKey === 'MY_GEMINI_API_KEY' || apiKey.length <= 10) {
    return { aiBrief: fallbackBrief, smsSummary: fallbackSms.slice(0, 158), aiProvider: 'heuristic' };
  }

  try {
    const ai = new GoogleGenAI({ apiKey });
    const prompt = `You are NagarSeva's AI Field Dispatch Copilot.
Create a concise, practical field action brief for a municipal worker assigned to:
- Ticket: ${params.ticketId} (${params.priorityBand} priority, ${params.slaHours}h SLA)
- Category: ${params.categoryName}
- Ward/Address: ${params.wardName}${params.address ? `, ${params.address}` : ''}
- Title: ${params.title}
- Description: ${params.description}

Return strict JSON only:
{"aiBrief":"2 short numbered steps (tools/safety + verification hint), max 220 chars","smsSummary":"1-line SMS under 145 chars including ticket ID and ward"}`;

    const res = await Promise.race([
      ai.models.generateContent({ model: 'gemini-3.5-flash-lite', contents: prompt }),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('Gemini timeout')), AI_TIMEOUT_MS)),
    ]);
    const raw = (res.text || '').replace(/```json|```/g, '').trim();
    const parsed = JSON.parse(raw) as { aiBrief?: string; smsSummary?: string };
    if (parsed.aiBrief && parsed.smsSummary) {
      return {
        aiBrief: String(parsed.aiBrief).slice(0, 320),
        smsSummary: String(parsed.smsSummary).slice(0, 158),
        aiProvider: 'gemini',
      };
    }
  } catch {
    // Graceful fallback to deterministic civic brief
  }

  return { aiBrief: fallbackBrief, smsSummary: fallbackSms.slice(0, 158), aiProvider: 'heuristic' };
}

export async function sendWorkerGmailNotification(params: {
  workerUserId?: string | null;
  toEmail: string;
  workerName: string;
  ticketId: string;
  title: string;
  wardName: string;
  slaHours: number;
  priorityBand: string;
  aiBrief: string;
  aiProvider: 'gemini' | 'heuristic';
}) {
  const db = getDb();
  const id = uuid();
  const now = nowIso();
  const subject = `[NagarSeva] Assigned ${params.ticketId} · ${params.priorityBand.toUpperCase()} (${params.slaHours}h SLA)`;
  const textBody = [
    `Namaste ${params.workerName},`,
    '',
    `You have been assigned a civic complaint on NagarSeva:`,
    `Ticket ID: ${params.ticketId}`,
    `Issue: ${params.title}`,
    `Ward: ${params.wardName}`,
    `Priority / SLA: ${params.priorityBand.toUpperCase()} · ${params.slaHours} hours`,
    '',
    `AI Field Action Brief (${params.aiProvider === 'gemini' ? 'Gemini AI' : 'Smart Triage'}):`,
    params.aiBrief,
    '',
    `Please upload geotagged after-photo proof upon resolution.`,
    `— NagarSeva Dispatch Desk`,
  ].join('\n');

  const htmlBody = `
    <div style="font-family:Inter,Arial,sans-serif;max-width:560px;margin:0 auto;border:1px solid #d5dde8;border-radius:12px;overflow:hidden;">
      <div style="height:6px;background:linear-gradient(90deg,#FF9933 33%,#FFFFFF 33%,#FFFFFF 66%,#138808 66%);"></div>
      <div style="padding:20px;background:#ffffff;color:#0b132b;">
        <h2 style="margin:0 0 8px;color:#0f2a6b;">Namaste ${params.workerName}</h2>
        <p style="margin:0 0 14px;font-size:14px;">A civic ticket has been assigned to you:</p>
        <div style="background:#f0f4fa;border-radius:8px;padding:12px;font-size:13px;margin-bottom:14px;">
          <div><strong>Ticket ID:</strong> ${params.ticketId}</div>
          <div><strong>Issue:</strong> ${params.title}</div>
          <div><strong>Ward:</strong> ${params.wardName}</div>
          <div><strong>Priority &amp; SLA:</strong> ${params.priorityBand.toUpperCase()} · ${params.slaHours}h</div>
        </div>
        <div style="background:#fff7ed;border:1px solid #fdba74;border-radius:8px;padding:12px;font-size:13px;">
          <div style="font-weight:700;color:#c25e00;margin-bottom:4px;">AI Field Action Brief (${params.aiProvider === 'gemini' ? 'Gemini AI' : 'Smart Triage'})</div>
          <div style="white-space:pre-line;">${params.aiBrief}</div>
        </div>
      </div>
    </div>`;

  const live = hasGmailCredentials();
  const provider = live ? 'gmail_smtp' : 'gmail_sandbox';

  db.prepare(
    `INSERT INTO email_logs (id, recipient_user_id, recipient_email, subject, body, ai_brief, ai_provider, provider, status, related_ticket_id, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    id,
    params.workerUserId || null,
    params.toEmail,
    subject,
    textBody,
    params.aiBrief,
    params.aiProvider,
    provider,
    live ? 'queued' : 'simulated',
    params.ticketId,
    now
  );

  if (!live) {
    return { id, status: 'simulated', provider, aiProvider: params.aiProvider };
  }

  try {
    const transporter = createTransporter();
    const fromAddr = (process.env.GMAIL_USER || process.env.SMTP_USER || 'no-reply@nagarseva.in').trim();
    const info = await transporter.sendMail({
      from: `"NagarSeva Dispatch" <${fromAddr}>`,
      to: params.toEmail,
      subject,
      text: textBody,
      html: htmlBody,
    });
    db.prepare('UPDATE email_logs SET status = ?, provider_message_id = ? WHERE id = ?').run(
      'sent',
      info.messageId || null,
      id
    );
    return { id, status: 'sent', provider, messageId: info.messageId, aiProvider: params.aiProvider };
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'smtp_error';
    db.prepare('UPDATE email_logs SET status = ?, error_message = ? WHERE id = ?').run('failed', msg, id);
    return { id, status: 'failed', provider, error: msg, aiProvider: params.aiProvider };
  }
}

export async function dispatchWorkerAssignmentNotifications(params: {
  workerId: string;
  ticketId: string;
  title: string;
  description: string;
  categoryName: string;
  wardName: string;
  address?: string | null;
  slaHours: number;
  priorityBand: string;
}) {
  const db = getDb();
  const worker = db
    .prepare('SELECT id, full_name, email, phone, preferred_lang FROM users WHERE id = ?')
    .get(params.workerId) as
    | { id: string; full_name: string; email: string | null; phone: string; preferred_lang: string | null }
    | undefined;
  if (!worker) return null;

  const brief = await generateAiWorkerBrief({
    ticketId: params.ticketId,
    title: params.title,
    description: params.description,
    categoryName: params.categoryName,
    wardName: params.wardName,
    address: params.address,
    slaHours: params.slaHours,
    priorityBand: params.priorityBand,
  });

  // 1. In-app notification
  db.prepare('INSERT INTO notifications (id, user_id, title_key, body_key, params_json, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(
    uuid(),
    worker.id,
    'notif.worker_assigned_title',
    'notif.worker_assigned_body',
    JSON.stringify({ ticketId: params.ticketId, ward: params.wardName, aiBrief: brief.aiBrief }),
    nowIso()
  );

  // 2. Registered mobile SMS dispatch
  const smsResult = await sendSmsAsync({
    phone: worker.phone,
    body: brief.smsSummary,
    lang: (worker.preferred_lang || 'en') as SupportedLang,
    dltTemplateId: 'DLT-NS-WRK-01',
  });

  // 3. Gmail notification dispatch
  const targetEmail = worker.email || `${worker.id}@worker.nagarseva.local`;
  const emailResult = await sendWorkerGmailNotification({
    workerUserId: worker.id,
    toEmail: targetEmail,
    workerName: worker.full_name,
    ticketId: params.ticketId,
    title: params.title,
    wardName: params.wardName,
    slaHours: params.slaHours,
    priorityBand: params.priorityBand,
    aiBrief: brief.aiBrief,
    aiProvider: brief.aiProvider,
  });

  return { brief, smsResult, emailResult, workerPhone: worker.phone, workerEmail: targetEmail };
}
