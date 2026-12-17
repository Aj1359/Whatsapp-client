// Append progress and message breakdown to campaigns route
import { Router, Request, Response } from 'express';
import multer from 'multer';
import { z } from 'zod';
import { pool } from '../db/pool.js';
import { WhatsAppClient } from '../whatsapp/client.js';
import { buildTemplateBodyComponents, buildTemplateButtonComponents } from '../whatsapp/templateComponents.js';
import { decryptToken } from '../lib/crypto.js';
import { normalisePhoneNumber } from '../lib/phone.js';
import { env } from '../config/env.js';
import { requireAuth } from '../middleware/auth.js';
import { getOrgId } from './settings.js';
import { logger } from '../config/logger.js';

const router = Router();
router.use(requireAuth);

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 100 * 1024 * 1024 }, // 100MB limit for Video, PDF documents, and Images
});

// ── GET /api/campaigns ───────────────────────────────────────────────────────
router.get('/', async (req: Request, res: Response) => {
  const orgId = getOrgId(req);
  let client;
  try {
    client = await pool.connect();
    const { rows } = await client.query(
      `SELECT c.id, c.org_id, c.name, c.kind, c.template_id, c.list_id,
              c.image_path, c.media_id, c.variables, c.status, c.pause_reason,
              c.scheduled_at, c.started_at, c.completed_at, c.total, c.created_at,
              t.name as template_name,
              l.name as list_name,
              COUNT(m.id)::int as messages_count,
              COUNT(m.id) FILTER (WHERE m.status = 'sent')::int as sent_count,
              COUNT(m.id) FILTER (WHERE m.status = 'delivered')::int as delivered_count,
              COUNT(m.id) FILTER (WHERE m.status = 'read')::int as read_count,
              COUNT(m.id) FILTER (WHERE m.status = 'failed')::int as failed_count
       FROM campaigns c
       LEFT JOIN templates t ON c.template_id = t.id
       LEFT JOIN lists l ON c.list_id = l.id
       LEFT JOIN messages m ON c.id = m.campaign_id
       WHERE c.org_id = $1
       GROUP BY c.id, t.name, l.name
       ORDER BY c.created_at DESC`,
      [orgId]
    );

    return res.json({ data: rows, total: rows.length });
  } catch (err: any) {
    return res.status(500).json({
      error: { code: 'DATABASE_ERROR', message: err.message },
    });
  } finally {
    if (client) client.release();
  }
});

// ── GET /api/campaigns/:id/progress (Live verified counts from messages table) 
router.get('/:id/progress', async (req: Request, res: Response) => {
  const orgId = getOrgId(req);
  let client;
  try {
    client = await pool.connect();
    const { rows: campRows } = await client.query(
      `SELECT id, name, status, total, started_at, completed_at, pause_reason FROM campaigns WHERE id = $1 AND org_id = $2`,
      [req.params.id, orgId]
    );

    if (campRows.length === 0) {
      return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Campaign not found' } });
    }

    const { rows: counts } = await client.query(
      `SELECT
         COUNT(*)::int as total,
         COUNT(*) FILTER (WHERE status = 'queued')::int as queued,
         COUNT(*) FILTER (WHERE status = 'sending')::int as sending,
         COUNT(*) FILTER (WHERE status = 'sent')::int as sent_only,
         COUNT(*) FILTER (WHERE status IN ('delivered', 'read'))::int as delivered,
         COUNT(*) FILTER (WHERE status = 'read')::int as read,
         COUNT(*) FILTER (WHERE status = 'failed')::int as failed,
         COUNT(*) FILTER (WHERE status = 'skipped')::int as skipped
       FROM messages
       WHERE campaign_id = $1 AND org_id = $2`,
      [req.params.id, orgId]
    );

    // Check count of inbound customer replies matched to this campaign
    const { rows: replyCount } = await client.query(
      `SELECT COUNT(*)::int as replied FROM inbound_messages WHERE matched_campaign_id = $1 AND org_id = $2`,
      [req.params.id, orgId]
    );

    const { rows: failureReasons } = await client.query(
      `SELECT error_code, error_message, COUNT(*)::int as count
       FROM messages
       WHERE campaign_id = $1 AND org_id = $2 AND status = 'failed'
       GROUP BY error_code, error_message
       ORDER BY count DESC`,
      [req.params.id, orgId]
    );

    const c = counts[0] || { total: 0, queued: 0, sending: 0, sent_only: 0, delivered: 0, read: 0, failed: 0, skipped: 0 };
    return res.json({
      data: {
        campaign: campRows[0],
        counts: {
          total: c.total,
          queued: c.queued,
          sending: c.sending,
          sent: c.sent_only,
          delivered: c.delivered,
          read: c.read,
          failed: c.failed,
          skipped: c.skipped,
          replied: replyCount[0]?.replied || 0,
        },
        failure_reasons: failureReasons,
      },
    });
  } catch (err: any) {
    return res.status(500).json({ error: { code: 'DATABASE_ERROR', message: err.message } });
  } finally {
    if (client) client.release();
  }
});

// ── GET /api/campaigns/:id/messages (Per-contact delivery status & timestamps) 
router.get('/:id/messages', async (req: Request, res: Response) => {
  const orgId = getOrgId(req);
  const { status, page = '1', limit = '50' } = req.query as Record<string, string>;
  const pageNum = Math.max(1, parseInt(page, 10));
  const limitNum = Math.min(100, Math.max(1, parseInt(limit, 10)));
  const offset = (pageNum - 1) * limitNum;

  let client;
  try {
    client = await pool.connect();

    let whereClause = `WHERE m.campaign_id = $1 AND m.org_id = $2`;
    const params: any[] = [req.params.id, orgId];

    if (status) {
      if (status === 'delivered_not_seen') {
        whereClause += ` AND m.status = 'delivered'`;
      } else if (status === 'seen') {
        whereClause += ` AND m.status = 'read'`;
      } else if (status === 'sent_not_delivered') {
        whereClause += ` AND m.status = 'sent'`;
      } else {
        params.push(status);
        whereClause += ` AND m.status = $${params.length}`;
      }
    }

    const { rows: countRes } = await client.query(
      `SELECT COUNT(*) FROM messages m ${whereClause}`,
      params
    );
    const total = parseInt(countRes[0].count, 10);

    const { rows } = await client.query(
      `SELECT m.id, m.status, m.wa_message_id, m.error_code, m.error_message,
              m.queued_at, m.sent_at, m.delivered_at, m.read_at, m.failed_at,
              c.id as contact_id, c.name as contact_name, c.whatsapp_e164
       FROM messages m
       JOIN contacts c ON m.contact_id = c.id
       ${whereClause}
       ORDER BY m.id ASC
       LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, limitNum, offset]
    );

    return res.json({
      data: rows,
      total,
      page: pageNum,
      limit: limitNum,
    });
  } catch (err: any) {
    return res.status(500).json({ error: { code: 'DATABASE_ERROR', message: err.message } });
  } finally {
    if (client) client.release();
  }
});

// Helper: Resolve uploaded file, custom URL, or Meta template handle into an official Meta media_id
async function resolveTemplateMediaId(
  waClient: WhatsAppClient,
  phoneNumberId: string,
  token: string,
  template: { header_type?: string | null; components?: any[] },
  uploadedFile?: Express.Multer.File,
  headerImageUrl?: string
): Promise<string | null> {
  const hType = (template.header_type || '').toLowerCase();
  const expectedType: 'image' | 'video' | 'document' =
    hType === 'video' ? 'video' : hType === 'document' ? 'document' : 'image';

  if (uploadedFile) {
    const upRes = await waClient.uploadMedia(
      phoneNumberId,
      token,
      uploadedFile.buffer,
      uploadedFile.mimetype,
      uploadedFile.originalname || 'media.bin'
    );
    return upRes.mediaId;
  }

  let candidateUrl = headerImageUrl && typeof headerImageUrl === 'string' ? headerImageUrl.trim() : '';
  if (!candidateUrl && (hType === 'image' || hType === 'video' || hType === 'document')) {
    const comps = Array.isArray(template.components) ? template.components : [];
    const headerComp = comps.find((c: any) => c.type === 'HEADER');
    candidateUrl = headerComp?.example?.header_handle?.[0] || '';
  }

  if (!candidateUrl) return null;
  if (/^\d+$/.test(candidateUrl)) return candidateUrl;

  if (candidateUrl.startsWith('http://') || candidateUrl.startsWith('https://')) {
    const upRes = await waClient.uploadMediaFromUrl(phoneNumberId, token, candidateUrl, expectedType);
    return upRes.mediaId;
  }

  return candidateUrl;
}

// ── POST /api/campaigns/test-send (Direct 1-10 Number Test Send) ─────────────
router.post('/test-send', upload.any(), async (req: Request, res: Response) => {
  const orgId = getOrgId(req);
  const {
    template_id,
    template_name,
    phones,
    phone,
    customer_name,
    header_image_url,
    variables: variablesJson,
  } = req.body;

  const rawPhonesInput = phones ?? phone ?? '';
  const phoneList: string[] = Array.isArray(rawPhonesInput)
    ? rawPhonesInput
    : String(rawPhonesInput)
        .split(/[\n,;]+/)
        .map((p) => p.trim())
        .filter(Boolean);

  if ((!template_id && !template_name) || phoneList.length === 0) {
    return res.status(400).json({
      error: { code: 'INVALID_INPUT', message: 'template_id and at least one phone number are required' },
    });
  }

  let vars: Record<string, any> = {};
  if (variablesJson) {
    try {
      vars = typeof variablesJson === 'string' ? JSON.parse(variablesJson) : variablesJson;
    } catch {}
  }

  let client;
  try {
    client = await pool.connect();

    const { rows: accRows } = await client.query(
      `SELECT phone_number_id, waba_id, display_phone, token_encrypted, graph_version FROM whatsapp_accounts WHERE org_id = $1`,
      [orgId]
    );
    if (accRows.length === 0) {
      return res.status(400).json({
        error: { code: 'WHATSAPP_NOT_CONFIGURED', message: 'WhatsApp account not configured' },
      });
    }

    const { phone_number_id, waba_id, display_phone, token_encrypted, graph_version } = accRows[0];
    const token = decryptToken(token_encrypted, env.ENCRYPTION_KEY);
    const waClient = new WhatsAppClient(graph_version || 'v21.0');
    const senderDigits = (display_phone || '').replace(/\D/g, '');

    const parsedTemplateId = template_id ? parseInt(String(template_id), 10) : NaN;
    let tRows: any[] = [];
    if (!Number.isNaN(parsedTemplateId)) {
      const r = await client.query(
        `SELECT id, name, language, status, header_type, components FROM templates WHERE id = $1 AND org_id = $2`,
        [parsedTemplateId, orgId]
      );
      tRows = r.rows;
    }
    if (tRows.length === 0 && template_name) {
      const r = await client.query(
        `SELECT id, name, language, status, header_type, components FROM templates WHERE name = $1 AND org_id = $2 ORDER BY id DESC LIMIT 1`,
        [String(template_name).trim(), orgId]
      );
      tRows = r.rows;
    }
    if (tRows.length === 0) {
      return res.status(404).json({ error: { code: 'TEMPLATE_NOT_FOUND', message: 'Template not found. Click Sync from Meta first.' } });
    }
    const template = tRows[0];
    if (template.status?.toLowerCase() !== 'approved') {
      return res.status(400).json({
        error: {
          code: 'TEMPLATE_NOT_APPROVED',
          message: `Template status is '${template.status}'. Only 'approved' templates can be sent.`,
        },
      });
    }

    const uploadedFile =
      req.files && Array.isArray(req.files) && req.files.length > 0
        ? (req.files as Express.Multer.File[])[0]
        : req.file;

    let mediaId: string | null = null;
    try {
      mediaId = await resolveTemplateMediaId(waClient, phone_number_id, token, template, uploadedFile, header_image_url);
    } catch (mediaErr: any) {
      // If a Meta scontent sample URL expired, refresh live sample URL from Meta and retry once
      if (!uploadedFile && waba_id && typeof header_image_url === 'string' && header_image_url.includes('scontent.whatsapp.net')) {
        try {
          const liveTemplates = await waClient.listTemplates(waba_id, token);
          const fresh = liveTemplates.find((mt: any) => mt.name === template.name && mt.language === template.language)
            || liveTemplates.find((mt: any) => mt.name === template.name);
          const freshHandle = (fresh?.components || []).find((c: any) => c.type === 'HEADER')?.example?.header_handle?.[0];
          if (freshHandle) {
            mediaId = await resolveTemplateMediaId(waClient, phone_number_id, token, template, undefined, freshHandle);
          } else {
            throw mediaErr;
          }
        } catch (retryErr: any) {
          return res.status(400).json({
            error: { code: 'MEDIA_UPLOAD_FAILED', message: `Failed to upload header media to Meta: ${retryErr.message}` },
          });
        }
      } else {
        return res.status(400).json({
          error: { code: 'MEDIA_UPLOAD_FAILED', message: `Failed to upload header media to Meta: ${mediaErr.message}` },
        });
      }
    }

    const components: any[] = [];
    if (mediaId) {
      const hType = (template.header_type || 'image').toLowerCase();
      if (hType === 'video') {
        components.push({ type: 'header', parameters: [{ type: 'video', video: { id: mediaId } }] });
      } else if (hType === 'document') {
        components.push({
          type: 'header',
          parameters: [{ type: 'document', document: { id: mediaId, filename: 'document.pdf' } }],
        });
      } else {
        components.push({ type: 'header', parameters: [{ type: 'image', image: { id: mediaId } }] });
      }
    }

    const bodyComponents = buildTemplateBodyComponents(
      template.components,
      (customer_name || 'Customer').trim(),
      vars
    );
    components.push(...bodyComponents);

    const buttonComponents = buildTemplateButtonComponents(template.components, vars);
    components.push(...buttonComponents);

    const results: Array<{ phone: string; success: boolean; wa_message_id?: string; error?: string }> = [];
    for (const rawPhone of phoneList.slice(0, 10)) {
      const norm = normalisePhoneNumber(rawPhone, 'IN');
      if (!norm.isValid || !norm.e164) {
        results.push({
          phone: rawPhone,
          success: false,
          error: `Invalid phone number format: "${rawPhone}". Use country code e.g. +919876543210.`,
        });
        continue;
      }

      const targetPhone = norm.e164;
      if (senderDigits && targetPhone.replace(/\D/g, '') === senderDigits) {
        results.push({
          phone: targetPhone,
          success: false,
          error: `Cannot send test to your own WhatsApp Business sender number (${targetPhone}). Enter a customer/personal recipient number.`,
        });
        continue;
      }

      let langCode = template.language || 'en';
      let sendRes = await waClient.sendTemplate(
        phone_number_id,
        token,
        targetPhone,
        template.name,
        langCode,
        components
      );

      // Language fallback on #132001 (en_US / en_IN <-> en)
      if (!sendRes.success && Number(sendRes.error?.code) === 132001) {
        const altLang = langCode === 'en' ? 'en_US' : 'en';
        sendRes = await waClient.sendTemplate(
          phone_number_id,
          token,
          targetPhone,
          template.name,
          altLang,
          components
        );
      }

      results.push({
        phone: targetPhone,
        success: sendRes.success,
        wa_message_id: sendRes.wa_message_id,
        error: sendRes.error?.message,
      });
    }

    const sentCount = results.filter((r) => r.success).length;
    return res.status(200).json({
      data: {
        total: results.length,
        sent: sentCount,
        failed: results.length - sentCount,
        used_media_id: mediaId,
        results,
      },
    });
  } catch (err: any) {
    logger.error({ err: err.message }, 'Test send failed');
    return res.status(500).json({ error: { code: 'TEST_SEND_FAILED', message: err.message } });
  } finally {
    if (client) client.release();
  }
});

// ── POST /api/campaigns (Create Campaign + Queue Messages) ───────────────────
router.post('/', upload.any(), async (req: Request, res: Response) => {
  const orgId = getOrgId(req);

  const {
    name,
    template_id,
    list_id,
    contact_ids: contactIdsJson,
    variables: variablesJson,
    scheduled_at,
    header_image_url,
  } = req.body;

  if (!name || !template_id) {
    return res.status(400).json({
      error: { code: 'INVALID_INPUT', message: 'Campaign name and template_id are required' },
    });
  }

  const templateId = parseInt(template_id, 10);
  const parsedListId = list_id ? parseInt(list_id, 10) : null;
  let explicitContactIds: number[] = [];
  if (contactIdsJson) {
    try {
      explicitContactIds = typeof contactIdsJson === 'string' ? JSON.parse(contactIdsJson) : contactIdsJson;
    } catch {}
  }

  let variables: Record<string, any> = {};
  if (variablesJson) {
    try {
      variables = typeof variablesJson === 'string' ? JSON.parse(variablesJson) : variablesJson;
    } catch {}
  }

  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');

    // 1. Verify WhatsApp Account & Credentials
    const { rows: accRows } = await client.query(
      `SELECT phone_number_id, token_encrypted, graph_version FROM whatsapp_accounts WHERE org_id = $1`,
      [orgId]
    );
    if (accRows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(400).json({
        error: { code: 'WHATSAPP_NOT_CONFIGURED', message: 'WhatsApp account not configured' },
      });
    }

    const { phone_number_id, token_encrypted, graph_version } = accRows[0];
    const token = decryptToken(token_encrypted, env.ENCRYPTION_KEY);

    // 2. Verify Template (Must be approved)
    const { rows: tRows } = await client.query(
      `SELECT id, name, language, status, header_type, components FROM templates WHERE id = $1 AND org_id = $2`,
      [templateId, orgId]
    );
    if (tRows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({
        error: { code: 'TEMPLATE_NOT_FOUND', message: 'Template not found' },
      });
    }

    const template = tRows[0];
    if (template.status?.toLowerCase() !== 'approved') {
      await client.query('ROLLBACK');
      return res.status(400).json({
        error: { code: 'TEMPLATE_NOT_APPROVED', message: `Template status is '${template.status}'. Only 'approved' templates can be broadcast.` },
      });
    }

    // 3. Upload Header Media (Image, Video, Document) to Meta Media API so { id } is stored
    const waClient = new WhatsAppClient(graph_version || 'v21.0');
    let mediaId: string | null = null;
    const uploadedFile = (req.files && Array.isArray(req.files) && req.files.length > 0)
      ? (req.files as Express.Multer.File[])[0]
      : req.file;

    try {
      mediaId = await resolveTemplateMediaId(waClient, phone_number_id, token, template, uploadedFile, header_image_url);
    } catch (mediaErr: any) {
      await client.query('ROLLBACK');
      return res.status(400).json({
        error: { code: 'MEDIA_UPLOAD_FAILED', message: `Failed to upload header media to Meta: ${mediaErr.message}` },
      });
    }

    // 4. Fetch Active Contacts
    let contactQuery = `SELECT id, whatsapp_e164 FROM contacts WHERE org_id = $1 AND status = 'active'`;
    const qParams: any[] = [orgId];

    if (explicitContactIds.length > 0) {
      qParams.push(explicitContactIds);
      contactQuery += ` AND id = ANY($2::bigint[])`;
    } else if (parsedListId) {
      qParams.push(parsedListId);
      contactQuery = `
        SELECT c.id, c.whatsapp_e164
        FROM contacts c
        JOIN list_members lm ON c.id = lm.contact_id
        WHERE c.org_id = $1 AND lm.list_id = $2 AND c.status = 'active'
      `;
    }

    const { rows: eligibleContacts } = await client.query(contactQuery, qParams);

    if (eligibleContacts.length === 0) {
      await client.query('ROLLBACK');
      return res.status(400).json({
        error: { code: 'NO_ELIGIBLE_CONTACTS', message: 'No active contacts found for this audience' },
      });
    }

    // 5. Create Campaign Record
    const initialStatus = scheduled_at ? 'scheduled' : 'running';
    const { rows: campRows } = await client.query(
      `INSERT INTO campaigns (
         org_id, name, kind, template_id, list_id, media_id, variables,
         status, scheduled_at, started_at, total, created_by
       ) VALUES ($1, $2, 'broadcast', $3, $4, $5, $6, $7, $8, $9, $10, $11)
       RETURNING *`,
      [
        orgId,
        name,
        templateId,
        parsedListId || null,
        mediaId,
        JSON.stringify(variables),
        initialStatus,
        scheduled_at ? new Date(scheduled_at) : null,
        scheduled_at ? null : new Date(),
        eligibleContacts.length,
        req.auth?.userId || null,
      ]
    );

    const campaign = campRows[0];

    // 6. Fast Bulk Insert Messages rows using Postgres unnest()
    const contactIds = eligibleContacts.map((c: any) => c.id);
    const idempotencyKeys = eligibleContacts.map((c: any) => `camp_${campaign.id}_c_${c.id}_1`);
    await client.query(
      `INSERT INTO messages (org_id, campaign_id, contact_id, idempotency_key, status, next_attempt_at)
       SELECT $1, $2, cid, ikey, 'queued', NOW()
       FROM unnest($3::bigint[], $4::text[]) AS t(cid, ikey)
       ON CONFLICT (idempotency_key) DO NOTHING`,
      [orgId, campaign.id, contactIds, idempotencyKeys]
    );

    await client.query('COMMIT');

    return res.status(201).json({
      data: {
        campaign_id: campaign.id,
        name: campaign.name,
        status: campaign.status,
        total_queued: eligibleContacts.length,
        media_id: mediaId,
      },
    });
  } catch (err: any) {
    if (client) await client.query('ROLLBACK');
    logger.error({ err: err.message }, 'Failed creating campaign');
    return res.status(500).json({
      error: { code: 'CAMPAIGN_CREATE_FAILED', message: err.message },
    });
  } finally {
    if (client) client.release();
  }
});

// ── POST /api/campaigns/:id/pause ───────────────────────────────────────────
router.post('/:id/pause', async (req: Request, res: Response) => {
  const orgId = getOrgId(req);
  let client;
  try {
    client = await pool.connect();
    const { rowCount } = await client.query(
      `UPDATE campaigns SET status = 'paused', pause_reason = 'Paused by user'
       WHERE id = $1 AND org_id = $2 AND status = 'running'`,
      [req.params.id, orgId]
    );
    return res.json({ data: { success: (rowCount ?? 0) > 0 } });
  } finally {
    if (client) client.release();
  }
});

// ── POST /api/campaigns/:id/resume ──────────────────────────────────────────
router.post('/:id/resume', async (req: Request, res: Response) => {
  const orgId = getOrgId(req);
  let client;
  try {
    client = await pool.connect();
    const { rowCount } = await client.query(
      `UPDATE campaigns SET status = 'running', pause_reason = NULL
       WHERE id = $1 AND org_id = $2 AND status = 'paused'`,
      [req.params.id, orgId]
    );
    return res.json({ data: { success: (rowCount ?? 0) > 0 } });
  } finally {
    if (client) client.release();
  }
});

// ── POST /api/campaigns/:id/cancel ──────────────────────────────────────────
router.post('/:id/cancel', async (req: Request, res: Response) => {
  const orgId = getOrgId(req);
  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    await client.query(
      `UPDATE campaigns SET status = 'cancelled' WHERE id = $1 AND org_id = $2`,
      [req.params.id, orgId]
    );
    await client.query(
      `UPDATE messages SET status = 'skipped', error_message = 'Campaign cancelled'
       WHERE campaign_id = $1 AND status IN ('queued', 'sending')`,
      [req.params.id]
    );
    await client.query('COMMIT');
    return res.json({ data: { success: true } });
  } catch (err: any) {
    if (client) await client.query('ROLLBACK');
    return res.status(500).json({ error: { code: 'DATABASE_ERROR', message: err.message } });
  } finally {
    if (client) client.release();
  }
});

// ── POST /api/campaigns/:id/retry-failed ────────────────────────────────────
router.post('/:id/retry-failed', async (req: Request, res: Response) => {
  const orgId = getOrgId(req);
  let client;
  try {
    client = await pool.connect();
    const { rowCount } = await client.query(
      `UPDATE messages
       SET status = 'queued', attempt_count = 0, next_attempt_at = NOW(), error_code = NULL, error_message = NULL
       WHERE campaign_id = $1 AND org_id = $2 AND status = 'failed' AND error_code != 'INTERRUPTED'`,
      [req.params.id, orgId]
    );

    // If campaign was completed or failed, reopen to running
    await client.query(
      `UPDATE campaigns SET status = 'running' WHERE id = $1 AND org_id = $2`,
      [req.params.id, orgId]
    );

    return res.json({ data: { requeued: rowCount } });
  } finally {
    if (client) client.release();
  }
});

export default router;
